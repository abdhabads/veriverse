/**
 * Truncates text at the last complete sentence boundary before maxChars.
 * Falls back to last word boundary if no sentence end is found.
 */
export function truncateAtSentence(text: string, maxChars: number = 600): string {
  if (!text || text.length <= maxChars) return text;

  const segment = text.slice(0, maxChars);
  // Looks past the cut as well, so the point in "3.4" is never taken for the
  // end of a sentence.
  let sentenceEnd = 0;
  for (const match of text.matchAll(/[.!?]+["'\u201D\u2019)\]]*(?=\s|$)/g)) {
    const end = match.index + match[0].length;
    if (end > maxChars) break;
    sentenceEnd = end;
  }
  if (sentenceEnd > maxChars * 0.4) return text.slice(0, sentenceEnd).trim();

  const lastSpace = segment.lastIndexOf(" ");
  return lastSpace > 0 ? `${segment.slice(0, lastSpace).trim()}...` : segment.trim();
}

// Evens out quote marks, dashes and spacing so a real quote is not missed over
// typography. It does not loosen the match to a paraphrase.
export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// Splits text into sentences without breaking numbers such as 24.5%. Joining
// the parts gives back the original text. For server code: some older browsers
// do not have Intl.Segmenter.
export function splitSentences(text: string): string[] {
  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
}
