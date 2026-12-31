import { describe, expect, it } from "vitest";
import { withoutReplacedEvidence } from "@/lib/evidencePersistence";

const row = (sourceUrl: string, stance: string, day: number, evidenceText: string | null = "A quote.") => ({
  sourceUrl, stance, evidenceText, retrievedAt: new Date(2026, 0, day),
});

describe("withoutReplacedEvidence", () => {
  it("keeps the latest quoted reading of a page", () => {
    const [old, corrected, other] = [row("a", "supports", 1), row("a", "contradicts", 2), row("b", "supports", 1)];
    expect(withoutReplacedEvidence([old, corrected, other])).toEqual([corrected, other]);
  });

  it("lets a later reading go back again", () => {
    const rows = [row("a", "supports", 1), row("a", "contradicts", 2), row("a", "supports", 3)];
    expect(withoutReplacedEvidence(rows).map(({ stance }) => stance)).toEqual(["supports", "supports"]);
  });

  it("never replaces a quoted reading with one that has no quote", () => {
    const rows = [row("a", "supports", 1), row("a", "context", 2, null)];
    expect(withoutReplacedEvidence(rows)).toEqual(rows);
  });
});
