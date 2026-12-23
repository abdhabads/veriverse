// Runs VeriVerse's own checking code on claims that human fact-checkers have
// already judged, and reports how often the two agree. See benchmark/README.md.
//
// Usage: npm run test:accuracy -- --limit=3 --mode=both
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractJurisdiction, extractTemporalScope } from "@/lib/claimNormalization";
import { runGroundedFactCheck } from "@/lib/groundedFactCheck";
import { hashContent } from "@/lib/hash";
import { getOpenAIClient } from "@/lib/openai";
import { assessSourceAuthority, FACT_CHECKER_DOMAINS } from "@/lib/sourceAuthority";
import { computeIndependenceGroups } from "@/lib/sourceIndependence";
import { checkSourcePages, defaultPageCheck } from "@/lib/sourcePageCheck";
import { computeTrustAssessmentFromEvidence } from "@/lib/trustAssessment";
import { withRetry, withTimeout } from "@/lib/withRetry";
import { judgeClaim, JudgePage } from "./judge";
import { BenchmarkClaim, ClaimResult, formatReport, keepConfirmed, Mode, parseClaims, pickClaims } from "./score";

const PARALLEL = 3;
const SEARCH_TIMEOUT_MS = 90_000;
const JUDGE_TIMEOUT_MS = 60_000;
const usage = { requests: 0, inputTokens: 0, outputTokens: 0, searches: 0 };

function option(name: string, fallback: string): string {
  const found = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
}

// Counts what each request uses, so the cost of a full run can be worked out.
function trackUsage() {
  const responses = getOpenAIClient().responses;
  const create = responses.create.bind(responses) as (...args: unknown[]) => Promise<{
    usage?: { input_tokens?: number; output_tokens?: number };
    output?: Array<{ type?: string }>;
  }>;
  responses.create = (async (...args: unknown[]) => {
    // Full API errors carry account details, and these logs are public.
    const response = await create(...args).catch((error: unknown) => {
      throw new Error(error instanceof Error ? error.message : "OpenAI request failed");
    });
    usage.requests += 1;
    usage.inputTokens += response?.usage?.input_tokens ?? 0;
    usage.outputTokens += response?.usage?.output_tokens ?? 0;
    usage.searches += (response?.output ?? []).filter(
      (item) => item?.type === "web_search_call"
    ).length;
    return response;
  }) as unknown as typeof responses.create;
}

// Fact-checking sites the product does not list as such, seen in test runs.
const OTHER_FACT_CHECKERS = [
  "factcheck.thecable.ng",
  "newsverifierafrica.com",
  "projectfactchecknigeria.org",
  "factcrescendo.com",
  "aap.com.au",
];

function blockedDomainsFor(claim: BenchmarkClaim): string[] {
  const publisher = new URL(claim.url).hostname.toLowerCase().replace(/^www\./, "");
  return Array.from(new Set([...FACT_CHECKER_DOMAINS, ...OTHER_FACT_CHECKERS, publisher]));
}

async function checkClaim(claim: BenchmarkClaim, mode: Mode): Promise<ClaimResult> {
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  try {
    const search = await withRetry(
      () =>
        withTimeout(
          runGroundedFactCheck(claim.claim, {
            blockedDomains: mode === "blocked" ? blockedDomainsFor(claim) : [],
          }),
          SEARCH_TIMEOUT_MS,
          `${claim.id} search`
        ),
      { maxAttempts: 2, baseDelayMs: 2_000, label: `${claim.id} search` }
    );
    // Keeps the pages the site's own check read, so both methods judge the
    // same evidence. Pages are read in order, so a page's id is its position.
    const urls: string[] = [];
    let pages: JudgePage[] = [];
    const checked = await checkSourcePages(claim.claim, search, {
      readPage: (url) => {
        urls.push(url);
        return defaultPageCheck.readPage(url);
      },
      judgePages: (text, read) => {
        pages = read.map((page) => ({
          ...page,
          domain: new URL(urls[page.id]).hostname.toLowerCase().replace(/^www\./, ""),
        }));
        return defaultPageCheck.judgePages(text, read);
      },
    });
    const grounding = mode === "blocked" ? keepConfirmed(checked) : checked;

    // The same steps the site takes between finding evidence and a verdict,
    // without saving anything to the database.
    const candidates = grounding.evidenceCandidates;
    const groups = computeIndependenceGroups(
      candidates.map(({ domain, evidenceText }) => ({
        domain,
        evidenceHash: evidenceText ? hashContent(evidenceText) : null,
      }))
    );
    const { assessmentBand } = computeTrustAssessmentFromEvidence(
      candidates.map((candidate, i) => {
        const { sourceType, authorityScore } = assessSourceAuthority(candidate.domain);
        return {
          id: String(i),
          stance: candidate.stance,
          authorityScore,
          relevanceScore: candidate.relevanceScore,
          stanceConfidence: candidate.stanceConfidence,
          independenceGroup: groups[i],
          sourceType,
          publishedAt: candidate.publishedAt ?? null,
          evidenceText: candidate.evidenceText,
        };
      }),
      {
        temporalScope: extractTemporalScope(claim.claim),
        jurisdiction: extractJurisdiction(claim.claim),
      }
    );

    // A failure here must not lose the result of the site's own method.
    let judge: ClaimResult["judge"] = null;
    let judgeError: string | null = null;
    try {
      judge = await withRetry(
        () => withTimeout(judgeClaim(claim.claim, pages), JUDGE_TIMEOUT_MS, `${claim.id} judge`),
        { maxAttempts: 2, baseDelayMs: 2_000, label: `${claim.id} judge` }
      );
    } catch (error) {
      judgeError = error instanceof Error ? error.message.slice(0, 200) : "unknown error";
    }

    return {
      claim,
      mode,
      band: assessmentBand,
      judge,
      judgeError,
      sources: grounding.groundingSources.map(({ domain, stance, stanceEvidence }) => ({
        domain,
        stance,
        quote: stanceEvidence,
      })),
      seconds: seconds(),
      error: null,
    };
  } catch (error) {
    return {
      claim,
      mode,
      band: null,
      judge: null,
      judgeError: null,
      sources: [],
      seconds: seconds(),
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown error",
    };
  }
}

async function main() {
  for (const name of ["OPENAI_API_KEY", "OPENAI_TEXT_MODEL"]) {
    if (!process.env[name]) throw new Error(`${name} is not set`);
  }
  const file = option("file", "benchmark/pilot-claims.csv");
  const limit = Number(option("limit", "0"));
  const modeOption = option("mode", "both");
  if (!["open", "blocked", "both"].includes(modeOption)) throw new Error("Unknown --mode");
  if (!Number.isInteger(limit) || limit < 0) throw new Error("--limit must be a whole number");

  const claims = pickClaims(parseClaims(readFileSync(file, "utf8")), option("from", ""), limit);
  const modes: Mode[] = modeOption === "both" ? ["open", "blocked"] : [modeOption as Mode];
  const jobs = claims.flatMap((claim) => modes.map((mode) => ({ claim, mode })));
  const finished: Array<ClaimResult | undefined> = new Array(jobs.length);

  trackUsage();
  let next = 0;
  let outOfCredit = false;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < jobs.length && !outOfCredit) {
        const index = next++;
        const { claim, mode } = jobs[index];
        const result = await checkClaim(claim, mode);
        if (/no credits|insufficient_quota|exceeded your current quota/i.test(`${result.error} ${result.judgeError}`)) {
          // Every later check would fail too. Leave this one out, to run again.
          outOfCredit = true;
          return;
        }
        finished[index] = result;
        console.log(`${claim.id} ${mode}: ${result.band ?? result.error} | judge: ${result.judge?.band ?? "failed"}`);
      }
    })
  );

  const results = finished.filter((result) => result !== undefined);
  let report = formatReport(results, usage);
  if (outOfCredit) {
    const missing = jobs[finished.findIndex((result) => result === undefined)].claim.id;
    report = `**Stopped early: the OpenAI account is out of credit.** Add credit, then run again starting from ${missing}.\n\n${report}`;
    process.exitCode = 1;
  }
  const folder = path.join("benchmark", "results");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "report.md"), report);
  writeFileSync(
    path.join(folder, "results.json"),
    JSON.stringify(
      { ranAt: new Date().toISOString(), model: process.env.OPENAI_TEXT_MODEL, file, usage, results },
      null,
      2
    )
  );
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  console.log(`\n${report}`);

  // A run where nothing worked should show as failed, not as a 0% score.
  if (results.every((result) => result.band === null)) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
