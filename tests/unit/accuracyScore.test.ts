import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GroundingResult } from "@/lib/groundedFactCheck";
import type { AssessmentBand } from "@/lib/trustAssessment";
import { ClaimResult, HumanLabel, keepConfirmed, parseClaims, parseCsv, rate, summarize } from "@/scripts/accuracy/score";

function result(label: HumanLabel, band: AssessmentBand | null): ClaimResult {
  return {
    claim: {
      id: "X", claim: "c", label, humanVerdict: label, topic: "", publisher: "",
      publishedDate: "", url: "https://example.com",
    },
    mode: "open", band, sources: [], seconds: 1, error: band ? null : "failed",
  };
}

describe("summarize", () => {
  const summary = summarize([
    result("true", "well_supported"),
    result("true", "weakly_supported"),
    result("true", "contradicted"),
    result("true", "insufficient_evidence"),
    result("false", "contradicted"),
    result("false", "well_supported"),
    result("false", "contested"),
    result("mixed", "contested"),
    result("mixed", "contradicted"),
    result("true", null),
  ]);

  it("keeps holding back separate from being wrong", () => {
    expect(summary.answered).toMatchObject({ count: 5, total: 7 });
    expect(summary.accuracyWhenAnswered).toMatchObject({ count: 3, total: 5 });
    expect(summary.rightOverall).toMatchObject({ count: 3, total: 7 });
    expect(summary.wrongSide).toHaveLength(2);
  });

  it("reports true and false claims separately", () => {
    expect(summary.trueClaimsRight).toMatchObject({ count: 2, total: 4 });
    expect(summary.falseClaimsRight).toMatchObject({ count: 1, total: 3 });
  });

  it("does not score mixed claims or failed checks", () => {
    expect(summary.scored).toBe(7);
    expect(summary.failed).toBe(1);
    expect(summary.mixedOutcomes).toEqual({ true: 0, false: 1, mixed: 1, none: 0 });
  });
});

describe("rate", () => {
  it("gives the standard Wilson range", () => {
    const { low, high } = rate(8, 10);
    expect(low).toBeCloseTo(0.49, 2);
    expect(high).toBeCloseTo(0.943, 2);
  });
  it("never claims certainty from a perfect small sample", () => {
    expect(rate(10, 10).low).toBeLessThan(0.75);
  });
});

describe("the claims file", () => {
  it("reads quotes and commas inside cells", () => {
    expect(parseCsv('a,b\r\n"x, ""y""",z\r\n')).toEqual([{ a: 'x, "y"', b: "z" }]);
  });
  it("is valid and balanced", () => {
    const claims = parseClaims(readFileSync("benchmark/pilot-claims.csv", "utf8"));
    const count = (label: HumanLabel) => claims.filter((claim) => claim.label === label).length;
    expect([count("true"), count("false"), count("mixed")]).toEqual([10, 10, 4]);
    expect(new Set(claims.map((claim) => claim.claim)).size).toBe(24);
  });
  it("rejects an unknown label", () => {
    expect(() => parseClaims("id,claim,label,url\n1,c,maybe,https://a.com")).toThrow("label");
  });
});

describe("keepConfirmed", () => {
  it("drops sources without a quote from their own page, keeping both lists in step", () => {
    const grounding = {
      groundingSources: [
        { domain: "a.org", stance: "contradicts", stanceEvidence: null },
        { domain: "b.org", stance: "supports", stanceEvidence: "An exact quote." },
      ],
      evidenceCandidates: [{ domain: "a.org" }, { domain: "b.org" }],
    } as unknown as GroundingResult;
    const kept = keepConfirmed(grounding);
    expect(kept.groundingSources.map((source) => source.domain)).toEqual(["b.org"]);
    expect(kept.evidenceCandidates.map((candidate) => candidate.domain)).toEqual(["b.org"]);
  });
});
