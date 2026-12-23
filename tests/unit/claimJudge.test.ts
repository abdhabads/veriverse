import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SENTENCE = "The bureau said the bridge was closed on Monday for repairs.";
const ai = vi.hoisted(() => ({ judge: vi.fn() }));

vi.mock("@/lib/openai", () => ({ getOpenAIClient: () => ({ responses: { create: ai.judge } }) }));
vi.mock("@/lib/aiModeration", () => ({
  screenContentWithAI: async () => ({
    aiLabel: "safe", aiRiskScore: 5, moderationReasons: [], provider: "openai", raw: {},
    contentType: "claim", extractedClaim: null,
  }),
}));
vi.mock("@/lib/internalGrounding", () => ({
  runInternalGrounding: async () => ({ internalSummary: "", internalEvidenceAdjustment: 0, internalSources: [] }),
}));
vi.mock("@/lib/claimComponents", () => ({ ensureClaimComponents: async () => [], assignEvidenceToComponent: () => undefined }));
vi.mock("@/lib/groundedFactCheck", () => ({
  runGroundedFactCheck: async () => {
    const urls = ["https://punchng.com/a", "https://guardian.ng/b"];
    return {
      groundingStatus: "checked", groundingSummary: "s", evidenceRiskAdjustment: 0, consultedUrls: [],
      groundingSources: urls.map((url) => ({ title: "T", url, domain: new URL(url).hostname, stance: "supports", stanceEvidence: null })),
      evidenceCandidates: urls.map((url) => ({
        sourceUrl: url, domain: new URL(url).hostname, publishedAt: null, stance: "supports", stanceConfidence: 0.5,
        evidenceText: null, evidenceStart: null, evidenceEnd: null, relevanceScore: 0.7, provider: "openai",
      })),
    };
  },
}));

import { GET } from "@/app/api/claims/[id]/route";
import { evaluateContentTruthPipeline } from "@/lib/aiTruthPipeline";
import { CLAIM_JUDGE_VERSION } from "@/lib/claimJudge";
import { getJudgedExplanation } from "@/lib/claimPresentation";
import { getTrustVerdict } from "@/lib/trustPresentation";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import { connectDB } from "@/lib/mongodb";
import { defaultPageCheck } from "@/lib/sourcePageCheck";
import { excerptAround } from "@/lib/textUtils";
import GroundingCache from "@/models/GroundingCache";
import Claim from "@/models/Claim";
import TrustAssessment from "@/models/TrustAssessment";

const answer = (verdict: string, sentences = [2, 5]) => ({
  output_text: JSON.stringify({
    verdict, sentences, explanation: "Both reports say the bridge was closed.",
    questions: [{ question: "Was it closed?", answer: "Yes" }],
  }),
});
let readable = true;
let run = 0;

async function check(claim: string) {
  await GroundingCache.deleteMany({});
  const { claimId } = await evaluateContentTruthPipeline(claim);
  const rows = await TrustAssessment.find({ claim: claimId }).sort({ claimAssessmentVersion: 1 }).lean();
  return { claimId: String(claimId), rows: rows as any[], latest: rows[rows.length - 1] as any };
}

async function page(claimId: string) {
  const response = await GET(new Request("http://localhost/x"), { params: Promise.resolve({ id: claimId }) });
  return response.json();
}

describe("the claim judge on the live path", () => {
  let claim: string;

  beforeAll(async () => {
    process.env.OPENAI_TEXT_MODEL = "test";
    await connectDB();
    defaultPageCheck.readPage = async () =>
      readable ? { ok: true, title: "T", text: `Intro here. ${SENTENCE} More.` } : { ok: false, reason: "upstream_error" };
    // The older method reads both pages as support.
    defaultPageCheck.judgePages = async (_claim, pages) =>
      new Map(pages.map(({ id }) => [id, { stance: "supports" as const, quote: SENTENCE }]));
  });
  beforeEach(() => {
    readable = true;
    run += 1;
    claim = `Bridge number ${run}${Date.now()} in Kano was closed on Monday.`;
    delete process.env.CLAIM_JUDGE_ENABLED;
    ai.judge.mockReset().mockResolvedValue(answer("refuted"));
  });
  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("saves the judge's verdict and shows its explanation and quotes", async () => {
    const { claimId, latest } = await check(claim);
    expect(latest).toMatchObject({ assessmentBand: "contradicted", modelVersion: CLAIM_JUDGE_VERSION });

    const shown = await page(claimId);
    expect(shown.currentAssessment.verdict.label).toBe("Contradicted");
    expect(shown.currentAssessment.summary).toBe("The pages VeriVerse read contradict this claim.");
    expect(shown.explanation.summary).toBe("Both reports say the bridge was closed.");
    expect(shown.explanation.quotes).toEqual([
      { url: "https://punchng.com/a", domain: "punchng.com", quote: SENTENCE },
      { url: "https://guardian.ng/b", domain: "guardian.ng", quote: SENTENCE },
    ]);
    expect(JSON.stringify(shown)).not.toMatch(/overruled|questions|claim-judge/);
  });

  it("gives a post the same verdict as its claim, even after a new check", async () => {
    const { claimId } = await check(claim);
    const post = { _id: "p", status: "unverified", claimId, verificationScore: 0.9, contradictionCount: 0 };
    const label = async () => getTrustVerdict((await withClaimVerdicts([post]))[0]).label;
    expect(await label()).toBe("Contradicted");

    await TrustAssessment.create({
      ...(await TrustAssessment.findOne({ claim: claimId }).lean() as any),
      _id: new mongoose.Types.ObjectId(), claimAssessmentVersion: 2, assessmentBand: "well_supported",
    });
    expect(await label()).toBe("Contradicted"); // not current until the claim points to it
    await Claim.updateOne({ _id: claimId }, { currentAssessmentVersion: 2 });
    expect(await label()).toBe("Well Supported");
  });

  it("sets a post's risk from the verdict, not from counting sources", async () => {
    const screen = async (text: string) => {
      await GroundingCache.deleteMany({});
      const result = await evaluateContentTruthPipeline(text);
      return { ...result, cached: await evaluateContentTruthPipeline(text) };
    };
    const refuted = await screen(claim);
    expect(refuted).toMatchObject({ aiLabel: "high_risk", claimVerdict: { band: "contradicted", confidence: "moderate" } });
    expect(refuted.moderationReasons).toContain("Grounding found contradictory evidence");

    // Every source is read as against the claim, but the judge supports it.
    const readsSupport = defaultPageCheck.judgePages;
    defaultPageCheck.judgePages = async (_claim, pages) =>
      new Map(pages.map(({ id }) => [id, { stance: "contradicts" as const, quote: SENTENCE }]));
    try {
      ai.judge.mockResolvedValue(answer("supported"));
      const supported = await screen(`${claim} Again.`);
      expect(supported).toMatchObject({ aiLabel: "safe", contradictionCount: 2, moderationReasons: [] });
      expect(supported.cached).toMatchObject({ aiLabel: "safe", moderationReasons: [] });

      process.env.CLAIM_JUDGE_ENABLED = "false";
      expect(await screen(`${claim} Without the judge.`)).toMatchObject({ aiLabel: "high_risk", claimVerdict: null });
    } finally {
      defaultPageCheck.judgePages = readsSupport;
    }
  });

  it("needs two publishers for Well Supported", async () => {
    ai.judge.mockResolvedValue(answer("supported"));
    expect((await check(claim)).latest.assessmentBand).toBe("well_supported");
    ai.judge.mockResolvedValue(answer("supported", [2]));
    expect((await check(`${claim} Officially.`)).latest.assessmentBand).toBe("weakly_supported");
  });

  it("uses the older method when the judge fails, and upgrades at the next check", async () => {
    ai.judge.mockRejectedValue(new Error("down"));
    const first = await check(claim);
    expect(first.latest).toMatchObject({ assessmentBand: "weakly_supported", modelVersion: "trust-assessment-v3", judgement: null });
    expect((await page(first.claimId)).explanation.quotes).toBeUndefined();

    ai.judge.mockReset().mockResolvedValue(answer("refuted"));
    const second = await check(claim);
    expect(second.rows).toHaveLength(2);
    expect(second.latest).toMatchObject({ claimAssessmentVersion: 2, assessmentBand: "contradicted" });

    expect((await check(claim)).rows).toHaveLength(2);
  }, 15_000);

  it("can be switched off", async () => {
    process.env.CLAIM_JUDGE_ENABLED = "false";
    expect((await check(claim)).latest.modelVersion).toBe("trust-assessment-v3");
    expect(ai.judge).not.toHaveBeenCalled();
  });

  it("does not lose a verdict when pages cannot be opened later", async () => {
    await check(claim);
    readable = false;
    const later = await check(claim);
    expect(later.latest).toMatchObject({ assessmentBand: "contradicted", modelVersion: CLAIM_JUDGE_VERSION });
  });

  it("does not lose a verdict when the judge later fails or cannot settle it", async () => {
    await check(claim);
    ai.judge.mockResolvedValue(answer("not_enough", []));
    expect((await check(claim)).rows).toHaveLength(1);
    ai.judge.mockRejectedValue(new Error("down"));
    expect((await check(claim)).rows).toHaveLength(1);
  }, 15_000);

  it("gives no answer for a new claim when no page can be opened", async () => {
    readable = false;
    const { latest } = await check(claim);
    expect(latest.assessmentBand).toBe("insufficient_evidence");
    expect(ai.judge).not.toHaveBeenCalled();
  });
});

describe("what people see", () => {
  it("does not show reasoning for a verdict that was overruled", () => {
    const shown = getJudgedExplanation(
      { explanation: "This is false.", overruled: "said refuted from one unrecognised site", quotes: [] },
      "claim"
    );
    expect(shown.summary).not.toContain("false");
    expect(shown.summary).toContain("not enough recognised");
  });

  it("removes sentence numbers but keeps years", () => {
    const shown = getJudgedExplanation(
      { explanation: "Punch reports 1,985,284 in 2025 [15], and TheCable agrees [25, 29]. NACA said so [56-60] [sic]." }, "c"
    );
    expect(shown.summary).toBe("Punch reports 1,985,284 in 2025, and TheCable agrees. NACA said so [sic].");
  });

  it("puts the quotes that say most first and drops empty ones", () => {
    const quote = (text: string, n: number) => ({ url: `https://a.com/${n}`, domain: "a.com", quote: text });
    const shown = getJudgedExplanation({
      explanation: "Nigeria ranks 15th in oil production; the top five are the US, Saudi Arabia, Russia, Canada and Iran.",
      quotes: [
        quote("Countries just above and below.", 1),
        quote("The top five in oil production are the US, Saudi Arabia, Russia, Canada and Iran.", 2),
        quote("Nigeria ranks 15th in the world for oil production.", 3),
      ],
    }, "Nigeria is the fifth largest oil producer in the world");
    expect(shown.quotes?.map(({ url }) => url.slice(-1))).toEqual(["2", "3"]);
  });

  it("drops links that are not web addresses", () => {
    const quotes = [{ url: "javascript:alert(1)", domain: "x", quote: "q" }];
    expect(getJudgedExplanation({ explanation: "e", quotes }, "c").quotes).toEqual([]);
  });

  it("cuts a long quote around the part that matters", () => {
    const menu = "Home About Contact Login ".repeat(40);
    const cut = excerptAround(`${menu}Inflation in Nigeria was 24.5% in May 2026. ${menu}`, "Nigeria inflation May 2026", 120);
    expect(cut).toContain("Inflation in Nigeria was 24.5% in May 2026.");
    expect(cut.length).toBeLessThan(130);
    expect(cut.startsWith("... ") && cut.endsWith(" ...")).toBe(true);
    expect(excerptAround("Short quote.", "x", 120)).toBe("Short quote.");
  });
});
