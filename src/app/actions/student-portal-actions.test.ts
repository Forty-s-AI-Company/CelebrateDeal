import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  security: vi.fn(), headers: vi.fn(), rateLimit: vi.fn(), vendor: vi.fn(), orderCount: vi.fn(), bookingCount: vi.fn(), voucherCount: vi.fn(), blacklist: vi.fn(),
  createToken: vi.fn(), scheduleImmediate: vi.fn(), accountRateLimit: vi.fn(async (): Promise<Response | null> => null), emailCreate: vi.fn(), clearCookie: vi.fn(), redirect: vi.fn(), hash: vi.fn(() => "customer-hash"), protect: vi.fn(() => ({ payloadEncryptedEnvelope: "encrypted", recipientHash: "hash", recipientMaskedEmail: "s***@example.test" })),
}));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.security }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rateLimit }));
vi.mock("@/lib/account-rate-limit", () => ({ checkAccountRateLimit: mocks.accountRateLimit }));
vi.mock("@/lib/automation-workflow", () => ({ automationCustomerKeyHash: mocks.hash }));
vi.mock("@/lib/email-delivery-pii", () => ({ protectEmailDeliveryPayload: mocks.protect }));
vi.mock("@/lib/email-delivery-immediate", () => ({ scheduleImmediateEmailDispatch: mocks.scheduleImmediate }));
vi.mock("@/lib/student-portal-auth", () => ({ createStudentPortalAccessToken: mocks.createToken, clearStudentPortalSessionCookie: mocks.clearCookie }));
vi.mock("@/lib/app-url", () => ({ getCanonicalAppUrl: () => "https://app.example.test" }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ vendor: { findFirst: mocks.vendor }, commerceOrder: { count: mocks.orderCount }, consultationBooking: { count: mocks.bookingCount }, automationVoucherGrant: { count: mocks.voucherCount }, blacklist: { findFirst: mocks.blacklist }, emailDelivery: { create: mocks.emailCreate } }) }));

import * as studentPortalActions from "@/app/actions/student-portal-actions";
import { STUDENT_PORTAL_INITIAL_STATE } from "@/lib/student-portal-action-state";
import { InvalidCsrfTokenError } from "@/lib/csrf-error";
const { enterStudentPortalFromCheckoutAction, logoutStudentPortalAction, requestMagicLinkAction } = studentPortalActions;

function form(values: Record<string, string>) { const data = new FormData(); data.set("_csrf", "csrf"); for (const [key, value] of Object.entries(values)) data.set(key, value); return data; }

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headers.mockResolvedValue(new Headers()); mocks.rateLimit.mockResolvedValue(null);
  mocks.vendor.mockResolvedValue({ id: "vendor-1", slug: "teacher", name: "老師品牌", senderName: null, supportEmail: null, contactUrl: null });
  mocks.orderCount.mockResolvedValue(1); mocks.bookingCount.mockResolvedValue(0); mocks.voucherCount.mockResolvedValue(0); mocks.blacklist.mockResolvedValue(null);
  mocks.createToken.mockResolvedValue("signed-token"); mocks.emailCreate.mockResolvedValue({ id: "email-1" });
});
afterEach(() => vi.unstubAllEnvs());

describe("student portal actions", () => {
  it("issues no link for a suspended vendor and keeps the generic answer (F-036)", async () => {
    mocks.vendor.mockResolvedValue(null);
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }));
    expect(mocks.vendor).toHaveBeenCalledWith(expect.objectContaining({ where: { slug: "teacher", suspendedAt: null } }));
    expect(result).toMatchObject({ status: "sent" });
    expect(mocks.createToken).not.toHaveBeenCalled();
    expect(mocks.emailCreate).not.toHaveBeenCalled();
  });

  it("validates CSRF and queues a private email for an eligible student", async () => {
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: " Student@Example.test ", vendorSlug: "teacher" }));
    expect(mocks.security).toHaveBeenCalledOnce();
    expect(mocks.hash).toHaveBeenCalledWith("vendor-1", "student@example.test");
    expect(mocks.createToken).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", email: "student@example.test", purpose: "magic_link" });
    expect(result).toMatchObject({ status: "sent" });
    expect(result).not.toHaveProperty("mockLink");
    expect(mocks.emailCreate).toHaveBeenCalledOnce();
    // The 15-minute link is sent after the generic response, not on the job schedule.
    const deliveryId = mocks.emailCreate.mock.calls[0]?.[0].data.id;
    expect(mocks.scheduleImmediate).toHaveBeenCalledExactlyOnceWith([deliveryId]);
  });

  it("uses the same anti-enumeration response when no student data exists", async () => {
    mocks.orderCount.mockResolvedValue(0);
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "nobody@example.test", vendorSlug: "teacher" }));
    expect(result.status).toBe("sent");
    expect(result.mockLink).toBeUndefined();
    expect(mocks.createToken).not.toHaveBeenCalled();
    expect(mocks.scheduleImmediate).not.toHaveBeenCalled();
  });

  it("applies an IP- and provider-independent tenant and recipient cooldown before issuing a token (F-028)", async () => {
    mocks.rateLimit.mockResolvedValue(null);
    mocks.accountRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }));
    expect(result.status).toBe("rate_limited");
    expect(mocks.accountRateLimit).toHaveBeenCalledWith("student_portal_magic_link", "vendor-1:customer-hash");
    expect(mocks.createToken).not.toHaveBeenCalled();
  });

  it("fails closed when the account-level counter is unavailable", async () => {
    mocks.rateLimit.mockResolvedValue(null);
    mocks.accountRateLimit.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }));
    expect(result.status).toBe("rate_limited");
    expect(mocks.createToken).not.toHaveBeenCalled();
  });

  it("queues only an encrypted payload in production and does not return the bearer URL", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const result = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }));
    expect(result).toEqual(expect.objectContaining({ status: "sent" }));
    expect(result.mockLink).toBeUndefined();
    const persisted = mocks.emailCreate.mock.calls[0]?.[0]?.data;
    expect(persisted).toEqual(expect.objectContaining({ payloadEncryptedEnvelope: "encrypted", recipientHash: "hash", recipientMaskedEmail: "s***@example.test" }));
    expect(JSON.stringify(persisted)).not.toContain("student@example.test");
    expect(JSON.stringify(persisted)).not.toContain("signed-token");
  });

  it("keeps English eligible and unknown-recipient responses indistinguishable while encrypting localized mail", async () => {
    const eligible = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher", locale: "en" }));
    expect(eligible).toEqual({ status: "sent", message: "If this email has accessible content, we have sent a secure link valid for 15 minutes." });
    expect(mocks.protect).toHaveBeenCalledWith(expect.objectContaining({ subject: "老師品牌 | Learner sign-in link", body: expect.stringContaining("Open this link within 15 minutes") }), expect.objectContaining({ vendorId: "vendor-1" }));
    mocks.orderCount.mockResolvedValue(0); mocks.createToken.mockClear(); mocks.emailCreate.mockClear();
    expect(await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "unknown@example.test", vendorSlug: "teacher", locale: "en" }))).toEqual(eligible);
    expect(mocks.createToken).not.toHaveBeenCalled(); expect(mocks.emailCreate).not.toHaveBeenCalled();
  });

  it("issues no link to a blacklisted email and answers exactly as for an unknown one (owner policy 2026-11-10)", async () => {
    mocks.blacklist.mockResolvedValue({ id: "blacklist-1" });
    const blocked = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: " Blocked@Example.test ", vendorSlug: "teacher" }));
    // The lookup is bound to this vendor and the normalized address, and only to active blocks.
    expect(mocks.blacklist).toHaveBeenCalledExactlyOnceWith({
      where: { vendorId: "vendor-1", identifierType: "email", identifier: "blocked@example.test", isActive: true, unblockedAt: null },
      select: { id: true },
    });
    expect(mocks.createToken).not.toHaveBeenCalled();
    expect(mocks.emailCreate).not.toHaveBeenCalled();
    expect(mocks.scheduleImmediate).not.toHaveBeenCalled();

    mocks.blacklist.mockResolvedValue(null); mocks.orderCount.mockResolvedValue(0);
    const unknown = await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "nobody@example.test", vendorSlug: "teacher" }));
    expect(blocked).toEqual(unknown);
    expect(mocks.createToken).not.toHaveBeenCalled();
  });

  it("runs the same reads for blocked, unknown and eligible addresses so the work done does not reveal the list", async () => {
    const reads = () => [mocks.orderCount, mocks.bookingCount, mocks.voucherCount, mocks.blacklist].map((mock) => mock.mock.calls.length);
    for (const [blacklisted, orders] of [[{ id: "blacklist-1" }, 1], [null, 0], [null, 1]] as const) {
      vi.clearAllMocks();
      mocks.blacklist.mockResolvedValue(blacklisted); mocks.orderCount.mockResolvedValue(orders);
      mocks.createToken.mockResolvedValue("signed-token"); mocks.emailCreate.mockResolvedValue({ id: "email-1" });
      await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }));
      expect(reads()).toEqual([1, 1, 1, 1]);
      expect(mocks.accountRateLimit).toHaveBeenCalledOnce();
    }
  });

  it("checks the blacklist of the requested vendor only", async () => {
    mocks.vendor.mockResolvedValue({ id: "vendor-2", slug: "other-teacher", name: "其他品牌", senderName: null, supportEmail: null, contactUrl: null });
    await requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "other-teacher" }));
    expect(mocks.blacklist).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-2" }) }));
    expect(mocks.createToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vendorId: "vendor-2" }));
  });

  it("clears the encrypted session after CSRF validation and redirects within the validated tenant slug", async () => {
    await logoutStudentPortalAction(form({ vendorSlug: "teacher" }));
    expect(mocks.security).toHaveBeenCalledOnce();
    expect(mocks.clearCookie).toHaveBeenCalledOnce();
    expect(mocks.redirect).toHaveBeenCalledWith("/portal/teacher/login");
  });

  describe("sign-in form left open past its CSRF token", () => {
    beforeEach(() => {
      mocks.redirect.mockImplementation((url: string) => { throw new Error(`redirect:${url}`); });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => { vi.mocked(console.warn).mockRestore(); mocks.redirect.mockReset(); });

    function expectNoLinkWork() {
      expect(mocks.rateLimit).not.toHaveBeenCalled();
      expect(mocks.accountRateLimit).not.toHaveBeenCalled();
      expect(mocks.vendor).not.toHaveBeenCalled();
      expect(mocks.createToken).not.toHaveBeenCalled();
      expect(mocks.emailCreate).not.toHaveBeenCalled();
      expect(mocks.scheduleImmediate).not.toHaveBeenCalled();
    }

    it("reloads the vendor's sign-in page with a plain notice and sends nothing", async () => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }))).rejects.toThrow(
        /^redirect:\/portal\/teacher\/login\?error=form_expired$/u,
      );
      expect(JSON.stringify(mocks.redirect.mock.calls)).not.toContain("student");
      expect(console.warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/portal/[vendorSlug]/login" });
      expectNoLinkWork();
    });

    it.each(["../admin", "Teacher", "teacher/../x", "a".repeat(121), ""])("falls back to /portal for the invalid slug %j", async (vendorSlug) => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug }))).rejects.toThrow(/^redirect:\/portal$/u);
      expectNoLinkWork();
    });

    it("still throws a cross-origin failure unchanged", async () => {
      mocks.security.mockRejectedValueOnce(new Error("Invalid request origin."));

      await expect(requestMagicLinkAction(STUDENT_PORTAL_INITIAL_STATE, form({ email: "student@example.test", vendorSlug: "teacher" }))).rejects.toThrow(/^Invalid request origin\.$/u);
      expect(mocks.redirect).not.toHaveBeenCalled();
      expectNoLinkWork();
    });
  });

  describe("sign-out left open past its CSRF token", () => {
    beforeEach(() => {
      mocks.redirect.mockImplementation((url: string) => { throw new Error(`redirect:${url}`); });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => { vi.mocked(console.warn).mockRestore(); mocks.redirect.mockReset(); });

    it("asks once more on the vendor's confirmation page and keeps the learner signed in", async () => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(logoutStudentPortalAction(form({ vendorSlug: "teacher" }))).rejects.toThrow(/^redirect:\/portal\/teacher\/logout$/u);
      expect(mocks.clearCookie).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/portal/[vendorSlug]/logout" });
    });

    it.each(["../admin", "Teacher", ""])("falls back to /portal for the invalid slug %j without signing out", async (vendorSlug) => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(logoutStudentPortalAction(form({ vendorSlug }))).rejects.toThrow(/^redirect:\/portal$/u);
      expect(mocks.clearCookie).not.toHaveBeenCalled();
    });

    it("still throws a cross-origin failure without signing out", async () => {
      mocks.security.mockRejectedValueOnce(new Error("Invalid request origin."));

      await expect(logoutStudentPortalAction(form({ vendorSlug: "teacher" }))).rejects.toThrow(/^Invalid request origin\.$/u);
      expect(mocks.clearCookie).not.toHaveBeenCalled();
      expect(mocks.redirect).not.toHaveBeenCalled();
    });
  });

  describe("checkout learner-centre entry left open past its CSRF token", () => {
    beforeEach(() => {
      mocks.redirect.mockImplementation((url: string) => { throw new Error(`redirect:${url}`); });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => { vi.mocked(console.warn).mockRestore(); mocks.redirect.mockReset(); });

    it("returns to the result page with a plain notice, its payment outcome and no order data", async () => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(enterStudentPortalFromCheckoutAction(form({ grantId: "synthetic-grant-id", payment: "updated" }))).rejects.toThrow(
        /^redirect:\/checkout\/result\?payment=updated&error=form_expired$/u,
      );
      expect(JSON.stringify(mocks.redirect.mock.calls)).not.toContain("synthetic-grant-id");
      expect(mocks.vendor).not.toHaveBeenCalled();
    });

    it.each(["private-marker", "updated&grant=x", ""])("drops the unlisted payment value %j", async (payment) => {
      mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

      await expect(enterStudentPortalFromCheckoutAction(form({ grantId: "synthetic-grant-id", payment }))).rejects.toThrow(
        /^redirect:\/checkout\/result\?error=form_expired$/u,
      );
      expect(mocks.vendor).not.toHaveBeenCalled();
    });

    it("still throws a cross-origin failure unchanged", async () => {
      mocks.security.mockRejectedValueOnce(new Error("Invalid request origin."));

      await expect(enterStudentPortalFromCheckoutAction(form({ grantId: "synthetic-grant-id" }))).rejects.toThrow(/^Invalid request origin\.$/u);
      expect(mocks.redirect).not.toHaveBeenCalled();
      expect(mocks.vendor).not.toHaveBeenCalled();
    });
  });
});

// Next.js 會在收集頁面資料時檢查 runtime exports；常數不得混入 action 模組。
it("exports only async student portal actions", () => {
  expect(Object.keys(studentPortalActions).sort()).toEqual([
    "enterStudentPortalFromCheckoutAction", "logoutStudentPortalAction", "requestMagicLinkAction",
  ]);
  for (const action of Object.values(studentPortalActions)) expect(action.constructor.name).toBe("AsyncFunction");
});
