import { describe, expect, it } from "vitest";
import { SOURCE_LABEL_VERSION, withoutReplacedEvidence } from "@/lib/evidencePersistence";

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

  it("leaves out old quoted labels once a claim has current ones, even for other pages", () => {
    const old = { ...row("noaa?pubDate=1", "supports", 1), provider: "openai" };
    const unread = { ...row("closed-to-readers", "contradicts", 1, null), provider: "openai" };
    const backup = { ...row("backup", "contradicts", 1), provider: "tavily" };
    const current = { ...row("noaa", "contradicts", 2), provider: "openai", labelVersion: SOURCE_LABEL_VERSION };
    expect(withoutReplacedEvidence([old, unread, backup, current])).toEqual([unread, backup, current]);
    // Nothing better is known yet, so nothing is hidden.
    expect(withoutReplacedEvidence([old, unread, backup])).toEqual([old, unread, backup]);
  });
});
