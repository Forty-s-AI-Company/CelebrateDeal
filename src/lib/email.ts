import type { EmailBrandSnapshot } from "@/lib/email-delivery-pii";
import { sanitizeEmailBrandSnapshot } from "@/lib/email-delivery-pii";
import { vendorMemberRoleLabel } from "@/lib/vendor-roles";

type SendEmailInput = {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  idempotencyKey?: string;
  brand?: EmailBrandSnapshot;
  /** Callers with a tighter budget (e.g. learner notifications) may shorten the
   * provider deadline; it is clamped to 1-10 seconds. */
  timeoutMs?: number;
};

export type TransactionalEmailErrorCode =
  | "configuration"
  | "network"
  | "provider_rejected"
  | "invalid_response";

export class TransactionalEmailError extends Error {
  constructor(
    public readonly code: TransactionalEmailErrorCode,
    public readonly providerStatus: number | null = null,
  ) {
    super(`Transactional email failed (${code}).`);
    this.name = "TransactionalEmailError";
  }
}

function normalizedEmail(value: string) {
  return value.trim().toLowerCase();
}

export function getSmokeTestEmail() {
  const email = normalizedEmail(process.env.SMOKE_TEST_EMAIL ?? "");
  return email.length > 0 ? email : null;
}

export function isAllowedSmokeTestRecipient(email: string) {
  const configuredRecipient = getSmokeTestEmail();
  return configuredRecipient !== null && normalizedEmail(email) === configuredRecipient;
}

export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isSingleMailbox(value: string) {
  return value.length <= 320
    && !/[\s<>,;]/u.test(value)
    && /^[^@]+@[^@]+\.[^@]+$/u.test(value);
}

function parsePlatformFrom(value: string) {
  const candidate = value.trim();
  if (!candidate || /\p{Cc}/u.test(candidate)) return null;
  if (isSingleMailbox(candidate)) return { address: candidate, original: candidate };
  const displayMailbox = candidate.match(/^(.+?)\s*<([^<>]+)>$/u);
  if (!displayMailbox) return null;
  const displayName = displayMailbox[1]?.trim();
  const address = displayMailbox[2]?.trim();
  if (!displayName || !address || /\p{Cc}/u.test(displayName) || !isSingleMailbox(address)) return null;
  return { address, original: candidate };
}

function quotedDisplayName(value: string) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function appendBrandFooter(input: SendEmailInput, contactUrl: string | undefined) {
  if (!contactUrl) return { text: input.text, html: input.html };
  const label = `聯絡主辦單位：${contactUrl}`;
  return {
    text: input.text === undefined ? undefined : `${input.text}\n\n${label}`,
    html: input.html === undefined
      ? undefined
      : `${input.html}\n<p>聯絡主辦單位：${escapeHtml(contactUrl)}</p>`,
  };
}

/**
 * Whether the provider settings sendTransactionalEmail needs are present: an
 * API key and a sender it can parse. Reads the same variables with the same
 * rules, so a caller can stop before creating mail that could never be sent.
 */
export function isTransactionalEmailConfigured(env: NodeJS.ProcessEnv = process.env) {
  const apiKey = env.RESEND_API_KEY;
  const configuredFrom = env.EMAIL_FROM;
  return Boolean(apiKey && configuredFrom && parsePlatformFrom(configuredFrom));
}

export async function sendTransactionalEmail(input: SendEmailInput) {
  const apiKey = process.env.RESEND_API_KEY;
  const configuredFrom = process.env.EMAIL_FROM;

  if (!apiKey || !configuredFrom) {
    throw new TransactionalEmailError("configuration");
  }
  const platformFrom = parsePlatformFrom(configuredFrom);
  if (!platformFrom) throw new TransactionalEmailError("configuration");
  if (input.idempotencyKey && (input.idempotencyKey.length > 256 || !/^[\x21-\x7E]+$/u.test(input.idempotencyKey))) {
    throw new TransactionalEmailError("configuration");
  }

  const brand = sanitizeEmailBrandSnapshot(input.brand);
  const from = brand?.senderName
    ? `${quotedDisplayName(brand.senderName)} <${platformFrom.address}>`
    : platformFrom.original;
  const content = appendBrandFooter(input, brand?.contactUrl);

  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from,
        to: input.to,
        subject: input.subject,
        html: content.html,
        text: content.text,
        ...(brand?.replyTo ? { reply_to: brand.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? Math.min(10_000, Math.max(1_000, Math.floor(input.timeoutMs))) : 10_000),
    });
  } catch {
    throw new TransactionalEmailError("network");
  }

  if (!response.ok) {
    throw new TransactionalEmailError("provider_rejected", response.status);
  }

  const result = await response.json().catch(() => null) as { id?: unknown } | null;
  if (!result || typeof result.id !== "string" || result.id.length === 0) {
    throw new TransactionalEmailError("invalid_response", response.status);
  }

  return { id: result.id };
}

export async function sendPasswordResetEmail({
  to,
  resetUrl,
}: {
  to: string;
  resetUrl: string;
}) {
  const safeTo = escapeHtml(to);
  const safeResetUrl = escapeHtml(resetUrl);
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal 密碼重設連結",
    text: `你收到這封信，是因為有人為 ${to} 申請密碼重設。\n\n請在 30 分鐘內開啟以下連結完成設定：\n${resetUrl}\n\n如果不是你本人操作，可以直接忽略這封信。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">CelebrateDeal 密碼重設</h2>
        <p>你收到這封信，是因為有人為 <strong>${safeTo}</strong> 申請密碼重設。</p>
        <p>請在 30 分鐘內使用以下連結完成設定：</p>
        <p><a href="${safeResetUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">重設密碼</a></p>
        <p style="word-break:break-all;color:#475569">${safeResetUrl}</p>
        <p>如果不是你本人操作，可以直接忽略這封信。</p>
      </div>
    `,
  });
}

/** Merchant account email verification. The link expires and is bound to this address. */
export async function sendMerchantEmailVerificationEmail({
  to,
  verifyUrl,
  validHours,
  idempotencyKey,
}: {
  to: string;
  verifyUrl: string;
  validHours: number;
  idempotencyKey?: string;
}) {
  const safeTo = escapeHtml(to);
  const safeUrl = escapeHtml(verifyUrl);
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜請驗證你的 Email",
    idempotencyKey,
    text: `你好，這封信是為了確認 ${to} 是你本人使用的 Email。\n\n請在 ${validHours} 小時內開啟以下連結完成驗證：\n${verifyUrl}\n\n驗證完成後，才能使用「不需發布專案就公開」的名單型網站等功能。連結過期可以登入後台重新寄送。\n\n如果你沒有註冊 CelebrateDeal，請直接忽略這封信。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">驗證你的 Email</h2>
        <p>你好，這封信是為了確認 <strong>${safeTo}</strong> 是你本人使用的 Email。</p>
        <p>請在 ${validHours} 小時內按下按鈕完成驗證：</p>
        <p><a href="${safeUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">驗證 Email</a></p>
        <p style="word-break:break-all;color:#475569">${safeUrl}</p>
        <p>驗證完成後，才能使用「不需發布專案就公開」的名單型網站等功能。連結過期可以登入後台重新寄送。</p>
        <p>如果你沒有註冊 CelebrateDeal，請直接忽略這封信。</p>
      </div>
    `,
  });
}

/**
 * Sent to the NEW address of a requested login email change. Opening the link
 * (and pressing the button on the page) completes the change; the link is
 * single-use, expires, and is bound to this address. The account is named
 * only by its masked current address, so someone tricked into "verifying" an
 * address for a stranger's account can tell it is not theirs.
 */
export async function sendAccountEmailChangeVerificationEmail({
  to,
  maskedCurrentEmail,
  confirmUrl,
  validMinutes,
  idempotencyKey,
}: {
  to: string;
  maskedCurrentEmail: string;
  confirmUrl: string;
  validMinutes: number;
  idempotencyKey?: string;
}) {
  const safeTo = escapeHtml(to);
  const safeCurrent = escapeHtml(maskedCurrentEmail);
  const safeUrl = escapeHtml(confirmUrl);
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜請確認新的登入 Email",
    idempotencyKey,
    text: `你好，有人要求把目前登入 Email 為 ${maskedCurrentEmail} 的 CelebrateDeal 帳號，改用 ${to} 登入。\n\n若不認得此帳號請勿確認，直接忽略這封信即可，任何帳號都不會變更。\n\n如果是你本人操作，請在 ${validMinutes} 分鐘內開啟以下連結完成變更：\n${confirmUrl}\n\n完成後請改用這個 Email 登入，所有裝置的登入狀態都會結束。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">確認新的登入 Email</h2>
        <p>你好，有人要求把目前登入 Email 為 <strong>${safeCurrent}</strong> 的 CelebrateDeal 帳號，改用 <strong>${safeTo}</strong> 登入。</p>
        <p><strong>若不認得此帳號請勿確認</strong>，直接忽略這封信即可，任何帳號都不會變更。</p>
        <p>如果是你本人操作，請在 ${validMinutes} 分鐘內按下按鈕完成變更：</p>
        <p><a href="${safeUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">確認變更登入 Email</a></p>
        <p style="word-break:break-all;color:#475569">${safeUrl}</p>
        <p>完成後請改用這個 Email 登入，所有裝置的登入狀態都會結束。</p>
      </div>
    `,
  });
}

/**
 * Security notice to the CURRENT address when a login email change is
 * requested. It names the new address only masked. Its only link is the
 * single-use revert link ("不是我操作，還原 Email"), which can cancel or undo
 * the change but never complete it.
 */
export async function sendAccountEmailChangeNoticeEmail({
  to,
  maskedNewEmail,
  revertUrl,
  revertValidDays,
  idempotencyKey,
}: {
  to: string;
  maskedNewEmail: string;
  revertUrl: string;
  revertValidDays: number;
  idempotencyKey?: string;
}) {
  const safeMasked = escapeHtml(maskedNewEmail);
  const safeUrl = escapeHtml(revertUrl);
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的登入 Email 正在變更",
    idempotencyKey,
    text: `你的登入 Email 正在變更為 ${maskedNewEmail}。新 Email 的收件人開啟驗證信中的連結後，變更才會生效。\n\n如果不是你本人操作，請開啟以下「不是我操作，還原 Email」連結：\n${revertUrl}\n\n・變更還沒完成時：這個連結會取消變更；到登入頁用「忘記密碼」重設密碼也會取消。\n・變更已經完成時：這個連結會把登入 Email 還原為這個信箱。變更完成後 ${revertValidDays} 天內有效，只能使用一次。\n\n不論哪一種，所有裝置都會登出，原本的密碼會停用，LINE 登入會解除綁定，備用碼會作廢；若帳號在變更前後一天內新設定了兩步驟驗證，帳號會暫停，需聯絡客服確認身分後恢復。之後請用這個信箱到登入頁「忘記密碼」重設密碼。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的登入 Email 正在變更</h2>
        <p>你的登入 Email 正在變更為 <strong>${safeMasked}</strong>。新 Email 的收件人開啟驗證信中的連結後，變更才會生效。</p>
        <p>如果不是你本人操作，請按下按鈕：</p>
        <p><a href="${safeUrl}" style="display:inline-block;padding:12px 18px;background:#dc2626;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">不是我操作，還原 Email</a></p>
        <p style="word-break:break-all;color:#475569">${safeUrl}</p>
        <ul>
          <li>變更還沒完成時：這個連結會取消變更；到登入頁用「忘記密碼」重設密碼也會取消。</li>
          <li>變更已經完成時：這個連結會把登入 Email 還原為這個信箱。變更完成後 ${revertValidDays} 天內有效，只能使用一次。</li>
        </ul>
        <p>不論哪一種，所有裝置都會登出，原本的密碼會停用，LINE 登入會解除綁定，備用碼會作廢；若帳號在變更前後一天內新設定了兩步驟驗證，帳號會暫停，需聯絡客服確認身分後恢復。之後請用這個信箱到登入頁「忘記密碼」重設密碼。</p>
      </div>
    `,
  });
}

/**
 * Security notice to the address a login email change was reverted AWAY
 * from (the old mailbox used "不是我操作，還原 Email"). Names the restored
 * address only masked and carries no link: there is nothing to click, only
 * support to contact if the recipient did make the change.
 */
export async function sendAccountEmailRevertedNoticeEmail({
  to,
  maskedRestoredEmail,
  idempotencyKey,
}: {
  to: string;
  maskedRestoredEmail: string;
  idempotencyKey?: string;
}) {
  const safeMasked = escapeHtml(maskedRestoredEmail);
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的登入 Email 已被還原",
    idempotencyKey,
    text: `你的登入 Email 已被還原為 ${maskedRestoredEmail}；若不是你本人操作，請立即聯絡客服。\n\n這個信箱已不再是登入帳號。所有裝置都已登出，原本的密碼已停用。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的登入 Email 已被還原</h2>
        <p>你的登入 Email 已被還原為 <strong>${safeMasked}</strong>；若不是你本人操作，請立即聯絡客服。</p>
        <p>這個信箱已不再是登入帳號。所有裝置都已登出，原本的密碼已停用。</p>
      </div>
    `,
  });
}

/**
 * Security notice to the login email after platform support removed the
 * account's MFA (and disabled its password). Carries no link: the owner goes
 * to the sign-in page themselves, and someone who did not ask for it contacts
 * support.
 */
export async function sendAccountMfaRemovedBySupportNoticeEmail({
  to,
  idempotencyKey,
}: {
  to: string;
  idempotencyKey?: string;
}) {
  const notice = "你的兩步驟驗證已由客服移除，密碼也已停用，請使用「忘記密碼」重新設定；若不是你申請的，請立即聯絡客服。";
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的兩步驟驗證已由客服移除",
    idempotencyKey,
    text: `${notice}\n\n所有裝置都已登出，備用碼也已全部作廢。重新設定密碼並登入後，請再次設定兩步驟驗證。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的兩步驟驗證已由客服移除</h2>
        <p>${escapeHtml(notice)}</p>
        <p>所有裝置都已登出，備用碼也已全部作廢。重新設定密碼並登入後，請再次設定兩步驟驗證。</p>
      </div>
    `,
  });
}

/**
 * A9-02: notice to the CURRENT login email when platform support stores a
 * request to change it (a second admin must still approve it). Names the new
 * address only masked and carries no link: an owner who still receives mail
 * here and did not ask contacts support before the approval, which comes no
 * earlier than `minWaitMinutes` after the request.
 */
export async function sendAccountLoginEmailSupportChangeRequestedNoticeEmail({
  to,
  maskedNewEmail,
  minWaitMinutes,
  idempotencyKey,
}: {
  to: string;
  maskedNewEmail: string;
  /** The shortest time before a second admin may approve it (A10-01). */
  minWaitMinutes: number;
  idempotencyKey?: string;
}) {
  const notice = `客服收到把你的 CelebrateDeal 登入 Email 更換為 ${maskedNewEmail} 的申請，經另一位管理員核准後才會生效，最快 ${minWaitMinutes} 分鐘後生效。若不是你本人申請的，請在這之前立即聯絡 CelebrateDeal 客服。`;
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜客服收到更換你登入 Email 的申請",
    idempotencyKey,
    text: `${notice}\n\n生效時所有裝置都會登出，原本的密碼會停用，LINE 登入會解除綁定。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">客服收到更換你登入 Email 的申請</h2>
        <p>${escapeHtml(notice)}</p>
        <p>生效時所有裝置都會登出，原本的密碼會停用，LINE 登入會解除綁定。</p>
      </div>
    `,
  });
}

/**
 * A9-02: notice to the PREVIOUS login email after platform support changed
 * the login email (its holder could no longer receive mail there). Names the
 * new address only masked and carries no link: someone who did not ask for it
 * contacts support.
 */
export async function sendAccountLoginEmailChangedBySupportPreviousNoticeEmail({
  to,
  maskedNewEmail,
  idempotencyKey,
}: {
  to: string;
  maskedNewEmail: string;
  idempotencyKey?: string;
}) {
  const notice = `你的 CelebrateDeal 登入 Email 已依客服程序更換為 ${maskedNewEmail}，這個信箱已不再是登入帳號；若不是你申請的，請立即聯絡客服。`;
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的登入 Email 已由客服更換",
    idempotencyKey,
    text: `${notice}\n\n所有裝置都已登出，原本的密碼已停用，LINE 登入已解除綁定。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的登入 Email 已由客服更換</h2>
        <p>${escapeHtml(notice)}</p>
        <p>所有裝置都已登出，原本的密碼已停用，LINE 登入已解除綁定。</p>
      </div>
    `,
  });
}

/**
 * A9-02: notice to the NEW login email after platform support changed the
 * login email to it. Carries no link: the owner goes to the sign-in page and
 * uses 忘記密碼 (the reset mail goes to this address and verifies it).
 */
export async function sendAccountLoginEmailChangedBySupportNewNoticeEmail({
  to,
  idempotencyKey,
}: {
  to: string;
  idempotencyKey?: string;
}) {
  const notice = "你的 CelebrateDeal 帳號登入 Email 已依客服程序更換為這個信箱。原本的密碼已停用，請到登入頁使用「忘記密碼」設定新密碼；若不是你申請的，請立即聯絡客服。";
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的登入 Email 已由客服更換為這個信箱",
    idempotencyKey,
    text: `${notice}\n\n登入後請盡快設定兩步驟驗證並保存備用碼。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的登入 Email 已由客服更換為這個信箱</h2>
        <p>${escapeHtml(notice)}</p>
        <p>登入後請盡快設定兩步驟驗證並保存備用碼。</p>
      </div>
    `,
  });
}

/**
 * A9-b ② (SEC-01): the one-time code an account without an MFA factor must
 * type before it enrols one (`mfa_enrollment`) or asks to change its login
 * email (`email_change`). The code is the only secret in the mail; there is
 * no link, so the code only works where it was requested (the signed-in
 * session that asked for it). Someone who did not ask is told what it means
 * and what to do.
 */
export async function sendMfaEnrollmentEmailCodeEmail({
  to,
  code,
  purpose = "mfa_enrollment",
  validMinutes,
  idempotencyKey,
}: {
  to: string;
  code: string;
  purpose?: "mfa_enrollment" | "email_change";
  validMinutes: number;
  idempotencyKey?: string;
}) {
  const safeCode = escapeHtml(code);
  const action = purpose === "email_change" ? "變更 CelebrateDeal 帳號的登入 Email" : "為 CelebrateDeal 帳號設定雙重驗證";
  const subject = purpose === "email_change" ? "CelebrateDeal｜變更登入 Email 的驗證碼" : "CelebrateDeal｜設定雙重驗證的 Email 驗證碼";
  const heading = purpose === "email_change" ? "變更登入 Email 的驗證碼" : "設定雙重驗證的 Email 驗證碼";
  const notMe = "如果不是你本人操作，代表有人知道你的 CelebrateDeal 密碼：請不要把驗證碼告訴任何人（客服不會向你索取），並立即到登入頁使用「忘記密碼」重設密碼，所有裝置的登入狀態都會結束。";
  return sendTransactionalEmail({
    to,
    subject,
    idempotencyKey,
    text: `你好，你正在${action}。請在頁面上輸入以下 6 位數驗證碼，確認這個 Email 是你本人使用：\n\n${code}\n\n驗證碼 ${validMinutes} 分鐘內有效，只能使用一次，而且只能在申請它的那個登入畫面使用。\n\n${notMe}`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">${heading}</h2>
        <p>你好，你正在${escapeHtml(action)}。請在頁面上輸入以下 6 位數驗證碼，確認這個 Email 是你本人使用：</p>
        <p style="font-size:28px;font-weight:700;letter-spacing:0.3em;margin:16px 0">${safeCode}</p>
        <p>驗證碼 ${validMinutes} 分鐘內有效，只能使用一次，而且只能在申請它的那個登入畫面使用。</p>
        <p>${escapeHtml(notMe)}</p>
      </div>
    `,
  });
}

/**
 * A9-b ② (SEC-01): security notice to the login email after an MFA factor was
 * enabled on the account. Carries no code, secret or link: there is nothing
 * to click, only what to do if the recipient did not set it up.
 */
export async function sendMfaEnabledNoticeEmail({
  to,
  enabledAt,
  idempotencyKey,
}: {
  to: string;
  enabledAt: Date;
  idempotencyKey?: string;
}) {
  const when = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", dateStyle: "long", timeStyle: "short" }).format(enabledAt);
  const notice = `你的 CelebrateDeal 帳號已在 ${when}（台灣時間）開啟雙重驗證，之後登入與做重要操作時，需要輸入驗證碼 App 上的 6 位數數字。`;
  const steps = [
    "立即變更這個 Email 信箱的密碼（對方能收到這個信箱的驗證碼）。",
    "聯絡 CelebrateDeal 客服，說明不是你設定的雙重驗證；客服確認身分後會移除它。",
    "之後到登入頁使用「忘記密碼」重設 CelebrateDeal 密碼，再重新設定雙重驗證。",
  ];
  return sendTransactionalEmail({
    to,
    subject: "CelebrateDeal｜你的帳號已開啟雙重驗證",
    idempotencyKey,
    text: `${notice}\n\n如果是你本人設定的，不需要做任何事。\n\n如果不是你本人操作：\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">你的帳號已開啟雙重驗證</h2>
        <p>${escapeHtml(notice)}</p>
        <p>如果是你本人設定的，不需要做任何事。</p>
        <p><strong>如果不是你本人操作：</strong></p>
        <ol>${steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
      </div>
    `,
  });
}

/** Invitation to join a vendor workspace (F-029). The link is single-use and expires. */
export async function sendVendorMemberInvitationEmail({
  to,
  vendorName,
  role,
  acceptUrl,
}: {
  to: string;
  vendorName: string;
  role: string;
  acceptUrl: string;
}) {
  const roleLabel = vendorMemberRoleLabel(role);
  const safeVendor = escapeHtml(vendorName);
  const safeRole = escapeHtml(roleLabel);
  const safeUrl = escapeHtml(acceptUrl);
  return sendTransactionalEmail({
    to,
    subject: `CelebrateDeal｜${vendorName} 邀請你加入商家後台`,
    text: `${vendorName} 邀請你以「${roleLabel}」角色加入 CelebrateDeal 商家後台。\n\n請在 72 小時內開啟以下連結，確認後才會加入：\n${acceptUrl}\n\n如果你不認識這個商家，請直接忽略這封信，你的帳號不會有任何變更。`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.7;color:#0f172a">
        <h2 style="margin:0 0 12px">加入 ${safeVendor} 的商家後台</h2>
        <p><strong>${safeVendor}</strong> 邀請你以「${safeRole}」角色加入 CelebrateDeal 商家後台。</p>
        <p>請在 72 小時內開啟以下連結，確認後才會加入：</p>
        <p><a href="${safeUrl}" style="display:inline-block;padding:12px 18px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">查看邀請</a></p>
        <p style="word-break:break-all;color:#475569">${safeUrl}</p>
        <p>如果你不認識這個商家，請直接忽略這封信，你的帳號不會有任何變更。</p>
      </div>
    `,
  });
}
