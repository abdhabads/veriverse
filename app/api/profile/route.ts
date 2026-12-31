import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { withViewerState } from "@/lib/viewerPostState";
import { avatarToStore, isOwnAvatarUrl } from "@/lib/avatar";
import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import Post from "@/models/Post";
import { getUserFromRequest, requireActiveUser } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rateLimitGuard";
import { getRateLimitKey } from "@/lib/requestIdentity";
import { escapeRegexLiteral, isValidUsername } from "@/lib/validation";
import { getContributionSummary } from "@/lib/contributionSummary";

const MAX_AVATAR_DATA_URL_LENGTH = 800_000;

function isAcceptedAvatarValue(value: string): boolean {
  if (!value) return true;

  if (value.startsWith("data:image/")) {
    return value.length <= MAX_AVATAR_DATA_URL_LENGTH;
  }

  return /^https?:\/\//i.test(value);
}

export async function GET(req: Request) {
  try {
    await connectDB();
    const user = await getUserFromRequest(req);

    if (!user) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    if (user.isDeactivated) {
      return NextResponse.json(
        { success: false, message: "This account has been deactivated." },
        { status: 403 }
      );
    }

    const posts = await Post.find({ author: user._id })
      .select(
        "content status createdAt trustDecisionVersion claimId expertDecision verificationScore " +
          "contradictionCount supportCount groundingStatus contentType"
      )
      .sort({ createdAt: -1 })
      .limit(100);

    const contribution = await getContributionSummary(String(user._id), user.role === "expert");

    return NextResponse.json({
      success: true,
      user: {
        _id: user._id,
        username: user.username,
        email: user.email,
        bio: user.bio,
        avatarUrl: user.avatarUrl,
        reputation: user.reputation,
        rewardPoints: user.rewardPoints,
        badges: user.badges,
        role: user.role,
        expertiseDomains: user.expertiseDomains,
        expertCredentialSummary: user.expertCredentialSummary,
        moderationStatus: user.moderationStatus,
        suspendedUntil: user.suspendedUntil,
      },
      posts: await withViewerState(await withClaimVerdicts(posts), String(user._id)),
      contribution,
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to load profile" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  try {
    await connectDB();
    const guard = await requireActiveUser(req);
    if (guard.errorResponse) return guard.errorResponse;
    const user = guard.user;

    const limitResponse = enforceRateLimit({
      key: getRateLimitKey(req, "update_profile", String(user._id)),
      windowMs: 60 * 1000,
      max: 10,
      message: "Too many profile updates. Please wait a moment.",
    });
    if (limitResponse) return limitResponse;

    const { username, bio, avatarUrl } = await req.json();
    const nextUsername = typeof username === "string" ? username.trim() : "";
    const nextAvatarUrl = typeof avatarUrl === "string" ? avatarUrl.trim() : "";

    if (nextUsername && nextUsername !== user.username) {
      if (!isValidUsername(nextUsername)) {
        return NextResponse.json(
          {
            success: false,
            message:
              "Username must be 3-30 characters and can only include letters, numbers, underscores, dots, or hyphens.",
          },
          { status: 400 }
        );
      }

      const usernameRegex = new RegExp(`^${escapeRegexLiteral(nextUsername)}$`, "i");
      const existing = await User.findOne({
        username: usernameRegex,
        _id: { $ne: user._id },
      });

      if (existing) {
        return NextResponse.json(
          { success: false, message: "Username already taken" },
          { status: 409 }
        );
      }

      user.username = nextUsername;
    }

    if (!isOwnAvatarUrl(user._id, nextAvatarUrl) && !isAcceptedAvatarValue(nextAvatarUrl)) {
      return NextResponse.json(
        {
          success: false,
          message: "Avatar must be an image upload or a valid URL under the size limit.",
        },
        { status: 400 }
      );
    }

    user.bio = bio?.trim?.() || "";
    if (nextAvatarUrl.startsWith("data:")) {
      const photo = await avatarToStore(nextAvatarUrl);
      if (!photo) {
        return NextResponse.json(
          { success: false, message: "That picture couldn't be read. Try a JPG, PNG, WEBP or GIF." },
          { status: 400 }
        );
      }
      user.avatarUrl = photo;
    } else if (!isOwnAvatarUrl(user._id, nextAvatarUrl)) {
      user.avatarUrl = nextAvatarUrl;
    }

    await user.save();

    return NextResponse.json({
      success: true,
      message: "Profile updated successfully",
      user: {
        _id: user._id,
        username: user.username,
        email: user.email,
        bio: user.bio,
        avatarUrl: user.avatarUrl,
        reputation: user.reputation,
        rewardPoints: user.rewardPoints,
        badges: user.badges,
        role: user.role,
        moderationStatus: user.moderationStatus,
        suspendedUntil: user.suspendedUntil,
      },
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to update profile" },
      { status: 500 }
    );
  }
}
