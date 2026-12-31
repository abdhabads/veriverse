import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { withViewerState } from "@/lib/viewerPostState";
import { connectDB } from "@/lib/mongodb";
import TrustAssessment from "@/models/TrustAssessment";
import EvidenceObject from "@/models/EvidenceObject";
import Post from "@/models/Post";
import User from "@/models/User";
import UserRelation from "@/models/UserRelation";
import ClaimFollow from "@/models/ClaimFollow";
import { getUserIdFromRequest } from "@/lib/auth";
import { isValidObjectId } from "@/lib/validation";
import { fail } from "@/lib/apiResponse";
import { getAuthoritativeClaimAssessment } from "@/lib/claimAssessmentLookup";
import {
  getClaimAssessmentPresentation,
  getClaimSummarySentence,
  getClaimExplanation,
  getJudgedExplanation,
  getClaimUncertainty,
  getAssessmentChangeNarrative,
  boundEvidenceBuckets,
} from "@/lib/claimPresentation";

// Mirrors the exact unavailable-account semantics already enforced by
// Search/Topics (app/api/search/route.ts, app/api/topics/[tag]/route.ts).
const now = () => new Date();
function unavailableUserFilter() {
  return {
    $or: [
      { isDeactivated: true },
      { moderationStatus: "banned" },
      { moderationStatus: "suspended", suspendedUntil: { $gt: now() } },
    ],
  };
}

const MAX_EVIDENCE_TOTAL = 20;
const MAX_HISTORY = 10;
const MAX_RELATED_POSTS = 10;

type RouteContext = {
  params: Promise<{ id: string }>;
};

type PublicEvidence = {
  sourceUrl: string;
  domain: string;
  publisher: string;
  sourceType: string;
  publishedAt: Date | null;
  stance: "supports" | "contradicts" | "context" | "unknown";
  evidenceText: string | null;
};

export async function GET(req: Request, context: RouteContext) {
  try {
    await connectDB();
    const { id } = await context.params;

    if (!isValidObjectId(id)) {
      return fail("Invalid claim ID", 400);
    }

    // Authoritative current-assessment lookup (shared with generateMetadata,
    // see lib/claimAssessmentLookup.ts): the exact version the Claim itself
    // points to, never "most recently created". A missing row here (claim
    // created but its TrustAssessment hasn't been written yet, or stale/
    // malformed historical state) must never be papered over by silently
    // substituting an older version as if it were current.
    const { claim, currentAssessment } = await getAuthoritativeClaimAssessment(id);
    if (!claim) {
      return fail("Claim not found", 404);
    }

    let currentAssessmentPayload: Record<string, unknown> | null = null;
    let evidencePayload: { supporting: PublicEvidence[]; contradicting: PublicEvidence[]; context: PublicEvidence[] } = {
      supporting: [],
      contradicting: [],
      context: [],
    };
    let explanationPayload: ReturnType<typeof getClaimExplanation> | null = null;
    let uncertaintyPayload: ReturnType<typeof getClaimUncertainty> | null = null;

    if (currentAssessment) {
      // Current evidence comes exclusively from the IDs this specific
      // TrustAssessment row references - never EvidenceObject.find({claimId})
      // directly, which would mix every historical version's evidence
      // together with the current one.
      const supportingIds = (currentAssessment.supportingEvidenceIds || [])
        .slice(0, MAX_EVIDENCE_TOTAL)
        .map(String);
      const contradictingIds = (currentAssessment.contradictingEvidenceIds || [])
        .slice(0, MAX_EVIDENCE_TOTAL)
        .map(String);
      const unresolvedIds = (currentAssessment.unresolvedEvidenceIds || [])
        .slice(0, MAX_EVIDENCE_TOTAL)
        .map(String);

      const evidenceDocs = await EvidenceObject.find({
        _id: { $in: [...supportingIds, ...contradictingIds, ...unresolvedIds] },
      }).select("sourceUrl domain publisher sourceType publishedAt stance evidenceText");

      const byId = new Map(evidenceDocs.map((doc: any) => [String(doc._id), doc]));

      const toPublicEvidence = (docId: string): PublicEvidence | null => {
        const doc = byId.get(docId);
        if (!doc) return null;
        return {
          sourceUrl: doc.sourceUrl,
          domain: doc.domain || "",
          publisher: doc.publisher || "",
          sourceType: doc.sourceType,
          publishedAt: doc.publishedAt || null,
          stance: doc.stance,
          evidenceText: doc.evidenceText || null,
        };
      };

      const isPublicEvidence = (item: PublicEvidence | null): item is PublicEvidence => item !== null;
      const rawBuckets = {
        supporting: supportingIds.map(toPublicEvidence).filter(isPublicEvidence),
        contradicting: contradictingIds.map(toPublicEvidence).filter(isPublicEvidence),
        context: unresolvedIds.map(toPublicEvidence).filter(isPublicEvidence),
      };

      evidencePayload = boundEvidenceBuckets(rawBuckets, MAX_EVIDENCE_TOTAL);

      const verdict = getClaimAssessmentPresentation(currentAssessment.assessmentBand);
      const supportingCount = evidencePayload.supporting.length;
      const contradictingCount = evidencePayload.contradicting.length;
      const contextCount = evidencePayload.context.length;

      currentAssessmentPayload = {
        assessedAt: currentAssessment.createdAt,
        verdict,
        confidenceLevel: currentAssessment.verificationConfidence?.level || "low",
        evidenceSummary: { supportingCount, contradictingCount, contextCount },
        summary: getClaimSummarySentence(currentAssessment.assessmentBand, {
          supportingCount,
          contradictingCount,
          contextCount,
        }, Boolean(currentAssessment.judgement)),
      };

      // P4.1: "Why this assessment" - built only from the same authoritative
      // TrustAssessment row's already-typed numeric/enum fields (never its
      // internal reasons arrays - see lib/claimPresentation.ts's header on
      // getClaimExplanation). No new query, no recalculation, no AI call.
      // A judged verdict comes with its own explanation and quotes.
      explanationPayload = currentAssessment.judgement
        ? getJudgedExplanation(currentAssessment.judgement, claim.canonicalText)
        : getClaimExplanation({
        assessmentBand: currentAssessment.assessmentBand,
        independentSupportingCount: currentAssessment.evidenceStrength?.independentSupportingCount || 0,
        directContradictionCount: currentAssessment.contradictionStrength?.directCount || 0,
        weakContradictionCount: currentAssessment.contradictionStrength?.weakCount || 0,
        confidenceLevel: currentAssessment.verificationConfidence?.level || "low",
      });

      // P4.3: computed here (not client-side) because it needs the raw
      // assessmentBand string, which the API response never otherwise
      // exposes (only the mapped `verdict` presentation object is public) -
      // reconstructing an "insufficient_evidence"-equivalent signal from
      // evidence counts alone would be unsafe, since evidenceStrength.band
      // can be "negligible" (and so still count as insufficient evidence)
      // even with a nonzero supportingCount. Only the derived, already-safe
      // {level, reasons} output crosses the API boundary - never the raw
      // band or confidence score.
      uncertaintyPayload = getClaimUncertainty({
        assessmentBand: currentAssessment.assessmentBand,
        confidenceLevel: currentAssessment.verificationConfidence?.level || "low",
        supportingCount,
        contradictingCount,
        contextCount,
      });
    }

    // History: strictly prior assessments, queried directly by version
    // rather than fetching "current" and filtering it out client-side -
    // this can never accidentally include the current row.
    const historyRows = await TrustAssessment.find({
      claim: claim._id,
      claimAssessmentVersion: { $lt: claim.currentAssessmentVersion },
    })
      .sort({ claimAssessmentVersion: -1 })
      .limit(MAX_HISTORY)
      .select(
        "claimAssessmentVersion createdAt assessmentBand verificationConfidence " +
          "supportingEvidenceIds contradictingEvidenceIds unresolvedEvidenceIds"
      );

    // P4.4: adjacent-version change narrative, derived entirely from
    // authoritative TrustAssessment rows (never ClaimChangeEvent - see
    // getAssessmentChangeNarrative's own header for why that model has
    // systematic coverage gaps unsuitable as a history source). Snapshots
    // must be ascending (oldest first) for the pure helper's adjacent-pair
    // comparison, so the DESC-fetched historyRows are reversed here; the
    // current assessment (if any) is appended as the final, most-recent
    // snapshot. Only full ID arrays are used internally for real set-based
    // add/remove detection - none of them cross the API boundary, only the
    // derived {summary, changes} text does.
    const snapshots = [...historyRows]
      .reverse()
      .map((row: any) => ({
        version: row.claimAssessmentVersion,
        assessmentBand: row.assessmentBand,
        confidenceLevel: row.verificationConfidence?.level || "low",
        supportingEvidenceIds: (row.supportingEvidenceIds || []).map(String),
        contradictingEvidenceIds: (row.contradictingEvidenceIds || []).map(String),
        contextEvidenceIds: (row.unresolvedEvidenceIds || []).map(String),
      }));
    if (currentAssessment) {
      snapshots.push({
        version: currentAssessment.claimAssessmentVersion,
        assessmentBand: currentAssessment.assessmentBand,
        confidenceLevel: currentAssessment.verificationConfidence?.level || "low",
        supportingEvidenceIds: (currentAssessment.supportingEvidenceIds || []).map(String),
        contradictingEvidenceIds: (currentAssessment.contradictingEvidenceIds || []).map(String),
        contextEvidenceIds: (currentAssessment.unresolvedEvidenceIds || []).map(String),
      });
    }
    const transitions = getAssessmentChangeNarrative(snapshots);
    // Only MAX_HISTORY prior versions are ever fetched, so a claim with more
    // history than that has no snapshot for the row just before the oldest
    // one returned here - that row's own `change` stays null (same
    // treatment as a claim's true first-ever assessment) rather than
    // comparing against data we don't actually have.
    const transitionByToVersion = new Map(transitions.map((t) => [t.toVersion, t]));

    if (currentAssessmentPayload && currentAssessment) {
      currentAssessmentPayload.version = currentAssessment.claimAssessmentVersion;
      currentAssessmentPayload.change =
        transitionByToVersion.get(currentAssessment.claimAssessmentVersion) || null;
    }

    const history = historyRows.map((row: any) => ({
      assessedAt: row.createdAt,
      version: row.claimAssessmentVersion,
      verdict: getClaimAssessmentPresentation(row.assessmentBand),
      confidenceLevel: row.verificationConfidence?.level || "low",
      supportingCount: (row.supportingEvidenceIds || []).length,
      contradictingCount: (row.contradictingEvidenceIds || []).length,
      change: transitionByToVersion.get(row.claimAssessmentVersion) || null,
    }));

    // Related posts: same anonymous-safe block/mute + moderation-unavailable
    // exclusion convention already proven by Search/Topics.
    const requesterId = getUserIdFromRequest(req);
    let excludedAuthorIds: string[] = [];
    if (requesterId) {
      const relations = await UserRelation.find({
        sourceUser: requesterId,
        relationType: { $in: ["block", "mute"] },
      }).select("targetUser");
      excludedAuthorIds = relations.map((item: any) => String(item.targetUser));
    }
    const moderationExcluded = await User.find(unavailableUserFilter()).select("_id");
    const globalExclusionIds = moderationExcluded.map((item: any) => String(item._id));
    const authorExclusions = [...excludedAuthorIds, ...globalExclusionIds];

    const relatedPosts = await Post.find({
      claimId: claim._id,
      ...(authorExclusions.length > 0 ? { author: { $nin: authorExclusions } } : {}),
    })
      .select(
        "claimId content author createdAt status expertDecision verificationScore contradictionCount " +
          "groundingSources groundingStatus supportCount contentType likesCount accurateVotes " +
          "inaccurateVotes repostsCount finalized"
      )
      .populate("author", "username reputation avatarUrl badges")
      .sort({ createdAt: -1 })
      .limit(MAX_RELATED_POSTS);

    // P3.3: additive follow state. isFollowing is always a concrete boolean
    // (never null) - a logged-out visitor is definitionally not following
    // anything. followerCount is public regardless of auth state. Both are
    // flat-cost, indexed lookups independent of everything else above.
    const [isFollowing, followerCount] = await Promise.all([
      requesterId
        ? ClaimFollow.exists({ user: requesterId, claim: claim._id }).then(Boolean)
        : Promise.resolve(false),
      ClaimFollow.countDocuments({ claim: claim._id }),
    ]);

    // P3.9: community-context aggregates describe the Claim's overall
    // discussion, not this specific viewer's experience of it - unlike the
    // relatedPosts list above, these three counts apply ONLY the global
    // moderation-unavailable exclusion, never the requester's own block/mute
    // list, so two permitted viewers looking at the same Claim always see
    // the same numbers even if their visible relatedPosts arrays differ.
    // All three are single-claim-scoped queries served by the existing
    // {claimId, createdAt} Post index - no N+1, no new index needed.
    const globalPostFilter = {
      claimId: claim._id,
      ...(globalExclusionIds.length > 0 ? { author: { $nin: globalExclusionIds } } : {}),
    };
    const [relatedPostCount, contributorIds, expertReviewedPostCount] = await Promise.all([
      Post.countDocuments(globalPostFilter),
      Post.distinct("author", globalPostFilter),
      Post.countDocuments({ ...globalPostFilter, expertReviewedBy: { $ne: null } }),
    ]);

    const communityContext: Record<string, number> = {
      relatedPostCount,
      contributorCount: contributorIds.length,
      followerCount,
    };
    if (expertReviewedPostCount > 0) {
      communityContext.expertReviewedPostCount = expertReviewedPostCount;
    }

    return NextResponse.json(
      {
        success: true,
        claim: {
          id: String(claim._id),
          canonicalText: claim.canonicalText,
          claimType: claim.claimType,
          domain: claim.domain,
          jurisdiction: claim.jurisdiction,
          temporalScope: claim.temporalScope,
          firstSeenAt: claim.firstSeenAt,
          lastEvaluatedAt: claim.lastEvaluatedAt,
        },
        assessmentStatus: currentAssessmentPayload ? "available" : "assessment_not_available",
        currentAssessment: currentAssessmentPayload,
        explanation: explanationPayload,
        uncertainty: uncertaintyPayload,
        evidence: evidencePayload,
        history,
        relatedPosts: await withViewerState(await withClaimVerdicts(relatedPosts), requesterId),
        follow: { isFollowing, followerCount },
        communityContext,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch {
    return fail("Failed to fetch claim", 500);
  }
}
