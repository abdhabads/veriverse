import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GroundingResult } from "@/lib/groundedFactCheck";
import type { AssessmentBand } from "@/lib/trustAssessment";
import { checkJudgement, JudgePage, numberSentences } from "@/lib/claimJudge";
import { asJudged, ClaimResult, compareMethods, HumanLabel, keepConfirmed, parseClaims, parseCsv, pickClaims, rate, summarize } from "@/scripts/accuracy/score";

function result(label: HumanLabel, band: AssessmentBand | null): ClaimResult {
  return {
    claim: {
      id: "X", claim: "c", label, humanVerdict: label, topic: "", publisher: "",
      publishedDate: "", url: "https://example.com",
    },
    mode: "open", band, judge: null, judgeError: null, sources: [], seconds: 1, error: band ? null : "failed",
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
  it.each([
    ["pilot", [10, 10, 4]],
    ["new", [20, 20, 4]],
  ])("the %s claims are valid and balanced", (name, expected) => {
    const claims = parseClaims(readFileSync(`benchmark/${name}-claims.csv`, "utf8"));
    const count = (label: HumanLabel) => claims.filter((claim) => claim.label === label).length;
    expect([count("true"), count("false"), count("mixed")]).toEqual(expected);
    expect(new Set(claims.map((claim) => claim.claim)).size).toBe(claims.length);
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

describe("the trial judge", () => {
  const sentence = "The bureau recorded growth of 3.4 percent in 2024.";
  const page = (_id: number, domain: string): JudgePage => ({ url: `https://${domain}/x`, domain, title: "", excerpt: `Intro. ${sentence} End.` });
  // Sentence 2 of each three-sentence page is the one that matters.
  const judged = (verdict: string, pages: JudgePage[], cited: unknown[] = pages.map((_, i) => i * 3 + 2)) =>
    checkJudgement({ verdict, explanation: "e", questions: [], sentences: cited }, numberSentences(pages).sentences);

  it("numbers sentences across pages without breaking decimals", () => {
    const { texts, sentences } = numberSentences([page(0, "a.org"), page(1, "b.org")]);
    expect(texts[1]).toBe(`[4] Intro.\n[5] ${sentence}\n[6] End.`);
    expect(sentences[4]).toEqual({ url: "https://b.org/x", domain: "b.org", quote: sentence });
  });

  it("does not join text across a gap", () => {
    const gap = { ...page(0, "a.org"), excerpt: "It fell to [...] forty in May." };
    expect(numberSentences([gap]).sentences.map(({ quote }) => quote)).toEqual(["It fell to", "forty in May."]);
  });

  it("accepts a clear verdict resting on a recognised source", () => {
    const result = judged("refuted", [page(0, "nigerianstat.gov.ng")]);
    expect(result).toMatchObject({ band: "contradicted", overruled: null });
    expect(result.quotes).toEqual([{ url: "https://nigerianstat.gov.ng/x", domain: "nigerianstat.gov.ng", quote: sentence }]);
    expect(judged("supported", [page(0, "punchng.com")]).band).toBe("weakly_supported");
  });

  it.each([[[]], [[0, -1, 99, 1.5, "2", null]]])("overrules a clear verdict citing %j", (cited) => {
    const result = judged("supported", [page(0, "punchng.com")], cited);
    expect(result).toMatchObject({ band: "insufficient_evidence", quotes: [] });
    expect(result.overruled).toContain("no sentence");
  });

  it("needs two publishers when none is recognised", () => {
    expect(judged("refuted", [page(0, "example.com")]).band).toBe("insufficient_evidence");
    expect(judged("refuted", [page(0, "example.com"), page(1, "blog.example.com")]).band).toBe("insufficient_evidence");
    expect(judged("refuted", [page(0, "example.com"), page(1, "example.net")]).band).toBe("contradicted");
  });

  it("fails on an unknown verdict instead of guessing", () => {
    expect(() => judged("constructor", [page(0, "punchng.com")])).toThrow("verdict");
  });

  it("compares both methods claim by claim, leaving out failures", () => {
    const withJudge = (id: string, label: HumanLabel, site: AssessmentBand, judge: AssessmentBand | null) => {
      const base = result(label, site);
      return {
        ...base,
        claim: { ...base.claim, id },
        judge: judge && { band: judge, explanation: "", questions: [], quotes: [], overruled: null },
      };
    };
    const results = [
      withJudge("A", "true", "contradicted", "weakly_supported"),
      withJudge("B", "false", "contradicted", "insufficient_evidence"),
      withJudge("C", "false", "contested", null),
    ];
    expect(compareMethods(results)).toEqual({ gained: ["A"], lost: ["B"] });
    expect(summarize(asJudged(results)).failed).toBe(1);
  });
});

describe("choosing claims to run", () => {
  const all = parseClaims(readFileSync("benchmark/new-claims.csv", "utf8"));
  const ids = (from: string, limit: number) => pickClaims(all, from, limit).map(({ id }) => id);

  it("resumes from a claim, whatever the case", () => {
    expect(ids("n24 ", 0)).toHaveLength(21);
    expect(ids("N24", 0)[0]).toBe("N24");
  });
  it("runs everything or an even spread", () => {
    expect(ids("", 0)).toHaveLength(44);
    expect(ids("", 2)).toEqual(["N01", "N23"]);
  });
  it("rejects a claim that does not exist", () => {
    expect(() => ids("P24", 0)).toThrow("no claim");
  });
});
