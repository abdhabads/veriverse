import Claim from "@/models/Claim";
import { withoutReplacedEvidence } from "@/lib/evidencePersistence";
import EvidenceObject from "@/models/EvidenceObject";
import TrustAssessment from "@/models/TrustAssessment";
import {
  assessClaimEvidenceStrength,
  assessEvidenceItemStrength,
  EvidenceStrengthInput,
  ClaimEvidenceStrengthResult,
} from "@/lib/evidenceStrength";
import {
  assessClaimContradictionStrength,
  classifyContradictionTier,
  ClaimContradictionStrengthResult,
} from "@/lib/contradictionStrength";
import { assessVerificationConfidence, VerificationConfidenceResult } from "@/lib/verificationConfidence";
import { computeIndependenceGroups, countDistinctGroups, normalizeDomainForGrouping } from "@/lib/sourceIndependence";
import { TemporalScope } from "@/lib/claimNormalization";
import { CLAIM_JUDGE_VERSION, type Judgement } from "@/lib/claimJudge";
import { classifySourceType } from "@/lib/sourceAuthority";

// Bump this whenever the scoring logic in evidenceStrength.ts /
// contradictionStrength.ts / verificationConfidence.ts changes meaningfully -
// see models/TrustAssessment.ts's header on why (Phase 8 reproducibility).
export const TRUST_ASSESSMENT_MODEL_VERSION = "trust-assessment-v3";

export type AssessmentBand =
  | "well_supported"
  | "weakly_supported"
  | "contested"
  | "contradicted"
  | "insufficient_evidence";

// A DESCRIPTIVE label for the shape of the evidence, not a truth verdict -
// "well_supported" describes what was found, it does not assert the claim
// is true. Deliberately not wired to Post.status or any decision this
// sprint - see the additive/compatibility framing in the Sprint 3 report.
function determineAssessmentBand(
  evidenceStrength: ClaimEvidenceStrengthResult,
  contradictionStrength: ClaimContradictionStrengthResult
): { band: AssessmentBand; reason: string } {
  const hasMeaningfulSupport = evidenceStrength.band !== "negligible";
  const hasSubstantialSupport = evidenceStrength.band === "strong" || evidenceStrength.band === "moderate";
  const hasSubstantialContradiction =
    contradictionStrength.band === "strong" || contradictionStrength.band === "moderate";
  const hasAnyContradiction = contradictionStrength.band !== "none";

  if (!hasMeaningfulSupport && !hasAnyContradiction) {
    return { band: "insufficient_evidence", reason: "No meaningful supporting or contradicting evidence found." };
  }

  if (hasSubstantialContradiction) {
    if (hasSubstantialSupport) {
      return { band: "contested", reason: "Both substantial supporting and substantial contradicting evidence exist." };
    }
    return { band: "contradicted", reason: "Substantial contradiction with no substantial supporting evidence." };
  }

  // With no credible source on either side, support has to outnumber the
  // sources against it. Otherwise the evidence does not point either way.
  if (
    hasMeaningfulSupport &&
    !hasSubstantialSupport &&
    contradictionStrength.weakCount >= evidenceStrength.independentSupportingCount
  ) {
    return {
      band: "insufficient_evidence",
      reason: "Only weak evidence was found, and at least as many sources contradict the claim as support it.",
    };
  }

  if (hasMeaningfulSupport) {
    return evidenceStrength.band === "strong"
      ? { band: "well_supported", reason: "Strong, independently corroborated supporting evidence with no substantial contradiction." }
      : { band: "weakly_supported", reason: "Some supporting evidence exists but is not yet strong or independently corroborated." };
  }

  return { band: "insufficient_evidence", reason: "Only weak/indirect contradiction signals; no meaningful support." };
}

export type EvidenceRow = EvidenceStrengthInput & { id: string };

export async function loadEvidenceForClaim(claimId: string): Promise<EvidenceRow[]> {
  const docs = withoutReplacedEvidence(
    await EvidenceObject.find({ claimId }).select(
      "stance authorityScore relevanceScore stanceConfidence domain evidenceHash sourceType publishedAt evidenceText sourceUrl retrievedAt provider labelVersion"
    )
  );
  // Stored group labels are only comparable within one search ("group-0" in
  // two searches are unrelated), so groups are worked out again across all of
  // the claim's evidence.
  const groups = computeIndependenceGroups(
    docs.map((doc) => ({
      domain: doc.domain || String(doc._id),
      evidenceHash: doc.evidenceHash || null,
    }))
  );
  return docs.map((doc: any, index: number) => ({
    id: String(doc._id),
    stance: doc.stance,
    authorityScore: doc.authorityScore,
    relevanceScore: doc.relevanceScore,
    stanceConfidence: doc.stanceConfidence,
    independenceGroup: groups[index],
    sourceType: doc.sourceType,
    publishedAt: doc.publishedAt,
    evidenceText: doc.evidenceText,
  }));
}

export type TrustAssessmentComputation = {
  evidenceStrength: ClaimEvidenceStrengthResult;
  contradictionStrength: ClaimContradictionStrengthResult;
  verificationConfidence: VerificationConfidenceResult;
  assessmentBand: AssessmentBand;
  assessmentReasons: string[];
  supportingEvidenceIds: string[];
  contradictingEvidenceIds: string[];
  unresolvedEvidenceIds: string[];
};

// Fully pure: given evidence rows and claim context already in hand, no DB
// access at all. Split out so a diagnostic/replay script (e.g. Sprint 5.6's
// deterministic re-scoring of Sprint 5's stored evidence under a corrected
// lib/sourceAuthority.ts) can reuse the EXACT production scoring logic
// against substituted inputs, instead of re-implementing it and risking
// drift. computeTrustAssessment below is a thin DB-loading wrapper around
// this.
export function computeTrustAssessmentFromEvidence(
  items: EvidenceRow[],
  claimContext: { temporalScope: TemporalScope; jurisdiction: string | null }
): TrustAssessmentComputation {
  const evidenceStrength = assessClaimEvidenceStrength(items, claimContext);
  const contradictionStrength = assessClaimContradictionStrength(items, claimContext);
  const totalIndependentGroups = countDistinctGroups(items.map((item) => item.independenceGroup));

  const verificationConfidence = assessVerificationConfidence({
    evidenceStrength,
    contradictionStrength,
    totalIndependentGroups,
    groundingStatus: items.length > 0 ? "checked" : "insufficient_evidence",
  });

  const supportingEvidenceIds: string[] = [];
  const contradictingEvidenceIds: string[] = [];
  const unresolvedEvidenceIds: string[] = [];

  for (const item of items) {
    if (item.stance === "supports") {
      supportingEvidenceIds.push(item.id);
      continue;
    }
    if (item.stance === "contradicts") {
      const strength = assessEvidenceItemStrength(item, 1, claimContext);
      const tier = classifyContradictionTier(item, strength);
      if (tier === "no_contradiction") {
        unresolvedEvidenceIds.push(item.id);
      } else {
        contradictingEvidenceIds.push(item.id);
      }
      continue;
    }
    unresolvedEvidenceIds.push(item.id);
  }

  const { band: assessmentBand, reason: bandReason } = determineAssessmentBand(
    evidenceStrength,
    contradictionStrength
  );

  const assessmentReasons = [
    bandReason,
    ...evidenceStrength.reasons,
    ...contradictionStrength.reasons,
    ...verificationConfidence.reasons,
  ];

  return {
    evidenceStrength,
    contradictionStrength,
    verificationConfidence,
    assessmentBand,
    assessmentReasons,
    supportingEvidenceIds,
    contradictingEvidenceIds,
    unresolvedEvidenceIds,
  };
}

// DB-loading wrapper around computeTrustAssessmentFromEvidence - the only
// place in this file that touches the database (one read for the claim,
// one for its evidence, no writes).
export async function computeTrustAssessment(claimId: string): Promise<TrustAssessmentComputation> {
  const claim = await Claim.findById(claimId);
  const claimContext = {
    temporalScope: claim?.temporalScope ?? { type: "unspecified" as const, value: null },
    jurisdiction: claim?.jurisdiction ?? null,
  };
  const items = await loadEvidenceForClaim(claimId);
  return computeTrustAssessmentFromEvidence(items, claimContext);
}

// How sure to sound about a judged verdict: how many separate publishers it
// quotes, and whether one of them is recognised.
export function judgedConfidence({ band, quotes }: Judgement): {
  level: VerificationConfidenceResult["level"];
  score: number;
  reasons: string[];
} {
  const publishers = new Set(quotes.map(({ domain }) => normalizeDomainForGrouping(domain))).size;
  const recognised = quotes.some(
    ({ domain }) => !["unknown", "user_generated"].includes(classifySourceType(domain))
  );
  const reasons = [`The judge quoted ${publishers} publisher(s).`];
  if (band === "insufficient_evidence" || publishers === 0) return { level: "low", score: 0.3, reasons };
  // Never "high": how often the judge is right at a given confidence has not
  // been measured.
  return publishers >= 2 && recognised
    ? { level: "moderate", score: 0.6, reasons }
    : { level: "low", score: 0.4, reasons };
}

// Whether a repeat check should replace a claim's stored assessment.
export async function shouldReassess(params: {
  claimId: string;
  hasNewEvidence: boolean;
  judgement: Judgement | null;
  judgeEnabled: boolean;
}): Promise<boolean> {
  const { claimId, hasNewEvidence, judgement, judgeEnabled } = params;
  if (!judgeEnabled) return hasNewEvidence;

  const claim = await Claim.findById(claimId).select("currentAssessmentVersion");
  const stored = claim
    ? await TrustAssessment.findOne({
        claim: claim._id,
        claimAssessmentVersion: claim.currentAssessmentVersion,
      }).select("assessmentBand judgement modelVersion")
    : null;
  if (!stored?.judgement) return hasNewEvidence || (Boolean(stored) && judgement !== null);

  // The judge failed or could not settle it this time. That says nothing new
  // about the claim, so an earlier judged answer stands.
  if (!judgement) return false;
  // Earlier judges could call a claim false because nothing supported it. Their
  // verdicts do not stand when the current one cannot bear them out.
  if (stored.modelVersion !== CLAIM_JUDGE_VERSION) return true;
  if (judgement.band === "insufficient_evidence") {
    return hasNewEvidence && stored.assessmentBand === "insufficient_evidence";
  }
  return hasNewEvidence || stored.assessmentBand === "insufficient_evidence";
}

// Idempotent: (claim, claimAssessmentVersion) is uniquely indexed, so a
// retried call for a version that already has an assessment returns the
// existing row rather than erroring or duplicating it.
export async function buildAndPersistTrustAssessment(
  claimId: string,
  judgement: Judgement | null = null
): Promise<any> {
  const claim = await Claim.findById(claimId);
  if (!claim) return null;

  const computation = await computeTrustAssessment(claimId);
  const confidence = judgement ? judgedConfidence(judgement) : computation.verificationConfidence;

  try {
    return await TrustAssessment.create({
      claim: claim._id,
      claimAssessmentVersion: claim.currentAssessmentVersion,
      evidenceStrength: {
        band: computation.evidenceStrength.band,
        score: computation.evidenceStrength.score,
        confidence: computation.evidenceStrength.confidence,
        independentSupportingCount: computation.evidenceStrength.independentSupportingCount,
        reasons: computation.evidenceStrength.reasons,
      },
      contradictionStrength: {
        band: computation.contradictionStrength.band,
        directCount: computation.contradictionStrength.directCount,
        weakCount: computation.contradictionStrength.weakCount,
        confidence: computation.contradictionStrength.confidence,
        reasons: computation.contradictionStrength.reasons,
      },
      verificationConfidence: {
        level: confidence.level,
        score: confidence.score,
        reasons: confidence.reasons,
      },
      supportingEvidenceIds: computation.supportingEvidenceIds,
      contradictingEvidenceIds: computation.contradictingEvidenceIds,
      unresolvedEvidenceIds: computation.unresolvedEvidenceIds,
      assessmentBand: judgement?.band ?? computation.assessmentBand,
      assessmentReasons: computation.assessmentReasons,
      judgement: judgement && {
        explanation: judgement.explanation,
        quotes: judgement.quotes,
        questions: judgement.questions,
        overruled: judgement.overruled,
        translation: judgement.translation ?? null,
      },
      modelVersion: judgement ? CLAIM_JUDGE_VERSION : TRUST_ASSESSMENT_MODEL_VERSION,
    });
  } catch (err: unknown) {
    if ((err as { code?: number })?.code === 11000) {
      return await TrustAssessment.findOne({
        claim: claim._id,
        claimAssessmentVersion: claim.currentAssessmentVersion,
      });
    }
    throw err;
  }
}
