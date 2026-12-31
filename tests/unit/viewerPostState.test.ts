// Real local test MongoDB, same pattern as trendingClaimsIntegration.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Like from "@/models/Like";
import Post from "@/models/Post";
import Repost from "@/models/Repost";
import SavedPost from "@/models/SavedPost";
import User from "@/models/User";
import Vote from "@/models/Vote";
import { POST as voteRoute } from "@/app/api/posts/[id]/vote/route";
import { GET as detailRoute } from "@/app/api/posts/[id]/detail/route";
import { GET as feedRoute } from "@/app/api/posts/route";
import { GET as profileRoute } from "@/app/api/users/[username]/route";
import { withViewerState } from "@/lib/viewerPostState";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const users: mongoose.Types.ObjectId[] = [];
const posts: mongoose.Types.ObjectId[] = [];

async function makeUser() {
  const id = new mongoose.Types.ObjectId();
  const user = await User.create({
    _id: id,
    username: `viewer_${id}`,
    email: `viewer_${id}@test.com`,
    password: "hashed_password_not_real",
    createdAt: new Date(Date.now() - 86_400_000),
  });
  users.push(id);
  return user;
}

async function makePost(author: { _id: unknown }) {
  const post = await Post.create({ author: author._id, content: `Viewer state ${new mongoose.Types.ObjectId()}` });
  posts.push(post._id);
  return post;
}

const request = (user: { _id: unknown } | null, body?: unknown) =>
  new Request("http://localhost/api/test", {
    method: body ? "POST" : "GET",
    headers: user ? { authorization: `Bearer ${jwt.sign({ id: user._id }, process.env.JWT_SECRET!)}` } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });

let author: Awaited<ReturnType<typeof makeUser>>;
let voter: Awaited<ReturnType<typeof makeUser>>;
let post: Awaited<ReturnType<typeof makePost>>;

const cast = async (voteType: string) => {
  // Past the 15 second pause between votes, which is not what is tested here.
  await User.updateOne({ _id: voter._id }, { lastVoteAt: null });
  const res = await voteRoute(request(voter, { voteType }), params(post._id));
  return { status: res.status, body: await res.json() };
};
const risk = async () => (await User.findById(voter._id))!.riskScore;

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
});
beforeEach(async () => {
  author = await makeUser();
  voter = await makeUser();
  post = await makePost(author);
});
afterAll(async () => {
  const mine = { post: { $in: posts } };
  await Promise.all([Vote, Like, SavedPost, Repost].map((model) => model.deleteMany(mine)));
  await Post.deleteMany({ _id: { $in: posts } });
  await User.deleteMany({ _id: { $in: users } });
  await mongoose.disconnect();
});

describe("withViewerState", () => {
  it("reports only what this person did, on the right post", async () => {
    const other = await makePost(author);
    await Vote.create({ post: post._id, user: voter._id, voteType: "inaccurate" });
    await Like.create({ post: other._id, user: voter._id });
    await SavedPost.create({ post: post._id, user: voter._id });
    await Vote.create({ post: other._id, user: author._id, voteType: "accurate" });

    const [first, second] = await withViewerState([post, other], String(voter._id));
    expect(first.viewer).toEqual({ vote: "inaccurate", liked: false, saved: true, reposted: false });
    expect(second.viewer).toEqual({ vote: null, liked: true, saved: false, reposted: false });
  });

  it("leaves posts alone when signed out, and copes with a missing post", async () => {
    expect((await withViewerState([post], null))[0]).toBe(post);
    expect(await withViewerState([null], String(voter._id))).toEqual([null]);
  });
});

describe("the vote reaches every reader", () => {
  it("shows in the feed, the post and the profile, and never when signed out", async () => {
    await Vote.create({ post: post._id, user: voter._id, voteType: "accurate" });
    const read = async (user: typeof voter | null) => {
      const same = (item: { _id: string }) => item._id === String(post._id);
      const feed = await (await feedRoute(request(user))).json();
      const detail = await detailRoute(request(user), params(post._id));
      const profile = await profileRoute(request(user), { params: Promise.resolve({ username: author.username }) });
      expect(detail.headers.get("cache-control")).toBe("private, no-store");
      expect(profile.headers.get("cache-control")).toBe("private, no-store");
      return [feed.posts.find(same), (await detail.json()).post, (await profile.json()).posts.find(same)].map((item) => item.viewer?.vote);
    };
    expect(await read(voter)).toEqual(["accurate", "accurate", "accurate"]);
    expect(await read(null)).toEqual([undefined, undefined, undefined]);
  });
});

describe("POST /api/posts/[id]/vote", () => {
  it("answers with the vote and the author's details", async () => {
    const { status, body } = await cast("accurate");
    expect(status).toBe(200);
    expect(body.post.viewer.vote).toBe("accurate");
    expect(body.post.author.username).toBe(author.username);
    expect(body.post.accurateVotes).toBe(1);
  });

  it("never locks an account out for repeating the same vote", async () => {
    await cast("accurate");
    for (let i = 0; i < 6; i++) {
      const { status, body } = await cast("accurate");
      expect(status).toBe(409);
      expect(body.voteType).toBe("accurate");
    }
    expect(await risk()).toBe(0);
    expect((await Post.findById(post._id))!.accurateVotes).toBe(1);
  });

  it("still counts an attempt to cast a different second vote", async () => {
    await cast("accurate");
    const { status, body } = await cast("inaccurate");
    expect(status).toBe(409);
    expect(body.voteType).toBe("accurate");
    expect(await risk()).toBe(2);
    expect((await Post.findById(post._id))!.inaccurateVotes).toBe(0);
  });
});
