import { snapshotCurrentPostTrustState } from "@/lib/postTrustSnapshots";
import { recordTrustEvent } from "@/lib/trustEvents";
import AuditLog from "@/models/AuditLog";
import Notification from "@/models/Notification";
import Post from "@/models/Post";

/**
 * An expert's answer to a post with no facts to check. The post becomes what it
 * would have been had the AI called it an opinion. It is not finalized, so the
 * author can still edit it, and nobody's reputation or votes change.
 *
 * Returns null if the post was reviewed, edited or appealed in the meantime.
 */
export async function markNotAClaim(post: any, expert: { _id: unknown; role: string }, note: string) {
  await snapshotCurrentPostTrustState(post);

  const version = Number(post.trustDecisionVersion || 1);
  const updated = await Post.findOneAndUpdate(
    {
      _id: post._id,
      status: post.status,
      updatedAt: post.updatedAt,
      needsExpertReview: true,
      expertReviewedBy: null,
      finalized: { $ne: true },
    },
    {
      $set: {
        status: "unverified",
        needsExpertReview: false,
        contentType: "opinion",
        extractedClaim: null,
        claimId: null,
        aiLabel: "safe",
        aiRiskScore: 0,
        moderationReasons: [],
        groundingStatus: "not_checked",
        groundingSummary: "",
        groundingSources: [],
        groundingConfidence: 0,
        contradictionCount: 0,
        supportCount: 0,
        trustDecisionVersion: version + 1,
        trustEvaluationState: "evaluated",
        lastTrustEvaluatedAt: new Date(),
      },
      $unset: { evidenceAssessment: 1 },
    },
    { returnDocument: "after" }
  );
  if (!updated) return null;

  await recordTrustEvent({
    postId: String(post._id),
    trustDecisionVersion: version + 1,
    eventType: "content_classified_non_claim",
    metadata: { contentType: "opinion", expertId: String(expert._id), previousVersion: version },
  });
  await AuditLog.create({
    actor: expert._id,
    actorRole: expert.role,
    actionType: "expert_not_a_claim",
    targetPost: post._id,
    targetUser: post.author,
    note: ["Expert review: not a factual claim.", note].filter(Boolean).join(" ").slice(0, 1000),
  });
  await Notification.create({
    user: post.author,
    type: "report_update",
    message: "An expert reviewed your post. It isn't a factual claim, so it won't be marked true or false.",
    referencePost: post._id,
  });
  return updated;
}
