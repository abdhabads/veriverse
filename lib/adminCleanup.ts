// Finds what two old rules left behind, for an admin to review and undo:
//
// - People locked out of voting. Until PR #21, repeating a vote raised the risk
//   score, and a locked account could never lower it again.
// - Posts flagged only because no evidence was found, which was true of nearly
//   every opinion. That rule was removed in PR #19.
import { VOTING_LOCK_SCORE } from "@/lib/antiAbuse";
import { withClaimVerdicts } from "@/lib/postClaimVerdicts";
import AuditLog from "@/models/AuditLog";
import Post from "@/models/Post";
import Report from "@/models/Report";
import User from "@/models/User";

export const CLEANUP_LIMIT = 200;

type Admin = { _id: unknown; role: string };

export const findLockedVoters = () =>
  User.find({ riskScore: { $gte: VOTING_LOCK_SCORE } })
    .select("username riskScore suspiciousFlags moderationStatus lastVoteAt createdAt")
    .sort({ riskScore: -1 })
    .limit(CLEANUP_LIMIT);

// The AI called the post safe and nothing contradicts it, so only the old rule
// can have flagged it, unless a person did. Leaves out anything a moderator
// flagged, an expert ruled on, or a user has an open report about.
const OLD_FLAG = {
  status: "flagged",
  aiLabel: "safe",
  contradictionCount: { $not: { $gt: 0 } },
  needsExpertReview: { $ne: true },
  finalized: { $ne: true },
  expertDecision: { $in: ["", null] },
};

export async function findOldFlags(ids?: string[]) {
  const posts = await Post.find(ids ? { ...OLD_FLAG, _id: { $in: ids } } : OLD_FLAG)
    .populate("author", "username")
    .select("content author status claimId moderationReasons groundingStatus createdAt")
    .sort({ createdAt: -1 })
    .limit(CLEANUP_LIMIT);
  const postIds = posts.map((post) => post._id);
  const [flaggedByPerson, reported] = await Promise.all([
    AuditLog.distinct("targetPost", { actionType: "report_flag_post", targetPost: { $in: postIds } }),
    Report.distinct("post", { status: "pending", post: { $in: postIds } }),
  ]);
  const leaveAlone = new Set([...flaggedByPerson, ...reported].map(String));
  return (await withClaimVerdicts(posts)).filter(
    (post) => !leaveAlone.has(String(post._id)) && !["contradicted", "contested"].includes(post.claimBand)
  );
}

// Each item is checked again here, so one that changed since the list was
// opened is left alone.
export async function unlockVoters(ids: string[], admin: Admin) {
  let changed = 0;
  for (const id of ids) {
    const before = await User.findOneAndUpdate(
      { _id: id, riskScore: { $gte: VOTING_LOCK_SCORE } },
      { $set: { riskScore: 0 } },
      { returnDocument: "before" }
    ).select("riskScore");
    if (!before) continue;
    changed++;
    await AuditLog.create({
      actor: admin._id,
      actorRole: admin.role,
      actionType: "admin_voting_unlocked",
      targetUser: id,
      note: `Risk score reset from ${before.riskScore} to 0, so this account can vote again.`,
    });
  }
  return changed;
}

export async function clearOldFlags(ids: string[], admin: Admin) {
  let changed = 0;
  for (const post of await findOldFlags(ids)) {
    // Not a normal trust transition: it undoes a flag that should not have been
    // set, and leaves votes and history as they are.
    const { modifiedCount } = await Post.updateOne(
      { _id: post._id, ...OLD_FLAG },
      { $set: { status: "unverified" } }
    );
    if (!modifiedCount) continue;
    changed++;
    await AuditLog.create({
      actor: admin._id,
      actorRole: admin.role,
      actionType: "admin_flag_cleared",
      targetPost: post._id,
      note: "Cleared a flag set only because no evidence was found.",
    });
  }
  return changed;
}
