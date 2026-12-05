import { randomInt, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { MFA_ENROLLMENT_EMAIL_PURPOSE, mfaEnrollmentEmailCodeHash } from "../../../src/lib/mfa-enrollment-email";

/**
 * A9-b ② (SEC-01): before a first factor, the account types a code e-mailed
 * to its login address. The browser server runs without an e-mail provider,
 * so this fixture stands in for the mailbox only: it stores a code for the
 * account's newest active session exactly as the send step would (same
 * keyed hash; the test process shares the loopback server's synthetic
 * CSRF_SECRET, see playwright.config.ts) and returns it. The test then types
 * it into the real form, so verification, the QR step and the consumption in
 * the enrolment transaction are all checked by the application as usual.
 */
export async function seedMfaEnrollmentEmailCode(db: PrismaClient, where: { id: string } | { email: string }) {
  const user = await db.user.findUniqueOrThrow({ where, select: { id: true, email: true } });
  const session = await db.userSession.findFirst({
    where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!session) throw new Error("No active session to bind the enrolment e-mail code to.");
  const challengeId = randomUUID();
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  await db.userMfaEnrollmentEmailChallenge.create({
    data: {
      id: challengeId,
      userId: user.id,
      sessionId: session.id,
      purpose: MFA_ENROLLMENT_EMAIL_PURPOSE,
      codeHash: mfaEnrollmentEmailCodeHash({ challengeId, userId: user.id, sessionId: session.id, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, email: user.email, code }),
      expiresAt: new Date(Date.now() + 10 * 60_000),
    },
  });
  return code;
}

/** Visible labels of the e-mail step (src/components/mfa-enrollment-email-step.tsx). */
export const MFA_ENROLLMENT_EMAIL_CODE_LABEL = "登記雙重驗證：Email 裡的 6 位數驗證碼";
export const MFA_ENROLLMENT_EMAIL_CONFIRM_BUTTON = "確認 Email 驗證碼";
