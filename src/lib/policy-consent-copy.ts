import type { PrismaClient } from "@prisma/client";
import { after } from "next/server";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { betaAgreementTextSha256 } from "@/lib/beta-agreement";
import { BETA_AGREEMENT_CONTEXT, BETA_AGREEMENT_VERSION, betaAgreement } from "@/lib/beta-agreement-content";
import { getDb } from "@/lib/db";
import { sendTransactionalEmail, TransactionalEmailError } from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { captureOperationalError } from "@/lib/monitoring";
import { publicPolicies } from "@/lib/public-policy-content";

/**
 * A10-07 (owner 2026-12-09): "註冊完後立刻寄一封他的同意書到他的信箱，有個依據".
 *
 * After a consent is recorded the platform e-mails the consenting account a
 * copy of what it agreed to:
 * - 封測合作協議 (`context = beta_agreement`): right after the owner's
 *   acceptance, the full text of the accepted version, the time, the account
 *   and the vendor it was accepted for.
 * - Terms and privacy notice (`merchant_registration`,
 *   `vendor_member_invitation`): the accepted versions and links, only once
 *   the account's login address is verified (merchant registration: when the
 *   verification link is opened or a password reset completes; an invited
 *   account starts verified), so nothing goes to an unverified address.
 *
 * Everything comes from server records: the consent row names the account,
 * vendor and versions; the recipient is that account's current login address
 * (`User.email`); the vendor name is that consent's vendor. Nothing from a
 * request or another tenant reaches the mail.
 *
 * Once per consent: inserting the `PolicyConsentCopyEmail` row (unique
 * `consentId`) is the claim to send, so a repeated or concurrent submission
 * sends nothing more, and the provider idempotency key is the consent id. It
 * is transactional platform mail sent directly (like the account security
 * notices), outside the vendor e-mail queue and its daily limit. A failed send
 * never undoes the consent: it is retried once at once, then left `failed`
 * with an audit row and an operational alert.
 */
export const POLICY_CONSENT_COPY_REGISTRATION_CONTEXTS = ["merchant_registration", "vendor_member_invitation"] as const;
/** Provider calls per copy (one immediate retry on a transient failure). */
export const POLICY_CONSENT_COPY_MAX_ATTEMPTS = 2;
/** Older consents of one account are not looked up beyond this. */
const REGISTRATION_COPY_BATCH = 5;

export type PolicyConsentCopyResult =
  | { status: "sent" }
  | { status: "failed"; errorCode: string }
  | { status: "already_handled" }
  | { status: "ineligible" }
  | { status: "missing" };

type CopyDb = Pick<PrismaClient, "userPolicyConsent" | "policyConsentCopyEmail">;

type ConsentForCopy = {
  id: string;
  userId: string;
  vendorId: string | null;
  context: string;
  termsVersion: string | null;
  privacyVersion: string | null;
  agreementVersion: string | null;
  acceptedAt: Date;
  user: { email: string; status: string; emailVerifiedAt: Date | null };
  vendor: { name: string } | null;
};

type CopyMessage = { subject: string; text: string; html: string };

const consentSelect = {
  id: true,
  userId: true,
  vendorId: true,
  context: true,
  termsVersion: true,
  privacyVersion: true,
  agreementVersion: true,
  acceptedAt: true,
  user: { select: { email: true, status: true, emailVerifiedAt: true } },
  vendor: { select: { name: true } },
} as const;

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** e.g. 「2026年12月9日 下午3:04:05」, always Taiwan time. */
export function formatTaipeiTime(value: Date) {
  return new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", dateStyle: "long", timeStyle: "medium" }).format(value);
}

function appUrl(path: string) {
  return new URL(path, getCanonicalAppUrl()).toString();
}

function isRegistrationContext(context: string) {
  return (POLICY_CONSENT_COPY_REGISTRATION_CONTEXTS as readonly string[]).includes(context);
}

const SAVE_NOTE = "這是你同意的內容副本，請保存。";

/** The 封測合作協議 copy: the full text of the version this consent accepted. */
export function betaAgreementCopyMessage(consent: { acceptedAt: Date; agreementVersion: string; accountEmail: string; vendorName: string }): CopyMessage {
  const facts: Array<[string, string]> = [
    ["協議", betaAgreement.title],
    ["版本", consent.agreementVersion],
    ["同意時間", `${formatTaipeiTime(consent.acceptedAt)}（台灣時間）`],
    ["同意者帳號", consent.accountEmail],
    ["乙方（商家）", consent.vendorName],
    ["甲方", `${betaAgreement.operator.name}（${betaAgreement.operator.email}）`],
    ["全文 SHA-256", betaAgreementTextSha256()],
  ];
  const publicUrl = appUrl("/policies/beta-agreement");
  const clauses = betaAgreement.sections.map((section) => ({
    heading: `第 ${section.number} 條　${section.heading}`,
    items: section.items,
  }));
  const text = [
    SAVE_NOTE,
    "",
    ...facts.map(([label, value]) => `${label}：${value}`),
    "",
    `—— ${betaAgreement.title}全文 ——`,
    "",
    betaAgreement.preamble,
    ...clauses.flatMap((clause) => ["", clause.heading, ...clause.items.map((item, index) => `${index + 1}. ${item}`)]),
    "",
    "——",
    `公開頁面（顯示平台目前的版本）：${publicUrl}`,
    `你同意的是上面列出的版本 ${consent.agreementVersion}。如有疑問，請寫信到 ${betaAgreement.operator.email}。`,
  ].join("\n");
  const html = `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">${escapeHtml(betaAgreement.title)}：你同意的內容副本</h2>
        <p><strong>${escapeHtml(SAVE_NOTE)}</strong></p>
        <table style="border-collapse:collapse;margin:0 0 16px">${facts.map(([label, value]) => `<tr><th style="text-align:left;padding:2px 12px 2px 0;vertical-align:top;white-space:nowrap">${escapeHtml(label)}</th><td style="padding:2px 0;word-break:break-all">${escapeHtml(value)}</td></tr>`).join("")}</table>
        <p>${escapeHtml(betaAgreement.preamble)}</p>
        ${clauses.map((clause) => `<h3 style="margin:16px 0 4px">${escapeHtml(clause.heading)}</h3><ol style="margin:0;padding-left:24px">${clause.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ol>`).join("\n")}
        <p style="margin-top:20px;color:#475569">公開頁面（顯示平台目前的版本）：<a href="${escapeHtml(publicUrl)}">${escapeHtml(publicUrl)}</a><br>你同意的是上面列出的版本 ${escapeHtml(consent.agreementVersion)}。如有疑問，請寫信到 ${escapeHtml(betaAgreement.operator.email)}。</p>
      </div>
    `;
  return { subject: `CelebrateDeal｜你已同意的《${betaAgreement.title}》副本（版本 ${consent.agreementVersion}）`, text, html };
}

/** The terms and privacy copy: the accepted versions and where to read them. */
export function registrationPolicyCopyMessage(consent: { acceptedAt: Date; termsVersion: string; privacyVersion: string; accountEmail: string; context: string }): CopyMessage {
  const occasion = consent.context === "vendor_member_invitation" ? "接受商家成員邀請、建立帳號時" : "註冊 CelebrateDeal 時";
  const policies = [
    { label: publicPolicies.terms!.title, version: consent.termsVersion, url: appUrl("/policies/terms") },
    { label: publicPolicies.privacy!.title, version: consent.privacyVersion, url: appUrl("/policies/privacy") },
  ];
  const facts: Array<[string, string]> = [
    ["同意時間", `${formatTaipeiTime(consent.acceptedAt)}（台灣時間）`],
    ["同意者帳號", consent.accountEmail],
    ...policies.map((policy): [string, string] => [policy.label, `版本 ${policy.version}`]),
  ];
  const note = "連結開啟的是平台目前公布的版本；日後條款更新時，你當初同意的版本以本信列出的版本號為準。";
  const text = [
    SAVE_NOTE,
    "",
    `你在${occasion}同意了以下條款：`,
    "",
    ...facts.map(([label, value]) => `${label}：${value}`),
    "",
    ...policies.map((policy) => `${policy.label}：${policy.url}`),
    "",
    note,
  ].join("\n");
  const html = `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你已同意的條款版本</h2>
        <p><strong>${escapeHtml(SAVE_NOTE)}</strong></p>
        <p>你在${escapeHtml(occasion)}同意了以下條款：</p>
        <table style="border-collapse:collapse;margin:0 0 16px">${facts.map(([label, value]) => `<tr><th style="text-align:left;padding:2px 12px 2px 0;white-space:nowrap">${escapeHtml(label)}</th><td style="padding:2px 0;word-break:break-all">${escapeHtml(value)}</td></tr>`).join("")}</table>
        <ul>${policies.map((policy) => `<li><a href="${escapeHtml(policy.url)}">${escapeHtml(policy.label)}</a>（版本 ${escapeHtml(policy.version)}）</li>`).join("")}</ul>
        <p style="color:#475569">${escapeHtml(note)}</p>
      </div>
    `;
  return { subject: "CelebrateDeal｜你已同意的使用條款與隱私通知版本", text, html };
}

/** The mail for this consent, or null when it must not (or cannot) be sent. */
function copyMessageFor(consent: ConsentForCopy): CopyMessage | null {
  if (consent.user.status !== "active") return null;
  if (consent.context === BETA_AGREEMENT_CONTEXT) {
    // Only the text this code carries can be sent: a consent to another
    // version (a deploy changed it in between) gets no copy rather than a wrong one.
    if (consent.agreementVersion !== BETA_AGREEMENT_VERSION || !consent.vendor) return null;
    return betaAgreementCopyMessage({
      acceptedAt: consent.acceptedAt,
      agreementVersion: consent.agreementVersion,
      accountEmail: consent.user.email,
      vendorName: consent.vendor.name,
    });
  }
  if (isRegistrationContext(consent.context)) {
    // Never to an address the account has not proven.
    if (!consent.user.emailVerifiedAt || !consent.termsVersion || !consent.privacyVersion) return null;
    return registrationPolicyCopyMessage({
      acceptedAt: consent.acceptedAt,
      termsVersion: consent.termsVersion,
      privacyVersion: consent.privacyVersion,
      accountEmail: consent.user.email,
      context: consent.context,
    });
  }
  return null;
}

function errorCodeOf(error: unknown) {
  return error instanceof TransactionalEmailError ? error.code : "unknown";
}

/** Network errors, provider 5xx and 429 may succeed on a second call; the rest will not. */
function isRetryable(error: unknown) {
  if (!(error instanceof TransactionalEmailError)) return false;
  if (error.code === "network") return true;
  return error.code === "provider_rejected" && error.providerStatus !== null && (error.providerStatus >= 500 || error.providerStatus === 429);
}

async function audit(consent: ConsentForCopy, action: string, after: Record<string, unknown>) {
  await writeAuditLog({
    vendorId: consent.vendorId,
    actorId: consent.userId,
    actorLabel: "system",
    action,
    targetType: "UserPolicyConsent",
    targetId: consent.id,
    // Versions and outcome only: no address, name or mail text.
    after: auditSnapshot({
      context: consent.context,
      ...(consent.agreementVersion ? { agreementVersion: consent.agreementVersion } : {}),
      ...(consent.termsVersion ? { termsVersion: consent.termsVersion } : {}),
      ...(consent.privacyVersion ? { privacyVersion: consent.privacyVersion } : {}),
      ...after,
    }),
  }).catch(() => undefined);
}

async function sendCopy(db: CopyDb, consent: ConsentForCopy): Promise<PolicyConsentCopyResult> {
  const message = copyMessageFor(consent);
  if (!message) return { status: "ineligible" };
  const claimed = await db.policyConsentCopyEmail.createMany({
    data: [{ consentId: consent.id, status: "sending", recipientMaskedEmail: maskEmailRecipient(consent.user.email) }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) return { status: "already_handled" };

  let attempt = 0;
  let sent: { id: string } | null = null;
  let lastError: unknown = null;
  while (!sent && attempt < POLICY_CONSENT_COPY_MAX_ATTEMPTS) {
    attempt += 1;
    try {
      sent = await sendTransactionalEmail({
        to: consent.user.email,
        subject: message.subject,
        text: message.text,
        html: message.html,
        idempotencyKey: `policy-consent-copy:${consent.id}`,
      });
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) break;
    }
  }

  if (sent) {
    // The mail went out; a failed bookkeeping write never causes a resend.
    await db.policyConsentCopyEmail.update({
      where: { consentId: consent.id },
      data: { status: "sent", attemptCount: attempt, providerMessageId: sent.id, sentAt: new Date(), lastErrorCode: null },
    }).catch(() => undefined);
    await audit(consent, "policy_consent_copy_sent", { attempts: attempt });
    return { status: "sent" };
  }

  const errorCode = errorCodeOf(lastError);
  await db.policyConsentCopyEmail.update({
    where: { consentId: consent.id },
    data: { status: "failed", attemptCount: attempt, lastErrorCode: errorCode },
  }).catch(() => undefined);
  await audit(consent, "policy_consent_copy_failed", { attempts: attempt, errorCode });
  try {
    captureOperationalError(lastError, { source: "policy-consent-copy", operation: "send", status: "failed", errorCode });
  } catch {
    // Monitoring never changes the outcome.
  }
  return { status: "failed", errorCode };
}

/**
 * E-mails the 封測合作協議 copy for this account's acceptance of `agreementVersion`
 * for `vendorId` (the unique consent row). Never throws.
 */
export async function sendBetaAgreementCopy(
  input: { userId: string; vendorId: string; agreementVersion: string },
  db: CopyDb = getDb(),
): Promise<PolicyConsentCopyResult> {
  try {
    const consent = await db.userPolicyConsent.findFirst({
      where: { userId: input.userId, vendorId: input.vendorId, context: BETA_AGREEMENT_CONTEXT, agreementVersion: input.agreementVersion },
      select: consentSelect,
    });
    if (!consent) return { status: "missing" };
    return await sendCopy(db, consent);
  } catch (error) {
    try {
      captureOperationalError(error, { source: "policy-consent-copy", operation: "beta-agreement", status: "failed" });
    } catch {
      // Monitoring never changes the outcome.
    }
    return { status: "failed", errorCode: "unknown" };
  }
}

/**
 * E-mails the terms and privacy copy for each of this account's registration
 * or invitation consents that has none yet, if its login address is
 * verified. Safe to call whenever an address becomes verified. Never throws.
 */
export async function sendRegistrationPolicyConsentCopies(userId: string, db: CopyDb = getDb()): Promise<PolicyConsentCopyResult[]> {
  try {
    const consents = await db.userPolicyConsent.findMany({
      where: {
        userId,
        context: { in: [...POLICY_CONSENT_COPY_REGISTRATION_CONTEXTS] },
        copyEmail: { is: null },
        user: { status: "active", emailVerifiedAt: { not: null } },
      },
      orderBy: [{ acceptedAt: "asc" }, { id: "asc" }],
      take: REGISTRATION_COPY_BATCH,
      select: consentSelect,
    });
    const results: PolicyConsentCopyResult[] = [];
    for (const consent of consents) results.push(await sendCopy(db, consent));
    return results;
  } catch (error) {
    try {
      captureOperationalError(error, { source: "policy-consent-copy", operation: "registration", status: "failed" });
    } catch {
      // Monitoring never changes the outcome.
    }
    return [{ status: "failed", errorCode: "unknown" }];
  }
}

/** Sends the 封測合作協議 copy after the response; the acceptance never waits for mail. */
export function scheduleBetaAgreementCopy(input: { userId: string; vendorId: string; agreementVersion: string }) {
  after(async () => {
    await sendBetaAgreementCopy(input);
  });
}

/** Sends any pending terms and privacy copy of this account after the response. */
export function scheduleRegistrationPolicyConsentCopies(userId: string) {
  after(async () => {
    await sendRegistrationPolicyConsentCopies(userId);
  });
}
