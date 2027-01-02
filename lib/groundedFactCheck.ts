import { getOpenAIClient } from "@/lib/openai";
import { normalizeForQuoteMatch, truncateAtSentence } from "@/lib/textUtils";
import { logEvent } from "@/lib/logger";
import { isSelfPublished, matchesDomainOrSuffix } from "@/lib/sourceAuthority";
import type { EvidenceCandidate } from "@/lib/evidencePersistence";

export type GroundingSource = {
  title: string;
  url: string;
  domain: string;
  stance: "supports" | "contradicts" | "context" | "unknown";
  stanceEvidence: string | null;
};

export type GroundingResult = {
  groundingStatus: "checked" | "insufficient_evidence";
  groundingSummary: string;
  groundingSources: GroundingSource[];
  evidenceRiskAdjustment: number;
  // Pre-persistence evidence data, one candidate per groundingSources entry,
  // same order. See lib/evidencePersistence.ts for what happens to these -
  // groundingSources itself is left completely unchanged for backward
  // compatibility with Post/UI code that already consumes it.
  evidenceCandidates: EvidenceCandidate[];
  // Every page the search consulted, cited or not. lib/sourcePageCheck.ts
  // opens the best of these to find support or contradiction in them.
  consultedUrls?: string[];
  raw?: unknown;
};

// Coarse, heuristic confidence in the stance classification itself (distinct
// from relevance/authority) - see lib/evidencePersistence.ts's header. Higher
// when the quoted justification was independently verified to actually
// appear in the research text, lower when the model asserted a stance
// without a checkable quote behind it.
function estimateStanceConfidence(
  stance: GroundingSource["stance"],
  hasVerifiedEvidence: boolean
): number {
  if (stance === "supports" || stance === "contradicts") {
    return hasVerifiedEvidence ? 0.8 : 0.5;
  }
  if (stance === "context") return 0.3;
  return 0.15; // unknown
}

// The web_search_preview tool doesn't give us a real relevance score, and
// the model has already implicitly filtered to sources it judged relevant
// by including them at all - this is a coarse stand-in for that, not a
// computed similarity score.
function estimateRelevanceScore(stance: GroundingSource["stance"]): number {
  if (stance === "supports" || stance === "contradicts") return 0.7;
  if (stance === "context") return 0.5;
  return 0.3; // unknown
}

function parsePublishedAt(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function clampAdjustment(value: number): number {
  return Math.max(-25, Math.min(25, Math.round(value)));
}

// Verifies a claimed stanceEvidence quote actually occurs in the text the
// model researched, so we never display a fabricated/paraphrased quote in
// quotation marks attributed to a real source.
function isQuoteVerifiedInText(candidate: string, sourceText: string): boolean {
  const normalizedCandidate = normalizeForQuoteMatch(candidate);
  if (!normalizedCandidate) return false;
  return normalizeForQuoteMatch(sourceText).includes(normalizedCandidate);
}

function collectConsultedUrls(output: unknown): string[] {
  if (!Array.isArray(output)) return [];
  const urls = new Set<string>();
  for (const item of output) {
    if (item?.type !== "web_search_call") continue;
    for (const source of item.action?.sources ?? []) {
      if (typeof source?.url === "string") urls.add(source.url);
    }
  }
  return Array.from(urls);
}

const RESEARCH_SYSTEM_PROMPT = `
You are a source-grounded claim checker for a misinformation-aware social platform.

Search the web for trustworthy sources relevant to the user's post, and report
what you find in plain language with clear citations (title + URL). State
explicitly whether each source supports, contradicts, or doesn't clearly
resolve the core claim.

Run more than one search, including one for evidence that the claim is false.
Aim for five sources from different organisations, even when the answer seems
obvious. Prefer official bodies, research, recognised fact-checkers and
established news organisations, including ones from the country the claim is
about. Prefer ordinary web pages to PDFs. Do not use social media or video
sites as evidence.

If the claim comes with an English translation, search in both languages: the
claim's own language for local reporting, and English for official bodies,
research and fact-checkers. Report your findings in English, but quote each
source in its own language.

Search for the exact event, product or figure in the claim. A page about a
different event involving the same people does not support or contradict it.
`.trim();

const FORMAT_SYSTEM_PROMPT = `
Convert the research findings below into this exact JSON shape. Return JSON
only, no other text.

{
  "groundingStatus": "checked" | "insufficient_evidence",
  "groundingSummary": string,
  "groundingSources": [
    {
      "title": string,
      "url": string,
      "stance": "supports" | "contradicts" | "context" | "unknown",
      "stanceEvidence": string | null,
      "publishedAt": string | null
    }
  ],
  "evidenceRiskAdjustment": number
}

"publishedAt" is an ISO 8601 date (YYYY-MM-DD is fine) ONLY if the research
findings explicitly state when that source was published/updated. If no
publish date is stated for that source, set "publishedAt" to null - never
guess or infer one from context.

"stanceEvidence" captures WHY a source got its stance, for display next to
it. If the research findings above quote or closely paraphrase a specific
sentence or phrase from that source that justifies its stance, put that
phrase in "stanceEvidence" (verbatim or near-verbatim from the findings,
not reworded). If the findings don't attribute a specific phrase to that
source - including whenever stance is "context" or "unknown" - set
"stanceEvidence" to null. Never invent or paraphrase a justification that
isn't actually in the research findings.

"stance" is ALWAYS relative to the user's claim as literally stated, never a
judgment of the source's general trustworthiness or topical relevance. A
source can be highly authoritative and directly on-topic while still
CONTRADICTING the claim - for example, if the claim asserts a specific
person currently holds a role or title, and a source shows a DIFFERENT
person actually holds it, that source CONTRADICTS the claim, even though
it is a reliable source clearly about that same role/title.

- "supports": the source confirms the claim as stated is true.
- "contradicts": the source shows the claim as stated is false (this
  includes sources that establish the correct fact is something else
  entirely, not just sources that explicitly call the claim "false").
- "context": relevant background that doesn't directly confirm or refute
  the specific claim.
- "unknown": the source's relationship to the claim can't be determined.

A source can report THAT a claim was said, published, changed, removed,
disputed, endorsed, or described by an institution or person without
itself being evidence FOR or AGAINST the underlying factual proposition.
When a source's content is ABOUT an institution/person/website having
said/published/changed/removed/disputed/endorsed/described something -
rather than presenting the underlying scientific or factual evidence
itself - its stance should normally be "context", not "supports" or
"contradicts", even if the reported statement has a clear polarity.

Example: for the claim "Vaccines cause autism", a news article reporting
that the CDC updated its website wording about whether vaccines cause
autism is evidence about the CDC's messaging/change, not evidence that
vaccines cause autism. It must not be marked "supports" merely because it
reports that the wording change favors the claim.

This applies in both directions: a source quoting an institution saying a
claim is false is not automatically substantive "contradicts" evidence
either - only mark "contradicts" if the source itself supplies evidence
bearing on the underlying proposition (data, findings, direct explanation),
not merely that someone said the claim is false.

Every source's "stance" must be consistent with groundingSummary: if the
summary concludes the claim is false, the sources that establish that
should be marked "contradicts", not "supports".

Rules:
- If evidence strongly contradicts the claim, use a positive adjustment like +10 to +25.
- If evidence strongly supports the claim, use a negative adjustment like -5 to -20.
- If evidence is mixed or weak, use a small adjustment or 0.
- Keep source list short: max 5.
`.trim();

export async function runGroundedFactCheck(
  content: string,
  // Sites to leave out of the sources. Only the accuracy test sets this. The
  // search itself can still read them, because the model in use does not
  // support blocking sites, so callers must not trust the reported stances
  // without checking the remaining pages.
  options: { blockedDomains?: readonly string[] } = {}
): Promise<GroundingResult> {
  const blocked = new Set(options.blockedDomains ?? []);
  // Social media, blogs and free hosting are left out too: the address says
  // nothing about who wrote the page.
  const isAllowed = (url: string) =>
    !matchesDomainOrSuffix(extractDomain(url), blocked) && !isSelfPublished(extractDomain(url));
  const client = getOpenAIClient();
  const model = process.env.OPENAI_TEXT_MODEL;

  if (!model) {
    throw new Error("OPENAI_TEXT_MODEL is not set");
  }

  // The Responses API rejects combining the web_search_preview tool with
  // JSON-mode output ("Web Search cannot be used with JSON mode"), and
  // without JSON mode the model reliably ignores a "return JSON only"
  // instruction once it's actually invoking the search tool - it just
  // answers in prose with inline citations instead. So this runs as two
  // calls: an unconstrained research call with the search tool, then a
  // second call with no tools that formats those findings into strict JSON
  // (safe to use JSON mode here since no tool is involved).
  const searchResponse = await client.responses.create({
    model,
    include: ["web_search_call.action.sources"],
    tools: [
      {
        type: "web_search_preview",
        search_context_size: "high",
      },
    ],
    input: [
      { role: "system", content: RESEARCH_SYSTEM_PROMPT },
      { role: "user", content },
    ],
  });

  const researchText = (searchResponse as any).output_text;
  if (!researchText || typeof researchText !== "string") {
    throw new Error("Grounded fact check returned no research text");
  }

  const formatResponse = await client.responses.create({
    model,
    text: { format: { type: "json_object" } },
    input: [
      { role: "system", content: FORMAT_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Claim: ${content}\n\nResearch findings:\n${researchText}`,
      },
    ],
  });

  const outputText = (formatResponse as any).output_text;
  if (!outputText || typeof outputText !== "string") {
    throw new Error("Grounded fact check returned no text");
  }

  let parsed: any;
  try {
    parsed = JSON.parse(outputText);
  } catch {
    throw new Error("Grounded fact check returned invalid JSON");
  }

  const mappedSources: Array<{ source: GroundingSource; candidate: EvidenceCandidate }> =
    Array.isArray(parsed.groundingSources)
      ? parsed.groundingSources
          .filter((item: any) => item && typeof item.url === "string" && isAllowed(item.url))
          .slice(0, 5)
          .map((item: any) => {
            const stance: GroundingSource["stance"] = [
              "supports",
              "contradicts",
              "context",
              "unknown",
            ].includes(item.stance)
              ? item.stance
              : "unknown";

            // Only "supports"/"contradicts" ever get a quoted justification -
            // "context"/"unknown" means no single phrase confidently decided it.
            const claimedEvidence =
              (stance === "supports" || stance === "contradicts") &&
              typeof item.stanceEvidence === "string" &&
              item.stanceEvidence.trim()
                ? item.stanceEvidence.trim()
                : null;

            // The model is asked to quote verbatim, but nothing stops it from
            // paraphrasing instead - which would show fabricated text in
            // quotation marks attributed to a real source. Reject any quote
            // that doesn't actually occur in the research text it came from;
            // showing nothing is strictly better than showing an unverifiable
            // quote.
            let stanceEvidence: string | null = null;
            let evidenceVerified = false;
            if (claimedEvidence) {
              if (isQuoteVerifiedInText(claimedEvidence, researchText)) {
                stanceEvidence = truncateAtSentence(claimedEvidence, 240);
                evidenceVerified = true;
              } else {
                logEvent("GROUNDING_STANCE_EVIDENCE_UNVERIFIED", {
                  url: item.url.trim(),
                  stance,
                  claimedEvidence: claimedEvidence.slice(0, 300),
                });
              }
            }

            const url = item.url.trim();
            const domain = extractDomain(url);

            return {
              source: {
                title: typeof item.title === "string" ? item.title.trim() : "",
                url,
                domain,
                stance,
                stanceEvidence,
              },
              candidate: {
                sourceUrl: url,
                domain,
                publishedAt: parsePublishedAt(item.publishedAt),
                stance,
                stanceConfidence: estimateStanceConfidence(stance, evidenceVerified),
                // Genuinely unavailable on this path: the only text we hold is
                // the model's research narrative, not the source page itself,
                // so a span here would misrepresent an offset into the
                // narrative as an offset into the source - see
                // models/EvidenceObject.ts.
                evidenceText: stanceEvidence,
                evidenceStart: null,
                evidenceEnd: null,
                relevanceScore: estimateRelevanceScore(stance),
                provider: "openai" as const,
              },
            };
          })
      : [];

  const allStances = mappedSources.map((entry) => entry.source.stance);
  // Sign-consistency guard: the prompt itself instructs a NEGATIVE adjustment
  // when evidence supports the claim (line ~156, "use a negative adjustment
  // like -5 to -20") - the model can still return a positive value despite
  // unanimous "supports" stances (observed directly: claim "Vaccines do not
  // cause autism", 3/3 supports, evidenceRiskAdjustment +15). This clamps
  // only that specific, provably-inconsistent case - a claim with ANY
  // "contradicts" stance is untouched, so genuine contradictory evidence is
  // never suppressed or reduced by this guard.
  const rawAdjustment = clampAdjustment(parsed.evidenceRiskAdjustment || 0);
  const unanimousSupport =
    allStances.length > 0 && allStances.every((stance) => stance === "supports");
  const evidenceRiskAdjustment = unanimousSupport ? Math.min(0, rawAdjustment) : rawAdjustment;

  return {
    groundingStatus:
      parsed.groundingStatus === "checked" ? "checked" : "insufficient_evidence",
    groundingSummary:
      typeof parsed.groundingSummary === "string"
        ? truncateAtSentence(parsed.groundingSummary.trim(), 600)
        : "",
    groundingSources: mappedSources.map((entry) => entry.source),
    evidenceCandidates: mappedSources.map((entry) => entry.candidate),
    evidenceRiskAdjustment,
    consultedUrls: collectConsultedUrls((searchResponse as any).output).filter(isAllowed),
    raw: { research: researchText, formatted: parsed },
  };
}