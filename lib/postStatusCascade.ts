import { evaluateContradictionForcing } from "@/lib/contradictionForcing";
import type { ClaimVerdict } from "@/lib/claimJudge";
import { TrustStatus } from "@/lib/trustTransitions";

export type PostStatusCascadeInput = {
  aiLabel: "safe" | "suspicious" | "needs_review" | "high_risk";
  contradictionCount: number;
  groundingConfidence: number; // 0-100
  groundingStatus: "checked" | "insufficient_evidence" | "not_checked";
  verificationScore: number; // 0-1
  needsExpertReview: boolean;
  // The claim judge's verdict. When there is one, it replaces every rule below
  // that counts sources. Null when the judge did not decide.
  claimVerdict?: ClaimVerdict | null;
};

export type PostStatusCascadeResult = {
  status: TrustStatus;
  contradictionForcingApplied: boolean;
  contradictionForcingReason?: string;
  evidenceDeescalationApplied: boolean;
};

const route = (status: TrustStatus): PostStatusCascadeResult => ({
  status,
  contradictionForcingApplied: false,
  evidenceDeescalationApplied: false,
});

function routeJudgedPost(input: PostStatusCascadeInput, verdict: ClaimVerdict): PostStatusCascadeResult {
  const { aiLabel, needsExpertReview } = input;

  if (verdict.band === "contradicted" && verdict.confidence !== "low") {
    return {
      status: "flagged",
      contradictionForcingApplied: true,
      contradictionForcingReason: "Contradiction forcing: the claim judge found the claim contradicted",
      evidenceDeescalationApplied: false,
    };
  }
  // Contradicted on thin evidence, or good evidence on both sides: a person
  // should decide.
  if (verdict.band === "contradicted" || verdict.band === "contested") return route("under_expert_review");

  if (needsExpertReview) return route("under_expert_review");
  if (aiLabel === "high_risk") return route("flagged");

  if (aiLabel === "suspicious") {
    // Evidence for the claim outweighs a wording that merely looked suspicious.
    const supported = verdict.band === "well_supported" || verdict.band === "weakly_supported";
    return supported
      ? { ...route("unverified"), evidenceDeescalationApplied: true }
      : route("flagged");
  }
  return route("unverified");
}

/**
 * Decides a post's status, for new and edited posts alike. Kept here so it can
 * be unit tested independently of the routes' DB/network side effects.
 */
export function determinePostStatus(
  input: PostStatusCascadeInput
): PostStatusCascadeResult {
  const {
    aiLabel,
    contradictionCount,
    groundingConfidence,
    groundingStatus,
    verificationScore,
    needsExpertReview,
  } = input;

  if (input.claimVerdict) return routeJudgedPost(input, input.claimVerdict);

  const forcingResult = evaluateContradictionForcing({
    contradictionCount,
    groundingConfidence: groundingConfidence / 100,
    currentStatus: "unverified",
  });

  // Strong, confidently-retrieved supporting evidence with zero contradictions
  // outweighs a merely "suspicious" AI label. This only softens the label-driven
  // flagged branch below - it never runs ahead of expert-review routing, so
  // sensitive-topic posts still reach a human reviewer regardless.
  const evidenceDeescalates =
    contradictionCount === 0 &&
    verificationScore >= 0.7 &&
    groundingConfidence >= 60 &&
    groundingStatus === "checked";

  if (forcingResult.forced) {
    return {
      status: forcingResult.targetStatus,
      contradictionForcingApplied: true,
      contradictionForcingReason: forcingResult.reason,
      evidenceDeescalationApplied: false,
    };
  }

  if (contradictionCount >= 2 && groundingConfidence >= 60) {
    return {
      status: "under_expert_review",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: false,
    };
  }

  if (aiLabel === "high_risk" && needsExpertReview) {
    // High-risk sensitive topics (medical, health claims) go to expert review
    return {
      status: "under_expert_review",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: false,
    };
  }

  if (aiLabel === "high_risk") {
    return {
      status: "flagged",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: false,
    };
  }

  if (needsExpertReview) {
    return {
      status: "under_expert_review",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: false,
    };
  }

  if (aiLabel === "suspicious" && evidenceDeescalates) {
    return {
      status: "unverified",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: true,
    };
  }

  // Too little evidence is not by itself a reason to flag someone's post.
  if (aiLabel === "suspicious") {
    return {
      status: "flagged",
      contradictionForcingApplied: false,
      evidenceDeescalationApplied: false,
    };
  }

  return {
    status: "unverified",
    contradictionForcingApplied: false,
    evidenceDeescalationApplied: false,
  };
}
