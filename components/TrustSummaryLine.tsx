// components/TrustSummaryLine.tsx
// One coherent trust unit for the default (collapsed) post card - a verdict
// pill plus support/contradict counts, replacing the previously duplicated
// raw risk/verification line and separate source/support/contradict line.
// P2.4: renders TrustVerdictBadge itself for the pill (rather than a second
// JSX block independently calling getTrustVerdict()) so feed/profile-compact
// and detail are guaranteed to share the exact same verdict markup for
// identical claim data, not just the same underlying function call.
import { getTrustVerdict, type GroundingSourceLike } from "@/lib/trustPresentation";
import TrustVerdictBadge from "@/components/TrustVerdictBadge";

type Props = {
  status: string;
  expertDecision?: string | null;
  verificationScore?: number | null;
  contradictionCount?: number;
  supportCount?: number;
  groundingSources?: GroundingSourceLike[];
  groundingStatus?: "not_checked" | "checked" | "insufficient_evidence" | string;
  contentType?: "claim" | "question" | "instruction" | "rhetorical_claim" | string;
  claimBand?: string | null;
};

export default function TrustSummaryLine({
  status,
  expertDecision,
  verificationScore,
  contradictionCount,
  supportCount,
  groundingSources,
  groundingStatus,
  contentType,
  claimBand,
}: Props) {
  const verdict = getTrustVerdict({
    status,
    expertDecision,
    verificationScore,
    contradictionCount,
    groundingSources,
    contentType,
    claimBand,
  });

  // Support/contradict counts are structurally 0 (never genuinely computed)
  // for content grounding was never run against - showing "0 support · 0
  // contradict" there would misrepresent a skipped check as a real finding
  // of no evidence. Only show counts once grounding has actually run.
  const isNonClaim = contentType === "question" || contentType === "instruction";
  // The claim's verdict was not reached by counting this post's sources, so the
  // counts would seem to argue with it.
  const countsAreReal = !claimBand && !isNonClaim && groundingStatus != null && groundingStatus !== "not_checked";

  return (
    <div
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm"
      title={verdict.detail ?? `Trust verdict: ${verdict.label}`}
    >
      <TrustVerdictBadge
        status={status}
        expertDecision={expertDecision}
        verificationScore={verificationScore}
        contradictionCount={contradictionCount}
        groundingSources={groundingSources}
        contentType={contentType}
        claimBand={claimBand}
      />
      {countsAreReal && (
        <span className="text-xs text-slate-500">
          · {Number(supportCount || 0)} support · {Number(contradictionCount || 0)} contradict
        </span>
      )}
    </div>
  );
}
