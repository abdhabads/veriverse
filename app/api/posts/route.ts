import { isNonClaim } from "@/lib/contentTypes";
import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { withViewerState } from "@/lib/viewerPostState";
import { connectDB } from "@/lib/mongodb";
import Post from "@/models/Post";
import { getUserIdFromRequest, requireActiveUser } from "@/lib/auth";
import { evaluateContentTruthPipeline } from "@/lib/aiTruthPipeline";
import { extractHashtags } from "@/lib/hashtags";
import UserRelation from "@/models/UserRelation";
import Follow from "@/models/Follow";
import { requiresExpertReview, reviewEvidence } from "@/lib/expertReview";
import { enforceRateLimit } from "@/lib/rateLimitGuard";
import { getRateLimitKey } from "@/lib/requestIdentity";
import { cleanString } from "@/lib/validation";
import { ok, fail } from "@/lib/apiResponse";
import { determinePostStatus } from "@/lib/postStatusCascade";
import { recordTrustEvent } from "@/lib/trustEvents";
import { tryActivateReferral } from "@/lib/referrals";

export async function POST(req: Request) {
  try {
    await connectDB();
    const guard = await requireActiveUser(req);
    if (guard.errorResponse) return guard.errorResponse;
    const user = guard.user;
    const userId = String(user._id);

    const limitResponse = enforceRateLimit({
      key: getRateLimitKey(req, "create_post", userId),
      windowMs: 60 * 1000,
      max: 8,
      message: "You are posting too quickly. Please slow down.",
    });

    if (limitResponse) return limitResponse;

    const body = await req.json();
    const cleanedContent = cleanString(body.content, { maxLength: 1000 });

    if (!cleanedContent) {
      return fail("Content is required and must be under 1000 characters.", 400);
    }

    const hashtags = extractHashtags(cleanedContent);
    const screening = await evaluateContentTruthPipeline(cleanedContent);
    // An opinion has no facts for an expert to check, even about a sensitive topic.
    const needsExpertReview = screening.contentType !== "opinion" && requiresExpertReview(
      cleanedContent,
      hashtags,
      screening.aiRiskScore,
      screening.groundingStatus,
      ...reviewEvidence(screening)
    );

    const contradictionCount = screening.contradictionCount ?? 0;
    const groundingConfidence = screening.groundingConfidence ?? 0;
    const aiLabel = screening.aiLabel;
    const groundingStatus = screening.groundingStatus;
    const verificationScore = screening.verificationScore ?? 0;

    const {
      status,
      contradictionForcingApplied,
      contradictionForcingReason,
      evidenceDeescalationApplied,
    } = determinePostStatus({
      aiLabel,
      contradictionCount,
      groundingConfidence,
      groundingStatus,
      verificationScore,
      needsExpertReview,
      claimVerdict: screening.claimVerdict,
    });

    const post = await Post.create({
      author: userId,
      content: cleanedContent,
      hashtags,
       // When routing to expert review, use "needs_review" label for clarity
       aiLabel: status === "under_expert_review" && screening.aiLabel === "high_risk" 
         ? "needs_review"
         : screening.aiLabel,
      aiRiskScore: screening.aiRiskScore,
      verificationScore: screening.verificationScore || 0,
      moderationReasons: screening.moderationReasons,
      groundingStatus: screening.groundingStatus,
      groundingSummary: screening.groundingSummary,
      groundingSources: screening.groundingSources,
      evidenceAssessment: screening.evidenceAssessment,
      claimId: screening.claimId || null,
      groundingConfidence: screening.groundingConfidence || 0,
      contradictionCount: screening.contradictionCount || 0,
      supportCount: screening.supportCount || 0,
      contentType: screening.contentType || "claim",
      extractedClaim: screening.extractedClaim ?? null,
      aiProvider: screening.provider || "",
      needsExpertReview,
      status,

      trustDecisionVersion: 1,
      trustEvaluationState: "evaluated",
      lastTrustEvaluatedAt: new Date(),
    });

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

    if (evidenceDeescalationApplied) {
      await recordTrustEvent({
        postId: String(post._id),
        trustDecisionVersion: Number(post.trustDecisionVersion || 1),
        eventType: "evidence_deescalated",
        metadata: {
          aiLabel: screening.aiLabel,
          aiRiskScore: screening.aiRiskScore,
          verificationScore: screening.verificationScore,
          groundingConfidence: screening.groundingConfidence,
          contradictionCount: screening.contradictionCount,
          groundingStatus: screening.groundingStatus,
        },
      });
    }

    if (isNonClaim(screening.contentType)) {
      await recordTrustEvent({
        postId: String(post._id),
        trustDecisionVersion: Number(post.trustDecisionVersion || 1),
        eventType: "content_classified_non_claim",
        metadata: {
          contentType: screening.contentType,
          aiLabel: screening.aiLabel,
        },
      });
    }

    await post.populate("author", "username reputation avatarUrl badges");

    try {
      await tryActivateReferral(userId);
    } catch (referralError) {
      console.error("Referral activation check failed after post creation:", referralError);
    }

    const [postWithVerdict] = await withClaimVerdicts([post]);
    const normalizedPost = {
      ...postWithVerdict,
      likesCount: Number(post.likesCount || 0),
      repostsCount: Number(post.repostsCount || 0),
      accurateVotes: Number(post.accurateVotes || 0),
      inaccurateVotes: Number(post.inaccurateVotes || 0),
      hashtags: Array.isArray(post.hashtags) ? post.hashtags : [],
      score: 0,
    };

    return ok({
      message: "Post created successfully",
      post: normalizedPost,
    }, 201);
  } catch (error) {
    console.error("POST /api/posts error:", error);
    return fail("Failed to create post", 500);
  }
}

export async function GET(req: Request) {
  try {
    await connectDB();
    const requesterId = getUserIdFromRequest(req);
    const isFollowingFeed = new URL(req.url).searchParams.get("feed") === "following";

    if (isFollowingFeed && !requesterId) {
      return fail("Unauthorized", 401);
    }

    let excludedAuthorIds: string[] = [];

    if (requesterId) {
      const relations = await UserRelation.find({
        sourceUser: requesterId,
        relationType: { $in: ["block", "mute"] },
      }).select("targetUser");

      excludedAuthorIds = relations.map((item: any) => String(item.targetUser));
    }

    const filter: Record<string, unknown> = {};

    if (isFollowingFeed) {
      const follows = await Follow.find({ follower: requesterId }).select("following");
      const allowedAuthorIds = [
        ...follows.map((item: any) => String(item.following)),
        String(requesterId),
      ];

      filter.author =
        excludedAuthorIds.length > 0
          ? { $in: allowedAuthorIds, $nin: excludedAuthorIds }
          : { $in: allowedAuthorIds };
    } else if (excludedAuthorIds.length > 0) {
      filter.author = { $nin: excludedAuthorIds };
    }

    const posts = await Post.find(filter)
      .populate("author", "username reputation avatarUrl badges")
      .sort({ createdAt: -1 })
      .limit(20);

    const normalizedPosts = (
      await withViewerState(await withClaimVerdicts(posts), requesterId)
    ).map((post) => {
      const likesCount = Number(post.likesCount || 0);
      const repostsCount = Number(post.repostsCount || 0);
      const accurateVotes = Number(post.accurateVotes || 0);
      const inaccurateVotes = Number(post.inaccurateVotes || 0);

      const engagement =
        likesCount * 2 + repostsCount * 3 + accurateVotes + inaccurateVotes;

      const freshness =
        (Date.now() - new Date(post.createdAt).getTime()) / 1000000;

      const score = engagement - freshness;

      return {
        ...post,
        likesCount,
        repostsCount,
        accurateVotes,
        inaccurateVotes,
        hashtags: Array.isArray(post.hashtags) ? post.hashtags : [],
        score,
      };
    });

    if (!isFollowingFeed) {
      normalizedPosts.sort((a, b) => b.score - a.score);
    }

    const verifiedPosts = normalizedPosts.filter(
      (post) => post.status === "verified"
    );

    const trendingPosts = [...normalizedPosts]
      .sort(
        (a, b) =>
          (b.likesCount + b.repostsCount + b.accurateVotes + b.inaccurateVotes) -
          (a.likesCount + a.repostsCount + a.accurateVotes + a.inaccurateVotes)
      )
      .slice(0, 10);

    const res = NextResponse.json({
      success: true,
      posts: normalizedPosts,
      sections: {
        verified: verifiedPosts.slice(0, 10),
        trending: trendingPosts,
      },
    });
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  } catch (error) {
    console.error("GET /api/posts error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch posts" },
      { status: 500 }
    );
  }
}
