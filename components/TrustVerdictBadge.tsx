// components/TrustVerdictBadge.tsx
import type { ContentType } from "@/lib/contentTypes";
import { getTrustVerdict, type GroundingSourceLike } from "@/lib/trustPresentation";
import TrustIcon from "@/components/TrustIcons";

type Props = {
  status: string;
  expertDecision?: string | null;
  verificationScore?: number | null;
  contradictionCount?: number;
  groundingSources?: GroundingSourceLike[];
  contentType?: ContentType | string;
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

  const pill = (
    <span
      className={`vv-verdict-pill vv-verdict-${verdict.tone}`}
      title={verdict.detail ?? `Trust verdict: ${verdict.label}`}
    >
      <TrustIcon name={verdict.icon} />
      <span>{verdict.label}</span>
    </span>
  );
  if (!verdict.note) return pill;

  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
      {pill}
      <span className="text-xs text-slate-500">· {verdict.note}</span>
    </span>
  );
}
