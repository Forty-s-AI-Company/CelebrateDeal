import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireVendorManagerContext: vi.fn(),
  requestAuditMeta: vi.fn(),
  parseEmailDeliverySearchInput: vi.fn(),
  loadEmailDeliverySearchResult: vi.fn(),
  requeueEmailDelivery: vi.fn(),
  releaseRecipientLimitedVerification: vi.fn(),
}));

vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.requireVendorManagerContext }));
vi.mock("@/lib/audit", () => ({ requestAuditMeta: mocks.requestAuditMeta }));
vi.mock("@/lib/email-delivery-operations", () => ({
  parseEmailDeliverySearchInput: mocks.parseEmailDeliverySearchInput,
  loadEmailDeliverySearchResult: mocks.loadEmailDeliverySearchResult,
  requeueEmailDelivery: mocks.requeueEmailDelivery,
  releaseRecipientLimitedVerification: mocks.releaseRecipientLimitedVerification,
}));

import { manageEmailDeliveriesAction, type EmailDeliveryOperationsActionState } from "./email-delivery-operations-actions";

const result = {
  criteria: { query: "", status: "ALL" as const, trigger: "ALL" as const, page: 1 },
  items: [],
  counts: {},
  dailyUsage: { usedToday: 0, limit: null, enforced: false, deferred: 0, skippedToday: 0 },
  totalItems: 0,
  page: 1,
  totalPages: 1,
  pageSize: 25,
};
const previous: EmailDeliveryOperationsActionState = { status: "idle", message: "", result };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertServerActionSecurity.mockResolvedValue(undefined);
  mocks.requireVendorManagerContext.mockResolvedValue({
    vendor: { id: "vendor-1" },
    auth: { member: { id: "member-1", role: "owner" } },
  });
  mocks.requestAuditMeta.mockResolvedValue({ ipAddress: "127.0.0.1", userAgent: "synthetic" });
  mocks.parseEmailDeliverySearchInput.mockReturnValue({
    success: true,
    data: { query: "", status: "ALL", trigger: "ALL", page: 1 },
    retryDeliveryId: null,
    releaseDeliveryId: null,
  });
  mocks.loadEmailDeliverySearchResult.mockResolvedValue(result);
});

const HELD_ID = "email_fedcba9876543210fedcba9876543210";
function releaseRequest() {
  mocks.parseEmailDeliverySearchInput.mockReturnValue({
    success: true,
    data: { query: "", status: "ALL", trigger: "ALL", page: 1 },
    retryDeliveryId: null,
    releaseDeliveryId: HELD_ID,
  });
}

describe("manageEmailDeliveriesAction", () => {
  it("fails CSRF before authentication or database work", async () => {
    mocks.assertServerActionSecurity.mockRejectedValue(new Error("expired"));
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toMatchObject({
      status: "error",
      message: expect.stringContaining("安全驗證"),
      result: null,
    });
    expect(mocks.requireVendorManagerContext).not.toHaveBeenCalled();
    expect(mocks.loadEmailDeliverySearchResult).not.toHaveBeenCalled();
  });

  it("loads search results with the authenticated vendor only", async () => {
    const response = await manageEmailDeliveriesAction(previous, new FormData());
    expect(response).toMatchObject({ status: "success", result });
    expect(mocks.loadEmailDeliverySearchResult).toHaveBeenCalledWith("vendor-1", {
      query: "",
      status: "ALL",
      trigger: "ALL",
      page: 1,
    });
  });

  it("fails invalid filters closed so the client can retain only its trusted server snapshot", async () => {
    mocks.parseEmailDeliverySearchInput.mockReturnValue({ success: false, message: "請輸入完整收件 Email 或完整寄送編號。" });
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toEqual({
      status: "error",
      message: "請輸入完整收件 Email 或完整寄送編號。",
      result: null,
    });
    expect(mocks.requireVendorManagerContext).not.toHaveBeenCalled();
    expect(mocks.loadEmailDeliverySearchResult).not.toHaveBeenCalled();
  });

  it("requeues durable state with actor metadata and never invokes a provider", async () => {
    mocks.parseEmailDeliverySearchInput.mockReturnValue({
      success: true,
      data: { query: "", status: "ATTENTION", trigger: "ALL", page: 2 },
      retryDeliveryId: "email_0123456789abcdef0123456789abcdef",
    });
    mocks.requeueEmailDelivery.mockResolvedValue({ status: "requeued", previousStatus: "failed" });

    const response = await manageEmailDeliveriesAction(previous, new FormData());
    expect(response).toMatchObject({ status: "success", message: expect.stringContaining("重新排入寄送佇列") });
    expect(mocks.requeueEmailDelivery).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      deliveryId: "email_0123456789abcdef0123456789abcdef",
      actorId: "member-1",
      actorLabel: "owner",
      ipAddress: "127.0.0.1",
      userAgent: "synthetic",
    });
    expect(mocks.loadEmailDeliverySearchResult).toHaveBeenCalledWith("vendor-1", expect.objectContaining({ page: 2 }));
  });

  it("reports stale and permanently ineligible retries truthfully", async () => {
    mocks.parseEmailDeliverySearchInput.mockReturnValue({
      success: true,
      data: { query: "", status: "ALL", trigger: "ALL", page: 1 },
      retryDeliveryId: "email_0123456789abcdef0123456789abcdef",
    });
    mocks.requeueEmailDelivery.mockResolvedValueOnce({ status: "stale" });
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toMatchObject({
      status: "success",
      message: expect.stringContaining("舊信已安全停止"),
    });

    mocks.requeueEmailDelivery.mockResolvedValueOnce({ status: "ineligible" });
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toMatchObject({
      status: "error",
      message: expect.stringContaining("不能手動重試"),
    });
  });

  it("resends a held-back verification e-mail for the session's vendor and actor only (A7-02 review M-1 C)", async () => {
    releaseRequest();
    mocks.releaseRecipientLimitedVerification.mockResolvedValue({ status: "released" });

    const response = await manageEmailDeliveriesAction(previous, new FormData());
    expect(response).toMatchObject({ status: "success", message: expect.stringContaining("每封只能補寄一次") });
    expect(mocks.releaseRecipientLimitedVerification).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      deliveryId: HELD_ID,
      actorId: "member-1",
      actorLabel: "owner",
      ipAddress: "127.0.0.1",
      userAgent: "synthetic",
    });
    expect(mocks.requeueEmailDelivery).not.toHaveBeenCalled();
  });

  it("never resends without CSRF or a manager role (A7-02 review M-1 C)", async () => {
    releaseRequest();
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("expired"));
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toMatchObject({ status: "error", result: null });

    // requireVendorManagerContext redirects anyone but an active owner/admin.
    mocks.requireVendorManagerContext.mockRejectedValueOnce(new Error("NEXT_REDIRECT"));
    await expect(manageEmailDeliveriesAction(previous, new FormData())).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.releaseRecipientLimitedVerification).not.toHaveBeenCalled();
  });

  it.each([
    ["ineligible", "error", "尚未補寄過"],
    ["recipient_suppressed", "error", "退信或檢舉"],
    ["recipient_release_limited", "error", "24 小時內已補寄過"],
    ["vendor_release_limited", "error", "補寄次數已達上限"],
    ["stale", "success", "不會補寄"],
    ["conflict", "error", "重新整理"],
    ["missing", "error", "找不到這筆寄送紀錄"],
  ])("reports a %s resend truthfully", async (outcome, status, text) => {
    releaseRequest();
    mocks.releaseRecipientLimitedVerification.mockResolvedValue({ status: outcome });
    await expect(manageEmailDeliveriesAction(previous, new FormData())).resolves.toMatchObject({ status, message: expect.stringContaining(text) });
  });
});
