// Hausa words for the topics that need extra care. The English lists in
// lib/expertReview.ts and lib/claimNormalization.ts never match Hausa claims.
//
// People often type Hausa without its hooked letters, so both the text and the
// words below are compared without them.
export function foldHausa(text: string): string {
  return text
    .toLowerCase()
    .replace(/ɓ/g, "b")
    .replace(/ɗ/g, "d")
    .replace(/ƙ/g, "k")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/ƴ|'y/g, "y");
}

// Each entry matches from the start of a word, so "magani" also finds
// "maganin", and "zabe" finds "zaben". Two are limited: "cuta" starts English
// words, and "asma" starts the name Asma'u.
const HEALTH = [
  "cuta(?!\\p{L})", "cutar", "cututtuka", "ciwo", "magani", "magunguna", "warkar", "warke", "rigakafi", "kanjamau",
  "hawan jini", "farfadiya", "asma(?![\\p{L}'])", "zazzabi", "maleriya", "kwalara", "annoba", "asibiti", "likita",
  "kiwon lafiya", "hepatitis", "tarin fuka", "kyanda", "sankarau",
];
const ELECTIONS_AND_GOVERNMENT = ["zabe", "zabubbuka", "magudi", "gwamnati"];
// Political, but too common in ordinary news to send a claim to an expert.
const POLITICS = ["shugaban", "gwamna", "majalisa", "minista", "siyasa", "dokar", "dokoki", "jam'?iyya"];
const ECONOMY = [
  "tattalin arziki", "hauhawar farashi", "kasafin kudi", "haraji", "albashi", "talauci",
  "kudin shiga", "tallafin mai", "darajar naira",
];

function startsAnyWord(text: string, words: string[]): boolean {
  const folded = foldHausa(text);
  return words.some((word) => new RegExp(`(?<![\\p{L}\\p{N}])${word}`, "u").test(folded));
}

export function mentionsSensitiveHausa(text: string): boolean {
  return startsAnyWord(text, HEALTH) || startsAnyWord(text, ELECTIONS_AND_GOVERNMENT);
}

export function hausaDomain(text: string): "medical" | "political" | "economic" | null {
  if (startsAnyWord(text, HEALTH)) return "medical";
  if (startsAnyWord(text, ELECTIONS_AND_GOVERNMENT) || startsAnyWord(text, POLITICS)) return "political";
  return startsAnyWord(text, ECONOMY) ? "economic" : null;
}
