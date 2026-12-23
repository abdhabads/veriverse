// Pure scoring for the accuracy test: no network, no files.
import type { GroundingResult } from "@/lib/groundedFactCheck";
import type { AssessmentBand } from "@/lib/trustAssessment";

export type HumanLabel = "true" | "false" | "mixed";
export type Mode = "open" | "blocked";
export type Outcome = "true" | "false" | "mixed" | "none";

export type BenchmarkClaim = {
  id: string;
  claim: string;
  label: HumanLabel;
  humanVerdict: string;
  topic: string;
  publisher: string;
  publishedDate: string;
  url: string;
};

export type ClaimResult = {
  claim: BenchmarkClaim;
  mode: Mode;
  band: AssessmentBand | null; // null when the check failed
  sources: Array<{ domain: string; stance: string; quote: string | null }>;
  seconds: number;
  error: string | null;
};

// The search may have read a blocked fact-check and passed its answer on to the
// other sources it reported. So the hard test keeps only sources whose stance
// was confirmed by an exact quote from their own page.
export function keepConfirmed(grounding: GroundingResult): GroundingResult {
  const keep = grounding.groundingSources.map((source) => Boolean(source.stanceEvidence));
  return {
    ...grounding,
    groundingSources: grounding.groundingSources.filter((_, i) => keep[i]),
    evidenceCandidates: grounding.evidenceCandidates.filter((_, i) => keep[i]),
  };
}

const OUTCOME: Record<AssessmentBand, Outcome> = {
  well_supported: "true",
  weakly_supported: "true",
  contradicted: "false",
  contested: "mixed",
  insufficient_evidence: "none",
};

export function toOutcome(band: AssessmentBand): Outcome {
  return OUTCOME[band];
}

export type Rate = { count: number; total: number; low: number; high: number };

// Wilson 95% interval: stays honest with small samples and near 0% or 100%.
export function rate(count: number, total: number): Rate {
  if (total === 0) return { count, total, low: 0, high: 1 };
  const z = 1.96;
  const p = count / total;
  const scale = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / scale;
  const spread = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / scale;
  return { count, total, low: Math.max(0, centre - spread), high: Math.min(1, centre + spread) };
}

export type Summary = {
  scored: number;
  failed: number;
  // Gave a clear answer, true or false, instead of holding back.
  answered: Rate;
  // Right, out of the claims it answered.
  accuracyWhenAnswered: Rate;
  // Right, out of all true and false claims. Holding back counts as not right.
  rightOverall: Rate;
  trueClaimsRight: Rate;
  falseClaimsRight: Rate;
  // The dangerous mistakes: called a false claim true, or a true claim false.
  wrongSide: ClaimResult[];
  // Mixed claims have no single right answer here, so they are only counted.
  mixedOutcomes: Record<Outcome, number>;
};

export function summarize(results: ClaimResult[]): Summary {
  const finished = results.flatMap((result) =>
    result.band === null ? [] : [{ result, outcome: toOutcome(result.band) }]
  );
  const clear = finished.filter(({ result }) => result.claim.label !== "mixed");
  const answered = clear.filter(({ outcome }) => outcome === "true" || outcome === "false");
  const right = clear.filter(({ result, outcome }) => outcome === result.claim.label);
  const ofLabel = (list: typeof clear, label: HumanLabel) =>
    list.filter(({ result }) => result.claim.label === label).length;

  const mixedOutcomes: Record<Outcome, number> = { true: 0, false: 0, mixed: 0, none: 0 };
  for (const { result, outcome } of finished) {
    if (result.claim.label === "mixed") mixedOutcomes[outcome] += 1;
  }

  return {
    scored: clear.length,
    failed: results.length - finished.length,
    answered: rate(answered.length, clear.length),
    accuracyWhenAnswered: rate(right.length, answered.length),
    rightOverall: rate(right.length, clear.length),
    trueClaimsRight: rate(ofLabel(right, "true"), ofLabel(clear, "true")),
    falseClaimsRight: rate(ofLabel(right, "false"), ofLabel(clear, "false")),
    wrongSide: answered
      .filter(({ result, outcome }) => outcome !== result.claim.label)
      .map(({ result }) => result),
    mixedOutcomes,
  };
}

export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === "," || char === "\n") {
      rows[rows.length - 1].push(cell);
      cell = "";
      if (char === "\n") rows.push([]);
    } else cell += char;
  }
  rows[rows.length - 1].push(cell);

  const [header, ...body] = rows.filter((row) => row.some((value) => value.trim()));
  return body.map((row) =>
    Object.fromEntries(header.map((name, i) => [name.trim(), (row[i] ?? "").trim()]))
  );
}

export function parseClaims(csv: string): BenchmarkClaim[] {
  const seen = new Set<string>();
  return parseCsv(csv).map((row) => {
    const { id, claim, label, url } = row;
    if (!id || !claim || !URL.canParse(url)) throw new Error(`Bad row: ${JSON.stringify(row)}`);
    if (label !== "true" && label !== "false" && label !== "mixed") {
      throw new Error(`${id}: label must be true, false or mixed, not "${label}"`);
    }
    if (seen.has(id)) throw new Error(`${id} appears twice`);
    seen.add(id);
    return {
      id,
      claim,
      label,
      humanVerdict: row.human_verdict,
      topic: row.topic,
      publisher: row.publisher,
      publishedDate: row.published_date,
      url,
    };
  });
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

export function formatRate({ count, total, low, high }: Rate): string {
  if (total === 0) return "no claims";
  return `${percent(count / total)} (${count} of ${total}; likely ${percent(low)} to ${percent(high)})`;
}

const MODE_TITLE: Record<Mode, string> = {
  open: "Normal: all sources allowed",
  blocked: "Hard: fact-checkers blocked",
};

export function formatReport(
  results: ClaimResult[],
  usage: { requests: number; inputTokens: number; outputTokens: number; searches: number }
): string {
  const lines = ["# VeriVerse accuracy test", ""];

  for (const mode of ["open", "blocked"] as const) {
    const group = results.filter((result) => result.mode === mode);
    if (group.length === 0) continue;
    const s = summarize(group);
    lines.push(
      `## ${MODE_TITLE[mode]}`,
      "",
      "| Measure | Result |",
      "|---|---|",
      `| Right when it gave an answer | ${formatRate(s.accuracyWhenAnswered)} |`,
      `| Gave an answer | ${formatRate(s.answered)} |`,
      `| Right overall | ${formatRate(s.rightOverall)} |`,
      `| True claims right | ${formatRate(s.trueClaimsRight)} |`,
      `| False claims right | ${formatRate(s.falseClaimsRight)} |`,
      `| Checks that failed | ${s.failed} |`,
      "",
      `Mixed claims, not scored: ${s.mixedOutcomes.true} supported, ${s.mixedOutcomes.false} contradicted, ${s.mixedOutcomes.mixed} contested, ${s.mixedOutcomes.none} not answered.`,
      ""
    );
    if (s.wrongSide.length > 0) {
      lines.push("**Wrong side (read these first):**", "");
      for (const { claim, band } of s.wrongSide) {
        lines.push(`- ${claim.id}: "${claim.claim}" Humans: ${claim.humanVerdict}. VeriVerse: ${band}.`);
      }
      lines.push("");
    }
  }

  const cell = (text: string) => text.replace(/\|/g, "\\|");
  lines.push("## Every claim", "", "| ID | Mode | Human | VeriVerse | Sources | Seconds | Claim |", "|---|---|---|---|---|---|---|");
  for (const { claim, mode, band, sources, seconds, error } of results) {
    const quoted = sources.filter((source) => source.quote).length;
    const count = (stance: string) => sources.filter((source) => source.stance === stance).length;
    lines.push(
      `| ${claim.id} | ${mode} | ${claim.label} | ${band ?? `failed: ${cell(error ?? "")}`} | ${sources.length}: ${count("supports")} for, ${count("contradicts")} against, ${quoted} quoted | ${Math.round(seconds)} | ${cell(claim.claim)} |`
    );
  }
  lines.push("", "## Sources used", "");
  for (const { claim, mode, sources } of results) {
    const list = sources.map(({ domain, stance }) => `${domain} (${stance})`).join(", ");
    lines.push(`- ${claim.id} ${mode}: ${list || "none"}`);
  }

  // The quotes show whether a source was misread or really disagrees.
  const notRight = results.filter(
    ({ claim, band }) => band !== null && toOutcome(band) !== claim.label
  );
  if (notRight.length > 0) lines.push("", "## Quotes where VeriVerse and humans differ", "");
  for (const { claim, mode, band, sources } of notRight) {
    lines.push(`- ${claim.id} ${mode} (humans: ${claim.label}, VeriVerse: ${band}) ${claim.claim}`);
    for (const { domain, stance, quote } of sources) {
      if (quote) lines.push(`  - ${domain} (${stance}): "${quote.replace(/\s+/g, " ")}"`);
    }
  }
  lines.push(
    "",
    `Use: ${usage.requests} AI requests, ${usage.searches} web searches, ${usage.inputTokens.toLocaleString("en-GB")} input tokens, ${usage.outputTokens.toLocaleString("en-GB")} output tokens.`,
    ""
  );
  return lines.join("\n");
}
