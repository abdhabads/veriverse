// Real local test MongoDB, same pattern as trendingClaimsIntegration.test.ts.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

const ai = vi.hoisted(() => ({ classify: vi.fn(), search: vi.fn() }));
vi.mock("@/lib/openai", () => ({
  getOpenAIClient: () => ({
    moderations: { create: async () => ({ results: [{ flagged: false, categories: {}, category_scores: {} }] }) },
    responses: { create: ai.classify },
  }),
}));
vi.mock("@/lib/groundedFactCheck", () => ({ runGroundedFactCheck: ai.search }));

import { PATCH } from "@/app/api/posts/[id]/route";
import { POST } from "@/app/api/posts/route";
import { getTrustVerdict } from "@/lib/trustPresentation";
import GroundingCache from "@/models/GroundingCache";
import Post from "@/models/Post";
import User from "@/models/User";

const uri = process.env.MONGO_URI;
process.env.JWT_SECRET ||= "test-only-secret";
const id = new mongoose.Types.ObjectId();
const request = (method: string, content: string) =>
  new Request("http://localhost/api/posts", {
    method,
    headers: { authorization: `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET!)}` },
    body: JSON.stringify({ content }),
  });
const answer = (contentType: string, baseRiskScore = 0) => ({
  output_text: JSON.stringify({ baseRiskScore, reasons: [], contentType, extractedClaim: null }),
});

beforeAll(async () => {
  if (!uri) throw new Error("MONGO_URI is not set");
  process.env.OPENAI_TEXT_MODEL = "test";
  await mongoose.connect(uri);
  await User.create({ _id: id, username: `opinion_${id}`, email: `${id}@test.com`, password: "not_a_real_hash" });
});
beforeEach(() => {
  ai.search.mockReset();
  ai.classify.mockReset().mockResolvedValue(answer("opinion"));
});
afterAll(async () => {
  await Post.deleteMany({ author: id });
  await User.deleteOne({ _id: id });
  await GroundingCache.deleteMany({ contentPreview: new RegExp(String(id)) });
  await mongoose.disconnect();
});

it("neither flags, searches for, nor sends an opinion to an expert", async () => {
  // "government" would otherwise send any post to an expert.
  const res = await POST(request("POST", `I love how friendly the government office was today. ${id}`));
  const { post } = await res.json();
  expect(res.status).toBe(201);
  expect(post).toMatchObject({ status: "unverified", contentType: "opinion", needsExpertReview: false, claimId: null });
  expect(getTrustVerdict(post).label).toBe("Opinion");
  expect(ai.search).not.toHaveBeenCalled();
});

it("clears an old flag, and updates the type, when the author edits an opinion", async () => {
  const old = await Post.create({
    author: id, content: `In my opinion the new design looks great. ${id}`, status: "flagged",
    aiLabel: "safe", groundingStatus: "insufficient_evidence", contentType: "claim",
  });
  const res = await PATCH(request("PATCH", `In my opinion, the new design looks great! ${id}`), {
    params: Promise.resolve({ id: String(old._id) }),
  });
  expect(res.status).toBe(200);
  expect(await Post.findById(old._id).lean()).toMatchObject({ status: "unverified", contentType: "opinion" });
});
