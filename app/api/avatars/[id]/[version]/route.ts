import { NextResponse } from "next/server";
import { fail } from "@/lib/apiResponse";
import { avatarVersion, isImageData, servedAvatar } from "@/lib/avatar";
import { connectDB } from "@/lib/mongodb";
import { isValidObjectId } from "@/lib/validation";
import User from "@/models/User";

type RouteContext = {
  params: Promise<{ id: string; version: string }>;
};

// Public, like the photos already were in public posts and profiles.
export async function GET(_req: Request, context: RouteContext) {
  try {
    const { id, version } = await context.params;
    if (!isValidObjectId(id)) return fail("Photo not found", 404);

    await connectDB();
    const user = await User.findById(id).select("avatarUrl");
    const stored: string = user?.get("avatarUrl", null, { getters: false }) || "";
    // An old link must not show a photo that was changed or removed.
    if (!isImageData(stored) || avatarVersion(stored) !== version) return fail("Photo not found", 404);

    const image = await servedAvatar(stored);
    if (!image) return fail("Photo not found", 404);

    return new NextResponse(new Uint8Array(image), {
      headers: {
        "Content-Type": "image/webp",
        // Phones keep it for a month. The shared cache keeps it for a day, so a
        // removed photo stops being served soon after.
        "Cache-Control": "public, max-age=2592000, s-maxage=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("GET /api/avatars error:", error);
    return fail("Failed to load photo", 500);
  }
}
