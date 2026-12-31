import { CLEANUP_LIMIT, clearOldFlags, findLockedVoters, findOldFlags, unlockVoters } from "@/lib/adminCleanup";
import { fail, ok } from "@/lib/apiResponse";
import { requireActiveUser } from "@/lib/auth";
import { connectDB } from "@/lib/mongodb";
import { isValidObjectId } from "@/lib/validation";

async function requireAdminUser(req: Request) {
  await connectDB();
  const guard = await requireActiveUser(req);
  if (guard.errorResponse) return { admin: null, denied: guard.errorResponse };
  if (guard.user.role !== "admin") return { admin: null, denied: fail("Admin access required", 403) };
  return { admin: guard.user, denied: null };
}

export async function GET(req: Request) {
  try {
    const { denied } = await requireAdminUser(req);
    if (denied) return denied;
    const [lockedVoters, oldFlags] = await Promise.all([findLockedVoters(), findOldFlags()]);
    return ok({ lockedVoters, oldFlags });
  } catch (error) {
    console.error("GET /api/admin/cleanup error:", error);
    return fail("Failed to load the clean-up list", 500);
  }
}

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= CLEANUP_LIMIT &&
  value.every((id) => typeof id === "string" && isValidObjectId(id));

export async function POST(req: Request) {
  try {
    const { admin, denied } = await requireAdminUser(req);
    if (denied) return denied;
    const body = await req.json().catch(() => null);
    const userIds = body?.userIds ?? [];
    const postIds = body?.postIds ?? [];
    if (!isIdList(userIds) || !isIdList(postIds)) return fail("Invalid selection", 400);
    if (userIds.length + postIds.length === 0) return fail("Select at least one item", 400);

    return ok({
      unlocked: await unlockVoters(userIds, admin),
      cleared: await clearOldFlags(postIds, admin),
    });
  } catch (error) {
    console.error("POST /api/admin/cleanup error:", error);
    return fail("The clean-up didn't finish. Refresh to see what is left.", 500);
  }
}
