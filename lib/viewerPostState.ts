// Adds what the signed-in person already did with each post (`viewer`), so a
// client can show their vote and stop offering a second one. Signed-out
// requests get the posts unchanged. Responses that use this are personal to
// one person and must not be stored in a shared cache.
import { logEvent } from "@/lib/logger";
import Like from "@/models/Like";
import Repost from "@/models/Repost";
import SavedPost from "@/models/SavedPost";
import Vote from "@/models/Vote";

export type ViewerPostState = {
  vote: "accurate" | "inaccurate" | null;
  liked: boolean;
  saved: boolean;
  reposted: boolean;
};

/* eslint-disable @typescript-eslint/no-explicit-any -- posts arrive as documents or plain objects */
export async function withViewerState(posts: any[], viewerId: string | null): Promise<any[]> {
  if (!viewerId) return posts;
  const plain = posts.map((post) => (typeof post?.toObject === "function" ? post.toObject() : post));
  const postIds = plain.flatMap((post) => (post?._id ? [post._id] : []));
  if (postIds.length === 0) return plain;

  try {
    const mine = { user: viewerId, post: { $in: postIds } };
    const [votes, likes, saves, reposts] = await Promise.all([
      Vote.find(mine).select("post voteType").lean(),
      Like.find(mine).select("post").lean(),
      SavedPost.find(mine).select("post").lean(),
      Repost.find(mine).select("post").lean(),
    ]);
    const voteByPost = new Map(votes.map((row: any) => [String(row.post), row.voteType]));
    const idsOf = (rows: any[]) => new Set(rows.map((row) => String(row.post)));
    const [liked, saved, reposted] = [likes, saves, reposts].map(idsOf);

    return plain.map((post) => {
      if (!post?._id) return post;
      const id = String(post._id);
      const viewer: ViewerPostState = {
        vote: voteByPost.get(id) ?? null,
        liked: liked.has(id),
        saved: saved.has(id),
        reposted: reposted.has(id),
      };
      return { ...post, viewer };
    });
  } catch (error) {
    // Posts still load; the client just can't show what was done before.
    logEvent("VIEWER_POST_STATE_FAILED", {
      error: error instanceof Error ? error.message : String(error),
    });
    return plain;
  }
}
