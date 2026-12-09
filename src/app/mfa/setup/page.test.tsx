import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  pending: null as unknown,
  codes: null as unknown,
  // SEC-01: most cases below are past the e-mail step (or have a factor).
  emailState: { status: "verified", maskedEmail: "o***@example.com" } as Record<string, unknown>,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/mfa", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mfa")>()),
  parsePendingMfaSetup: () => mocks.pending,
  parseRecoveryCodes: () => mocks.codes,
}));
vi.mock("@/lib/auth", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/mfa-enrollment-email", () => ({
  MFA_ENROLLMENT_EMAIL_CODE_TTL_MINUTES: 10,
  EMAIL_CHANGE_EMAIL_PURPOSE: "email_change",
  accountEmailCodeState: async () => ({ status: "not_required" }),
  mfaEnrollmentEmailState: async (auth: { user: { mfaFactor: unknown } }) => (auth.user.mfaFactor ? { status: "not_required" } : mocks.emailState),
}));
vi.mock("@/app/actions/auth-security-actions", () => ({ sendPasswordResetSmokeAction: vi.fn(), logoutAction: vi.fn(), switchFromMfaEnrollmentGateAction: vi.fn() }));
vi.mock("@/lib/password-reset-smoke-policy", () => ({ isPasswordResetSmokeEnabled: () => false }));
vi.mock("@/lib/e2e-loading-diagnostic", () => ({ applyE2eLoadingDelay: vi.fn() }));

import MfaSetupPage from "./page";
import SecuritySettingsPage from "../../(app)/settings/security/page";

describe("MFA page authentication return context", () => {
  beforeEach(() => {
    mocks.requireAuth.mockReset();
    // Stop at the guard as an unverified session would; no private setup data is read.
    mocks.requireAuth.mockRejectedValue(new Error("auth-guard-redirect"));
  });

  for (const [name, page] of [["setup", MfaSetupPage], ["settings", SecuritySettingsPage]] as const) {
    it.each(["/orders?status=paid", "//outside.invalid", "/\t/evil.example", "/\\evil.example", "javascript:alert(1)"])(`${name} passes only a safe next to the authentication guard: %j`, async (next) => {
      await expect(page({ searchParams: Promise.resolve({ next }) })).rejects.toThrow("auth-guard-redirect");
      expect(mocks.requireAuth).toHaveBeenCalledWith({ nextPath: next === "/orders?status=paid" ? next : undefined });
    });
  }
});

const FAKE_SECRET = ["JBSW", "Y3DP", "EHPK"].join("");
const FAKE_RECOVERY = ["ABCDE", "12345"].join("-");

type SyntheticMembership = { vendorId: string; status: string; role: string; vendor: { id: string; name: string; suspendedAt: Date | null } };

async function render(searchParams: Record<string, string> = {}, auth: { mfaFactor: boolean; verified?: boolean; unused?: number; enrollmentRequired?: boolean; memberships?: SyntheticMembership[] } = { mfaFactor: false }) {
  mocks.requireAuth.mockResolvedValue({
    user: {
      id: "user-1",
      email: "owner@example.com",
      mfaFactor: auth.mfaFactor ? { id: "f1" } : null,
      recoveryCodes: Array.from({ length: auth.unused ?? 0 }, () => ({ usedAt: null })),
      memberships: auth.memberships ?? [],
    },
    isMfaVerified: auth.verified ?? false,
    mfaEnrollmentRequired: auth.enrollmentRequired ?? false,
    mfaEnrollmentPending: auth.enrollmentRequired ? { vendorId: "vendor-held", role: "owner" } : null,
  });
  return renderToStaticMarkup(await MfaSetupPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("/mfa/setup 白話教學", () => {
  beforeEach(() => {
    mocks.pending = null;
    mocks.codes = null;
    mocks.emailState = { status: "verified", maskedEmail: "o***@example.com" };
  });

  it("尚未設定時先說明原因，並用有序步驟列出三步與第四步標題", async () => {
    const html = await render();
    expect(html).toContain("登入帳號時不需要");
    expect(html).toContain("<ol");
    for (const title of ["第一步：在手機安裝「驗證碼 App」", "第二步：用 App 掃描 QR code", "第三步：輸入 App 上的 6 位數數字", "第四步：保存備用救援碼"]) {
      expect(html).toContain(title);
    }
    expect(html).toContain("開始設定雙重驗證");
    expect(html).not.toMatch(/TOTP|MFA|[Rr]ecovery/);
  });

  it("產生 QR code 後顯示輸入欄位，手動輸入區預設收合", async () => {
    mocks.pending = { userId: "user-1", secret: FAKE_SECRET };
    const html = await render({ updated: "mfa_started" });
    expect(html).toContain("掃不了？改用手動輸入");
    expect(html).toContain(FAKE_SECRET);
    expect(html).toMatch(/<details(?![^>]*sopen)/u);
    expect(html).toContain("完成設定");
    expect(html).toContain('role="status"');
    expect(html).toContain("已產生 QR code");
  });

  it("設定成功後顯示備用救援碼說明與保存按鈕", async () => {
    mocks.codes = [FAKE_RECOVERY];
    const html = await render({ updated: "mfa_enabled" }, { mfaFactor: true, verified: true, unused: 8 });
    expect(html).toContain(FAKE_RECOVERY);
    expect(html).toContain("每一組只能用一次");
    expect(html).toContain("離開這個頁面後就不會再顯示");
    expect(html).toContain("我已保存備用救援碼");
    expect(html).toContain("複製全部");
    expect(html).toContain("下載成文字檔");
    expect(html).toContain("建議先下載或複製，再按「我已保存」");
    expect(html).toContain("已開啟雙重驗證，請先保存備用救援碼。");
  });

  it("已登記時說明已開啟、剩餘組數與重新產生方式", async () => {
    const html = await render({}, { mfaFactor: true, verified: true, unused: 7 });
    expect(html).toContain("雙重驗證已開啟");
    expect(html).toContain("你還有 7 組備用救援碼可用");
    expect(html).toContain("重新產生備用救援碼");
    expect(html).not.toContain("第一步");
  });

  it.each([
    ["mfa_code", "每 30 秒會換一組"],
    ["recovery_rate_limited", "請 15 分鐘後再試"],
    ["recovery_unavailable", "請稍後再試"],
    ["mfa_required", "請先完成雙重驗證設定"],
  ])("錯誤碼 %s 對應白話文案", async (error, text) => {
    const html = await render({ error });
    expect(html).toContain('role="alert"');
    expect(html).toContain(text);
  });
});

describe("/mfa/setup Email 驗證碼步驟（A9-b ②，SEC-01）", () => {
  beforeEach(() => {
    mocks.pending = null;
    mocks.codes = null;
    mocks.emailState = { status: "verified", maskedEmail: "o***@example.com" };
  });

  it("還沒驗證 Email 時只提供寄驗證碼，沒有開始設定按鈕", async () => {
    mocks.emailState = { status: "required", maskedEmail: "o***@example.com" };
    const html = await render();
    expect(html).toContain("開始前：確認這是你的 Email");
    expect(html).toContain("o***@example.com");
    expect(html).not.toContain("owner@example.com");
    expect(html).toContain('action="/api/settings/security/mfa/email-code/send"');
    expect(html).toContain("寄驗證碼到我的 Email");
    expect(html).not.toContain('action="/api/settings/security/mfa/start"');
    expect(html).not.toContain("開始設定雙重驗證</");
    expect(html).not.toMatch(/TOTP|MFA|[Rr]ecovery/);
  });

  it("就算瀏覽器還留著舊的 QR code 設定，沒驗證 Email 也不顯示密鑰", async () => {
    mocks.emailState = { status: "required", maskedEmail: "o***@example.com" };
    mocks.pending = { userId: "user-1", secret: FAKE_SECRET };
    const html = await render({ updated: "mfa_started" });
    expect(html).not.toContain(FAKE_SECRET);
    expect(html).not.toContain('action="/api/settings/security/mfa/confirm"');
  });

  it("寄出後顯示輸入欄位、剩餘次數與重新寄送", async () => {
    mocks.emailState = { status: "code_sent", maskedEmail: "o***@example.com", expiresAt: new Date("2026-12-05T02:10:00.000Z"), attemptsLeft: 4 };
    const html = await render({ updated: "mfa_email_sent" });
    expect(html).toContain('action="/api/settings/security/mfa/email-code/verify"');
    expect(html).toContain('name="emailCode"');
    // N-1: the label says which step the code is for, and the id is per purpose.
    expect(html).toContain("登記雙重驗證：Email 裡的 6 位數驗證碼");
    expect(html).toContain('id="mfa_enrollment-email-code"');
    expect(html).toContain('for="mfa_enrollment-email-code"');
    expect(html).toContain("10:10 前輸入");
    expect(html).toContain("還可以輸入 4 次");
    expect(html).toContain("沒收到？重新寄一組");
    expect(html).toContain("已寄出 Email 驗證碼");
    expect(html).not.toContain('action="/api/settings/security/mfa/start"');
  });

  it("驗證後才出現開始設定按鈕", async () => {
    const html = await render({ updated: "mfa_email_verified" });
    expect(html).toContain("已確認登入 Email（o***@example.com）");
    expect(html).toContain('action="/api/settings/security/mfa/start"');
    expect(html).not.toContain('name="emailCode"');
  });

  it.each([
    ["mfa_email_required", "請先完成上方的 Email 驗證"],
    ["mfa_email_code", "Email 驗證碼不正確"],
    ["mfa_email_expired", "請重新寄一組"],
    ["mfa_email_rate_limited", "請 15 分鐘後再試"],
    ["mfa_email_locked", "重設密碼"],
    // A10-02: the 24-hour layer is a sliding window, not "today".
    ["mfa_email_locked", "24 小時內錯誤太多次會暫停 24 小時"],
    ["mfa_email_code_near_lock", "暫停 Email 驗證 1 小時"],
    ["mfa_email_code_near_daily_lock", "暫停 Email 驗證 24 小時"],
    ["mfa_email_code_near_daily_lock", "最近 24 小時內已錯很多次"],
    ["mfa_email_failed", "寄送失敗"],
  ])("錯誤碼 %s 對應白話文案", async (error, text) => {
    mocks.emailState = { status: "required", maskedEmail: "o***@example.com" };
    const html = await render({ error });
    expect(html).toContain('role="alert"');
    expect(html).toContain(text);
  });
});

describe("/mfa/setup 強制登記說明（A9-b）", () => {
  beforeEach(() => {
    mocks.pending = null;
    mocks.codes = null;
    mocks.emailState = { status: "required", maskedEmail: "o***@example.com" };
  });

  it("被要求登記時一次說明為什麼、要做幾步、手機遺失怎麼辦，並提供登出", async () => {
    const html = await render({ reason: "enrollment_required", next: "/billing/usage" }, { mfaFactor: false, enrollmentRequired: true });
    expect(html).toContain("請先設定雙重驗證，才能進入後台");
    expect(html).toContain("為什麼要設定？");
    expect(html).toContain("負責人或財務");
    expect(html).toContain("要做幾步？");
    expect(html).toContain("先輸入寄到你登入 Email 的驗證碼，確認是你本人；再照下面 4 步做，大約 5 分鐘");
    // NIT-1: after the backup codes the verification page asks for one more code before returning.
    expect(html).toContain("保存救援碼後，再輸入一次 App 上的驗證碼，就會回到剛才的頁面");
    expect(html).not.toContain("完成後會自動回到剛才的頁面");
    expect(html).toContain("手機遺失怎麼辦？");
    expect(html).toContain('href="#backup-codes"');
    expect(html).toContain('id="backup-codes"');
    expect(html).toContain("先登出");
    // Enrolment no longer says sign-in skips the code; the step-up notice is not shown twice.
    expect(html).not.toContain("登入帳號時不需要");
    expect(html).not.toContain("你剛才的操作需要先設定雙重驗證");
    expect(html).not.toMatch(/TOTP|MFA|[Rr]ecovery/);
  });

  it("只列出可以直接使用的其他商家供切換（MINOR-2）", async () => {
    const membership = (id: string, role: string, extra: Partial<SyntheticMembership> = {}): SyntheticMembership => ({
      vendorId: id, status: "active", role, vendor: { id, name: `商家 ${id}`, suspendedAt: null }, ...extra,
    });
    const html = await render({ reason: "enrollment_required" }, {
      mfaFactor: false,
      enrollmentRequired: true,
      memberships: [
        membership("vendor-held", "owner"),
        membership("vendor-admin", "admin"),
        membership("vendor-support", "support"),
        membership("vendor-accountant", "accountant"),
        membership("vendor-partner", "partner"),
        membership("vendor-inactive", "admin", { status: "inactive" }),
        membership("vendor-suspended", "admin", { vendor: { id: "vendor-suspended", name: "商家 vendor-suspended", suspendedAt: new Date() } }),
      ],
    });
    expect(html).toContain("先到其他商家工作");
    expect(html).toContain('value="vendor-admin"');
    expect(html).toContain('value="vendor-support"');
    for (const hidden of ["vendor-held", "vendor-accountant", "vendor-partner", "vendor-inactive", "vendor-suspended"]) {
      expect(html).not.toContain(`value="${hidden}"`);
    }
  });

  it("沒有其他可用商家時不顯示切換區", async () => {
    const html = await render({}, { mfaFactor: false, enrollmentRequired: true });
    expect(html).not.toContain("先到其他商家工作");
  });

  it("沒有被要求時不顯示強制說明，即使網址帶 reason", async () => {
    const html = await render({ reason: "enrollment_required" });
    expect(html).not.toContain("請先設定雙重驗證，才能進入後台");
    expect(html).not.toContain("先登出");
    expect(html).toContain("登入帳號時不需要");
  });
});
