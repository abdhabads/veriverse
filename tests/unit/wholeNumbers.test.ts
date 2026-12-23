import { describe, expect, it } from "vitest";
import { selectRelevantExcerpt } from "@/lib/sourcePageCheck";
import { splitSentences, truncateAtSentence } from "@/lib/textUtils";

describe("numbers stay whole", () => {
  const growth = "Real GDP rose strongly in the last quarter, pushing full-year growth to 3.4 percent, the highest since 2014.";

  it.each(Array.from({ length: 12 }, (_, i) => 68 + i))("when a quote is cut at %i characters", (limit) => {
    expect(truncateAtSentence(growth, limit)).not.toMatch(/\b3\.?(\.\.)?$/);
  });

  it("still ends at a real sentence", () => {
    const text = `Growth was 3.4 percent, "the highest since 2014." Analysts expect more next year.`;
    expect(truncateAtSentence(text, 60)).toBe(`Growth was 3.4 percent, "the highest since 2014."`);
  });

  it("when a page is split into sentences", () => {
    const text = "Inflation was 24.5% in May. It was 22.4% before.";
    expect(splitSentences(text).map((part) => part.trim())).toEqual(["Inflation was 24.5% in May.", "It was 22.4% before."]);
    expect(splitSentences(text).join("")).toBe(text);
  });

  it("when an excerpt is chosen from a long page", () => {
    const filler = "Unrelated filler about other matters entirely. ".repeat(90);
    const page = `${filler}The bureau put inflation in Nigeria at 24.5% for May. ${filler}`;
    const excerpt = selectRelevantExcerpt(page, "Inflation in Nigeria was 24.5%", 60);
    expect(excerpt).toBe("The bureau put inflation in Nigeria at 24.5% for May.");
  });
});
