import { NextResponse } from "next/server";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { getUserIdFromRequest } from "@/lib/auth";
import { withViewerState } from "@/lib/viewerPostState";
import { connectDB } from "@/lib/mongodb";
import Post from "@/models/Post";
import Comment from "@/models/Comment";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(req: Request, context: RouteContext) {
  try {
    await connectDB();
    const { id } = await context.params;

    const post = await Post.findById(id).populate("author", "username reputation");
    if (!post) {
      return NextResponse.json(
        { success: false, message: "Post not found" },
        { status: 404 }
      );
    }

    const comments = await Comment.find({ post: id })
      .populate("author", "username reputation")
      .sort({ createdAt: -1 });

    return NextResponse.json({
      success: true,
      post: (await withViewerState(await withClaimVerdicts([post]), getUserIdFromRequest(req)))[0],
      comments,
    }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "Failed to fetch post detail" },
      { status: 500 }
    );
  }
}