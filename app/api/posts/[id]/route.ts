import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { connectDB } from "@/lib/mongodb";
import Post from "@/models/Post";
import { requireActiveUser } from "@/lib/auth";
import { evaluateContentTruthPipeline } from "@/lib/aiTruthPipeline";
import { extractHashtags } from "@/lib/hashtags";
import { requiresExpertReview, reviewEvidence } from "@/lib/expertReview";
import { cleanString, isValidObjectId } from "@/lib/validation";
import { ok, fail } from "@/lib/apiResponse";
import { setPostTrustStatus } from "@/lib/setPostTrustStatus";
import { snapshotCurrentPostTrustState } from "@/lib/postTrustSnapshots";
import { reopenPostTrustCycle } from "@/lib/reopenPostTrustCycle";
import { recordTrustEvent } from "@/lib/trustEvents";
import { determinePostStatus } from "@/lib/postStatusCascade";
import { enforceRateLimit } from "@/lib/rateLimitGuard";
import { getRateLimitKey } from "@/lib/requestIdentity";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PATCH(req: Request, context: RouteContext) {
  try {
    await connectDB();
    const guard = await requireActiveUser(req);
    if (guard.errorResponse) return guard.errorResponse;
    const user = guard.user;

    const userId = String(user._id);
    const limitResponse = enforceRateLimit({
      key: getRateLimitKey(req, "edit_post", String(userId)),
      windowMs: 60 * 1000,
      max: 10,
      message: "You are editing too quickly. Please slow down.",
    });
    if (limitResponse) return limitResponse;

    const { id } = await context.params;
    if (!isValidObjectId(id)) return fail("Invalid post ID", 400);

    const body = await req.json();
    const cleanedContent = cleanString(body.content, { maxLength: 1000 });

    if (!cleanedContent) {
      return fail("Content is required and must be under 1000 characters.", 400);
    }

    const post = await Post.findById(id);
    if (!post) return fail("Post not found", 404);


    if (String(post.author) !== String(user._id) && user.role !== "admin") {
      return fail("Forbidden", 403);
    }

    if (post.finalized) {
      return fail("Finalized posts cannot be edited", 409);
    }


    if (post.status === "under_appeal_review" || post.hasActiveAppeal) {
      return fail("Posts under active appeal review cannot be edited.", 409);
    }

    if (post.expertReviewedBy) {
      return fail("Posts that have received expert review cannot be edited.", 409);
    }

    const screening = await evaluateContentTruthPipeline(cleanedContent);
    const hashtags = extractHashtags(cleanedContent);
    // An opinion has no facts for an expert to check, even about a sensitive topic.
    const needsExpertReview = screening.contentType !== "opinion" && requiresExpertReview(
      cleanedContent,
      hashtags,
      screening.aiRiskScore,
      screening.groundingStatus,
      ...reviewEvidence(screening)
    );



    await snapshotCurrentPostTrustState(post);
    reopenPostTrustCycle(post);
    await recordTrustEvent({
      postId: String(post._id),
      trustDecisionVersion: Number(post.trustDecisionVersion || 1),
      eventType: "edit_reopen",
      metadata: {
        editorId: String(user._id),
        previousVersion: Number(post.trustDecisionVersion || 1) - 1,
      },
    });

    post.content = cleanedContent;
    post.hashtags = hashtags;
    post.aiLabel = screening.aiLabel;
    post.aiRiskScore = screening.aiRiskScore;
    post.verificationScore = screening.verificationScore || 0;
    post.moderationReasons = screening.moderationReasons;
    post.groundingStatus = screening.groundingStatus;
    post.groundingSummary = screening.groundingSummary;
    post.groundingSources = screening.groundingSources;
    post.evidenceAssessment = screening.evidenceAssessment;
    post.claimId = screening.claimId || null;
    post.groundingConfidence = screening.groundingConfidence || 0;
    post.contradictionCount = screening.contradictionCount || 0;
    post.supportCount = screening.supportCount || 0;
    post.contentType = screening.contentType || "claim";
    post.extractedClaim = screening.extractedClaim ?? null;
    post.aiProvider = screening.provider || "";
    post.needsExpertReview = needsExpertReview;
    post.lastTrustEvaluatedAt = new Date();

    // The same rules as for a new post.
    const {
      status,
      contradictionForcingApplied,
      contradictionForcingReason,
    } = determinePostStatus({
      aiLabel: screening.aiLabel,
      contradictionCount: screening.contradictionCount ?? 0,
      groundingConfidence: screening.groundingConfidence ?? 0,
      groundingStatus: screening.groundingStatus,
      verificationScore: screening.verificationScore ?? 0,
      needsExpertReview,
      claimVerdict: screening.claimVerdict,
    });
    setPostTrustStatus(post, status);

    await post.save();

    if (contradictionForcingApplied) {
      await recordTrustEvent({
        postId: String(post._id),
        trustDecisionVersion: Number(post.trustDecisionVersion || 1),
        eventType: "contradiction_forced",
        metadata: {
          contradictionCount: screening.contradictionCount,
          groundingConfidence: screening.groundingConfidence,
          reason: contradictionForcingReason,
        },
      });
    }

    return ok({
      message: "Post updated successfully",
      post: (await withClaimVerdicts([post]))[0],
    });
  } catch (error) {
    console.error("PATCH /api/posts/[id] error:", error);
    return fail("Failed to update post", 500);
  }
}

export async function DELETE(req: Request, context: RouteContext) {
  try {
    await connectDB();
    const guard = await requireActiveUser(req);
    if (guard.errorResponse) return guard.errorResponse;
    const user = guard.user;

    const { id } = await context.params;
    if (!isValidObjectId(id)) return fail("Invalid post ID", 400);

    const post = await Post.findById(id);
    if (!post) return fail("Post not found", 404);

    if (String(post.author) !== String(user._id) && user.role !== "admin") {
      return fail("Forbidden", 403);
    }

    await Post.findByIdAndDelete(id);

    return ok({
      message: "Post deleted successfully",
    });
  } catch (error) {
    console.error("DELETE /api/posts/[id] error:", error);
    return fail("Failed to delete post", 500);
  }
}
