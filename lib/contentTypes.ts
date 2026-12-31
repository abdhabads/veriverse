// What kind of text a post is. Only "claim" and "rhetorical_claim" say something
// that sources can confirm or refute.
export const CONTENT_TYPES = ["claim", "question", "instruction", "opinion", "rhetorical_claim"] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const NON_CLAIM_TYPES = ["question", "instruction", "opinion"] as const satisfies readonly ContentType[];

export const isNonClaim = (
  contentType?: string | null
): contentType is (typeof NON_CLAIM_TYPES)[number] =>
  (NON_CLAIM_TYPES as readonly string[]).includes(contentType ?? "");
