import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { withViewerState } from "@/lib/viewerPostState";
import { connectDB } from "@/lib/mongodb";
import SavedPost from "@/models/SavedPost";
import { getUserFromRequest } from "@/lib/auth";

export async function GET(req: Request) {
  try {
    await connectDB();
    const user = await getUserFromRequest(req);
    if (!user) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const saved = await SavedPost.find({ user: user._id })
      .populate({
        path: "post",
        populate: {
          path: "author",
          select: "username reputation",
        },
      })
      .sort({ createdAt: -1 });

    const posts = await withViewerState(
      await withClaimVerdicts(saved.map((item) => item.post)),
      String(user._id)
    );

    return NextResponse.json({
      success: true,
      saved: saved.map((item, index) => ({ ...item.toObject(), post: posts[index] })),
    });
  } catch {
    return NextResponse.json({ success: false, message: "Failed to fetch saved posts" }, { status: 500 });
  }
}
