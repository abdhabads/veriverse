// lib/articleExtraction.ts
//
// P5.2: turns raw fetched HTML into a bounded, plain-text candidate for the
// existing classification pipeline. Pure and network-free - the HTML
// string it receives has already been safely, boundedly fetched by
// lib/boundedFetch.ts. Uses node-html-parser, a pure text tokenizer (no
// script execution, no DOM, no browser) - added as the one new dependency
// this phase needed, since hand-rolled regex HTML parsing is fragile
// against adversarial/malformed markup in exactly the way a real parser
// isn't.
import { parse, HTMLElement } from "node-html-parser";

// Bounds what ever reaches the classifier - never the entire page, however
// long. Deliberately larger than Post.content's 1000-char limit (an
// article needs enough surrounding text for the existing claim-extraction
// classifier to find the actual assertion), but still a hard, small cap,
// not "the whole article."
export const MAX_EXTRACTED_TEXT_LENGTH = 4000;

// Removed before reading any text - never navigation chrome, form
// controls, or (most importantly) script/style content, which must never
// leak into what's presented as "page text."
const NON_CONTENT_SELECTORS = "script, style, nav, footer, form, noscript, header, aside";

// Elements that end a line on screen. Without a break between them, a heading
// runs into the paragraph after it ("...da HIVWadannan jihohi...").
const LINE_ELEMENTS =
  "address, article, blockquote, br, dd, div, dt, figcaption, figure, h1, h2, h3, h4, h5, h6, hr, li, main, ol, p, pre, section, table, td, th, tr, ul";

export type ArticleExtractionResult = {
  title: string | null;
  text: string;
};

// Below this, an element is a teaser or an empty shell, not the page's content.
const MIN_CONTENT_LENGTH = 200;

function textLength(element: HTMLElement): number {
  return element.textContent.replace(/\s+/g, " ").trim().length;
}

function findContentRoot(root: HTMLElement): HTMLElement {
  // Conservative preference order per the P5.2 spec: article, then main,
  // then whatever body text remains after stripping chrome - never a
  // bespoke "readability" heuristic that could quietly latch onto the
  // wrong section of an unfamiliar page's markup.
  //
  // News pages often put short "related story" teasers in <article> tags
  // before the story itself, so the longest one is used, and an element with
  // almost no text gives way to the next choice.
  const longestArticle = root
    .querySelectorAll("article")
    .reduce<HTMLElement | null>(
      (best, article) => (!best || textLength(article) > textLength(best) ? article : best),
      null
    );
  const choices = [longestArticle, root.querySelector("main"), root.querySelector("body")].filter(
    (element): element is HTMLElement => element !== null
  );

  return choices.find((element) => textLength(element) >= MIN_CONTENT_LENGTH) ?? choices[0] ?? root;
}

export function extractArticleContent(
  html: string,
  maxLength: number = MAX_EXTRACTED_TEXT_LENGTH
): ArticleExtractionResult {
  const root = parse(html, {
    // node-html-parser never executes anything regardless of these flags -
    // it is a pure tokenizer/tree builder, not a browser or VM - but
    // keeping comment/script node bodies out of the tree at all is one
    // less thing to remember to strip below.
    comment: false,
  });

  const titleText = root.querySelector("title")?.textContent?.trim();
  const title = titleText ? titleText : null;

  root.querySelectorAll(NON_CONTENT_SELECTORS).forEach((el) => el.remove());

  const contentRoot = findContentRoot(root);
  // Line breaks in the page's source mean nothing, so they become spaces
  // first. The ones added here are kept, because they also separate sentences
  // that have no full stop, such as headings.
  const BREAK = "\u2028";
  contentRoot.querySelectorAll(LINE_ELEMENTS).forEach((element) => {
    element.insertAdjacentHTML("beforebegin", BREAK);
    element.insertAdjacentHTML("afterend", BREAK);
  });
  const normalized = (contentRoot.textContent || "")
    .split(BREAK)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  const text =
    normalized.length > maxLength
      ? normalized.slice(0, maxLength)
      : normalized;

  return { title, text };
}
