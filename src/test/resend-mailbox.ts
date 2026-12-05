import { vi } from "vitest";

/** One message the stubbed Resend provider received. */
export type CapturedMail = { to: string; subject: string; text: string; html: string; idempotencyKey: string | null };

/**
 * Replaces the Resend HTTP API with an in-memory mailbox (synthetic key and
 * sender, no network). `failNext` makes the next send answer 500. Callers
 * undo it with `vi.unstubAllEnvs()` and `vi.unstubAllGlobals()`.
 */
export function stubResendMailbox() {
  const mails: CapturedMail[] = [];
  const state = { failNext: false };
  const provider = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== "https://api.resend.com/emails") throw new Error(`unexpected fetch ${String(url)}`);
    if (state.failNext) {
      state.failNext = false;
      return new Response("synthetic outage", { status: 500 });
    }
    const body = JSON.parse(String(init?.body)) as { to: string; subject: string; text: string; html: string };
    const headers = new Headers(init?.headers);
    mails.push({ to: body.to, subject: body.subject, text: body.text, html: body.html, idempotencyKey: headers.get("Idempotency-Key") });
    return Response.json({ id: `synthetic-message-${mails.length}` });
  });
  vi.stubEnv("RESEND_API_KEY", "synthetic-resend-key");
  vi.stubEnv("EMAIL_FROM", "CelebrateDeal <no-reply@example.test>");
  vi.stubGlobal("fetch", provider);
  return { mails, provider, state };
}

/** The 6-digit code of an MFA enrolment e-mail (it stands alone on its own line). */
export function mfaEnrollmentCodeFrom(mail: CapturedMail) {
  const match = mail.text.match(/\n\n([0-9]{6})\n\n/u);
  if (!match?.[1]) throw new Error("no enrolment code in this mail");
  return match[1];
}
