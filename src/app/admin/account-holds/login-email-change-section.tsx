import {
  approveSupportLoginEmailChangeAction,
  cancelSupportLoginEmailChangeAction,
  lookupAccountForLoginEmailChangeAction,
  requestSupportLoginEmailChangeAction,
} from "@/app/actions/account-login-email-support-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import {
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS,
  type AccountLoginEmailSupportDispute,
  type AccountLoginEmailSupportTarget,
  type PendingSupportLoginEmailChange,
  type SupportLoginEmailNoticeStatus,
} from "@/lib/account-login-email-support";

const INPUT = "h-10 w-full rounded-md border border-border bg-white px-3 text-sm";
const NOTE_LENGTH = `${ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH}–${ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH} 字`;
const UNCHANGED = "未做任何變更。";

const DISPUTES: Record<AccountLoginEmailSupportDispute, string> = {
  recent_mfa_removal: `這個帳號在 ${ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS} 天內被移除過兩步驟驗證（客服工具或人工處理），期間不能再由客服更換登入 Email，請等滿 ${ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS} 天後再處理。`,
  revert_window_open: "這個帳號還有可以使用的「不是我操作，還原 Email」連結（或本人正在自行變更），帳號可能有爭議，請等連結失效後再處理。",
  change_locked: "這個帳號剛用還原連結把登入 Email 改回，目前在 7 天變更鎖定期內，請等鎖定結束後再處理。",
};

const ERRORS: Record<string, string> = {
  not_found: `找不到這個帳號，${UNCHANGED}`,
  not_active: `這個帳號不是使用中狀態，${UNCHANGED}暫停中的帳號請依客服手冊處理。`,
  self: `不能變更自己帳號的登入 Email，${UNCHANGED}`,
  platform_role: `平台管理員帳號不能用這個工具，${UNCHANGED}`,
  has_mfa: `這個帳號已設定兩步驟驗證，請本人通過驗證後自行變更登入 Email，${UNCHANGED}`,
  ...Object.fromEntries(Object.entries(DISPUTES).map(([key, text]) => [key, `${text}${UNCHANGED}`])),
  actor_not_allowed: `你的帳號目前不能執行這個操作，${UNCHANGED}`,
  confirmation_mismatch: `確認欄位與遮罩後的 Email 不一致，${UNCHANGED}`,
  invalid_reason: `請填寫處理原因（${NOTE_LENGTH}），${UNCHANGED}`,
  invalid_note: `請填寫工單編號與身分核對方式（${NOTE_LENGTH}），${UNCHANGED}`,
  invalid_email: `新的登入 Email 格式不正確，${UNCHANGED}`,
  email_mismatch: `兩次輸入的新登入 Email 不一致，${UNCHANGED}`,
  same_email: `新的登入 Email 與目前相同，${UNCHANGED}`,
  email_taken: `新的登入 Email 已被其他帳號使用或保留，${UNCHANGED}`,
  vendor_email_taken: `新的登入 Email 剛被另一個商家設為商家 Email，${UNCHANGED}請確認後重新提出申請。`,
  pending_exists: `這個帳號已有一筆等待核准的申請，${UNCHANGED}請先核准或取消那一筆。`,
  not_pending: `這筆申請已核准、取消或過期，${UNCHANGED}`,
  own_request: `不能核准自己提出的申請，請由另一位平台管理員核准，${UNCHANGED}`,
  too_early: `申請送出後要等滿 ${ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘才能核准（讓本人收到通知後有時間提出異議），請稍後再核准，${UNCHANGED}`,
  requester_not_allowed: `提出申請的管理員目前已不是有效的平台管理員，請取消這筆申請後重新提出，${UNCHANGED}`,
  account_changed: `申請後帳號的登入 Email 已經變了，請取消這筆申請後重新查詢，${UNCHANGED}`,
  retry: `系統忙碌，${UNCHANGED}請稍後再試一次。`,
};

const NOTICE_STATUS: Record<SupportLoginEmailNoticeStatus, string> = {
  sent: "寄件服務已接受（不代表本人已收到）",
  failed: "寄送失敗",
  unknown: "沒有寄送紀錄",
};

function statusLabel(status: string) {
  if (status === "active") return "使用中";
  if (status === "security_hold") return "安全暫停";
  return "停用";
}

function formatTime(value: Date) {
  return new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Taipei" }).format(value);
}

/** Why no request form is offered for this account, or null when it is. */
function blockedReason(target: AccountLoginEmailSupportTarget, ownAccount: boolean) {
  if (ownAccount) return "這是你自己的帳號，不能用這個工具變更登入 Email。";
  if (target.isPlatformAdmin) return "平台管理員帳號不能用這個工具。";
  if (target.status !== "active") return "這個帳號不是使用中狀態，不能用這個工具。";
  if (target.hasMfaFactor) return "這個帳號已設定兩步驟驗證，請本人通過驗證後自行變更登入 Email。";
  if (target.dispute) return DISPUTES[target.dispute];
  if (target.hasOpenRequest) return "這個帳號已有一筆等待核准的申請，請在下方「等待核准」處理。";
  return null;
}

type Flags = { requested: boolean; changed: boolean; vendorNotSynced: boolean; cancelled: boolean; error: string | null; waitMinutes?: number | null };

function tooEarlyMessage(waitMinutes: number) {
  return `申請送出後要等滿 ${ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘才能核准（讓本人收到通知後有時間提出異議），還要再等大約 ${waitMinutes} 分鐘，${UNCHANGED}`;
}

function resultMessage(flags: Flags) {
  if (flags.changed) {
    const vendor = flags.vendorNotSynced
      ? "注意：這個帳號是商家創辦人，但新 Email 已是另一個商家的商家 Email，所以商家 Email 仍是舊信箱，請另開工單處理商家 Email。"
      : "";
    return { ok: true, text: `已核准並變更登入 Email、停用密碼、解除 LINE 登入並登出該帳號所有裝置，新舊信箱都會收到通知。請對方到登入頁用「忘記密碼」（寄到新信箱）設定密碼，登入後再設定兩步驟驗證。${vendor}` };
  }
  if (flags.requested) return { ok: true, text: `已送出申請，目前登入 Email 會收到通知。需由另一位平台管理員在 ${ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘後、${ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS} 小時內核准才會生效。` };
  if (flags.cancelled) return { ok: true, text: "已取消這筆申請，帳號沒有任何變更。" };
  if (flags.error === "too_early" && flags.waitMinutes) return { ok: false, text: tooEarlyMessage(flags.waitMinutes) };
  if (flags.error) return { ok: false, text: ERRORS[flags.error] ?? ERRORS.not_found! };
  return null;
}

function RequestForm({ target }: { target: AccountLoginEmailSupportTarget }) {
  return (
    <form action={requestSupportLoginEmailChangeAction} className="grid gap-3">
      <CsrfField />
      <input type="hidden" name="userId" value={target.userId} />
      <label className="grid gap-1 text-sm text-slate-700">
        <span className="font-semibold">新的登入 Email</span>
        <input type="email" name="newEmail" required autoComplete="off" maxLength={320} spellCheck={false} className={INPUT} />
      </label>
      <label className="grid gap-1 text-sm text-slate-700">
        <span className="font-semibold">再輸入一次新的登入 Email</span>
        <input type="email" name="newEmailRepeat" required autoComplete="off" maxLength={320} spellCheck={false} className={INPUT} />
      </label>
      <label className="grid gap-1 text-sm text-slate-700">
        <span className="font-semibold">處理原因（會寫入稽核紀錄，不要填完整 Email、密碼或驗證碼）</span>
        <textarea name="reason" required minLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH} maxLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH} rows={3} className="w-full rounded-md border border-border bg-white px-3 py-2 text-sm" />
      </label>
      <label className="grid gap-1 text-sm text-slate-700">
        <span className="font-semibold">工單編號、負責人書面核准編號與身分核對方式（會寫入稽核紀錄，只寫比對了哪些項目，不寫完整個資）</span>
        <textarea name="verificationNote" required minLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH} maxLength={ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH} rows={3} className="w-full rounded-md border border-border bg-white px-3 py-2 text-sm" />
      </label>
      <label className="grid gap-1 text-sm text-slate-700">
        <span className="font-semibold">請輸入上方遮罩後的目前 Email 確認：<span className="font-mono">{target.maskedEmail}</span></span>
        <input type="text" name="confirmation" required autoComplete="off" spellCheck={false} className={INPUT} />
      </label>
      <FormSubmitButton
        pendingChildren="送出中…"
        pendingMessage="正在送出申請，請勿重複送出。"
        className="h-10 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
      >
        確認身分後送出變更申請
      </FormSubmitButton>
    </form>
  );
}

function PendingRequest({ request, viewerId }: { request: PendingSupportLoginEmailChange; viewerId: string }) {
  const own = request.requestedById === viewerId;
  return (
    <li className="grid gap-3 rounded-md border border-border p-4">
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-slate-500">帳號 ID</dt><dd className="break-all font-mono text-slate-900">{request.userId}</dd></div>
        <div><dt className="text-slate-500">目前登入 Email → 新登入 Email（遮罩）</dt><dd className="font-mono text-slate-900">{request.maskedCurrentEmail} → {request.maskedNewEmail}</dd></div>
        <div><dt className="text-slate-500">提出的管理員</dt><dd className="break-all font-mono text-slate-900">{request.requestedById}{own ? "（你）" : ""}</dd></div>
        <div><dt className="text-slate-500">提出時間／到期時間</dt><dd className="text-slate-900">{formatTime(request.createdAt)}／{formatTime(request.expiresAt)}</dd></div>
        <div><dt className="text-slate-500">申請通知</dt><dd className="text-slate-900">{NOTICE_STATUS[request.noticeStatus]}</dd></div>
        <div><dt className="text-slate-500">最早可核准時間</dt><dd className="text-slate-900">{formatTime(request.earliestApprovalAt)}{request.waitMinutes > 0 ? `（還要等大約 ${request.waitMinutes} 分鐘）` : "（已可核准）"}</dd></div>
        <div className="sm:col-span-2"><dt className="text-slate-500">處理原因</dt><dd className="whitespace-pre-wrap text-slate-900">{request.reason}</dd></div>
        <div className="sm:col-span-2"><dt className="text-slate-500">工單與身分核對</dt><dd className="whitespace-pre-wrap text-slate-900">{request.verificationNote}</dd></div>
      </dl>
      {request.accountChanged ? <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">申請後帳號的登入 Email 已經變了，這筆申請無法核准，請取消。</p> : null}
      {own ? (
        <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700">這是你提出的申請，需由另一位平台管理員在 {formatTime(request.earliestApprovalAt)} 之後核准。</p>
      ) : request.accountChanged ? null : request.waitMinutes > 0 ? (
        <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700">申請送出後要等滿 {ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘才能核准（讓本人收到通知後有時間提出異議）。請在 {formatTime(request.earliestApprovalAt)} 之後重新整理這一頁，先確認沒有收到本人的異議再核准。</p>
      ) : (
        <>
        {request.noticeStatus === "sent" ? null : (
          <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
            注意：申請通知{request.noticeStatus === "failed" ? "寄送失敗" : "沒有寄送紀錄"}，本人可能不知道有這筆申請，{ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘的異議時間等於沒有作用。核准前請先用工單上已核對過的管道聯繫本人，確認確實是本人申請，並記在工單；無法確認就取消這筆申請。
          </p>
        )}
        <form action={approveSupportLoginEmailChangeAction} className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
          <CsrfField />
          <input type="hidden" name="requestId" value={request.id} />
          <label className="grid gap-1 text-sm text-slate-700">
            <span className="font-semibold">已獨立核對工單與身分後，輸入遮罩後的新 Email 核准：<span className="font-mono">{request.maskedNewEmail}</span></span>
            <input type="text" name="confirmation" required autoComplete="off" spellCheck={false} className={INPUT} />
          </label>
          <FormSubmitButton
            pendingChildren="核准中…"
            pendingMessage="正在核准並變更登入 Email，請勿重複送出。"
            className="h-10 rounded-md bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700"
          >
            核准並變更登入 Email
          </FormSubmitButton>
        </form>
        </>
      )}
      <form action={cancelSupportLoginEmailChangeAction}>
        <CsrfField />
        <input type="hidden" name="requestId" value={request.id} />
        <FormSubmitButton
          pendingChildren="取消中…"
          pendingMessage="正在取消申請。"
          className="h-9 rounded-md border border-border px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
        >
          取消這筆申請
        </FormSubmitButton>
      </form>
    </li>
  );
}

/**
 * A9-02 客服變更登入 Email, on the account support page: one platform admin
 * requests, a different one approves. Platform admins only (the page and all
 * actions check it); only masked addresses are shown, and nothing on the
 * page holds a code, a hash or a full address.
 */
export function LoginEmailChangeSection({
  target,
  viewerId,
  pending,
  flags,
}: {
  target: AccountLoginEmailSupportTarget | null;
  viewerId: string;
  pending: PendingSupportLoginEmailChange[];
  flags: Flags;
}) {
  const message = resultMessage(flags);
  const blocked = target ? blockedReason(target, target.userId === viewerId) : null;

  return (
    <section id="login-email-change" aria-labelledby="login-email-change-title" className="mt-8 rounded-lg border border-border bg-white p-4 sm:p-6">
      <h2 id="login-email-change-title" className="text-lg font-semibold text-slate-950">客服變更登入 Email</h2>
      <p className="mt-1 text-sm leading-6 text-slate-600">
        給登入信箱已經收不到信、而且沒有設定兩步驟驗證的使用中帳號。依客服手冊確認本人身分並取得負責人書面核准後，由一位平台管理員送出申請，另一位平台管理員在送出 {ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES} 分鐘後、{ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS} 小時內核准才會生效（中間的等待讓本人收到通知後有時間提出異議）。生效時會把登入 Email 改成新信箱、停用密碼、解除 LINE 登入、登出所有裝置、作廢未完成的變更與還原連結，並寄沒有連結的通知到新舊信箱；對方之後只能用「忘記密碼」從新信箱重新設定密碼。不能用在自己的帳號、平台管理員帳號、已設定兩步驟驗證的帳號，或有爭議的帳號（近 {ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS} 天內被移除過兩步驟驗證、還有可用的還原連結、或在變更鎖定期內）。
      </p>
      {message ? <p role={message.ok ? "status" : "alert"} className={`mt-4 rounded-md px-3 py-2 text-sm ${message.ok ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>{message.text}</p> : null}

      <form action={lookupAccountForLoginEmailChangeAction} className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
        <CsrfField />
        <label className="grid gap-1 text-sm text-slate-700">
          <span className="font-semibold">目前的登入 Email</span>
          <input type="email" name="email" required autoComplete="off" maxLength={254} className={INPUT} />
        </label>
        <FormSubmitButton
          pendingChildren="查詢中…"
          pendingMessage="正在查詢帳號。"
          className="h-10 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
        >
          查詢帳號
        </FormSubmitButton>
      </form>

      {target ? (
        <div className="mt-6 grid gap-4 border-t border-border pt-4">
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div><dt className="text-slate-500">目前登入 Email（遮罩）</dt><dd className="font-mono text-slate-900">{target.maskedEmail}</dd></div>
            <div><dt className="text-slate-500">帳號 ID</dt><dd className="break-all font-mono text-slate-900">{target.userId}</dd></div>
            <div><dt className="text-slate-500">狀態</dt><dd className="text-slate-900">{statusLabel(target.status)}{target.isPlatformAdmin ? "（平台管理員）" : ""}</dd></div>
            <div><dt className="text-slate-500">兩步驟驗證</dt><dd className="text-slate-900">{target.hasMfaFactor ? "已設定" : "未設定"}</dd></div>
          </dl>
          {blocked ? <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">{blocked}</p> : <RequestForm target={target} />}
        </div>
      ) : null}

      <div className="mt-6 border-t border-border pt-4">
        <h3 className="text-base font-semibold text-slate-950">等待核准</h3>
        {pending.length === 0 ? (
          <p className="mt-2 text-sm text-slate-600">目前沒有等待核准的申請。</p>
        ) : (
          <ul className="mt-3 grid gap-3">
            {pending.map((request) => <PendingRequest key={request.id} request={request} viewerId={viewerId} />)}
          </ul>
        )}
      </div>
    </section>
  );
}
