// Type definition for the result of the truth pipeline
export type FullTruthPipelineResult = {
  aiLabel: AiScreeningResult["aiLabel"];
  aiRiskScore: number;
  moderationReasons: string[];
  provider: "openai" | "fallback";
  raw: any;
  groundingStatus: "checked" | "insufficient_evidence" | "not_checked";
  groundingSummary: string;
  groundingSources: Array<{
    title: string;
    url: string;
    domain: string;
    stance: "supports" | "contradicts" | "context" | "unknown";
    stanceEvidence: string | null;
    // Ref into the EvidenceObject collection (Sprint 1) - additive, optional,
    // absent for anything created before this sprint or when evidence
    // persistence itself failed (see evaluateContentTruthPipeline).
    evidenceObjectId?: string;
  }>;
  groundingMetrics: GroundingMetrics;
  groundingConfidence: number;
  contradictionCount: number;
  supportCount: number;
  verificationScore: number;
  contentType: AiScreeningResult["contentType"];
  extractedClaim: string | null;
  // Non-authoritative in Sprint 1: computed and exposed for observability/
  // benchmarking, but does NOT drive aiLabel, verificationScore, status
  // routing, or contradiction forcing. See lib/evidenceScoring.ts.
  evidenceAssessment?: EvidenceAssessment;
  // Sprint 2: ref into models/Claim.ts - the underlying proposition this
  // content asserts, distinct from this specific post. Absent for content
  // with nothing to verify (question/instruction) or when claim resolution
  // itself failed (fail-open, like evidence persistence - see below).
  claimId?: string;
  claimMatchTier?: "exact" | "high_confidence" | "new";
  // Sprint 3: ref into models/TrustAssessment.ts for the claim's CURRENT
  // assessment version at the time this pipeline ran. Additive/non-
  // authoritative - see lib/trustAssessment.ts and the Sprint 3 report for
  // exactly what does and doesn't consume this yet (nothing does).
  trustAssessmentId?: string;
  // The claim judge's current verdict on the claim. Null when the judge did not
  // decide it, and source counts are used instead.
  claimVerdict?: ClaimVerdict | null;
};

export const TRUTH_PIPELINE_CACHE_VERSION = "26";
import { screenContentWithAI, AiScreeningResult } from "@/lib/aiModeration";
import { runGroundedFactCheck } from "@/lib/groundedFactCheck";
import { checkSourcePages, defaultPageCheck } from "@/lib/sourcePageCheck";
import { claimForChecking, translateClaim } from "@/lib/claimLanguage";
import { checkPagesAndJudge, isClaimJudgeEnabled, NO_READABLE_PAGES, type ClaimVerdict } from "@/lib/claimJudge";
import { runTavilyGrounding } from "@/lib/tavilyGrounding";
import { runInternalGrounding } from "@/lib/internalGrounding";
import GroundingCache from "@/models/GroundingCache";
import { hashContent } from "@/lib/hash";
import { connectDB } from "@/lib/mongodb";
import { applyGroundingRiskFloor, applyVerdictRiskFloor, mapRiskToLabel } from "@/lib/truthScoring";
import { withRetry, withTimeout } from "@/lib/withRetry";
import { resolveGroundingPlan } from "@/lib/contentTypeRouting";
import { detectHeuristicMismatch } from "@/lib/nonClaimHeuristic";
import { logEvent } from "@/lib/logger";
import {
  calculateVerificationScore,
  summarizeGroundingSources,
  GroundingMetrics,
} from "@/lib/groundingMetrics";
import { persistEvidenceObjects, EvidenceCandidate } from "@/lib/evidencePersistence";
import { assessEvidenceStrength, EvidenceAssessment, EvidenceItemLike } from "@/lib/evidenceScoring";
import { buildAndPersistTrustAssessment, judgedConfidence, shouldReassess } from "@/lib/trustAssessment";
import { isShadowModeEnabled, runShadowAssessment } from "@/lib/shadowMode";
import { ensureClaimComponents, assignEvidenceToComponent } from "@/lib/claimComponents";
import TrustAssessment from "@/models/TrustAssessment";
import { classifyClaimChange, recordClaimChangeAndNotify } from "@/lib/claimChangeNotification";
import type { TrustAssessmentBand } from "@/lib/claimPresentation";
import {
  findOrCreateClaim,
  getExistingEvidenceForClaim,
  advanceClaimAssessmentVersion,
  touchClaimLastEvaluatedAt,
  EvidenceForClaim,
} from "@/lib/claimIdentity";



function emptyWebGrounding() {
  return {
    groundingStatus: "not_checked" as const,
    groundingSummary: "",
    groundingSources: [] as FullTruthPipelineResult["groundingSources"],
    evidenceCandidates: [] as EvidenceCandidate[],
    evidenceRiskAdjustment: 0,
    raw: undefined as unknown,
  };
}

function normalizeGroundingStatus(input: {
  groundingStatus: "checked" | "insufficient_evidence" | "not_checked";
  groundingSummary: string;
  groundingSources: FullTruthPipelineResult["groundingSources"];
  provider: AiScreeningResult["provider"];
}): FullTruthPipelineResult["groundingStatus"] {
  if (
    input.provider === "fallback" &&
    input.groundingStatus === "insufficient_evidence" &&
    !input.groundingSummary.trim() &&
    input.groundingSources.length === 0
  ) {
    return "not_checked";
  }

  return input.groundingStatus;
}

function normalizeCachedResult(
  result: FullTruthPipelineResult
): FullTruthPipelineResult {
  const normalizedGroundingStatus = normalizeGroundingStatus({
    groundingStatus: result.groundingStatus,
    groundingSummary: result.groundingSummary,
    groundingSources: result.groundingSources,
    provider: result.provider,
  });
  const normalizedRiskScore = result.claimVerdict
    ? applyVerdictRiskFloor(result.aiRiskScore, result.claimVerdict)
    : applyGroundingRiskFloor({
        baseScore: result.aiRiskScore,
        contradictionCount: result.contradictionCount,
        groundingConfidence: result.groundingConfidence,
        groundingStatus: normalizedGroundingStatus,
      });
  const moderationReasons = !result.claimVerdict && Number(result.contradictionCount || 0) > 0
    ? [...new Set([...(result.moderationReasons || []), "Grounding found contradictory evidence"])]
    : result.moderationReasons;

  return {
    ...result,
    aiLabel: mapRiskToLabel(normalizedRiskScore),
    aiRiskScore: normalizedRiskScore,
    moderationReasons,
    groundingStatus: normalizedGroundingStatus,
    verificationScore: result.verificationScore > 1
      ? result.verificationScore / 100
      : result.verificationScore,
    contentType: result.contentType ?? "claim",
    extractedClaim: result.extractedClaim ?? null,
  };
}

function emptyInternalGrounding() {
  return {
    internalSummary: "",
    internalEvidenceAdjustment: 0,
    internalSources: [] as Array<{ file_name: string; score?: number }>,
  };
}

export async function evaluateContentTruthPipeline(
  content: string
): Promise<FullTruthPipelineResult> {
  await connectDB();
  const failOpen = process.env.AI_FAIL_OPEN === "true";

  const contentHash = hashContent(`${TRUTH_PIPELINE_CACHE_VERSION}:${content}`);

  const cached = await GroundingCache.findOne({
    contentHash,
    expiresAt: { $gt: new Date() },
  });

  if (cached?.result) {
    return normalizeCachedResult(cached.result as FullTruthPipelineResult);
  }

  const baseScreening = await withRetry(
    () => withTimeout(
      screenContentWithAI(content),
      8_000,
      "AI screening"
    ),
    {
      maxAttempts: 2,
      baseDelayMs: 300,
      label: "AI screening",
    }
  ).catch(async (error) => {
    if (failOpen) {
      console.warn("AI screening failed after retries, falling back to local classifier:", error?.message ?? error);
      // Force local fallback by temporarily disabling AI for this call
      const prev = process.env.AI_ENABLED;
      process.env.AI_ENABLED = "false";
      try {
        return await screenContentWithAI(content);
      } finally {
        process.env.AI_ENABLED = prev;
      }
    }
    throw error;
  });

  // When AI is disabled, skip all grounding (all paths call OpenAI which would throw)
  const aiDisabled = process.env.AI_ENABLED === "false";

  const contentType = baseScreening.contentType ?? "claim";
  const extractedClaim = baseScreening.extractedClaim ?? null;
  const groundingPlan = resolveGroundingPlan({ content, contentType, extractedClaim });
  const groundingQuery = groundingPlan.groundingQuery;
  const skipGrounding = groundingPlan.skipGrounding;

  // Advisory only - never gates behaviour. Logged so prompt drift in the
  // classifier's contentType calls can be monitored over time.
  const { mismatch, heuristic } = detectHeuristicMismatch(content, skipGrounding);
  if (mismatch) {
    logEvent("CONTENT_TYPE_HEURISTIC_MISMATCH", {
      contentType,
      skipGrounding,
      heuristicLooksLikeNonClaim: heuristic.looksLikeNonClaim,
      heuristicReason: heuristic.reason,
      contentPreview: content.slice(0, 120),
    });
  }

  // Sprint 2: a Claim exists for exactly the content this pipeline actually
  // verifies - !skipGrounding is already the tested, authoritative "does
  // this assert something verifiable" decision (lib/contentTypeRouting.ts),
  // so claim eligibility reuses it directly rather than a second, possibly-
  // diverging check. groundingQuery (not raw `content`) is the claim text:
  // it's what grounding is actually run against, so it's what claim identity
  // should be computed from - for a rhetorical_claim with a successfully
  // extracted assertion, that's the assertion, not the rhetorical wrapper.
  // Fails open like evidence persistence: a claim-resolution error must
  // never block screening/posting.
  let claimId: string | undefined;
  let claimMatchTier: FullTruthPipelineResult["claimMatchTier"];
  let priorClaimEvidence: EvidenceForClaim[] = [];
  let claimWasNewlyCreated = false;
  let trustAssessmentId: string | undefined;
  let claimComponentRefs: Array<{ id: string; propositionText: string }> = [];

  if (!skipGrounding && !aiDisabled) {
    try {
      const claimResult = await findOrCreateClaim(groundingQuery);
      claimId = String(claimResult.claim._id);
      claimMatchTier = claimResult.matchTier;
      claimWasNewlyCreated = claimResult.created;
      if (!claimResult.created) {
        priorClaimEvidence = await getExistingEvidenceForClaim(claimId);
      }

      // Sprint 4: proposition decomposition is additive and independent of
      // evidence/assessment versioning (see the Sprint 4 report's Phase 13
      // section) - a failure here must not block claim/evidence resolution
      // above, so it's deliberately its own try scope.
      try {
        const components = await ensureClaimComponents(claimId);
        claimComponentRefs = components.map((component: any) => ({
          id: String(component._id),
          propositionText: component.propositionText,
        }));
      } catch (componentError) {
        logEvent("CLAIM_COMPONENT_EXTRACTION_FAILED", {
          error: componentError instanceof Error ? componentError.message : String(componentError),
          claimId,
        });
      }
    } catch (error) {
      logEvent("CLAIM_RESOLUTION_FAILED", {
        error: error instanceof Error ? error.message : String(error),
        contentPreview: content.slice(0, 120),
      });
    }
  }

  // The claim's identity above stays in the words people used. Only the search
  // and the checks below also get the English reading.
  const translation = aiDisabled || skipGrounding ? null : await translateClaim(groundingQuery);
  const checkedText = claimForChecking(groundingQuery, translation);

  const [searchGrounding, internalGrounding] = await Promise.all([
    aiDisabled || skipGrounding
      ? Promise.resolve(emptyWebGrounding())
      : withRetry(
          () => withTimeout(runGroundedFactCheck(checkedText), 25_000, "Web grounding"),
          { maxAttempts: 2, baseDelayMs: 1_000, label: "Web grounding" }
        ).catch(async (error) => {
          if (failOpen) {
            // Try Tavily as free fallback before giving up
            const tavilyKey = process.env.TAVILY_API_KEY;
            if (tavilyKey) {
              try {
                console.warn("OpenAI grounding failed, trying Tavily fallback:", error?.message ?? error);
                // It only knows English words.
                return await runTavilyGrounding(translation?.english ?? groundingQuery);
              } catch (tavilyError) {
                console.warn("Tavily fallback also failed, using neutral grounding:", tavilyError);
              }
            } else {
              console.warn("Grounded fact check failed after retries, using neutral grounding:", error);
            }
            return emptyWebGrounding();
          }
          throw error;
        }),
    aiDisabled || skipGrounding
      ? Promise.resolve(emptyInternalGrounding())
      : withRetry(
          () => withTimeout(runInternalGrounding(groundingQuery), 10_000, "Internal grounding"),
          { maxAttempts: 2, baseDelayMs: 500, label: "Internal grounding" }
        ).catch((error) => {
          if (failOpen) {
            console.warn("Internal grounding failed after retries, using neutral evidence:", error);
            return emptyInternalGrounding();
          }

          throw error;
        }),
  ]);

  const checkedGrounding =
    searchGrounding.groundingStatus === "not_checked"
      ? { grounding: searchGrounding, judgement: null }
      : isClaimJudgeEnabled()
        ? await checkPagesAndJudge(checkedText, searchGrounding)
        : {
            grounding: await checkSourcePages(checkedText, searchGrounding, {
              ...defaultPageCheck,
              // Part of the judge's method, so it is switched off with it.
              confirmQuotes: undefined,
            }),
            judgement: null,
          };
  const webGrounding = checkedGrounding.grounding;
  // One bad moment for the websites must not wipe out what is already known
  // about a claim.
  const judgement =
    checkedGrounding.judgement === NO_READABLE_PAGES && !claimWasNewlyCreated
      ? null
      : checkedGrounding.judgement && { ...checkedGrounding.judgement, translation };

  const groundingMetrics = summarizeGroundingSources(webGrounding.groundingSources);
  const normalizedGroundingStatus = normalizeGroundingStatus({
    groundingStatus: webGrounding.groundingStatus,
    groundingSummary: webGrounding.groundingSummary || internalGrounding.internalSummary,
    groundingSources: webGrounding.groundingSources,
    provider: baseScreening.provider,
  });
  const verificationScore = calculateVerificationScore(
    groundingMetrics,
    normalizedGroundingStatus
  ) / 100;

  // Evidence persistence is additive infrastructure, not on the critical
  // path: a failure here (e.g. a transient DB error) must never block
  // screening/posting, matching this file's existing fail-open philosophy
  // for grounding itself. Falls back to no evidenceObjectId refs and no
  // evidenceAssessment rather than throwing.
  let groundingSourcesWithEvidenceIds = webGrounding.groundingSources;
  let evidenceAssessment: EvidenceAssessment | undefined;
  let claimVerdict: ClaimVerdict | null = judgement && {
    band: judgement.band,
    confidence: judgedConfidence(judgement).level,
  };

  try {
    // Sprint 4: attach each candidate's target component, if determined,
    // before persisting - see lib/claimComponents.ts's
    // assignEvidenceToComponent for how conservative this is.
    const candidatesWithComponents =
      claimComponentRefs.length > 0
        ? webGrounding.evidenceCandidates.map((candidate) => ({
            ...candidate,
            claimComponentId: assignEvidenceToComponent(candidate.evidenceText, claimComponentRefs),
          }))
        : webGrounding.evidenceCandidates;

    const persisted = await persistEvidenceObjects({
      contentHash,
      claimId,
      candidates: candidatesWithComponents,
    });

    if (persisted.length > 0) {
      groundingSourcesWithEvidenceIds = webGrounding.groundingSources.map((source, index) => {
        const match = persisted[index];
        return match && match.sourceUrl === source.url
          ? { ...source, evidenceObjectId: match.evidenceObjectId }
          : source;
      });
    }

    // Phase 5/6: assess against the claim's FULL current evidence (what
    // already existed + what's genuinely new this run), not just this run's
    // batch - a claim living across multiple posts accumulates evidence over
    // time. Items persistEvidenceObjects reused via dedup are already
    // represented in priorClaimEvidence, so only "created: true" items are
    // added on top of it, to avoid double-counting the same EvidenceObject.
    const newlyCreatedThisRun: EvidenceItemLike[] = persisted
      .filter((item) => item.created)
      .map((item) => ({
        stance: item.stance,
        authorityScore: item.authorityScore,
        relevanceScore: item.relevanceScore,
        stanceConfidence: item.stanceConfidence,
        independenceGroup: item.independenceGroup,
        sourceType: item.sourceType,
      }));
    // Read again, because this run can replace earlier readings.
    const allEvidenceForClaim: EvidenceItemLike[] = claimId
      ? await getExistingEvidenceForClaim(claimId)
      : newlyCreatedThisRun;

    if (allEvidenceForClaim.length > 0) {
      evidenceAssessment = assessEvidenceStrength(allEvidenceForClaim);
    }

    if (claimId) {
      const isReassessment =
        !claimWasNewlyCreated &&
        (await shouldReassess({
          claimId,
          hasNewEvidence: newlyCreatedThisRun.length > 0,
          judgement,
          judgeEnabled: isClaimJudgeEnabled(),
        }));
      if (isReassessment) {
        await advanceClaimAssessmentVersion({ claimId, priorEvidence: priorClaimEvidence });
      } else {
        await touchClaimLastEvaluatedAt(claimId);
      }

      // Sprint 3: build (or, if nothing changed this round, idempotently
      // reuse) the structured trust assessment for the claim's current
      // version. Additive - see FullTruthPipelineResult.trustAssessmentId's
      // comment. Failure here must not affect the branches above, which is
      // why it's the last thing in this try block.
      const trustAssessment = await buildAndPersistTrustAssessment(claimId, judgement);
      if (trustAssessment) {
        trustAssessmentId = String(trustAssessment._id);
        // What the claim page shows, which can be an earlier judged verdict.
        claimVerdict = trustAssessment.judgement
          ? {
              band: trustAssessment.assessmentBand,
              confidence: trustAssessment.verificationConfidence.level,
            }
          : null;

        // Shadow Mode Implementation: non-authoritative observer, called
        // from exactly this one place, immediately after and structurally
        // separate from the persistence step above, per
        // docs/SHADOW_MODE_CONTRACT.md §4's enforcement mechanism. Its
        // return value (void) is never attached to FullTruthPipelineResult
        // or any other value threaded back to a caller. isShadowModeEnabled()
        // gates the call itself (not merely the function's internals) so a
        // spy on runShadowAssessment proves zero invocations when disabled -
        // contract §7's verification procedure, test 1.
        if (isShadowModeEnabled()) {
          await runShadowAssessment(claimId, trustAssessment.assessmentBand).catch((error) => {
            // Defense-in-depth only - runShadowAssessment already catches
            // everything internally and must never reject. If it somehow
            // did, it still must not affect this response.
            logEvent("SHADOW_ASSESSMENT_UNEXPECTED_FAILURE", {
              claimId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }

        // P3.4: observe the already-produced authoritative assessment to
        // determine whether a user-meaningful Claim change occurred, and if
        // so, record it + notify ClaimFollow subscribers. Best-effort, same
        // structural placement/isolation as Shadow Mode above - this must
        // never affect the pipeline's own result. It computes no trust and
        // never touches evidence scoring/version-advance semantics, both of
        // which have already happened by this point.
        try {
          let previousBand: TrustAssessmentBand | null = null;
          let previousCounts: { supportingCount: number; contradictingCount: number } | null = null;

          if (isReassessment) {
            // Exact version comparison only - never latest-by-date, never a
            // guessed prior assessment. A missing row here (previousAssessment
            // stays null) fails safe: classifyClaimChange treats an unknown
            // previous band as "nothing to compare," not a guess.
            const previousAssessment = await TrustAssessment.findOne({
              claim: claimId,
              claimAssessmentVersion: trustAssessment.claimAssessmentVersion - 1,
            }).select("assessmentBand supportingEvidenceIds contradictingEvidenceIds");

            if (previousAssessment) {
              previousBand = previousAssessment.assessmentBand as TrustAssessmentBand;
              previousCounts = {
                supportingCount: (previousAssessment.supportingEvidenceIds || []).length,
                contradictingCount: (previousAssessment.contradictingEvidenceIds || []).length,
              };
            }
          }

          const changeType = classifyClaimChange({
            isInitialAssessment: claimWasNewlyCreated,
            previousBand,
            currentBand: trustAssessment.assessmentBand as TrustAssessmentBand,
            previousCounts,
            currentCounts: {
              supportingCount: (trustAssessment.supportingEvidenceIds || []).length,
              contradictingCount: (trustAssessment.contradictingEvidenceIds || []).length,
            },
          });

          if (changeType) {
            await recordClaimChangeAndNotify({
              claimId,
              fromAssessmentVersion: claimWasNewlyCreated ? null : trustAssessment.claimAssessmentVersion - 1,
              toAssessmentVersion: trustAssessment.claimAssessmentVersion,
              changeType,
              fromAssessmentBand: previousBand,
              toAssessmentBand: trustAssessment.assessmentBand as TrustAssessmentBand,
            });
          }
        } catch (error) {
          // Same isolation guarantee as every other side-observer in this
          // block: a failure here must never affect Claim assessment,
          // post creation, or post edit.
          logEvent("CLAIM_CHANGE_DETECTION_FAILED", {
            claimId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  } catch (error) {
    logEvent("EVIDENCE_PERSISTENCE_FAILED", {
      error: error instanceof Error ? error.message : String(error),
      contentHash,
      claimId,
    });
  }

  // A judged verdict decides how evidence moves the risk score. Without one, the
  // sources against the claim do.
  const contradicted = claimVerdict
    ? claimVerdict.band === "contradicted"
    : (groundingMetrics?.contradictionCount ?? 0) > 0;
  const evidenceAdjustment = contradicted
    ? webGrounding.evidenceRiskAdjustment
    : claimVerdict
      ? Math.min(0, webGrounding.evidenceRiskAdjustment)
      : webGrounding.evidenceRiskAdjustment;
  const baseScore =
    baseScreening.aiRiskScore + evidenceAdjustment + internalGrounding.internalEvidenceAdjustment;
  const adjustedScore = claimVerdict
    ? applyVerdictRiskFloor(baseScore, claimVerdict)
    : applyGroundingRiskFloor({
        baseScore,
        contradictionCount: groundingMetrics?.contradictionCount ?? 0,
        groundingConfidence: groundingMetrics?.groundingConfidence ?? 0,
        groundingStatus: normalizedGroundingStatus,
      });
  const combinedReasons = [
    ...baseScreening.moderationReasons,
    ...(contradicted ? ["Grounding found contradictory evidence"] : []),
  ];

  const finalResult: FullTruthPipelineResult = {
    aiLabel: mapRiskToLabel(adjustedScore),
    aiRiskScore: adjustedScore,
    moderationReasons: [...new Set(combinedReasons)].slice(0, 10),
    provider: baseScreening.provider,
    raw: {
      base: baseScreening.raw,
      webGrounding: webGrounding.raw,
      internalGrounding,
    },
    groundingStatus: normalizedGroundingStatus,
    groundingSummary: webGrounding.groundingSummary || internalGrounding.internalSummary,
    groundingSources: groundingSourcesWithEvidenceIds,
    groundingMetrics,
    groundingConfidence: groundingMetrics?.groundingConfidence ?? 0,
    contradictionCount: groundingMetrics?.contradictionCount ?? 0,
    supportCount: groundingMetrics?.supportCount ?? 0,
    verificationScore,
    contentType,
    extractedClaim,
    evidenceAssessment,
    claimId,
    claimMatchTier,
    trustAssessmentId,
    claimVerdict,
  };

  await GroundingCache.findOneAndUpdate(
    { contentHash },
    {
      contentHash,
      contentPreview: content.slice(0, 200),
      result: finalResult,
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 6),
    },
    {
      upsert: true,
      returnDocument: "before",
      setDefaultsOnInsert: true,
    }
  );

  return finalResult;
}