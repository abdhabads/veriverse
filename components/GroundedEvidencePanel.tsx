import { isNonClaim } from "@/lib/contentTypes";
import TrustIcon, { type TrustIconName } from "@/components/TrustIcons";
import type { TrustTone } from "@/lib/trustPresentation";
import { truncateAtSentence } from "@/lib/textUtils";

type GroundingSource = {
  title: string;
  url: string;
  domain: string;
  stance: "supports" | "contradicts" | "context" | "unknown";
  stanceEvidence?: string | null;
  // P4.2: optional source-transparency metadata (categorical source type,
  // an absolute publication date, and a plain-language independence note).
  // All three are derived presentation, already safe to show as-is - never
  // raw scores or internal group IDs. Optional and rendered only when
  // present, so existing callers (e.g. the post detail page) that don't
  // pass them keep rendering exactly as before.
  sourceTypeLabel?: string;
  publishedAtLabel?: string | null;
  independenceNote?: string | null;
};

type EvidenceAssessment = {
  supportStrength?: "none" | "weak" | "moderate" | "strong";
  contradictionStrength?: "none" | "weak" | "moderate" | "strong";
  independentSupportingCount?: number;
  independentContradictingCount?: number;
  explanation?: string;
};

type GroundedEvidencePanelProps = {
  contentType?: string;
  groundingStatus?: "not_checked" | "checked" | "insufficient_evidence";
  groundingSummary?: string;
  groundingSources?: GroundingSource[];
  groundingConfidence?: number;
  contradictionCount?: number;
  supportCount?: number;
  // When present, its explanation and independent counts are preferred over
  // the cruder groundingSummary/supportCount/contradictionCount fields -
  // this is the same underlying assessment, just a more explainable, less
  // duplicate-prone version of it (see models/Post.ts's EvidenceAssessmentSchema
  // comment). Falls back cleanly to the older fields when absent, so legacy
  // posts created before this field existed still render correctly.
  evidenceAssessment?: EvidenceAssessment;
  // Accepted for backward compatibility with existing callers (e.g. the post
  // detail page) - no longer rendered here. The panel's own verdict-adjacent
  // badge was a second, independently-drifted verdict engine (see
  // VerificationBadge's own getBadgeConfig) duplicating - and sometimes
  // disagreeing with - the single-source-of-truth verdict already shown via
  // TrustSummaryLine above this panel. Removed rather than reconciled here,
  // since fixing VerificationBadge itself is out of this slice's boundary.
  verificationScore?: number | null;
  maxSources?: number;
  compact?: boolean;
};

const STANCE_PRIORITY: Record<GroundingSource["stance"], number> = {
  contradicts: 0,
  supports: 1,
  context: 2,
  unknown: 3,
};

const STANCE_PRESENTATION: Record<
  GroundingSource["stance"],
  { tone: TrustTone; icon: TrustIconName }
> = {
  supports: { tone: "positive", icon: "check" },
  contradicts: { tone: "negative", icon: "x" },
  context: { tone: "review", icon: "alert" },
  unknown: { tone: "neutral", icon: "circle" },
};

// "2 sources · 1 domain" - lets a reader see at a glance whether multiple
// sources are actually independent evidence or just multiple articles off
// the same site. Domain-less sources (older posts, or missing data) are
// excluded from the unique-domain tally rather than counted as distinct
// domains or crashing the count.
function formatSourceDomainSummary(sourceCount: number, uniqueDomainCount: number): string {
  const sourcesLabel = `${sourceCount} source${sourceCount === 1 ? "" : "s"}`;

  // A single source, or no usable domain data at all, makes a domain count
  // either redundant or meaningless - just show the source count.
  if (sourceCount <= 1 || uniqueDomainCount === 0) {
    return sourcesLabel;
  }

  return `${sourcesLabel} · ${uniqueDomainCount} domain${uniqueDomainCount === 1 ? "" : "s"}`;
}

export function getEvidenceSummary(
  groundingStatus?: GroundedEvidencePanelProps["groundingStatus"],
  groundingSummary?: string,
  sourceCount?: number,
  explanation?: string
) {
  // The evidence-assessment explanation is a more explainable, purpose-built
  // summary of the same assessment - prefer it when present.
  if (explanation?.trim()) {
    return explanation.trim();
  }

  if (groundingSummary?.trim()) {
    return groundingSummary.trim();
  }

  if (groundingStatus === "insufficient_evidence") {
    return "Available evidence is still too thin or conflicting for a confident conclusion.";
  }

  if ((sourceCount || 0) > 0) {
    return "These are the sources found for this claim.";
  }

  return "No evidence has been attached yet.";
}

export default function GroundedEvidencePanel({
  groundingStatus,
  groundingSummary,
  groundingSources = [],
  groundingConfidence,
  contradictionCount,
  supportCount,
  evidenceAssessment,
  maxSources,
  compact = false,
  contentType,
}: GroundedEvidencePanelProps) {
  const hasContent =
    Boolean(groundingSummary?.trim()) ||
    Boolean(evidenceAssessment?.explanation?.trim()) ||
    groundingSources.length > 0;
  const isInsufficient = groundingStatus === "insufficient_evidence";
  const hasEvidence = hasContent || isInsufficient;

  // P2.4: previously this component rendered nothing at all whenever there
  // was no evidence content - which made "grounding was never run against
  // this claim" and "grounding ran and genuinely found nothing" look
  // identical (both silently blank, even on the detail page where this
  // panel is otherwise always visible). The audit called this out
  // explicitly. A plain-language message replaces the silent return; the
  // "insufficient evidence" case below already had one and is unchanged.
  if (!hasEvidence) {
    const notCheckedYet = groundingStatus == null || groundingStatus === "not_checked";
    return (
      <div className="vv-post-panel mb-4">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.22em] text-veriverse-dark/60">
          Evidence
        </p>
        <p className="text-sm leading-6 text-veriverse-dark/70">
          {isNonClaim(contentType)
            ? "This isn't a factual claim, so there is nothing to check."
            : notCheckedYet
            ? "Evidence check: not yet performed for this claim."
            : "Evidence check: completed - no supporting or contradicting sources were found."}
        </p>
      </div>
    );
  }

  const visibleSources = [...groundingSources]
    .sort((left, right) => STANCE_PRIORITY[left.stance] - STANCE_PRIORITY[right.stance])
    .slice(0, maxSources ?? groundingSources.length);

  const summary = getEvidenceSummary(
    groundingStatus,
    groundingSummary,
    groundingSources.length,
    evidenceAssessment?.explanation
  );

  // Independent (deduplicated) counts from the evidence assessment are more
  // precise than the cruder raw supportCount/contradictionCount - prefer
  // them when present, falling back for legacy posts that predate this field.
  const displaySupportCount =
    evidenceAssessment?.independentSupportingCount ?? supportCount;
  const displayContradictionCount =
    evidenceAssessment?.independentContradictingCount ?? contradictionCount;

  const uniqueDomainCount = new Set(
    groundingSources
      .map((source) => source.domain?.trim())
      .filter((domain): domain is string => Boolean(domain))
  ).size;

  const sourceDomainSummary =
    groundingSources.length > 0
      ? formatSourceDomainSummary(groundingSources.length, uniqueDomainCount)
      : null;

  // P2.4: "contested" is explanatory framing over existing contradiction/
  // support data, not a new trust-engine status - post.status is never
  // read or changed here. Prefers the assessment's own strength ratings
  // (already computed elsewhere, just never surfaced) over raw counts when
  // present, since "1 weak contradiction" and "1 strong contradiction"
  // otherwise look identical as a bare count of 1.
  const hasMeaningfulSupport = evidenceAssessment?.supportStrength
    ? evidenceAssessment.supportStrength !== "none"
    : Number(displaySupportCount || 0) > 0;
  const hasMeaningfulContradiction = evidenceAssessment?.contradictionStrength
    ? evidenceAssessment.contradictionStrength !== "none"
    : Number(displayContradictionCount || 0) > 0;
  const isContested = hasMeaningfulSupport && hasMeaningfulContradiction;

  return (
    <div className="vv-post-panel mb-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-[0.22em] text-veriverse-dark/60">
          Evidence
        </p>
        {groundingStatus === "insufficient_evidence" ? (
          <span className="vv-verdict-pill vv-verdict-review text-[10px] uppercase tracking-[0.16em]">
            Insufficient Evidence
          </span>
        ) : null}
      </div>

      {isContested && (
        <p className="vv-verdict-pill vv-verdict-review mb-3 inline-flex w-fit">
          <TrustIcon name="alert" size={11} />
          Contested - both supporting and contradicting evidence exist
        </p>
      )}

      <p className="mb-3 text-sm leading-6 text-veriverse-dark/80">{summary}</p>

      <div className="mb-3 flex flex-wrap gap-2">
        {sourceDomainSummary ? (
          <span className="vv-verdict-pill vv-verdict-neutral">
            {sourceDomainSummary}
          </span>
        ) : null}
        {groundingConfidence !== undefined && (
          <span
            className="vv-verdict-pill vv-verdict-neutral"
            title="Reflects how thoroughly evidence was searched for - not how likely the claim is true."
          >
            Search confidence: {Math.round(groundingConfidence)}%
          </span>
        )}
        <span className="vv-verdict-pill vv-verdict-positive">
          Supports: {Number(displaySupportCount || 0)}
        </span>
        <span className="vv-verdict-pill vv-verdict-negative">
          Contradictions: {Number(displayContradictionCount || 0)}
        </span>
      </div>

      {visibleSources.length > 0 ? (
        <div className="space-y-3">
          {visibleSources.map((source) => {
            const presentation = STANCE_PRESENTATION[source.stance];
            return (
              <div
                key={`${source.url}-${source.stance}`}
                className="rounded-2xl border border-veriverse-border bg-white/70 px-3 py-3 text-sm"
              >
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className={`vv-stance-pill vv-verdict-${presentation.tone}`}>
                    <TrustIcon name={presentation.icon} size={11} />
                    {source.stance}
                  </span>
                  <span className="text-xs text-veriverse-dark/50">{source.domain}</span>
                </div>

                <a
                  href={source.url}
                  target="_blank"
                  rel="noreferrer"
                  className="vv-link-accent block font-medium"
                >
                  {source.title || source.domain}
                </a>

                {source.sourceTypeLabel || source.publishedAtLabel ? (
                  <p className="mt-1 text-[11px] text-veriverse-dark/45">
                    {[source.sourceTypeLabel, source.publishedAtLabel].filter(Boolean).join(" · ")}
                  </p>
                ) : null}

                {source.independenceNote ? (
                  <p className="mt-1 text-[11px] italic text-veriverse-dark/45">
                    {source.independenceNote}
                  </p>
                ) : null}

                {source.stanceEvidence?.trim() ? (
                  <p className="mt-1 text-xs leading-5 text-veriverse-dark/60">
                    <span className="font-medium not-italic text-veriverse-dark/45">
                      From the research:{" "}
                    </span>
                    <span className="italic">
                      &ldquo;{truncateAtSentence(source.stanceEvidence.trim(), 180)}&rdquo;
                    </span>
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-veriverse-dark/50">
          No source links are attached yet.
        </p>
      )}

      {compact && groundingSources.length > visibleSources.length ? (
        <p className="mt-3 text-xs text-veriverse-dark/50">
          {groundingSources.length - visibleSources.length} more evidence source
          {groundingSources.length - visibleSources.length === 1 ? "" : "s"} available in post detail.
        </p>
      ) : null}
    </div>
  );
}
