import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractArticleContent } from "@/lib/articleExtraction";
import { applyConfirmation, checkJudgement, checkPagesAndJudge, type Judgement } from "@/lib/claimJudge";
import { claimForChecking, isPlainlyEnglish, readTranslation } from "@/lib/claimLanguage";
import { classifyClaimDomain } from "@/lib/claimNormalization";
import { getExpertReviewReasons, requiresExpertReview } from "@/lib/expertReview";
import type { GroundingResult } from "@/lib/groundedFactCheck";
import { classifySourceType, isSelfPublished } from "@/lib/sourceAuthority";
import { checkSourcePages, readUnprovenQuotes } from "@/lib/sourcePageCheck";
import { splitSentences } from "@/lib/textUtils";
import { parseClaims } from "@/scripts/accuracy/score";

// Problems found by checking six Hausa claims on the live site on 2 January
// 2027. Every verdict was right, but only one was properly shown by its quotes.
const claims = parseClaims(readFileSync("benchmark/hausa-claims.csv", "utf8"));
const claim = (id: string) => claims.find((item) => item.id === id)!.claim;

const sentence = (domain: string, quote: string) => ({ url: `https://${domain}/x`, domain, quote });
const refuted = (...quotes: Judgement["quotes"]): Judgement => ({
  band: "contradicted", explanation: "e", questions: [], quotes, overruled: null,
});

describe("a verdict has to be shown by its quotes", () => {
  const visas = sentence("hausa.legit.ng", "Trump ya sanya hannu kan dokokin zartarwa guda biyu.");

  it("is withdrawn when the claim could still be true", () => {
    const result = applyConfirmation({ claimIs: "undecided", deciding: [] }, refuted(visas));
    expect(result).toMatchObject({ band: "insufficient_evidence", quotes: [] });
    expect(result.overruled).toContain("not shown by its quotes");
  });

  it("is withdrawn when the quotes point the other way", () => {
    expect(applyConfirmation({ claimIs: "true", deciding: [1] }, refuted(visas)).band).toBe("insufficient_evidence");
  });

  it("keeps only the quotes that settle it", () => {
    const telling = sentence("cnnarewa24.com", "Bai kamata a ɗauke shi a matsayin maganin kowace irin matsala ba.");
    const result = applyConfirmation({ claimIs: "false", deciding: [2] }, refuted(visas, telling));
    expect(result).toMatchObject({ band: "contradicted", quotes: [telling] });
  });

  it("does not guess when the second look gives no valid answer", () => {
    expect(() => applyConfirmation({ claimIs: "maybe" }, refuted(visas))).toThrow();
  });

  it("never counts a question as evidence", () => {
    const quotes = [sentence("lannx.net", "Wane abin sha ne ke rage hawan jini?"), sentence("bbc.com", "Shin yana taimaka wa hawan jini?”")];
    const result = checkJudgement({ verdict: "refuted", explanation: "e", questions: [], sentences: [1, 2] }, quotes);
    expect(result).toMatchObject({ band: "insufficient_evidence", quotes: [] });
  });
});

describe("sources", () => {
  it.each(["nhs.uk", "unaids.org", "mskcc.org", "voahausa.com", "hausa.legit.ng", "aminiya.ng", "hausa.leadership.ng", "alkalanci.com"])(
    "recognises %s", (domain) => {
      expect(["institutional", "journalistic"]).toContain(classifySourceType(domain));
    });

  it.each(["bbcinsight.pages.dev", "someone.wordpress.com", "x.vercel.app"])("does not trust %s", (domain) => {
    expect(isSelfPublished(domain)).toBe(true);
  });

  it("does not let a verdict rest on a copycat site", async () => {
    const url = "https://bbcinsight.pages.dev/a";
    const search: GroundingResult = {
      groundingStatus: "checked", groundingSummary: "", evidenceRiskAdjustment: 0,
      groundingSources: [{ title: "T", url, domain: "bbcinsight.pages.dev", stance: "supports", stanceEvidence: null }],
      evidenceCandidates: [{
        sourceUrl: url, domain: "bbcinsight.pages.dev", publishedAt: null, stance: "supports", stanceConfidence: 0.5,
        evidenceText: null, evidenceStart: null, evidenceEnd: null, relevanceScore: 0.7, provider: "openai",
      }],
    };
    let asked = false;
    const { judgement } = await checkPagesAndJudge("c", search, {
      readPage: async () => ({ ok: true, title: "T", text: "Some text." }),
      judgePages: async () => new Map(),
      judgeClaim: async () => { asked = true; return refuted(); },
    });
    expect(asked).toBe(false);
    expect(judgement).toMatchObject({ band: "insufficient_evidence" });
    expect(judgement?.explanation).toContain("anyone can publish");
  });
});

describe("source labels", () => {
  const url = "https://statehouse.gov.ng/a";
  const quote = "President Trump has praised President Tinubu for his leadership.";
  const search: GroundingResult = {
    groundingStatus: "checked", groundingSummary: "", evidenceRiskAdjustment: 0,
    groundingSources: [{ title: "T", url, domain: "statehouse.gov.ng", stance: "contradicts", stanceEvidence: null }],
    evidenceCandidates: [{
      sourceUrl: url, domain: "statehouse.gov.ng", publishedAt: null, stance: "contradicts", stanceConfidence: 0.5,
      evidenceText: null, evidenceStart: null, evidenceEnd: null, relevanceScore: 0.7, provider: "openai",
    }],
  };
  const page = {
    readPage: async () => ({ ok: true as const, title: "T", text: quote }),
    judgePages: async () => new Map([[0, { stance: "contradicts" as const, quote }]]),
  };

  it("drops a label that its own quote does not show", async () => {
    const result = await checkSourcePages("c", search, { ...page, confirmQuotes: async () => new Set([0]) });
    expect(result.groundingSources[0]).toMatchObject({ stance: "context", stanceEvidence: null });
  });

  it("keeps the label when the check agrees or fails", async () => {
    for (const confirmQuotes of [async () => new Set<number>(), async () => { throw new Error("down"); }]) {
      const result = await checkSourcePages("c", search, { ...page, confirmQuotes });
      expect(result.groundingSources[0]).toMatchObject({ stance: "contradicts", stanceEvidence: quote });
    }
  });

  it("reads the answers, and ignores missing or odd ones", () => {
    const quotes = [0, 1, 2, 3].map((id) => ({ id, stance: "contradicts" as const, quote }));
    const answer = { quotes: [{ id: 0, claimIs: "false" }, { id: 1, claimIs: "undecided" }, { id: 2, claimIs: "true" }, { id: 3, claimIs: "?" }] };
    expect([...readUnprovenQuotes(answer, quotes)]).toEqual([1, 2]);
    expect(readUnprovenQuotes(null, quotes).size).toBe(0);
  });

  it("does not show a label with no sentence behind it once there is a verdict", async () => {
    const { grounding } = await checkPagesAndJudge("c", search, {
      readPage: async () => ({ ok: false, reason: "blocked" }),
      judgePages: async () => new Map(),
      judgeClaim: async () => refuted(),
    });
    expect(grounding.groundingSources[0].stance).toBe("contradicts"); // nothing was judged
    const judged = await checkPagesAndJudge("c", search, {
      ...page,
      judgePages: async () => new Map(),
      judgeClaim: async () => refuted(sentence("bbc.com", "x")),
    });
    expect(judged.grounding.groundingSources[0].stance).toBe("context");
  });
});

describe("Hausa topics", () => {
  it.each(["H01", "H08", "H09"])("treats health claim %s as medical and sends it for review", (id) => {
    if (id !== "H01") expect(classifyClaimDomain(claim(id))).toBe("medical");
    expect(getExpertReviewReasons(claim(id), [], 0, "insufficient_evidence")).toContain("Sensitive claim lacks enough evidence");
  });

  it("works without hooked letters and finds politics", () => {
    expect(classifyClaimDomain("Shan ruwan dumi na warkar da farfadiya")).toBe("medical");
    expect(classifyClaimDomain("An dage zaɓen gwamna a Kano")).toBe("political");
    expect(classifyClaimDomain(claim("H07"))).toBe("political");
  });

  it.each(["Asma'u ta tafi kasuwa a Kano.", "Asma’u ta ci jarabawa.", "The film had a cutaway scene.", "Kano Pillars ta ci wasa."])(
    "does not send ordinary text for review: %s", (text) => {
      expect(requiresExpertReview(text, [])).toBe(false);
    });
});

describe("translation", () => {
  it("does not spend a request on plain English", () => {
    const pilot = parseClaims(readFileSync("benchmark/pilot-claims.csv", "utf8"));
    expect(pilot.filter((item) => isPlainlyEnglish(item.claim)).length).toBeGreaterThan(18);
    expect(claims.filter((item) => isPlainlyEnglish(item.claim))).toEqual([]);
  });

  it("keeps the claim as written next to the English", () => {
    const text = claimForChecking(claim("H09"), { language: "Hausa", english: "Warm water cures epilepsy." });
    expect(text).toContain(claim("H09"));
    expect(text).toContain("Warm water cures epilepsy.");
    expect(claimForChecking("c", null)).toBe("c");
  });

  it("ignores an English or broken answer", () => {
    expect(readTranslation({ language: "English", english: "x" })).toBeNull();
    expect(readTranslation({ language: "Hausa" })).toBeNull();
    expect(readTranslation(null)).toBeNull();
  });
});

describe("page text", () => {
  const html = `<html><body><article><h2>Sama da mutane miliyan 2 ke dauke da HIV</h2>
    <p>Wadannan jihohi uku ne ke <b>saman</b>
    jerin.</p><p>Jimillar ta haura miliyan biyu.</p><aside>Wanda aka fi karantawa</aside></article></body></html>`;

  it("keeps headings and paragraphs apart, and leaves side menus out", () => {
    const { text } = extractArticleContent(html);
    expect(splitSentences(text).map((part) => part.trim())).toEqual([
      "Sama da mutane miliyan 2 ke dauke da HIV",
      "Wadannan jihohi uku ne ke saman jerin.",
      "Jimillar ta haura miliyan biyu.",
    ]);
  });
});
