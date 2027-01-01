import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A9-a: every platform finance write and export demands an MFA step-up within
 * 15 minutes. One table drives every entry point; for each one this proves
 * - stale / unverified session: redirected to /mfa/verify with the page to
 *   return to, before any database read, write or payment-provider call;
 * - fresh session: the guard lets the request through to its normal work;
 * - non-platform-admin (merchant owner/accountant): stopped by
 *   requireFinanceAdmin before the step-up and before any database access.
 * The PayUni refund-reconciliation page actions are covered in that page's
 * own test because they are closures of the rendered page.
 */

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  assertServerActionSecurity: vi.fn<(formData: FormData) => Promise<undefined>>(),
  dbAccess: vi.fn(),
  providerCall: vi.fn(),
}));

class DbReached extends Error {
  constructor() {
    super("db_reached");
  }
}

vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
  notFound: (): never => {
    throw new Error("not_found");
  },
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() })),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireFinanceAdmin: mocks.requireFinanceAdmin,
}));
// Any database touch (read or write) is recorded and then stops the request.
vi.mock("@/lib/db", () => ({
  getDb: () => new Proxy({}, {
    get(_target, property) {
      mocks.dbAccess(String(property));
      throw new DbReached();
    },
  }),
}));
// Provider / domain entry points that run before (or instead of) getDb.
vi.mock("@/lib/payuni-refund-execution", () => ({
  executePayUniRefund: (...args: unknown[]) => {
    mocks.providerCall("executePayUniRefund", ...args);
    throw new DbReached();
  },
}));
vi.mock("@/lib/webhook-retry", () => ({
  retryWebhookEvent: (...args: unknown[]) => {
    mocks.providerCall("retryWebhookEvent", ...args);
    throw new DbReached();
  },
}));
vi.mock("@/lib/stream-usage-reconciliation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stream-usage-reconciliation")>()),
  importStreamUsageReconciliation: (...args: unknown[]) => {
    mocks.dbAccess("importStreamUsageReconciliation", ...args);
    throw new DbReached();
  },
  resolveStreamUsageReconciliation: (...args: unknown[]) => {
    mocks.dbAccess("resolveStreamUsageReconciliation", ...args);
    throw new DbReached();
  },
}));

import {
  approveSettlementAdjustmentAction,
  createPayoutBatchAction,
  generateSettlementAction,
  lockSettlementAction,
  markPayoutBatchExportedAction,
  refundPaymentTransactionAction,
  rejectSettlementAdjustmentAction,
  updatePayoutItemStatusAction,
  updateSettlementAdjustmentAction,
} from "@/app/actions";
import { recoverExhaustedPaidWebhookAction, retryWebhookEventAction } from "@/app/actions/admin-billing-actions";
import { voidAffiliateCommissionAction } from "@/app/actions/affiliate-actions";
import { applyBetaPlanAction, endBetaPlanAction } from "@/app/actions/beta-plan-actions";
import { recordCoursePayoutOutcomeAction } from "@/app/actions/course-payout-actions";
import { cancelFailedPayoutItemAction } from "@/app/actions/payout-reissue-actions";
import {
  createPlatformReferralPayoutBatchAction,
  recalculatePlatformReferralPayoutAction,
  recordPlatformReferralPayoutOutcomeAction,
  setPlatformReferralCodeActiveAction,
  setPlatformReferralVendorStopAction,
} from "@/app/actions/platform-referral-payout-actions";
import { endPlatformReferralTermsAction, setPlatformReferralTermsAction } from "@/app/actions/platform-referral-terms-actions";
import { reviewSupportRefundHandoffAction } from "@/app/actions/support-case-actions";
import { updateVendorBetaFeatureGrantsAction } from "@/app/actions/vendor-beta-feature-actions";
import {
  importStreamUsageReconciliationAction,
  resolveStreamUsageReconciliationAction,
} from "@/app/admin/billing/stream-reconciliation/actions";
import { GET as payoutCsvGet } from "@/app/admin/billing/payouts/[id]/csv/route";
import { GET as webhookReconciliationGet } from "@/app/admin/billing/webhooks/[id]/reconciliation/route";

const NOW = new Date("2026-12-04T03:00:00.000Z");
const UUID = "6f1c2a8e-4b7d-4e2a-9c3f-1a2b3c4d5e6f";

function form(values: Record<string, string | string[]>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(key, item);
  }
  return data;
}

type EntryCase = {
  name: string;
  nextPath: string;
  invoke: () => Promise<unknown>;
};

const ENTRIES: EntryCase[] = [
  {
    name: "generateSettlementAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => generateSettlementAction(form({ vendorId: "vendor-a", monthKey: "2026-11" })),
  },
  {
    name: "updateSettlementAdjustmentAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => updateSettlementAdjustmentAction(form({ id: "settlement-a", adjustmentAmount: "100", adjustmentReason: "合成資料調整" })),
  },
  {
    name: "approveSettlementAdjustmentAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => approveSettlementAdjustmentAction(form({ requestId: "adjustment-a" })),
  },
  {
    name: "rejectSettlementAdjustmentAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => rejectSettlementAdjustmentAction(form({ requestId: "adjustment-a" })),
  },
  {
    name: "lockSettlementAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => lockSettlementAction(form({ id: "settlement-a" })),
  },
  {
    name: "createPayoutBatchAction",
    nextPath: "/admin/billing/settlements",
    invoke: () => createPayoutBatchAction(form({ settlementIds: ["settlement-a"] })),
  },
  {
    name: "updatePayoutItemStatusAction",
    nextPath: "/admin/billing/payouts",
    invoke: () => updatePayoutItemStatusAction(form({ id: "payout-item-a", status: "paid", outcomeReference: "bank-ref-a" })),
  },
  {
    name: "cancelFailedPayoutItemAction",
    nextPath: "/admin/billing/payouts",
    invoke: () => cancelFailedPayoutItemAction(form({ id: "payout-item-a", reason: "合成取消", bankReturnConfirmed: "on" })),
  },
  {
    name: "markPayoutBatchExportedAction",
    nextPath: "/admin/billing/payouts",
    invoke: () => markPayoutBatchExportedAction(form({ id: "payout-batch-a" })),
  },
  {
    name: "refundPaymentTransactionAction",
    nextPath: "/admin/billing/dashboard",
    invoke: () => refundPaymentTransactionAction(form({ id: "transaction-a", refundAmount: "40", gatewayFeeRefund: "0", platformFeeRefund: "0", reason: "合成退款" })),
  },
  {
    name: "retryWebhookEventAction",
    nextPath: "/admin/billing/dashboard",
    invoke: () => retryWebhookEventAction(form({ id: "webhook-a" })),
  },
  {
    name: "recoverExhaustedPaidWebhookAction",
    nextPath: "/admin/billing/webhooks/webhook-a",
    invoke: () => recoverExhaustedPaidWebhookAction(form({ id: "webhook-a", confirm: "yes" })),
  },
  {
    name: "voidAffiliateCommissionAction",
    nextPath: "/admin/billing/dashboard",
    invoke: () => voidAffiliateCommissionAction(form({ id: "commission-a", reason: "合成作廢" })),
  },
  {
    name: "recordCoursePayoutOutcomeAction",
    nextPath: "/admin/billing/course-payouts",
    invoke: () => recordCoursePayoutOutcomeAction(form({ membershipId: "membership-a", payoutId: "course-payout-a", status: "paid", outcomeReference: "bank-ref-a" })),
  },
  {
    name: "recordPlatformReferralPayoutOutcomeAction",
    nextPath: "/admin/billing/platform-referral-payouts",
    invoke: () => recordPlatformReferralPayoutOutcomeAction(form({ id: "referral-payout-a", status: "paid", outcomeReference: "bank-ref-a" })),
  },
  {
    name: "recalculatePlatformReferralPayoutAction",
    nextPath: "/admin/billing/platform-referral-payouts",
    invoke: () => recalculatePlatformReferralPayoutAction(form({ id: "referral-payout-a" })),
  },
  {
    name: "createPlatformReferralPayoutBatchAction",
    nextPath: "/admin/billing/platform-referral-payouts",
    invoke: () => createPlatformReferralPayoutBatchAction(form({ monthKey: "2026-11", batchNumber: "PRP-2026-11-A" })),
  },
  {
    name: "setPlatformReferralCodeActiveAction",
    nextPath: "/admin/billing/platform-referral-payouts",
    invoke: () => setPlatformReferralCodeActiveAction(form({ id: "referral-code-a", active: "false" })),
  },
  {
    name: "setPlatformReferralVendorStopAction",
    nextPath: "/admin/billing/platform-referral-payouts#referred-vendors",
    invoke: () => setPlatformReferralVendorStopAction(form({ vendorId: "vendor-a", mode: "stop", reason: "合成停止原因" })),
  },
  {
    name: "setPlatformReferralTermsAction",
    nextPath: "/admin/billing/platform-referrers",
    invoke: () => setPlatformReferralTermsAction(form({ ownerUserId: "referrer-a", expectedTermsId: "", discountPercent: "5", commissionPercent: "20", reason: "合成約定" })),
  },
  {
    name: "endPlatformReferralTermsAction",
    nextPath: "/admin/billing/platform-referrers",
    invoke: () => endPlatformReferralTermsAction(form({ ownerUserId: "referrer-a", expectedTermsId: "terms-a", reason: "合成結束" })),
  },
  {
    name: "reviewSupportRefundHandoffAction",
    nextPath: "/admin/support-cases/handoff-a",
    invoke: () => reviewSupportRefundHandoffAction(form({ handoffId: "handoff-a", revision: "2", dedupKey: UUID, nextStatus: "completed", completedRefundIds: ["refund-a"] })),
  },
  {
    name: "updateVendorBetaFeatureGrantsAction",
    nextPath: "/admin/vendor-features",
    invoke: () => updateVendorBetaFeatureGrantsAction(form({ vendorId: "vendor-a", grants: ["courses"] })),
  },
  {
    name: "applyBetaPlanAction",
    nextPath: "/admin/vendor-features",
    invoke: () => applyBetaPlanAction(form({ vendorId: "vendor-a" })),
  },
  {
    name: "endBetaPlanAction",
    nextPath: "/admin/vendor-features",
    invoke: () => endBetaPlanAction(form({ vendorId: "vendor-a", reason: "合成結束原因" })),
  },
  {
    name: "importStreamUsageReconciliationAction",
    nextPath: "/admin/billing/stream-reconciliation",
    invoke: () => importStreamUsageReconciliationAction(form({
      vendorId: "vendor-a", provider: "CLOUDFLARE", monthKey: "2026-11", sourceDigest: "a".repeat(64),
      providerWatchMinutes: "10", capturedAt: "2026-12-01T00:00:00Z",
    })),
  },
  {
    name: "resolveStreamUsageReconciliationAction",
    nextPath: "/admin/billing/stream-reconciliation",
    invoke: () => resolveStreamUsageReconciliationAction(form({ id: "reconciliation-a", resolution: "ACCEPT_INTERNAL", note: "合成結案" })),
  },
  {
    name: "GET /admin/billing/payouts/[id]/csv",
    nextPath: "/admin/billing/payouts",
    invoke: () => payoutCsvGet(new Request("https://app.invalid/admin/billing/payouts/payout-batch-a/csv"), { params: Promise.resolve({ id: "payout-batch-a" }) }),
  },
  {
    name: "GET /admin/billing/webhooks/[id]/reconciliation",
    nextPath: "/admin/billing/webhooks/webhook-a",
    invoke: () => webhookReconciliationGet(new Request("https://app.invalid/admin/billing/webhooks/webhook-a/reconciliation"), { params: Promise.resolve({ id: "webhook-a" }) }),
  },
];

function platformAdmin(mfaVerifiedAt: Date | null) {
  return {
    user: { id: "platform-admin-1", mfaFactor: { id: "factor-platform-admin-1" } },
    session: { id: "session-platform-admin-1", mfaVerifiedAt },
    vendor: null,
    member: { id: "platform-admin-1", role: "platform_admin" },
    isPlatformAdmin: true,
  };
}

function verifiedAgo(ms: number) {
  return new Date(NOW.getTime() - ms);
}

async function outcome(entry: EntryCase) {
  try {
    return { result: await entry.invoke() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function verifyRedirect(nextPath: string) {
  return `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(nextPath)}`;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.requireFinanceAdmin.mockReset();
  mocks.assertServerActionSecurity.mockReset().mockResolvedValue(undefined);
  mocks.dbAccess.mockReset();
  mocks.providerCall.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(ENTRIES)("$name (A9-a finance step-up)", (entry) => {
  it.each([
    ["verified 16 minutes ago", verifiedAgo(16 * 60_000)],
    ["verified 15 minutes and 1 second ago", verifiedAgo(15 * 60_000 + 1_000)],
    ["stamped 61 seconds in the future (beyond clock skew)", verifiedAgo(-61_000)],
    ["never verified in this session", null],
  ])("redirects to /mfa/verify and touches nothing when %s", async (_label, mfaVerifiedAt) => {
    mocks.requireFinanceAdmin.mockResolvedValue(platformAdmin(mfaVerifiedAt));

    const result = await outcome(entry);

    expect(result.error).toBe(verifyRedirect(entry.nextPath));
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.dbAccess).not.toHaveBeenCalled();
    expect(mocks.providerCall).not.toHaveBeenCalled();
  });

  it.each([
    ["verified 14 minutes ago", verifiedAgo(14 * 60_000)],
    ["verified exactly 15 minutes ago", verifiedAgo(15 * 60_000)],
    ["stamped 59 seconds in the future (inside clock skew)", verifiedAgo(-59_000)],
  ])("passes the guard and reaches its normal work when %s", async (_label, mfaVerifiedAt) => {
    mocks.requireFinanceAdmin.mockResolvedValue(platformAdmin(mfaVerifiedAt));

    const result = await outcome(entry);

    expect(result.error ?? "").not.toMatch(/^redirect:\/mfa\//u);
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    // The request got past authorisation and on to its own data / provider work.
    expect(mocks.dbAccess.mock.calls.length + mocks.providerCall.mock.calls.length).toBeGreaterThan(0);
  });

  it("stops a merchant owner/accountant with a fresh MFA at the platform-admin guard", async () => {
    // requireFinanceAdmin's real behaviour for a non-platform user (DB test
    // finance-step-up.db.test.ts proves it with real sessions).
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));

    const result = await outcome(entry);

    expect(result.error).toBe("redirect:/dashboard");
    expect(mocks.dbAccess).not.toHaveBeenCalled();
    expect(mocks.providerCall).not.toHaveBeenCalled();
  });
});

describe("the closed-beta plan actions check CSRF first (A21-05 review MINOR-3)", () => {
  it.each([
    ["applyBetaPlanAction", applyBetaPlanAction],
    ["endBetaPlanAction", endBetaPlanAction],
  ])("%s refuses a forged request before the role check and any database access", async (_name, action) => {
    mocks.requireFinanceAdmin.mockResolvedValue(platformAdmin(verifiedAgo(60_000)));
    mocks.assertServerActionSecurity.mockRejectedValue(new Error("csrf_refused"));
    const data = form({ vendorId: "vendor-a", reason: "合成結束原因" });

    await expect(action(data)).rejects.toThrow("csrf_refused");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalledExactlyOnceWith(data);
    expect(mocks.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(mocks.dbAccess).not.toHaveBeenCalled();
  });
});
