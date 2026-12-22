import crypto from "crypto";
import { after, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import { cleanString, isValidEmail } from "@/lib/validation";
import { enforceRateLimit } from "@/lib/rateLimitGuard";
import { getRateLimitKey } from "@/lib/requestIdentity";
import { buildPasswordResetEmail, isEmailConfigured, sendEmail } from "@/lib/email";
import { buildCanonicalUrl } from "@/lib/siteConfig";

const RESET_WINDOW_MS = 30 * 60 * 1000;
// One email per account per minute, whichever network the requests come from.
const RESEND_COOLDOWN_MS = 60 * 1000;

export async function POST(req: Request) {
  try {
    await connectDB();
    const limitResponse = enforceRateLimit({
      key: getRateLimitKey(req, "forgot_password"),
      windowMs: 60 * 1000,
      max: 5,
      message: "Too many reset requests. Please wait a minute.",
    });

    if (limitResponse) return limitResponse;

    const body = await req.json();
    const email = cleanString(body?.email, { maxLength: 120 });

    if (!email || !isValidEmail(email)) {
      return NextResponse.json(
        { success: false, message: "Please enter a valid email address." },
        { status: 400 }
      );
    }

    const isProduction = process.env.NODE_ENV === "production";

    // Checked before the account lookup, so this answer is the same for every
    // address and never reveals whether an account exists.
    if (isProduction && !isEmailConfigured()) {
      console.error("Password reset is unavailable: RESEND_API_KEY is not set");
      return NextResponse.json(
        {
          success: false,
          message:
            "Password reset emails are unavailable right now. Please contact admin@veriverse.io.",
        },
        { status: 503 }
      );
    }

    const user = await User.findOne({ email });
    let resetUrl: string | undefined;

    const issuedAt = user?.passwordResetExpiresAt
      ? new Date(user.passwordResetExpiresAt).getTime() - RESET_WINDOW_MS
      : 0;
    const sentRecently = Date.now() - issuedAt < RESEND_COOLDOWN_MS;

    if (user && !(isProduction && sentRecently)) {
      const token = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

      user.passwordResetTokenHash = tokenHash;
      user.passwordResetExpiresAt = new Date(Date.now() + RESET_WINDOW_MS);
      await user.save();

      const path = `/reset-password?token=${token}`;
      // Production links use the fixed site address, never the request's own
      // host, so a forged host cannot put another site in the email.
      const link = isProduction
        ? buildCanonicalUrl(path)
        : `${new URL(req.url).origin}${path}`;
      if (!isProduction) resetUrl = link;

      if (isEmailConfigured()) {
        const userId = user._id;
        const to = user.email;

        // Sent after the response, so response time does not reveal whether
        // an account exists. If it fails, the unused token is cleared and the
        // person can ask again straight away.
        after(async () => {
          try {
            await sendEmail({
              to,
              ...buildPasswordResetEmail(link),
              idempotencyKey: `password-reset/${tokenHash}`,
            });
          } catch (error) {
            console.error("Password reset email failed", {
              userId: String(userId),
              reason: error instanceof Error ? error.message : "unknown",
            });
            await User.updateOne(
              { _id: userId, passwordResetTokenHash: tokenHash },
              { $set: { passwordResetTokenHash: "", passwordResetExpiresAt: null } }
            ).catch(() => null);
          }
        });
      }
    }

    return NextResponse.json({
      success: true,
      message: "If an account uses that email, we have sent a reset link. Check your inbox and spam folder.",
      resetUrl,
    });
  } catch (error) {
    console.error("Failed to create password reset request", error);

    return NextResponse.json(
      { success: false, message: "Failed to create password reset request" },
      { status: 500 }
    );
  }
}