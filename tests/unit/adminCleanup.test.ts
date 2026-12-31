import { afterAll, beforeAll, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { GET, POST } from "@/app/api/admin/cleanup/route";
import AuditLog from "@/models/AuditLog";
import Post from "@/models/Post";
import Report from "@/models/Report";
import User from "@/models/User";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const users: Record<string, mongoose.Types.ObjectId> = {};
const posts: Record<string, mongoose.Types.ObjectId> = {};

async function addUser(name: string, extra = {}) {
  const _id = new mongoose.Types.ObjectId();
  users[name] = _id;
  await User.create({ _id, username: `${name}_${_id}`.slice(0, 30), email: `${_id}@test.com`, password: "not_a_real_hash", ...extra });
}
async function addPost(name: string, extra = {}) {
  posts[name] = (
    await Post.create({
      author: users.author, content: `${name} ${users.author}`, status: "flagged", aiLabel: "safe",
      groundingStatus: "insufficient_evidence", accurateVotes: 3, ...extra,
    })
  )._id;
}
const request = (who: string | null, body?: unknown) =>
  new Request("http://localhost/api/admin/cleanup", {
    method: body ? "POST" : "GET",
    headers: who ? { authorization: `Bearer ${jwt.sign({ id: users[who] }, process.env.JWT_SECRET!)}` } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
const names = (rows: { _id: string }[], from: Record<string, mongoose.Types.ObjectId>) =>
  Object.keys(from).filter((name) => rows.some((row) => row._id === String(from[name]))).sort();

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
  await addUser("admin", { role: "admin" });
  await addUser("author");
  await addUser("locked", { riskScore: 12, suspiciousFlags: 6 });
  await addUser("nearly", { riskScore: 8 });
  await addPost("opinion");
  await addPost("risky", { aiLabel: "suspicious" });
  await addPost("contradicted", { contradictionCount: 2 });
  await addPost("sensitive", { needsExpertReview: true });
  await addPost("moderated");
  await addPost("reported");
  await addPost("already_fine", { status: "unverified" });
  await AuditLog.create({ actor: users.admin, actorRole: "admin", actionType: "report_flag_post", targetPost: posts.moderated });
  await Report.create({ reporter: users.locked, post: posts.reported, reason: "abuse" });
});
afterAll(async () => {
  const ids = Object.values(users);
  await Promise.all([
    Post.deleteMany({ author: users.author }),
    User.deleteMany({ _id: { $in: ids } }),
    AuditLog.deleteMany({ actor: users.admin }),
    Report.deleteMany({ reporter: { $in: ids } }),
  ]);
  await mongoose.disconnect();
});

it("is for admins only", async () => {
  for (const who of [null, "author"]) {
    expect((await GET(request(who))).status).toBeGreaterThanOrEqual(401);
    expect((await POST(request(who, { userIds: [String(users.locked)] }))).status).toBeGreaterThanOrEqual(401);
  }
  expect((await User.findById(users.locked))!.riskScore).toBe(12);
});

it("lists only locked voters and flags that only the old rule can explain", async () => {
  const body = await (await GET(request("admin"))).json();
  expect(names(body.lockedVoters, users)).toEqual(["locked"]);
  expect(names(body.oldFlags, posts)).toEqual(["opinion"]);
  expect(JSON.stringify(body)).not.toMatch(/password|@test\.com/);
});

it("changes only what qualifies, even when asked for more, and records it", async () => {
  const res = await POST(
    request("admin", {
      userIds: [users.locked, users.nearly].map(String),
      postIds: Object.values(posts).map(String),
    })
  );
  expect(await res.json()).toMatchObject({ unlocked: 1, cleared: 1 });
  expect((await User.findById(users.locked))!).toMatchObject({ riskScore: 0, suspiciousFlags: 6 });
  expect((await User.findById(users.nearly))!.riskScore).toBe(8);
  expect((await Post.findById(posts.opinion))!).toMatchObject({ status: "unverified", accurateVotes: 3 });
  for (const name of ["risky", "contradicted", "sensitive", "moderated", "reported"]) {
    expect((await Post.findById(posts[name]))!.status, name).toBe("flagged");
  }
  const log = await AuditLog.find({ actor: users.admin, actionType: /unlocked|cleared/ }).sort({ actionType: 1 });
  expect(log.map((row) => row.actionType)).toEqual(["admin_flag_cleared", "admin_voting_unlocked"]);
  const again = await POST(request("admin", { userIds: [String(users.locked)], postIds: [String(posts.opinion)] }));
  expect(await again.json()).toMatchObject({ unlocked: 0, cleared: 0 });
});

it("refuses a selection it can't read", async () => {
  for (const body of [{}, { userIds: ["x"] }, { postIds: "all" }, { userIds: [{ $ne: null }] }]) {
    expect((await POST(request("admin", body))).status).toBe(400);
  }
});
