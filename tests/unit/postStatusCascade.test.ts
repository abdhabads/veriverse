import { describe, it, expect } from "vitest";
import { determinePostStatus } from "@/lib/postStatusCascade";

const base = {
  aiLabel: "suspicious" as const,
  contradictionCount: 0,
  groundingConfidence: 100,
  groundingStatus: "checked" as const,
  verificationScore: 0.84,
  needsExpertReview: false,
};

describe("determinePostStatus - evidence de-escalation override", () => {
  it("de-escalates suspicious + strong evidence + 0 contradictions + confident grounding to unverified", () => {
    const result = determinePostStatus(base);
    expect(result.status).toBe("unverified");
    expect(result.evidenceDeescalationApplied).toBe(true);
    expect(result.contradictionForcingApplied).toBe(false);
  });

  it("still flags suspicious + strong evidence with a single contradiction", () => {
    const result = determinePostStatus({
      ...base,
      contradictionCount: 1,
    });
    expect(result.status).toBe("flagged");
    expect(result.evidenceDeescalationApplied).toBe(false);
  });

  it("still flags suspicious when grounding confidence is below 60", () => {
    const result = determinePostStatus({
      ...base,
      groundingConfidence: 59,
    });
    expect(result.status).toBe("flagged");
    expect(result.evidenceDeescalationApplied).toBe(false);
  });

  it("still flags suspicious when groundingStatus is insufficient_evidence", () => {
    const result = determinePostStatus({
      ...base,
      groundingStatus: "insufficient_evidence",
    });
    expect(result.status).toBe("flagged");
    expect(result.evidenceDeescalationApplied).toBe(false);
  });

  it("does not apply the override to high_risk posts, even with strong evidence", () => {
    const result = determinePostStatus({
      ...base,
      aiLabel: "high_risk",
    });
    expect(result.status).toBe("flagged");
    expect(result.evidenceDeescalationApplied).toBe(false);
  });

  it("still forces flagged on strong contradiction evidence, regardless of verification score", () => {
    const result = determinePostStatus({
      ...base,
      contradictionCount: 3,
      groundingConfidence: 90, // 0.9 confidence -> forcing threshold
    });
    expect(result.status).toBe("flagged");
    expect(result.contradictionForcingApplied).toBe(true);
    expect(result.evidenceDeescalationApplied).toBe(false);
  });

  it("still routes to expert review for a sensitive-topic post, even with strong evidence", () => {
    const result = determinePostStatus({
      ...base,
      needsExpertReview: true,
    });
    expect(result.status).toBe("under_expert_review");
    expect(result.evidenceDeescalationApplied).toBe(false);
  });
});

describe("determinePostStatus - when the claim judge has decided", () => {
  // Source counts that used to force a flag.
  const countsAgainst = { ...base, aiLabel: "safe" as const, contradictionCount: 3, groundingConfidence: 95 };
  const judged = (
    band: "well_supported" | "weakly_supported" | "contested" | "contradicted" | "insufficient_evidence",
    overrides: Partial<Parameters<typeof determinePostStatus>[0]> = {},
    confidence: "moderate" | "low" = "moderate"
  ) => determinePostStatus({ ...countsAgainst, claimVerdict: { band, confidence }, ...overrides }).status;

  it("does not flag a supported claim because sources were counted against it", () => {
    expect(determinePostStatus(countsAgainst).status).toBe("flagged");
    expect(judged("well_supported")).toBe("unverified");
    expect(judged("weakly_supported", { aiLabel: "suspicious" })).toBe("unverified");
  });

  it("flags a contradicted claim, even when no source was counted against it", () => {
    expect(judged("contradicted", { contradictionCount: 0 })).toBe("flagged");
  });

  it("asks a person when evidence is thin or on both sides", () => {
    expect(judged("contradicted", {}, "low")).toBe("under_expert_review");
    expect(judged("contested")).toBe("under_expert_review");
  });

  it("does not flag a post only because the evidence is not enough", () => {
    expect(judged("insufficient_evidence")).toBe("unverified");
    expect(determinePostStatus({ ...base, aiLabel: "safe", groundingStatus: "insufficient_evidence" }).status).toBe("unverified");
  });

  it("keeps the flags for risky content and review for sensitive topics", () => {
    expect(judged("well_supported", { aiLabel: "high_risk" })).toBe("flagged");
    expect(judged("insufficient_evidence", { aiLabel: "suspicious" })).toBe("flagged");
    expect(judged("well_supported", { needsExpertReview: true })).toBe("under_expert_review");
  });
});
