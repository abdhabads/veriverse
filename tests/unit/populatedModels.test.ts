// These routes populate models they don't import. The rows are written with the
// plain driver, so this file loads no model the routes wouldn't load themselves.
import { afterAll, beforeAll, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { GET as getAudit } from "@/app/api/admin/audit/route";
import { GET as getAppeals } from "@/app/api/admin/appeals/route";
import { GET as getReports } from "@/app/api/admin/reports/route";
import { GET as getMyAppeals } from "@/app/api/appeals/me/route";
import { GET as getRewards } from "@/app/api/rewards/route";
import { GET as getSaved } from "@/app/api/saved/route";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const admin = new mongoose.Types.ObjectId();
const post = new mongoose.Types.ObjectId();
const users = () => mongoose.connection.db!.collection("users");
const logs = () => mongoose.connection.db!.collection("auditlogs");
const posts = () => mongoose.connection.db!.collection("posts");

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
  await users().insertOne({ _id: admin, username: `a_${admin}`, email: `${admin}@test.com`, role: "admin", moderationStatus: "active", createdAt: new Date() });
  await posts().insertOne({ _id: post, author: admin, content: "sample", status: "false", createdAt: new Date() });
  await logs().insertOne({ actor: admin, actorRole: "admin", actionType: "expert_false", targetPost: post, note: "A note.", createdAt: new Date() });
});
afterAll(async () => {
  await Promise.all([users().deleteOne({ _id: admin }), posts().deleteOne({ _id: post }), logs().deleteMany({ actor: admin })]);
  await mongoose.disconnect();
});

const request = () =>
  new Request("http://localhost/api", { headers: { authorization: `Bearer ${jwt.sign({ id: admin }, process.env.JWT_SECRET!)}` } });

it.each([
  ["audit log", getAudit],
  ["admin appeals", getAppeals],
  ["admin reports", getReports],
  ["my appeals", getMyAppeals],
  ["rewards", getRewards],
  ["saved posts", getSaved],
])("loads the %s", async (_name, GET) => {
  expect((await GET(request())).status).toBe(200);
});

it("shows the post and the note in the audit log", async () => {
  const { logs: rows } = await (await getAudit(request())).json();
  expect(rows.find((row: { note: string; actor: { _id: string } }) => row.actor?._id === String(admin))).toMatchObject({
    note: "A note.", targetPost: { content: "sample" },
  });
});
