// Sends transactional email through Resend's HTTP API.
// Needs RESEND_API_KEY; EMAIL_FROM must use a domain verified in Resend.

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_FROM = "VeriVerse <no-reply@veriverse.io>";
const SEND_TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 2;

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
  // Lets a retry reach the provider twice without sending two emails.
  idempotencyKey: string;
};

export function isEmailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

// Errors carry only a status or error name: the message body can hold a
// private link, so it must never reach the logs.
export async function sendEmail(message: EmailMessage): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error("RESEND_API_KEY is not set");

  let failure = "unknown";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": message.idempotencyKey,
        },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || DEFAULT_FROM,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });

      if (response.ok) return;

      failure = `status ${response.status}`;
      const canRetry = response.status === 429 || response.status >= 500;
      if (!canRetry) break;
    } catch (error) {
      failure = error instanceof Error ? error.name : "network error";
    }
  }

  throw new Error(`Email send failed: ${failure}`);
}

export function buildPasswordResetEmail(
  resetUrl: string
): Pick<EmailMessage, "subject" | "text" | "html"> {
  const ignoreNote =
    "If you did not ask for this, you can ignore this email. Your password has not changed.";

  return {
    subject: "Reset your VeriVerse password",
    text: [
      "We received a request to reset your VeriVerse password.",
      `Choose a new password here: ${resetUrl}`,
      "This link works once and expires in 30 minutes.",
      ignoreNote,
    ].join("\n\n"),
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#0d1b2a;max-width:480px">
<p>We received a request to reset your VeriVerse password.</p>
<p><a href="${resetUrl}" style="display:inline-block;background:#0d1b2a;color:#ffffff;padding:12px 24px;border-radius:24px;text-decoration:none">Choose a new password</a></p>
<p>This link works once and expires in 30 minutes.</p>
<p>If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">${resetUrl}</span></p>
<p>${ignoreNote}</p>
</div>`,
  };
}
