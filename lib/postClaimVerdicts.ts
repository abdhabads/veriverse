// Adds each post's current claim verdict, so a post's label matches its claim
// page. Read when posts are loaded, never stored on the post, so it cannot go
// out of date when the claim is checked again.
import { logEvent } from "@/lib/logger";
import Claim from "@/models/Claim";
import TrustAssessment from "@/models/TrustAssessment";

/* eslint-disable @typescript-eslint/no-explicit-any -- posts arrive as documents or plain objects */
export async function withClaimVerdicts(posts: any[]): Promise<any[]> {
  const plain = posts.map((post) => (typeof post?.toObject === "function" ? post.toObject() : post));
  const claimIds = [...new Set(plain.flatMap((post) => (post?.claimId ? [String(post.claimId)] : [])))];
  if (claimIds.length === 0) return plain;

  try {
    // Only the version the claim itself points to, as on the claim page.
    const claims = await Claim.find({ _id: { $in: claimIds } }).select("currentAssessmentVersion").lean();
    const assessments = claims.length
      ? await TrustAssessment.find({
          $or: claims.map((claim: any) => ({
            claim: claim._id,
            claimAssessmentVersion: claim.currentAssessmentVersion,
          })),
        })
          .select("claim assessmentBand")
          .lean()
      : [];
    const bands = new Map(assessments.map((row: any) => [String(row.claim), row.assessmentBand]));
    return plain.map((post) =>
      post?.claimId ? { ...post, claimBand: bands.get(String(post.claimId)) ?? null } : post
    );
  } catch (error) {
    // Posts still load, with the label they would have had without a claim.
    logEvent("POST_CLAIM_VERDICTS_FAILED", {
      error: error instanceof Error ? error.message : String(error),
    });
    return plain;
  }
}
