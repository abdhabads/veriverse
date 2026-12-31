import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { getUserIdFromRequest } from "@/lib/auth";
import { withViewerState } from "@/lib/viewerPostState";
import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import Post from "@/models/Post";
import { getContributionSummary } from "@/lib/contributionSummary";

type RouteContext = {
  params: Promise<{ username: string }>;
};

export async function GET(req: Request, context: RouteContext) {
  try {
    await connectDB();
    const { username } = await context.params;

    // Public-facing allowlist only - this route is unauthenticated, so any
    // field returned here is visible to anyone. Never widen this with a
    // denylist (e.g. "-password"): new User fields must be explicitly
    // reviewed before they become publicly exposed.
    // `role` is included so the client can determine actual expert identity
    // (role === "expert") rather than inferring it from whether
    // expertiseDomains happens to be non-empty - a recognized expert with no
    // domain assigned yet is still an expert. This discloses nothing new:
    // role === "expert" is already implied by mere presence in the public
    // /api/experts directory.
    const user = await User.findOne({ username }).select(
      "username bio avatarUrl reputation rewardPoints badges role expertiseDomains expertCredentialSummary"
    );
    if (!user) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    const posts = await Post.find({ author: user._id })
      .sort({ createdAt: -1 })
      .populate("author", "username reputation badges");

    const contribution = await getContributionSummary(String(user._id), user.role === "expert");

    return NextResponse.json({
      success: true,
      user,
      posts: await withViewerState(await withClaimVerdicts(posts), getUserIdFromRequest(req)),
      contribution,
    }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to fetch user profile" },
      { status: 500 }
    );
  }
}