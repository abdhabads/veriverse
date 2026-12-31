// Real local test MongoDB, same pattern as adminCleanup.test.ts.
import { afterAll, beforeAll, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { PATCH } from "@/app/api/expert/review/[id]/route";
import { markNotAClaim } from "@/lib/markNotAClaim";
import AuditLog from "@/models/AuditLog";
import Notification from "@/models/Notification";
import Post from "@/models/Post";
import PostTrustSnapshot from "@/models/PostTrustSnapshot";
import ReputationLog from "@/models/ReputationLog";
import TrustEvent from "@/models/TrustEvent";
import User from "@/models/User";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const users: Record<string, mongoose.Types.ObjectId> = {};
const postIds: mongoose.Types.ObjectId[] = [];

async function addUser(name: string, extra = {}) {
  const _id = new mongoose.Types.ObjectId();
  users[name] = _id;
  await User.create({ _id, username: `${name}_${_id}`.slice(0, 30), email: `${_id}@test.com`, password: "not_a_real_hash", ...extra });
}
async function addPost(extra = {}) {
  const post = await Post.create({
    author: users.author, content: "marriage means two people becoming one", status: "under_expert_review",
    aiLabel: "needs_review", aiRiskScore: 45, needsExpertReview: true, contradictionCount: 1, supportCount: 1,
    groundingStatus: "checked", groundingSummary: "One each way.", moderationReasons: ["Grounding found contradictory evidence"],
    accurateVotes: 2, claimId: new mongoose.Types.ObjectId(), ...extra,
  });
  postIds.push(post._id);
  return post;
}
const review = (who: string, id: unknown, decision = "not_a_claim", note?: unknown) =>
  PATCH(
    new Request("http://localhost/api/expert/review/x", {
      method: "PATCH",
      headers: { authorization: `Bearer ${jwt.sign({ id: users[who] }, process.env.JWT_SECRET!)}` },
      body: JSON.stringify({ decision, note }),
    }),
    { params: Promise.resolve({ id: String(id) }) }
  );

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
  await addUser("author", { reputation: 3 });
  await addUser("expert", { role: "expert" });
});
afterAll(async () => {
  const post = { $in: postIds };
  await Promise.all([
    Post.deleteMany({ _id: post }),
    User.deleteMany({ _id: { $in: Object.values(users) } }),
    AuditLog.deleteMany({ targetPost: post }),
    Notification.deleteMany({ referencePost: post }),
    PostTrustSnapshot.deleteMany({ post }),
    ReputationLog.deleteMany({ referencePost: post }),
    TrustEvent.deleteMany({ post }),
  ]);
  await mongoose.disconnect();
});

it("closes the review as an opinion, keeping votes, reputation and history", async () => {
  const { _id } = await addPost();
  expect((await review("author", _id)).status).toBe(403);
  expect((await review("expert", _id, "not_a_claim", " It is a saying. ")).status).toBe(200);

  const post = await Post.findById(_id);
  expect(post).toMatchObject({
    status: "unverified", contentType: "opinion", needsExpertReview: false, claimId: null, aiRiskScore: 0,
    contradictionCount: 0, supportCount: 0, groundingStatus: "not_checked", accurateVotes: 2,
    finalized: false, expertReviewedBy: null, trustDecisionVersion: 2,
  });
  expect((await User.findById(users.author))!.reputation).toBe(3);
  expect(await ReputationLog.countDocuments({ referencePost: _id })).toBe(0);
  expect(await PostTrustSnapshot.findOne({ post: _id })).toMatchObject({ status: "under_expert_review", aiRiskScore: 45 });
  expect(await AuditLog.findOne({ targetPost: _id })).toMatchObject({
    actionType: "expert_not_a_claim", note: "Expert review: not a factual claim. It is a saying.",
  });
  expect(await Notification.countDocuments({ user: users.author, referencePost: _id })).toBe(1);

  expect((await review("expert", _id)).status).toBe(400);
  expect(await Notification.countDocuments({ referencePost: _id })).toBe(1);
});

it("works on a flagged post that is waiting for an expert", async () => {
  const { _id } = await addPost({ status: "flagged", aiLabel: "high_risk" });
  expect((await review("expert", _id)).status).toBe(200);
  expect((await Post.findById(_id))!.status).toBe("unverified");
});

it("leaves a post under appeal, or edited since it was opened, alone", async () => {
  const appealed = await addPost({ status: "under_appeal_review" });
  expect((await review("expert", appealed._id)).status).toBe(409);
  expect((await Post.findById(appealed._id))!.status).toBe("under_appeal_review");

  const stale = await addPost();
  await new Promise((done) => setTimeout(done, 5));
  await Post.updateOne({ _id: stale._id }, { $set: { content: "The earth is flat" } });
  expect(await markNotAClaim(stale, { _id: users.expert, role: "expert" }, "")).toBeNull();
  expect((await Post.findById(stale._id))!.contentType).toBe("claim");
});

it("still lets an expert mark a claim false, and keeps the note", async () => {
  const { _id } = await addPost();
  expect((await review("expert", _id, "false", " NASA says otherwise. ")).status).toBe(200);
  expect(await AuditLog.findOne({ targetPost: _id })).toMatchObject({
    actionType: "expert_false", note: "Expert review completed with decision: false. NASA says otherwise.",
  });
  expect(await Post.findById(_id)).toMatchObject({ status: "false", finalized: true });
  expect((await User.findById(users.author))!.reputation).toBe(-4);
});

it("records a decision whose note is missing, too long or not text", async () => {
  for (const [note, length] of [[undefined, 48], ["x".repeat(3000), 1000], [{ $ne: 1 }, 48]] as const) {
    const { _id } = await addPost();
    expect((await review("expert", _id, "disputed", note)).status).toBe(200);
    expect((await AuditLog.findOne({ targetPost: _id }))!.note).toHaveLength(length);
  }
});
