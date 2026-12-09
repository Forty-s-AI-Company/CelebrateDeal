import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn(), list: vi.fn(), describe: vi.fn(), describeEmail: vi.fn(), pendingEmail: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/account-security-hold", () => ({
  ACCOUNT_SECURITY_HOLDS_PATH: "/admin/account-holds",
  ACCOUNT_SECURITY_HOLD_STATUS: "security_hold",
  ACCOUNT_MFA_REMOVAL_REASON_MIN_LENGTH: 10,
  ACCOUNT_MFA_REMOVAL_REASON_MAX_LENGTH: 500,
  listAccountSecurityHolds: mocks.list,
  describeAccountForMfaRemoval: mocks.describe,
}));
vi.mock("@/app/actions/account-security-hold-actions", () => ({
  releaseAccountSecurityHoldAction: vi.fn(),
  lookupAccountForMfaRemovalAction: vi.fn(),
  removeAccountMfaAction: vi.fn(),
}));
vi.mock("@/lib/account-login-email-support", () => ({
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MIN_LENGTH: 10,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_NOTE_MAX_LENGTH: 500,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_REQUEST_TTL_HOURS: 24,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MFA_REMOVAL_COOLDOWN_DAYS: 7,
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES: 30,
  describeAccountForLoginEmailChange: mocks.describeEmail,
  listPendingSupportLoginEmailChanges: mocks.pendingEmail,
}));
vi.mock("@/app/actions/account-login-email-support-actions", () => ({
  lookupAccountForLoginEmailChangeAction: vi.fn(),
  requestSupportLoginEmailChangeAction: vi.fn(),
  approveSupportLoginEmailChangeAction: vi.fn(),
  cancelSupportLoginEmailChangeAction: vi.fn(),
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="synthetic" /> }));

import AdminAccountHoldsPage from "./page";

async function render(searchParams: Record<string, string> = {}) {
  return renderToStaticMarkup(await AdminAccountHoldsPage({ searchParams: Promise.resolve(searchParams) }));
}

beforeEach(() => {
  mocks.requireFinanceAdmin.mockReset().mockResolvedValue({ user: { id: "admin-1", mfaFactor: { id: "f" } }, session: { mfaVerifiedAt: new Date() } });
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.describe.mockReset().mockResolvedValue(null);
  mocks.describeEmail.mockReset().mockResolvedValue(null);
  mocks.pendingEmail.mockReset().mockResolvedValue([]);
});

const target = { userId: "user-9", maskedEmail: "t***@example.test", status: "active", hasMfaFactor: true, recoveryCodeCount: 8, isPlatformAdmin: false };

describe("/admin/account-holds", () => {
  it("is guarded by the platform-admin check and shows an empty state", async () => {
    const html = await render();
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledOnce();
    expect(html).toContain("帳號安全暫停");
    expect(html).toContain("目前沒有暫停的帳號");
  });

  it("lists held accounts by masked address with a release form per account", async () => {
    mocks.list.mockResolvedValue([{ userId: "user-1", maskedEmail: "o***@example.test", heldAt: new Date("2026-10-30T02:00:00Z"), hasMfaFactor: true }]);
    const html = await render({ released: "1" });
    expect(html).toContain("o***@example.test");
    expect(html).toContain('name="userId" value="user-1"');
    expect(html).toContain('name="removeMfaFactor"');
    expect(html).toContain("確認身分後恢復帳號");
    expect(html).toContain("帳號已恢復");
  });

  it("offers the MFA lookup without a target and never reads an account for a malformed id", async () => {
    const html = await render({ mfaUser: "../x" });
    expect(html).toContain("移除兩步驟驗證");
    expect(html).toContain('name="email"');
    expect(html).not.toContain('name="confirmation"');
    expect(mocks.describe).not.toHaveBeenCalled();
  });

  it("shows a looked-up account masked, with a removal form that asks for a reason and the retyped masked address", async () => {
    mocks.describe.mockResolvedValue(target);
    const html = await render({ mfaUser: "user-9" });
    expect(mocks.describe).toHaveBeenCalledWith("user-9");
    expect(html).toContain("t***@example.test");
    expect(html).toContain("8 組");
    expect(html).toContain('name="userId" value="user-9"');
    expect(html).toMatch(/<textarea[^>]*name="reason"[^>]*required/u);
    expect(html).toContain('name="confirmation"');
    expect(html).toContain("確認身分後移除兩步驟驗證");
    // Only the masked address appears.
    expect(html.replaceAll("t***@example.test", "")).not.toContain("@example.test");
  });

  it("offers no removal form for the admin's own account or an account that is not active", async () => {
    mocks.describe.mockResolvedValue({ ...target, userId: "admin-1" });
    let html = await render({ mfaUser: "admin-1" });
    expect(html).toContain("這是你自己的帳號");
    expect(html).not.toContain('name="confirmation"');
    mocks.describe.mockResolvedValue({ ...target, status: "security_hold" });
    html = await render({ mfaUser: "user-9" });
    expect(html).toContain("安全暫停");
    expect(html).not.toContain('name="confirmation"');
    mocks.describe.mockResolvedValue({ ...target, isPlatformAdmin: true });
    html = await render({ mfaUser: "user-9" });
    expect(html).toContain("平台管理員帳號不能用這個工具");
    expect(html).not.toContain('name="confirmation"');
  });

  it.each([
    ["self", "不能移除自己帳號的兩步驟驗證"],
    ["confirmation_mismatch", "確認欄位與遮罩後的 Email 不一致"],
    ["invalid_reason", "請填寫原因（10–500 字）"],
    ["not_active", "不是使用中狀態"],
    ["platform_role", "平台管理員帳號不能用這個工具"],
    ["unexpected", "找不到這個登入 Email 的帳號"],
  ])("explains the %s result", async (mfaError, text) => {
    expect(await render({ mfaError })).toContain(text);
  });

  it("confirms a removal", async () => {
    const html = await render({ mfaRemoved: "1" });
    expect(html).toContain("已移除兩步驟驗證與備用碼、停用密碼");
    expect(html).toContain("忘記密碼");
  });
});

const emailTarget = {
  userId: "user-7", maskedEmail: "s***@example.test", status: "active", hasMfaFactor: false, isPlatformAdmin: false,
  dispute: null as null | "recent_mfa_removal" | "revert_window_open" | "change_locked", hasOpenRequest: false,
};

function pendingRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1", userId: "user-7", maskedCurrentEmail: "s***@example.test", maskedNewEmail: "n***@example.test", accountChanged: false,
    requestedById: "admin-2", reason: "Company domain expired; owner cannot receive mail.", verificationNote: "Ticket CS-1024; owner approval OA-77.",
    createdAt: new Date("2026-12-09T02:00:00Z"), expiresAt: new Date("2026-12-10T02:00:00Z"),
    earliestApprovalAt: new Date("2026-12-09T02:30:00Z"), waitMinutes: 0, noticeStatus: "sent", ...overrides,
  };
}

describe("/admin/account-holds login email change (A9-02)", () => {
  it("offers the lookup without a target and never reads an account for a malformed id", async () => {
    const html = await render({ emailUser: "../x" });
    expect(html).toContain("客服變更登入 Email");
    expect(html).toContain('id="login-email-change"');
    expect(html).toContain("另一位平台管理員");
    expect(html).not.toContain('name="newEmail"');
    expect(html).toContain("目前沒有等待核准的申請");
    expect(mocks.describeEmail).not.toHaveBeenCalled();
  });

  it("shows a looked-up account masked, with a request form that asks for the new address twice, a reason, a ticket note and the retyped masked address", async () => {
    mocks.describeEmail.mockResolvedValue(emailTarget);
    const html = await render({ emailUser: "user-7" });
    expect(mocks.describeEmail).toHaveBeenCalledWith("user-7");
    expect(mocks.describe).not.toHaveBeenCalled();
    expect(html).toContain("s***@example.test");
    expect(html).toContain('name="userId" value="user-7"');
    expect(html).toMatch(/<input(?=[^>]*name="newEmail")(?=[^>]*required)[^>]*>/u);
    expect(html).toMatch(/<input(?=[^>]*name="newEmailRepeat")(?=[^>]*required)[^>]*>/u);
    expect(html).toMatch(/<textarea[^>]*name="reason"[^>]*required/u);
    expect(html).toMatch(/<textarea[^>]*name="verificationNote"[^>]*required/u);
    expect(html).toContain("負責人書面核准編號");
    expect(html).toContain('name="confirmation"');
    expect(html).toContain("確認身分後送出變更申請");
    // Only the masked address appears; never a code or hash field.
    expect(html.replaceAll("s***@example.test", "")).not.toContain("@example.test");
    expect(html).not.toMatch(/name="(code|token|tokenHash|codeHash)"/u);
  });

  it.each([
    ["the admin's own account", { userId: "admin-1" }, "這是你自己的帳號，不能用這個工具變更登入 Email"],
    ["a platform admin", { isPlatformAdmin: true }, "平台管理員帳號不能用這個工具"],
    ["an account that is not active", { status: "security_hold" }, "不是使用中狀態"],
    ["an account with MFA", { hasMfaFactor: true }, "請本人通過驗證後自行變更登入 Email"],
    ["an account whose MFA support removed recently", { dispute: "recent_mfa_removal" }, "7 天內被移除過兩步驟驗證（客服工具或人工處理）"],
    ["an account with a usable revert link", { dispute: "revert_window_open" }, "還有可以使用的「不是我操作，還原 Email」連結"],
    ["an account in the change lock", { dispute: "change_locked" }, "7 天變更鎖定期內"],
    ["an account with an open request", { hasOpenRequest: true }, "已有一筆等待核准的申請"],
  ] as Array<[string, Partial<typeof emailTarget>, string]>)("offers no request form for %s", async (_label, override, text) => {
    mocks.describeEmail.mockResolvedValue({ ...emailTarget, ...override });
    const html = await render({ emailUser: override.userId ?? "user-7" });
    expect(html).toContain(text);
    expect(html).not.toContain('name="newEmail"');
  });

  it("lists another admin's pending request with an approve form that asks for the masked new address, and a cancel form", async () => {
    mocks.pendingEmail.mockResolvedValue([pendingRequest()]);
    const html = await render();
    expect(mocks.pendingEmail).toHaveBeenCalledOnce();
    expect(html).toContain("s***@example.test → n***@example.test");
    expect(html).toContain("Ticket CS-1024; owner approval OA-77.");
    expect(html).toContain('name="requestId" value="req-1"');
    expect(html).toContain("輸入遮罩後的新 Email 核准");
    expect(html).toContain("核准並變更登入 Email");
    expect(html).toContain("取消這筆申請");
    expect(html).toContain("最早可核准時間");
    expect(html).toContain("（已可核准）");
    expect(html).toContain("寄件服務已接受（不代表本人已收到）");
    expect(html).not.toContain("本人可能不知道有這筆申請");
    expect(html.replaceAll("s***@example.test", "").replaceAll("n***@example.test", "")).not.toContain("@example.test");
  });

  it.each([
    ["failed", "寄送失敗"],
    ["unknown", "沒有寄送紀錄"],
  ])("warns the approver when the request notice was not sent (%s), and still lets them approve", async (noticeStatus, label) => {
    mocks.pendingEmail.mockResolvedValue([pendingRequest({ noticeStatus })]);
    const html = await render();
    expect(html).toContain(`<dd class="text-slate-900">${label}</dd>`);
    expect(html).toContain(`注意：申請通知${label}，本人可能不知道有這筆申請`);
    expect(html).toContain("核准前請先用工單上已核對過的管道聯繫本人");
    expect(html).toContain("核准並變更登入 Email");
  });

  it("offers no approve form before the 30-minute wait has passed, and says when it may be approved", async () => {
    mocks.pendingEmail.mockResolvedValue([pendingRequest({ waitMinutes: 12 })]);
    const html = await render();
    expect(html).toContain("最早可核准時間");
    expect(html).toContain("2026年12月9日 上午10:30（還要等大約 12 分鐘）");
    expect(html).toContain("申請送出後要等滿 30 分鐘才能核准（讓本人收到通知後有時間提出異議）");
    expect(html).not.toContain("核准並變更登入 Email");
    expect(html).toContain("取消這筆申請");
  });

  it("tells the approver how many minutes are left when approving too early, and ignores a malformed minute count", async () => {
    const html = await render({ emailError: "too_early", emailWait: "7" });
    expect(html).toContain("還要再等大約 7 分鐘");
    expect(html).toContain("未做任何變更");
    for (const emailWait of ["0", "-1", "abc", "1000", "7<script>"]) {
      const generic = await render({ emailError: "too_early", emailWait });
      expect(generic).toContain("申請送出後要等滿 30 分鐘才能核准");
      expect(generic).not.toContain("還要再等大約");
    }
  });

  it("never offers the requester an approve form for their own request, nor anyone else one for an account that moved", async () => {
    mocks.pendingEmail.mockResolvedValue([pendingRequest({ requestedById: "admin-1" })]);
    let html = await render();
    expect(html).toContain("需由另一位平台管理員在 2026年12月9日 上午10:30 之後核准");
    expect(html).not.toContain("核准並變更登入 Email");
    expect(html).toContain("取消這筆申請");

    mocks.pendingEmail.mockResolvedValue([pendingRequest({ accountChanged: true })]);
    html = await render();
    expect(html).toContain("這筆申請無法核准，請取消");
    expect(html).not.toContain("核准並變更登入 Email");
  });

  it.each([
    ["email_taken", "已被其他帳號使用或保留"],
    ["vendor_email_taken", "剛被另一個商家設為商家 Email"],
    ["email_mismatch", "兩次輸入的新登入 Email 不一致"],
    ["has_mfa", "已設定兩步驟驗證"],
    ["invalid_note", "請填寫工單編號與身分核對方式（10–500 字）"],
    ["actor_not_allowed", "你的帳號目前不能執行這個操作"],
    ["own_request", "不能核准自己提出的申請"],
    ["too_early", "申請送出後要等滿 30 分鐘才能核准"],
    ["requester_not_allowed", "提出申請的管理員目前已不是有效的平台管理員"],
    ["not_pending", "這筆申請已核准、取消或過期"],
    ["pending_exists", "已有一筆等待核准的申請"],
    ["account_changed", "申請後帳號的登入 Email 已經變了"],
    ["recent_mfa_removal", "7 天內被移除過兩步驟驗證（客服工具或人工處理）"],
    ["revert_window_open", "還原 Email」連結"],
    ["change_locked", "變更鎖定期內"],
    ["unexpected", "找不到這個帳號"],
  ])("explains the %s result", async (emailError, text) => {
    const html = await render({ emailError });
    expect(html).toContain(text);
    expect(html).toContain("未做任何變更");
  });

  it("confirms a request, a cancellation and a change, and asks for a follow-up when the founder's vendor email was not synced", async () => {
    expect(await render({ emailRequested: "1" })).toContain("需由另一位平台管理員在 30 分鐘後、24 小時內核准才會生效");
    expect(await render({ emailCancelled: "1" })).toContain("已取消這筆申請");
    const changed = await render({ emailChanged: "1" });
    expect(changed).toContain("已核准並變更登入 Email、停用密碼、解除 LINE 登入並登出該帳號所有裝置");
    expect(changed).toContain("忘記密碼");
    expect(changed).not.toContain("商家 Email 仍是舊信箱");
    expect(await render({ emailChanged: "1", vendorNotSynced: "1" })).toContain("商家 Email 仍是舊信箱，請另開工單處理商家 Email");
  });
});
