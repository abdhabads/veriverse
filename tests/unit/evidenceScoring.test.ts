import { describe, expect, it } from "vitest";
import { assessSourceAuthority, classifySourceType, SourceType } from "@/lib/sourceAuthority";
import { summarizeGroundingSources } from "@/lib/groundingMetrics";
import { computeIndependenceGroups, countDistinctGroups } from "@/lib/sourceIndependence";
import { computeTrustAssessmentFromEvidence, EvidenceRow } from "@/lib/trustAssessment";

const DOMAIN: Record<SourceType, string> = {
  government: "ncdc.gov.ng",
  academic: "buk.edu.ng",
  fact_checker: "dubawa.org",
  institutional: "who.int",
  journalistic: "punchng.com",
  user_generated: "reddit.com",
  unknown: "example.com",
};
const NO_CONTEXT = { temporalScope: { type: "unspecified" as const, value: null }, jurisdiction: null };
const NIGERIA = { ...NO_CONTEXT, jurisdiction: "NG" };
const FRESH = new Date();

// Uses the values the main search path really assigns to a quoted source.
function rows(
  sourceType: SourceType,
  stance: EvidenceRow["stance"],
  count: number,
  overrides: Partial<EvidenceRow> = {}
): EvidenceRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${sourceType}-${stance}-${i}`,
    stance,
    authorityScore: assessSourceAuthority(DOMAIN[sourceType]).authorityScore,
    relevanceScore: 0.7,
    stanceConfidence: 0.8,
    independenceGroup: `${sourceType}-${stance}-${i}`,
    sourceType,
    publishedAt: null,
    evidenceText: "A quoted sentence.",
    ...overrides,
  }));
}

const band = (items: EvidenceRow[], context: typeof NO_CONTEXT | typeof NIGERIA = NO_CONTEXT) =>
  computeTrustAssessmentFromEvidence(items, context).assessmentBand;

describe("source recognition", () => {
  it.each([
    ["dubawa.org", "fact_checker"],
    ["africacheck.org", "fact_checker"],
    ["factcheckhub.com", "fact_checker"],
    ["factcheck.afp.com", "fact_checker"],
    ["afp.com", "journalistic"],
    ["punchng.com", "journalistic"],
    ["inecnigeria.org", "government"],
    ["fake-dubawa.org", "unknown"],
    ["dubawa.org.example.com", "unknown"],
    ["nairaland.com", "user_generated"],
  ])("classifies %s as %s", (domain, expected) => {
    expect(classifySourceType(domain)).toBe(expected);
  });
});

describe("source independence", () => {
  const publishers = (...domains: string[]) =>
    countDistinctGroups(
      computeIndependenceGroups(domains.map((domain) => ({ domain, evidenceHash: null })))
    );

  it("treats sections of one site as one publisher", () => {
    expect(publishers("cochrane.org", "methods.cochrane.org", "www.cochrane.org")).toBe(1);
    expect(publishers("thecable.ng", "factcheck.thecable.ng")).toBe(1);
  });

  it("keeps separate bodies under a shared ending apart", () => {
    expect(publishers("ncdc.gov.ng", "nafdac.gov.ng")).toBe(2);
    expect(publishers("buk.edu.ng", "unilag.edu.ng")).toBe(2);
    expect(publishers("bbc.co.uk", "ofcom.org.uk")).toBe(2);
  });
});

describe("claim verdicts", () => {
  it.each(["government", "academic"] as const)(
    "two undated %s sources support a claim that names no country",
    (type) => expect(band(rows(type, "supports", 2))).toBe("well_supported")
  );

  it.each(["fact_checker", "institutional", "journalistic"] as const)(
    "three undated %s sources are enough, two are not",
    (type) => {
      expect(band(rows(type, "supports", 3))).toBe("well_supported");
      expect(band(rows(type, "supports", 2))).toBe("weakly_supported");
    }
  );

  it("never gives a top verdict to one source", () => {
    expect(band(rows("government", "supports", 1, { publishedAt: FRESH }))).toBe("weakly_supported");
  });

  it.each(["unknown", "user_generated"] as const)(
    "no number of %s sources gives a confident verdict either way",
    (type) => {
      const best = { publishedAt: FRESH, evidenceText: "In Nigeria this is so." };
      expect(band(rows(type, "supports", 10, best), NIGERIA)).not.toBe("well_supported");
      expect(band(rows(type, "contradicts", 10, best), NIGERIA)).toBe("insufficient_evidence");
    }
  );

  it("a recognised fact-checker can contradict a claim", () => {
    expect(band(rows("fact_checker", "contradicts", 1))).toBe("contradicted");
  });

  it("weak sites cannot overturn or drag down good support", () => {
    const good = rows("government", "supports", 2);
    expect(band([...good, ...rows("unknown", "contradicts", 5)])).toBe("well_supported");
    expect(band([...good, ...rows("unknown", "supports", 5)])).toBe("well_supported");
  });

  it("credible sources on both sides are contested", () => {
    expect(
      band([...rows("government", "supports", 2), ...rows("journalistic", "contradicts", 2)])
    ).toBe("contested");
  });

  it("copies count once and never weaken the original", () => {
    const copies = rows("government", "supports", 20, { independenceGroup: "same" });
    expect(band(copies)).toBe("weakly_supported");
    expect(band([...copies, ...rows("academic", "supports", 1)])).toBe("well_supported");
  });

  it("evidence about another country does not count as a contradiction", () => {
    expect(
      band(rows("government", "contradicts", 3, { evidenceText: "In India this is false." }), NIGERIA)
    ).toBe("insufficient_evidence");
  });
});

describe("post scoring", () => {
  const source = (domain: string, stance: "supports" | "contradicts") => ({ domain, stance });

  it("ignores social posts as proof", () => {
    const metrics = summarizeGroundingSources([
      source("reddit.com", "contradicts"),
      source("facebook.com", "contradicts"),
    ]);
    expect(metrics).toMatchObject({ contradictionCount: 0, contextCount: 2 });
  });

  it("counts several pages from one site once", () => {
    const metrics = summarizeGroundingSources([
      source("www.punchng.com", "supports"),
      source("punchng.com", "supports"),
      source("who.int", "supports"),
    ]);
    expect(metrics.supportCount).toBe(2);
  });

  it("still counts sources whose site is not recorded", () => {
    const metrics = summarizeGroundingSources([{ stance: "supports" }, { stance: "supports" }]);
    expect(metrics.supportCount).toBe(2);
  });
});
