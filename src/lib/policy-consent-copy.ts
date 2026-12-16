import type { PrismaClient } from "@prisma/client";
import { after } from "next/server";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { archivedBetaAgreement } from "@/lib/beta-agreement-archive";
import { BETA_AGREEMENT_CONTEXT, betaAgreement as currentBetaAgreement } from "@/lib/beta-agreement-content";
import { getDb } from "@/lib/db";
import { escapeHtml, isTransactionalEmailConfigured, sendTransactionalEmail, TransactionalEmailError } from "@/lib/email";
import { maskEmailRecipient } from "@/lib/email-delivery-pii";
import { captureOperationalError } from "@/lib/monitoring";
import { publicPolicies } from "@/lib/public-policy-content";

/**
 * A10-07 (owner 2026-12-09): "註冊完後立刻寄一封他的同意書到他的信箱，有個依據".
 *
 * After a consent is recorded the platform e-mails the consenting account a
 * copy of what it agreed to:
 * - 封測合作協議 (`context = beta_agreement`): right after the owner's
 *   acceptance (the owner asked for "immediately", so also before the login
 *   address is verified), the full text of the accepted version, the time,
 *   the account and, once the address is verified, the vendor's name. An
 *   unverified address gets "你的商家帳號" instead of the name the registrant
 *   typed, and every copy opens with what to do if it was not the
 *   recipient's doing (review A10-07 MINOR-1).
 * - Terms and privacy notice (`merchant_registration`,
 *   `vendor_member_invitation`): the accepted versions and links, only once
 *   the account's login address is verified, so nothing goes to an
 *   unverified address. It is scheduled when an action verifies the address
 *   for the first time: the verification link, a completed password reset,
 *   an accepted member invitation (new account, or an existing one that was
 *   unverified) and a completed login email change of an unverified
 *   account. An account verified earlier gets no copy of an old consent
 *   from a later reset, invitation or email change (recheck MINOR-N1); nor
 *   does the email-change revert link, which restores an address the
 *   account already had.
 *
 * Everything comes from server records: the consent row names the account,
 * vendor and versions; the recipient is that account's current login address
 * (`User.email`); the vendor name is that consent's vendor. Nothing from a
 * request or another tenant reaches the mail. Text a person typed (the vendor
 * name) loses line breaks and control characters before it goes into a mail.
 *
 * Once per consent: inserting the `PolicyConsentCopyEmail` row (unique
 * `consentId`) is the claim to send, so a repeated or concurrent submission
 * sends nothing more, and the provider idempotency key is the consent id. It
 * is transactional platform mail sent directly (like the account security
 * notices), outside the vendor e-mail queue and its daily limit. A failed send
 * never undoes the consent: a transient failure is retried once after a short
 * pause, then the row is left `failed`. A 409 on the idempotency key is
 * uncertain (the provider may still be handling an earlier call, or that call
 * may later fail), so it is left `failed` with `lastErrorCode = "uncertain"`
 * rather than recorded as sent (recheck NIT-N1). The email-deliveries job
 * (`retryPolicyConsentCopies`) sends `failed` rows and `sending` rows idle for
 * 15 minutes again, at most 3 rounds and only within 23 hours (inside the
 * provider's 24-hour idempotency window); after that it marks the row
 * exhausted and alerts once.
 */
export const POLICY_CONSENT_COPY_REGISTRATION_CONTEXTS = ["merchant_registration", "vendor_member_invitation"] as const;
/** Provider calls per send (one retry after a short pause on a transient failure). */
export const POLICY_CONSENT_COPY_MAX_ATTEMPTS = 2;
/** Pause before that retry. */
export const POLICY_CONSENT_COPY_RETRY_DELAY_MS = 1_500;
/** Job rounds per copy after the first send. */
export const POLICY_CONSENT_COPY_MAX_RETRIES = 3;
/** A `sending` row this idle was abandoned (the first send takes well under a minute). */
export const POLICY_CONSENT_COPY_STALE_SENDING_MS = 15 * 60_000;
/** The provider keeps idempotency keys for 24 hours; no resend after this. */
export const POLICY_CONSENT_COPY_RETRY_WINDOW_MS = 23 * 60 * 60_000;
const RETRY_BATCH = 20;
/** Older consents of one account are not looked up beyond this. */
const REGISTRATION_COPY_BATCH = 5;
const SOURCE = "policy-consent-copy";

export type PolicyConsentCopyResult =
  | { status: "sent" }
  | { status: "failed"; errorCode: string }
  | { status: "already_handled" }
  | { status: "ineligible" }
  | { status: "missing" };

type CopyDb = Pick<PrismaClient, "userPolicyConsent" | "policyConsentCopyEmail">;
type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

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

/** One line of typed text: line breaks, control and format characters become a space. */
export function singleLineText(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s{2,}/gu, " ").trim();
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
const UNVERIFIED_VENDOR_LABEL = "你的商家帳號";

function supportUrl() {
  return appUrl("/support");
}

function notMeNote() {
  return `如果這不是你本人的操作，請忽略這封信，並到客服頁聯絡我們：${supportUrl()}`;
}

function factsTable(facts: Array<[string, string]>) {
  return `<table style="border-collapse:collapse;margin:0 0 16px">${facts.map(([label, value]) => `<tr><th style="text-align:left;padding:2px 12px 2px 0;vertical-align:top;white-space:nowrap">${escapeHtml(label)}</th><td style="padding:2px 0;word-break:break-all">${escapeHtml(value)}</td></tr>`).join("")}</table>`;
}

/**
 * The 封測合作協議 copy: a short summary of what was accepted and a link to the
 * full text of that exact version (`/policies/beta-agreement/<version>`, from the
 * version archive). The full text and its hash are not in the mail: a long
 * legal-text message was rejected by Gmail as likely unsolicited (staging
 * 2026-12-12; owner decision 2026-12-16). `vendorName` is null while the login
 * address is unverified: the mail then names no vendor (the registrant typed
 * that name).
 */
export function betaAgreementCopyMessage(consent: { acceptedAt: Date; agreementVersion: string; accountEmail: string; vendorName: string | null }): CopyMessage {
  // The text of the version this consent accepted (the archive holds every version ever offered).
  const betaAgreement = archivedBetaAgreement(consent.agreementVersion) ?? currentBetaAgreement;
  const vendorLabel = consent.vendorName === null ? UNVERIFIED_VENDOR_LABEL : singleLineText(consent.vendorName) || UNVERIFIED_VENDOR_LABEL;
  const facts: Array<[string, string]> = [
    ["協議", betaAgreement.title],
    ["版本", consent.agreementVersion],
    ["同意時間", `${formatTaipeiTime(consent.acceptedAt)}（台灣時間）`],
    ["同意者帳號（目前登入信箱）", singleLineText(consent.accountEmail)],
    ["乙方（商家）", vendorLabel],
    ["甲方", betaAgreement.operator.name],
  ];
  const fullTextUrl = appUrl(`/policies/beta-agreement/${encodeURIComponent(consent.agreementVersion)}`);
  const linkLabel = "查看你同意的版本全文";
  const closing = `如有疑問，請到客服頁聯絡我們：${supportUrl()}`;
  const text = [
    notMeNote(),
    "",
    SAVE_NOTE,
    "",
    ...facts.map(([label, value]) => `${label}：${value}`),
    "",
    `${linkLabel}：${fullTextUrl}`,
    closing,
  ].join("\n");
  const html = `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <p style="color:#475569">${escapeHtml(notMeNote())}</p>
        <h2 style="margin:0 0 12px">${escapeHtml(betaAgreement.title)}：你同意的內容副本</h2>
        <p><strong>${escapeHtml(SAVE_NOTE)}</strong></p>
        <ul style="margin:0 0 16px;padding-left:20px">${facts.map(([label, value]) => `<li>${escapeHtml(label)}：${escapeHtml(value)}</li>`).join("")}</ul>
        <p><a href="${escapeHtml(fullTextUrl)}">${escapeHtml(linkLabel)}</a><br><span style="color:#475569">${escapeHtml(fullTextUrl)}</span></p>
        <p style="color:#475569">${escapeHtml(closing)}</p>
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
    ["同意者帳號（目前登入信箱）", singleLineText(consent.accountEmail)],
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
        ${factsTable(facts)}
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
    // Only a version in the archive can be linked: a consent to an unknown
    // version gets no copy rather than a link to the wrong text.
    if (!consent.agreementVersion || !archivedBetaAgreement(consent.agreementVersion) || !consent.vendor) return null;
    return betaAgreementCopyMessage({
      acceptedAt: consent.acceptedAt,
      agreementVersion: consent.agreementVersion,
      accountEmail: consent.user.email,
      vendorName: consent.user.emailVerifiedAt ? consent.vendor.name : null,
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

/**
 * 409 on this idempotency key: the provider is still handling an earlier call
 * with it, or that call carried another body. Whether a mail went out is
 * unknown, so the job asks again later under the same key, which either
 * returns the earlier result or sends once.
 */
function isIdempotencyConflict(error: unknown) {
  return error instanceof TransactionalEmailError && error.code === "provider_rejected" && error.providerStatus === 409;
}

type DeliveryOutcome =
  | { sent: true; providerMessageId: string | null; attempts: number }
  | { sent: false; errorCode: string; attempts: number };

async function deliver(consent: ConsentForCopy, message: CopyMessage, sleep: Sleep): Promise<DeliveryOutcome> {
  let attempts = 0;
  let lastError: unknown = null;
  while (attempts < POLICY_CONSENT_COPY_MAX_ATTEMPTS) {
    if (attempts > 0) await sleep(POLICY_CONSENT_COPY_RETRY_DELAY_MS);
    attempts += 1;
    try {
      const sent = await sendTransactionalEmail({
        to: consent.user.email,
        subject: message.subject,
        text: message.text,
        html: message.html,
        idempotencyKey: `policy-consent-copy:${consent.id}`,
      });
      return { sent: true, providerMessageId: sent.id, attempts };
    } catch (error) {
      if (isIdempotencyConflict(error)) return { sent: false, errorCode: "uncertain", attempts };
      lastError = error;
      if (!isRetryable(error)) break;
    }
  }
  return { sent: false, errorCode: errorCodeOf(lastError), attempts };
}

async function audit(consent: Pick<ConsentForCopy, "id" | "userId" | "vendorId" | "context" | "agreementVersion" | "termsVersion" | "privacyVersion">, action: string, after: Record<string, unknown>) {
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

/** Writes the outcome of one send (first or retry). A failed bookkeeping write never causes a resend. */
async function recordOutcome(db: CopyDb, consent: ConsentForCopy, outcome: DeliveryOutcome, retry: number) {
  if (outcome.sent) {
    await db.policyConsentCopyEmail.update({
      where: { consentId: consent.id },
      data: { status: "sent", attemptCount: { increment: outcome.attempts }, providerMessageId: outcome.providerMessageId, sentAt: new Date(), lastErrorCode: null },
    }).catch(() => undefined);
    await audit(consent, "policy_consent_copy_sent", { attempts: outcome.attempts, ...(retry > 0 ? { retry } : {}) });
    return;
  }
  await db.policyConsentCopyEmail.update({
    where: { consentId: consent.id },
    data: { status: "failed", attemptCount: { increment: outcome.attempts }, lastErrorCode: outcome.errorCode },
  }).catch(() => undefined);
  await audit(consent, "policy_consent_copy_failed", { attempts: outcome.attempts, errorCode: outcome.errorCode, ...(retry > 0 ? { retry } : {}) });
}

async function sendCopy(db: CopyDb, consent: ConsentForCopy, sleep: Sleep): Promise<PolicyConsentCopyResult> {
  const message = copyMessageFor(consent);
  if (!message) return { status: "ineligible" };
  const claimed = await db.policyConsentCopyEmail.createMany({
    data: [{ consentId: consent.id, status: "sending", recipientMaskedEmail: maskEmailRecipient(consent.user.email) }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) return { status: "already_handled" };
  // No alert here: the job retries it and alerts once if it never goes out
  // (a deployment without the mail provider configured alerts nothing).
  const outcome = await deliver(consent, message, sleep);
  await recordOutcome(db, consent, outcome, 0);
  return outcome.sent ? { status: "sent" } : { status: "failed", errorCode: outcome.errorCode };
}

function reportFailure(error: unknown, operation: string) {
  try {
    captureOperationalError(error, { source: SOURCE, operation, status: "failed" });
  } catch {
    // Monitoring never changes the outcome.
  }
}

/**
 * E-mails the 封測合作協議 copy for this account's acceptance of `agreementVersion`
 * for `vendorId` (the unique consent row). Never throws.
 */
export async function sendBetaAgreementCopy(
  input: { userId: string; vendorId: string; agreementVersion: string },
  db: CopyDb = getDb(),
  sleep: Sleep = defaultSleep,
): Promise<PolicyConsentCopyResult> {
  try {
    const consent = await db.userPolicyConsent.findFirst({
      where: { userId: input.userId, vendorId: input.vendorId, context: BETA_AGREEMENT_CONTEXT, agreementVersion: input.agreementVersion },
      select: consentSelect,
    });
    if (!consent) return { status: "missing" };
    return await sendCopy(db, consent, sleep);
  } catch (error) {
    reportFailure(error, "beta-agreement");
    return { status: "failed", errorCode: "unknown" };
  }
}

/**
 * E-mails the terms and privacy copy for each of this account's registration
 * or invitation consents that has none yet, if its login address is
 * verified. Safe to call whenever an address becomes verified. Never throws.
 */
export async function sendRegistrationPolicyConsentCopies(userId: string, db: CopyDb = getDb(), sleep: Sleep = defaultSleep): Promise<PolicyConsentCopyResult[]> {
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
    for (const consent of consents) results.push(await sendCopy(db, consent, sleep));
    return results;
  } catch (error) {
    reportFailure(error, "registration");
    return [{ status: "failed", errorCode: "unknown" }];
  }
}

/** Runs `task` after the response. Scheduling never breaks the caller, whose change has already committed. */
function scheduleAfterResponse(task: () => Promise<unknown>, operation: string) {
  try {
    after(async () => {
      await task();
    });
  } catch (error) {
    reportFailure(error, operation);
  }
}

/** Sends the 封測合作協議 copy after the response; the acceptance never waits for mail. */
export function scheduleBetaAgreementCopy(input: { userId: string; vendorId: string; agreementVersion: string }) {
  scheduleAfterResponse(() => sendBetaAgreementCopy(input), "schedule-beta-agreement");
}

/** Sends any pending terms and privacy copy of this account after the response. */
export function scheduleRegistrationPolicyConsentCopies(userId: string) {
  scheduleAfterResponse(() => sendRegistrationPolicyConsentCopies(userId), "schedule-registration");
}

export type PolicyConsentCopyRetrySummary = {
  skipped: boolean;
  examined: number;
  sent: number;
  failed: number;
  exhausted: number;
};

/**
 * Email-deliveries job pass: sends `failed` copies and `sending` copies idle
 * for 15 minutes again, oldest first, at most `limit` per round and no new
 * send after `deadline`. Each row gets at most POLICY_CONSENT_COPY_MAX_RETRIES
 * rounds within POLICY_CONSENT_COPY_RETRY_WINDOW_MS of its creation, all under
 * the same provider idempotency key; then `exhaustedAt` is set and one alert
 * goes out. A row is claimed with a conditional update on the status and
 * `updatedAt` read, so two overlapping rounds never send the same row. Skipped
 * entirely while the mail provider is not configured.
 */
export async function retryPolicyConsentCopies(options: {
  db?: CopyDb;
  now?: Date;
  limit?: number;
  deadline?: number;
  sleep?: Sleep;
} = {}): Promise<PolicyConsentCopyRetrySummary> {
  const summary: PolicyConsentCopyRetrySummary = { skipped: false, examined: 0, sent: 0, failed: 0, exhausted: 0 };
  if (!isTransactionalEmailConfigured()) return { ...summary, skipped: true };
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const sleep = options.sleep ?? defaultSleep;
  const rows = await db.policyConsentCopyEmail.findMany({
    where: {
      exhaustedAt: null,
      OR: [
        { status: "failed" },
        { status: "sending", updatedAt: { lt: new Date(now.getTime() - POLICY_CONSENT_COPY_STALE_SENDING_MS) } },
      ],
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: options.limit ?? RETRY_BATCH,
    select: { id: true, consentId: true, status: true, retryCount: true, createdAt: true, updatedAt: true },
  });
  for (const row of rows) {
    if (options.deadline !== undefined && Date.now() > options.deadline) break;
    summary.examined += 1;
    const unchanged = { id: row.id, exhaustedAt: null, status: row.status, updatedAt: row.updatedAt };
    const consent = await db.userPolicyConsent.findUnique({ where: { id: row.consentId }, select: consentSelect });
    const tooOld = row.createdAt.getTime() < now.getTime() - POLICY_CONSENT_COPY_RETRY_WINDOW_MS;
    if (row.retryCount >= POLICY_CONSENT_COPY_MAX_RETRIES || tooOld || !consent) {
      if (await exhaust(db, unchanged, consent, tooOld ? "retry_window_passed" : "retries_used")) summary.exhausted += 1;
      continue;
    }
    const message = copyMessageFor(consent);
    if (!message) {
      // The account or version no longer qualifies: stop without an alert.
      await db.policyConsentCopyEmail.updateMany({ where: unchanged, data: { status: "failed", lastErrorCode: "ineligible", exhaustedAt: new Date() } });
      continue;
    }
    const claimed = await db.policyConsentCopyEmail.updateMany({ where: unchanged, data: { status: "sending", retryCount: { increment: 1 } } });
    if (claimed.count !== 1) continue;
    const retry = row.retryCount + 1;
    const outcome = await deliver(consent, message, sleep);
    await recordOutcome(db, consent, outcome, retry);
    if (outcome.sent) {
      summary.sent += 1;
      continue;
    }
    summary.failed += 1;
    if (retry >= POLICY_CONSENT_COPY_MAX_RETRIES) {
      const latest = await db.policyConsentCopyEmail.findUnique({ where: { id: row.id }, select: { status: true, updatedAt: true } });
      if (latest && await exhaust(db, { id: row.id, exhaustedAt: null, status: latest.status, updatedAt: latest.updatedAt }, consent, "retries_used", outcome.errorCode)) summary.exhausted += 1;
    }
  }
  return summary;
}

/** Sets `exhaustedAt` once; only the round that sets it audits and alerts. */
async function exhaust(
  db: CopyDb,
  unchanged: { id: string; exhaustedAt: null; status: string; updatedAt: Date },
  consent: ConsentForCopy | null,
  reason: string,
  errorCode?: string,
) {
  const marked = await db.policyConsentCopyEmail.updateMany({
    where: unchanged,
    data: { status: "failed", exhaustedAt: new Date() },
  });
  if (marked.count !== 1) return false;
  if (consent) await audit(consent, "policy_consent_copy_exhausted", { reason, ...(errorCode ? { errorCode } : {}) });
  try {
    // Ids and codes only: no address, name or mail text.
    captureOperationalError(new Error("A policy consent copy e-mail was never sent."), { source: SOURCE, operation: "retry_exhausted", status: "exhausted", reason, ...(errorCode ? { errorCode } : {}) });
  } catch {
    // Monitoring never changes the outcome.
  }
  return true;
}
