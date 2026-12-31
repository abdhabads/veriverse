import { describe, expect, it, vi } from "vitest";
import type { GroundingResult, GroundingSource } from "@/lib/groundedFactCheck";
import {
  checkSourcePages,
  isExactQuote,
  PageJudgement,
  readJudgements,
  selectExtraUrls,
  selectRelevantExcerpt,
} from "@/lib/sourcePageCheck";

vi.spyOn(console, "log").mockImplementation(() => {});

const CLAIM = "Drinking salt water prevents Ebola";
const PAGE =
  "Messages spread quickly in 2014. Drinking salt water does not prevent or cure Ebola, health officials said. Two people died after drinking it.";
const REAL_QUOTE = "Drinking salt water does not prevent or cure Ebola, health officials said.";

function grounding(
  stances: Array<GroundingSource["stance"]>,
  provider: "openai" | "tavily" = "openai"
): GroundingResult {
  const sources = stances.map((stance, i) => ({
    title: `Source ${i}`,
    url: `https://site${i}.com/page`,
    domain: `site${i}.com`,
    stance,
    stanceEvidence: "A reworded quote that is not on the page.",
  }));
  return {
    groundingStatus: "checked",
    groundingSummary: "Original summary.",
    groundingSources: sources,
    evidenceRiskAdjustment: 15,
    evidenceCandidates: sources.map((source) => ({
      sourceUrl: source.url,
      domain: source.domain,
      publishedAt: null,
      stance: source.stance,
      stanceConfidence: 0.8,
      evidenceText: source.stanceEvidence,
      evidenceStart: null,
      evidenceEnd: null,
      relevanceScore: 0.7,
      provider,
    })),
  };
}

function check(
  input: GroundingResult,
  judgement: PageJudgement | Error,
  page: string | null = PAGE
) {
  return checkSourcePages(CLAIM, input, {
    readPage: async () =>
      page ? { ok: true, title: "Page title", text: page } : { ok: false, reason: "upstream_error" },
    judgePages: async (_claim, pages) => {
      if (judgement instanceof Error) throw judgement;
      return new Map(pages.map(({ id }) => [id, judgement]));
    },
  });
}

describe("checkSourcePages", () => {
  it("shows the page's own words when the quote is really there", async () => {
    const result = await check(grounding(["contradicts"]), {
      stance: "contradicts",
      quote: REAL_QUOTE,
    });
    expect(result.groundingSources[0]).toMatchObject({
      stance: "contradicts",
      stanceEvidence: REAL_QUOTE,
    });
    expect(result.evidenceCandidates[0]).toMatchObject({
      evidenceText: REAL_QUOTE,
      stanceConfidence: 0.8,
    });
    expect(result.groundingSummary).toBe("Original summary.");
  });

  it("drops an invented quote and lowers confidence", async () => {
    const result = await check(grounding(["contradicts"]), {
      stance: "contradicts",
      quote: "Salt water has been proven useless against Ebola by scientists.",
    });
    expect(result.groundingSources[0].stanceEvidence).toBeNull();
    expect(result.evidenceCandidates[0].evidenceText).toBeNull();
    expect(result.evidenceCandidates[0].stanceConfidence).toBeLessThan(0.6);
  });

  it("corrects a stance the page disproves", async () => {
    const result = await check(grounding(["supports"]), {
      stance: "contradicts",
      quote: REAL_QUOTE,
    });
    expect(result.groundingSources[0].stance).toBe("contradicts");
    expect(result.evidenceCandidates[0].stance).toBe("contradicts");
    expect(result.groundingSummary).toContain("1 contradict it");
  });

  it("treats a page that does not settle the claim as context", async () => {
    const result = await check(grounding(["contradicts"]), { stance: "unknown", quote: null });
    expect(result.groundingSources[0].stance).toBe("context");
    expect(result.groundingStatus).toBe("insufficient_evidence");
    expect(result.evidenceRiskAdjustment).toBe(0);
  });

  it.each([
    ["the page cannot be opened", null, { stance: "contradicts", quote: REAL_QUOTE } as const],
    ["the model fails", PAGE, new Error("timeout")],
  ])("keeps the source without a quote when %s", async (_label, page, judgement) => {
    const result = await check(grounding(["contradicts"]), judgement, page);
    expect(result.groundingSources[0]).toMatchObject({
      stance: "contradicts",
      stanceEvidence: null,
    });
    expect(result.evidenceCandidates[0].stanceConfidence).toBe(0.65);
  });

  it("adds an uncited page only when it holds a real quote", async () => {
    const input = {
      ...grounding(["contradicts"]),
      consultedUrls: ["https://www.who.int/ebola", "https://site0.com/other", "https://youtube.com/x"],
    };
    const confirmed = await check(input, { stance: "contradicts", quote: REAL_QUOTE });
    expect(confirmed.groundingSources.map((s) => s.domain)).toEqual(["site0.com", "who.int"]);
    expect(confirmed.groundingSources[1]).toMatchObject({
      title: "Page title",
      stanceEvidence: REAL_QUOTE,
    });
    expect(confirmed.evidenceCandidates).toHaveLength(2);

    const unconfirmed = await check(input, { stance: "contradicts", quote: "Not on the page at all." });
    expect(unconfirmed.groundingSources).toHaveLength(1);
  });

  it("leaves the backup search alone", async () => {
    const input = grounding(["contradicts"], "tavily");
    expect(await check(input, { stance: "unknown", quote: null })).toBe(input);
  });
});

describe("isExactQuote", () => {
  it("allows different quote marks and spacing but not different words", () => {
    expect(isExactQuote("it\u2019s not  a cure for Ebola", "Doctors say it's not a cure for Ebola.")).toBe(true);
    expect(isExactQuote("it is not a cure for Ebola", "Doctors say it's not a cure for Ebola.")).toBe(false);
  });

  it("rejects fragments too short to mean anything", () => {
    expect(isExactQuote("salt water", PAGE)).toBe(false);
  });
});

describe("selectExtraUrls", () => {
  it("takes one page per new site, best sources first, and no social media", () => {
    expect(
      selectExtraUrls(
        [
          "https://example.com/a",
          "https://www.punchng.com/a",
          "https://punchng.com/b",
          "https://ncdc.gov.ng/a",
          "https://facebook.com/a",
          "https://who.int/a",
          "oai-weather",
        ],
        ["www.who.int"],
        3
      )
    ).toEqual(["https://ncdc.gov.ng/a", "https://www.punchng.com/a", "https://example.com/a"]);
  });
});

describe("selectRelevantExcerpt", () => {
  it("finds the relevant part deep inside a long page", () => {
    const long = `${"Unrelated filler sentence here. ".repeat(500)}${REAL_QUOTE} ${"More filler text. ".repeat(500)}`;
    const excerpt = selectRelevantExcerpt(long, CLAIM);
    expect(excerpt).toContain(REAL_QUOTE);
    expect(excerpt.length).toBeLessThan(3_200);
  });
});

describe("readJudgements", () => {
  it("labels a page by whether the claim is true, not by how convincing the page is", () => {
    const quote = "There is no rational scientific evidence for a flat earth.";
    const read = readJudgements({
      sources: [
        { id: 0, quote, claimIs: "false" },
        { id: 1, quote, claimIs: "true" },
        { id: 2, quote, claimIs: "not_settled" },
        { id: 3, quote: null, claimIs: "unrelated" },
      ],
    });
    expect([...read]).toEqual([
      [0, { stance: "contradicts", quote }],
      [1, { stance: "supports", quote }],
      [2, { stance: "context", quote: null }],
      [3, { stance: "unknown", quote: null }],
    ]);
  });

  it("ignores answers it does not understand", () => {
    expect(readJudgements({ sources: [{ id: 0, claimIs: "supports" }, { id: "1", claimIs: "true" }, null] }).size).toBe(0);
    expect(readJudgements(null).size).toBe(0);
  });
});
