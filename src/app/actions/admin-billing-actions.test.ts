import { beforeEach, describe, expect, it, vi } from "vitest";

const testRuntime = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  retryWebhookEvent: vi.fn(),
  recoverExhaustedPaidWebhookEvent: vi.fn(),
  webhookEventFindUnique: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn((path: string): never => {
    throw new Error(`redirect:${path}`);
  }),
}));

vi.mock("next/cache", () => ({ revalidatePath: testRuntime.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: testRuntime.redirect }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: testRuntime.assertServerActionSecurity }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: testRuntime.requireFinanceAdmin }));
vi.mock("@/lib/webhook-retry", () => ({ retryWebhookEvent: testRuntime.retryWebhookEvent }));
vi.mock("@/lib/payment-webhook-exhausted-recovery", () => ({ recoverExhaustedPaidWebhookEvent: testRuntime.recoverExhaustedPaidWebhookEvent }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ webhookEvent: { findUnique: testRuntime.webhookEventFindUnique } }),
}));

import { recoverExhaustedPaidWebhookAction, retryWebhookEventAction } from "@/app/actions/admin-billing-actions";

function formData(id = "webhook-1") {
  const value = new FormData();
  value.set("id", id);
  return value;
}

beforeEach(() => {
  vi.clearAllMocks();
  testRuntime.assertServerActionSecurity.mockResolvedValue(undefined);
  testRuntime.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { get mfaVerifiedAt() { return new Date(); } } });
  testRuntime.webhookEventFindUnique.mockResolvedValue({ id: "webhook-1", retryCount: 1, maxRetries: 3 });
  testRuntime.retryWebhookEvent.mockResolvedValue(undefined);
});

describe("retryWebhookEventAction", () => {
  it("stops at the CSRF check before authorizing or touching any webhook event", async () => {
    const csrfError = new Error("csrf rejected");
    testRuntime.assertServerActionSecurity.mockRejectedValue(csrfError);

    await expect(retryWebhookEventAction(formData())).rejects.toBe(csrfError);

    expect(testRuntime.assertServerActionSecurity).toHaveBeenCalledWith(expect.any(FormData));
    expect(testRuntime.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(testRuntime.webhookEventFindUnique).not.toHaveBeenCalled();
    expect(testRuntime.retryWebhookEvent).not.toHaveBeenCalled();
  });

  it("requires a finance admin before reading or retrying the webhook event", async () => {
    const forbidden = new Error("forbidden");
    testRuntime.requireFinanceAdmin.mockRejectedValue(forbidden);

    await expect(retryWebhookEventAction(formData())).rejects.toBe(forbidden);

    expect(testRuntime.assertServerActionSecurity).toHaveBeenCalledOnce();
    expect(testRuntime.webhookEventFindUnique).not.toHaveBeenCalled();
    expect(testRuntime.retryWebhookEvent).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("redirects to error=webhook when the event does not exist", async () => {
    testRuntime.webhookEventFindUnique.mockResolvedValue(null);

    await expect(retryWebhookEventAction(formData("missing"))).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=webhook",
    );

    expect(testRuntime.webhookEventFindUnique).toHaveBeenCalledWith({ where: { id: "missing" } });
    expect(testRuntime.retryWebhookEvent).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["equals", 3, 3],
    ["exceeds", 5, 3],
  ])("redirects to error=max_retries when the retry count %s the maximum", async (_label, retryCount, maxRetries) => {
    testRuntime.webhookEventFindUnique.mockResolvedValue({ id: "webhook-1", retryCount, maxRetries });

    await expect(retryWebhookEventAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=max_retries",
    );

    expect(testRuntime.retryWebhookEvent).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("retries with the actor role, revalidates the three billing paths and redirects to the dashboard", async () => {
    await expect(retryWebhookEventAction(formData())).rejects.toThrow("redirect:/admin/billing/dashboard");

    expect(testRuntime.retryWebhookEvent).toHaveBeenCalledWith("webhook-1", "finance_admin");
    expect(testRuntime.revalidatePath.mock.calls.map(([path]) => path)).toEqual([
      "/admin/billing/dashboard",
      "/admin/billing/webhooks",
      "/admin/billing/webhooks/webhook-1",
    ]);
  });

  it("does not revalidate or redirect to success when the retry itself fails", async () => {
    const failure = new Error("retry failed");
    testRuntime.retryWebhookEvent.mockRejectedValue(failure);

    await expect(retryWebhookEventAction(formData())).rejects.toBe(failure);

    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });
});

describe("recoverExhaustedPaidWebhookAction (money audit F-5)", () => {
  function recoverForm(id: string | null = "webhook-1", confirm: string | null = "yes") {
    const value = new FormData();
    if (id !== null) value.set("id", id);
    if (confirm !== null) value.set("confirm", confirm);
    return value;
  }

  beforeEach(() => {
    testRuntime.recoverExhaustedPaidWebhookEvent.mockResolvedValue({ status: "recovered", paymentTransactionId: "transaction-1" });
  });

  it("stops at the CSRF check before authorizing or recovering anything", async () => {
    const csrfError = new Error("csrf rejected");
    testRuntime.assertServerActionSecurity.mockRejectedValue(csrfError);

    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toBe(csrfError);

    expect(testRuntime.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(testRuntime.recoverExhaustedPaidWebhookEvent).not.toHaveBeenCalled();
  });

  it("requires a platform finance administrator before anything is read", async () => {
    const forbidden = new Error("forbidden");
    testRuntime.requireFinanceAdmin.mockRejectedValue(forbidden);

    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toBe(forbidden);

    expect(testRuntime.recoverExhaustedPaidWebhookEvent).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["verified 16 minutes ago", new Date(Date.now() - 16 * 60_000)],
    ["never verified", null],
  ])("sends a stale MFA step-up (%s) to /mfa/verify and back to this event, without recovering", async (_label, mfaVerifiedAt) => {
    testRuntime.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { mfaVerifiedAt } });

    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toThrow(
      `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent("/admin/billing/webhooks/webhook-1")}`,
    );

    expect(testRuntime.recoverExhaustedPaidWebhookEvent).not.toHaveBeenCalled();
  });

  it("requires the confirmation checkbox and writes nothing without it", async () => {
    await expect(recoverExhaustedPaidWebhookAction(recoverForm("webhook-1", null))).rejects.toThrow(
      "redirect:/admin/billing/webhooks/webhook-1?recoverError=confirm",
    );
    expect(testRuntime.recoverExhaustedPaidWebhookEvent).not.toHaveBeenCalled();
  });

  it("refuses an id of the wrong shape after the guard", async () => {
    await expect(recoverExhaustedPaidWebhookAction(recoverForm("../webhook"))).rejects.toThrow("redirect:/admin/billing/webhooks?error=webhook");
    expect(testRuntime.requireFinanceAdmin).toHaveBeenCalledOnce();
    expect(testRuntime.recoverExhaustedPaidWebhookEvent).not.toHaveBeenCalled();
  });

  it("recovers with the signed-in administrator as the audited actor and revalidates the billing pages", async () => {
    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toThrow(
      "redirect:/admin/billing/webhooks/webhook-1?recover=recovered",
    );

    expect(testRuntime.recoverExhaustedPaidWebhookEvent).toHaveBeenCalledExactlyOnceWith({ webhookEventId: "webhook-1", actorId: "finance-1" });
    expect(testRuntime.revalidatePath.mock.calls.map(([path]) => path)).toEqual([
      "/admin/billing/dashboard",
      "/admin/billing/webhooks",
      "/admin/billing/webhooks/webhook-1",
    ]);
  });

  it("tells the administrator their own booking went through when only a step after the commit failed (F-5 review m-1)", async () => {
    testRuntime.recoverExhaustedPaidWebhookEvent.mockResolvedValue({ status: "recovered", paymentTransactionId: "transaction-1", postCommitErrorCode: "unknown" });

    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toThrow(
      "redirect:/admin/billing/webhooks/webhook-1?recover=recovered_post_commit_failed",
    );
    expect(testRuntime.revalidatePath.mock.calls.map(([path]) => path)).toEqual([
      "/admin/billing/dashboard",
      "/admin/billing/webhooks",
      "/admin/billing/webhooks/webhook-1",
    ]);
  });

  it.each([
    [{ status: "already_processed" }, "redirect:/admin/billing/webhooks/webhook-1?recover=already_processed"],
    [{ status: "not_found" }, "redirect:/admin/billing/webhooks?error=webhook"],
    [{ status: "already_settled" }, "redirect:/admin/billing/webhooks/webhook-1?recoverError=already_settled"],
    [{ status: "blocked", reason: "amount_mismatch" }, "redirect:/admin/billing/webhooks/webhook-1?recoverError=amount_mismatch"],
    [{ status: "blocked", reason: "vendor_mismatch" }, "redirect:/admin/billing/webhooks/webhook-1?recoverError=vendor_mismatch"],
    [{ status: "claimed_elsewhere" }, "redirect:/admin/billing/webhooks/webhook-1?recoverError=claimed_elsewhere"],
    [{ status: "failed", errorCode: "unknown" }, "redirect:/admin/billing/webhooks/webhook-1?recoverError=failed"],
  ])("maps %o to its result page", async (result, location) => {
    testRuntime.recoverExhaustedPaidWebhookEvent.mockResolvedValue(result);

    await expect(recoverExhaustedPaidWebhookAction(recoverForm())).rejects.toThrow(location);
  });
});
