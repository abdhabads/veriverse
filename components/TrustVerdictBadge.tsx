// components/TrustVerdictBadge.tsx
import { getTrustVerdict, type GroundingSourceLike } from "@/lib/trustPresentation";
import TrustIcon from "@/components/TrustIcons";

type Props = {
  status: string;
  expertDecision?: string | null;
  verificationScore?: number | null;
  contradictionCount?: number;
  groundingSources?: GroundingSourceLike[];
  contentType?: "claim" | "question" | "instruction" | "rhetorical_claim" | string;
  claimBand?: string | null;
};

export default function TrustVerdictBadge({
  status,
  expertDecision,
  verificationScore,
  contradictionCount,
  groundingSources,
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

  return (
    <span
      className={`vv-verdict-pill vv-verdict-${verdict.tone}`}
      title={verdict.detail ?? `Trust verdict: ${verdict.label}`}
    >
      <TrustIcon name={verdict.icon} />
      <span>{verdict.label}</span>
    </span>
  );
}
