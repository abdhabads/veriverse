import { describe, it, expect } from "vitest";
import { requiresExpertReview } from "@/lib/expertReview";

describe("expert review routing", () => {
  it("routes sensitive keywords", () => {
    expect(
      requiresExpertReview("This new treatment is amazing", ["health"], 20)
    ).toBe(true);
  });

  it("routes high risk score", () => {
    expect(
      requiresExpertReview("Normal content", [], 50)
    ).toBe(true);
  });

  it("does not route low-risk general content", () => {
    expect(
      requiresExpertReview("The event starts tomorrow", [], 5)
    ).toBe(false);
  });
});

describe("sensitive words", () => {
  const review = (text: string) => requiresExpertReview(text, []);

  it.each([
    "The new software won an award.",
    "Warm weather is moving toward Kano.",
    "A secure network was obscured.",
  ])("are not found inside other words: %s", (text) => {
    expect(review(text)).toBe(false);
  });

  it.each([
    "The war ended in 1970.",
    "This herb cured him.",
    "New vaccines arrived.",
    "Healthcare costs rose.",
    "Elections were postponed.",
    "HIV cases fell.",
  ])("are still found: %s", (text) => {
    expect(review(text)).toBe(true);
  });
});
