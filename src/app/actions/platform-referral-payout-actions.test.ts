import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  payoutFindUnique: vi.fn(),
  payoutUpdateMany: vi.fn(),
  payoutFindUniqueAfter: vi.fn(),
  ledgerAggregate: vi.fn(),
  recalculatePlatformReferralPayout: vi.fn(),
  listPlatformReferralPayoutDifferences: vi.fn(),
  auditLogCreate: vi.fn(),
  voidPlatformReferralPayout: vi.fn(),
  syncPlatformReferralPayoutsForMonth: vi.fn(),
  createPlatformReferralPayoutBatch: vi.fn(),
  transaction: vi.fn(),
  redirect: vi.fn(),
  codeFindFirst: vi.fn(),
  codeUpdateMany: vi.fn(),
  vendorFindFirst: vi.fn(),
  stopFindUnique: vi.fn(),
  stopFindUniqueOrThrow: vi.fn(),
  stopCreate: vi.fn(),
  stopUpdateMany: vi.fn(),
  commissionCount: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/audit", () => ({ auditSnapshot: (value: unknown) => value }));
vi.mock("@/lib/platform-referral-payout", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform-referral-payout")>("@/lib/platform-referral-payout");
  return {
    ...actual,
    voidPlatformReferralPayout: mocks.voidPlatformReferralPayout,
    syncPlatformReferralPayoutsForMonth: mocks.syncPlatformReferralPayoutsForMonth,
    createPlatformReferralPayoutBatch: mocks.createPlatformReferralPayoutBatch,
    recalculatePlatformReferralPayout: mocks.recalculatePlatformReferralPayout,
    listPlatformReferralPayoutDifferences: mocks.listPlatformReferralPayoutDifferences,
  };
});
vi.mock("@/lib/db", () => ({ getDb: () => ({ $transaction: mocks.transaction }) }));

import { Prisma } from "@prisma/client";
import { PlatformReferralPayoutMutationConflict } from "@/lib/platform-referral-payout";
import { createPlatformReferralPayoutBatchAction, recalculatePlatformReferralPayoutAction, recordPlatformReferralPayoutOutcomeAction, setPlatformReferralCodeActiveAction, setPlatformReferralVendorStopAction } from "./platform-referral-payout-actions";

const payout = {
  id: "platform-payout-1",
  ownerUserId: "owner-1",
  monthKey: "2026-07",
  commissionAmountCents: 500,
  adjustmentAmountCents: 0,
  finalAmountCents: 500,
  status: "batched",
  payoutBatchId: "batch-1",
};

function formData(status: string, reference = "", reason = "") {
  const data = new FormData();
  data.set("id", payout.id);
  data.set("status", status);
  data.set("outcomeReference", reference);
  data.set("outcomeReason", reason);
  return data;
}

function batchFormData(monthKey = "2026-07", batchNumber = "PRP-202607-001") {
  const data = new FormData();
  data.set("monthKey", monthKey);
  data.set("batchNumber", batchNumber);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { get mfaVerifiedAt() { return new Date(); } } });
  mocks.payoutFindUnique.mockResolvedValue(payout);
  mocks.payoutUpdateMany.mockResolvedValue({ count: 1 });
  mocks.payoutFindUniqueAfter.mockResolvedValue({ ...payout, status: "paid" });
  mocks.auditLogCreate.mockResolvedValue({ id: "audit-1" });
  mocks.voidPlatformReferralPayout.mockResolvedValue({ ...payout, status: "void" });
  mocks.syncPlatformReferralPayoutsForMonth.mockResolvedValue([payout]);
  mocks.createPlatformReferralPayoutBatch.mockResolvedValue({ id: "batch-1", batchNumber: "PRP-202607-001" });
  mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 500 } });
  mocks.recalculatePlatformReferralPayout.mockResolvedValue({ before: payout, payout: { ...payout, status: "pending", finalAmountCents: 200, payoutBatchId: null } });
  mocks.listPlatformReferralPayoutDifferences.mockResolvedValue([{ payoutId: "platform-payout-changed" }]);
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    platformReferralPayout: {
      findUnique: mocks.payoutFindUnique,
      findUniqueOrThrow: mocks.payoutFindUniqueAfter,
      updateMany: mocks.payoutUpdateMany,
    },
    platformReferralCommissionLedgerEntry: { aggregate: mocks.ledgerAggregate },
    auditLog: { create: mocks.auditLogCreate },
    platformReferralCode: { findFirst: mocks.codeFindFirst, updateMany: mocks.codeUpdateMany },
    vendor: { findFirst: mocks.vendorFindFirst },
    platformReferralVendorStop: {
      findUnique: mocks.stopFindUnique,
      findUniqueOrThrow: mocks.stopFindUniqueOrThrow,
      create: mocks.stopCreate,
      updateMany: mocks.stopUpdateMany,
    },
    platformReferralCommission: { count: mocks.commissionCount },
  }));
  mocks.vendorFindFirst.mockResolvedValue({ id: "vendor-1" });
  mocks.stopFindUnique.mockResolvedValue(null);
  mocks.stopCreate.mockResolvedValue({ id: "stop-1" });
  mocks.stopUpdateMany.mockResolvedValue({ count: 1 });
  mocks.commissionCount.mockResolvedValue(2);
  mocks.codeFindFirst.mockResolvedValue({ id: "code-1", code: "k7p3mx9qrt", ownerUserId: "user-referrer", isActive: true });
  mocks.codeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.redirect.mockImplementation((path: string) => { throw new Error(`redirect:${path}`); });
});

// A21-07: stop / resume must replace the history entry, so the browser's Back
// never shows the status and buttons from before the change.
afterEach(() => {
  for (const [url, type] of mocks.redirect.mock.calls) {
    if (String(url).endsWith("#referred-vendors")) expect(type).toBe("replace");
  }
});

describe("recordPlatformReferralPayoutOutcomeAction", () => {
  it("records paid only for a batched payout and requires a human reference", async () => {
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-platform-ref-2026-07"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts",
    );
    expect(mocks.payoutUpdateMany).toHaveBeenCalledWith({
      where: { id: payout.id, status: "batched", finalAmountCents: 500 },
      data: expect.objectContaining({ status: "paid", outcomeReference: "manual-platform-ref-2026-07" }),
    });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "mark_platform_referral_payout_paid", vendorId: null }) });
  });

  it("refuses to record paid when the ledger changed after batching (A21-03)", async () => {
    mocks.ledgerAggregate.mockResolvedValue({ _sum: { amountCents: 200 } });
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-ref"))).rejects.toThrow("?error=ledger_changed");
    expect(mocks.payoutUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("runs the write again after a transaction conflict, then reports a lasting conflict (A21-03)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2034", clientVersion: "test" });
    mocks.transaction.mockRejectedValueOnce(conflict);
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-ref"))).rejects.toThrow(/platform-referral-payouts$/u);
    expect(mocks.auditLogCreate).toHaveBeenCalledTimes(1);

    mocks.transaction.mockReset().mockRejectedValue(conflict);
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-ref"))).rejects.toThrow("?error=conflict");
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
  });

  it("does not hide an unexpected error behind a payout message", async () => {
    mocks.transaction.mockRejectedValueOnce(new Error("synthetic outage"));
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-ref"))).rejects.toThrow("synthetic outage");
  });

  it("delegates void to the ledger-reversal domain and records an audit outcome", async () => {
    mocks.payoutFindUnique.mockResolvedValueOnce({ ...payout, status: "pending" });
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("void", "", "manual owner review"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts",
    );
    expect(mocks.voidPlatformReferralPayout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      payoutId: payout.id,
      reason: "manual owner review",
    }));
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "mark_platform_referral_payout_void" }) });
  });

  it("rejects a paid outcome without a human reference before opening a transaction", async () => {
    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts?error=invalid_outcome",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("syncs the ledger and creates a local batch with an audit record", async () => {
    await expect(createPlatformReferralPayoutBatchAction(batchFormData())).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts",
    );
    expect(mocks.syncPlatformReferralPayoutsForMonth).toHaveBeenCalledWith(expect.anything(), { monthKey: "2026-07" });
    expect(mocks.createPlatformReferralPayoutBatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      monthKey: "2026-07",
      batchNumber: "PRP-202607-001",
    }));
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: "create_platform_referral_payout_batch",
      after: expect.objectContaining({ syncedCount: 1, skippedPayoutIds: ["platform-payout-changed"] }),
    }) });
  });

  it("says when the month has nothing to batch or is not over yet (A21-03)", async () => {
    mocks.createPlatformReferralPayoutBatch.mockResolvedValueOnce(null);
    await expect(createPlatformReferralPayoutBatchAction(batchFormData())).rejects.toThrow("?error=nothing_to_batch");
    mocks.createPlatformReferralPayoutBatch.mockRejectedValueOnce(new PlatformReferralPayoutMutationConflict("synthetic", "month_not_ended"));
    await expect(createPlatformReferralPayoutBatchAction(batchFormData())).rejects.toThrow("?error=month_not_ended");
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rejects an invalid batch month before opening a transaction", async () => {
    await expect(createPlatformReferralPayoutBatchAction(batchFormData("2026-13"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts?error=invalid_batch",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("recalculatePlatformReferralPayoutAction (A21-03)", () => {
  it("recalculates by id only and writes before and after to the audit log", async () => {
    const form = formData("paid", "forged");
    form.set("finalAmountCents", "999999");
    await expect(recalculatePlatformReferralPayoutAction(form)).rejects.toThrow("?status=payout_recalculated");
    expect(mocks.assertServerActionSecurity).toHaveBeenCalled();
    expect(mocks.recalculatePlatformReferralPayout).toHaveBeenCalledWith(expect.anything(), { payoutId: payout.id });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      actorId: "finance-1", action: "recalculate_platform_referral_payout", targetId: payout.id,
      before: expect.objectContaining({ status: "batched", finalAmountCents: 500 }),
      after: expect.objectContaining({ status: "pending", finalAmountCents: 200 }),
    }) });
  });

  it("refuses a missing id before the database, and shows why the domain refused", async () => {
    await expect(recalculatePlatformReferralPayoutAction(new FormData())).rejects.toThrow("?error=conflict");
    expect(mocks.transaction).not.toHaveBeenCalled();
    mocks.recalculatePlatformReferralPayout.mockRejectedValueOnce(new PlatformReferralPayoutMutationConflict("synthetic", "ledger_unchanged"));
    await expect(recalculatePlatformReferralPayoutAction(formData("paid"))).rejects.toThrow("?error=ledger_unchanged");
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });
});

function codeFormData(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

describe("setPlatformReferralCodeActiveAction", () => {
  it("deactivates only a self-serve code and writes an audit record", async () => {
    await expect(setPlatformReferralCodeActiveAction(codeFormData({ id: "code-1", active: "false", ownerUserId: "forged", commissionRateBps: "9999" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalled();
    expect(mocks.codeFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "code-1", selfServeOwnerUserId: { not: null } } }));
    expect(mocks.codeUpdateMany).toHaveBeenCalledWith({
      where: { id: "code-1", selfServeOwnerUserId: { not: null }, isActive: true },
      data: { isActive: false },
    });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: null,
        actorId: "finance-1",
        action: "deactivate_platform_referral_code",
        targetType: "PlatformReferralCode",
        targetId: "code-1",
        after: expect.objectContaining({ isActive: false }),
      }),
    });
  });

  it("reactivates a deactivated code", async () => {
    mocks.codeFindFirst.mockResolvedValueOnce({ id: "code-1", code: "k7p3mx9qrt", ownerUserId: "user-referrer", isActive: false });

    await expect(setPlatformReferralCodeActiveAction(codeFormData({ id: "code-1", active: "true" }))).rejects.toThrow("redirect:/admin/billing/platform-referral-payouts");

    expect(mocks.codeUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { isActive: true } }));
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "activate_platform_referral_code" }) });
  });

  it("refuses an administrator-created or unknown code without writing", async () => {
    mocks.codeFindFirst.mockResolvedValueOnce(null);

    await expect(setPlatformReferralCodeActiveAction(codeFormData({ id: "legacy-code", active: "false" }))).rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=conflict");

    expect(mocks.codeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("rejects an invalid state before opening a transaction", async () => {
    await expect(setPlatformReferralCodeActiveAction(codeFormData({ id: "code-1", active: "yes" }))).rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=invalid_code");

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does nothing when the code is already in the requested state", async () => {
    await expect(setPlatformReferralCodeActiveAction(codeFormData({ id: "code-1", active: "true" }))).rejects.toThrow("redirect:/admin/billing/platform-referral-payouts");

    expect(mocks.codeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });
});

const STOPPED_AT = new Date("2026-12-23T01:00:00.000Z");
const activeStop = { id: "stop-1", vendorId: "vendor-1", reason: "推薦人自己的分身帳號", stoppedById: "finance-1", stoppedAt: STOPPED_AT, resumedAt: null, resumedById: null };

function stopForm(values: Record<string, string>) {
  return codeFormData(values);
}

describe("setPlatformReferralVendorStopAction", () => {
  beforeEach(() => {
    mocks.stopFindUniqueOrThrow.mockResolvedValue(activeStop);
  });

  it("returns to the same search and page of the list, on this page's own path only", async () => {
    const list = { listQuery: "小明 & 店", listPage: "3" };
    const query = "q=%E5%B0%8F%E6%98%8E+%26+%E5%BA%97&page=3";
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因", ...list })))
      .rejects.toThrow(`redirect:/admin/billing/platform-referral-payouts?status=vendor_stopped&${query}#referred-vendors`);
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: " ", ...list })))
      .rejects.toThrow(`redirect:/admin/billing/platform-referral-payouts?error=invalid_vendor_stop&${query}#referred-vendors`);
    // A forged value stays an encoded search term; a malformed page is dropped.
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: " ", listQuery: "//evil.test#x&error=y", listPage: "-1" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=invalid_vendor_stop&q=%2F%2Fevil.test%23x%26error%3Dy#referred-vendors");
  });

  it("stops one referred vendor, with the reason, actor and commission count in a platform audit record", async () => {
    await expect(setPlatformReferralVendorStopAction(stopForm({
      vendorId: "vendor-1", mode: "stop", reason: "  推薦人自己的分身帳號  ", stoppedById: "forged-admin", stoppedAt: "2020-01-01",
    }))).rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?status=vendor_stopped#referred-vendors");

    expect(mocks.assertServerActionSecurity).toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    // The vendor must have a platform referral (attribution or commission).
    expect(mocks.vendorFindFirst).toHaveBeenCalledWith({
      where: {
        id: "vendor-1",
        OR: [
          { subscriptions: { some: { platformReferralAttribution: { isNot: null } } } },
          { platformReferralCommissions: { some: {} } },
        ],
      },
      select: { id: true },
    });
    expect(mocks.stopCreate).toHaveBeenCalledWith({
      data: { vendorId: "vendor-1", reason: "推薦人自己的分身帳號", stoppedById: "finance-1", stoppedAt: expect.any(Date), resumedAt: null, resumedById: null },
    });
    expect(mocks.stopCreate.mock.calls[0]?.[0].data.stoppedAt.getFullYear()).not.toBe(2020);
    expect(mocks.auditLogCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        vendorId: null,
        actorId: "finance-1",
        actorLabel: "finance_admin",
        action: "stop_platform_referral_vendor",
        targetType: "PlatformReferralVendorStop",
        targetId: "stop-1",
        before: Prisma.JsonNull,
        after: { ...activeStop, commissionCount: 2 },
      },
    });
  });

  it("stops again a vendor that was resumed, rewriting the row only while it is still resumed", async () => {
    mocks.stopFindUnique.mockResolvedValueOnce({ ...activeStop, resumedAt: new Date("2026-12-23T02:00:00.000Z"), resumedById: "finance-2" });

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "再次停止" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?status=vendor_stopped#referred-vendors");

    expect(mocks.stopUpdateMany).toHaveBeenCalledWith({
      where: { id: "stop-1", vendorId: "vendor-1", resumedAt: { not: null } },
      data: { reason: "再次停止", stoppedById: "finance-1", stoppedAt: expect.any(Date), resumedAt: null, resumedById: null },
    });
    expect(mocks.stopCreate).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "stop_platform_referral_vendor", before: expect.objectContaining({ resumedById: "finance-2" }) }) });
  });

  it("resumes a stopped vendor and records it", async () => {
    mocks.stopFindUnique.mockResolvedValueOnce(activeStop);
    mocks.stopFindUniqueOrThrow.mockResolvedValueOnce({ ...activeStop, resumedAt: new Date(), resumedById: "finance-1" });

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "resume" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?status=vendor_resumed#referred-vendors");

    expect(mocks.stopUpdateMany).toHaveBeenCalledWith({
      where: { id: "stop-1", vendorId: "vendor-1", resumedAt: null },
      data: { resumedAt: expect.any(Date), resumedById: "finance-1" },
    });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "resume_platform_referral_vendor", vendorId: null, targetId: "stop-1", after: expect.objectContaining({ resumedById: "finance-1", commissionCount: 2 }) }),
    });
  });

  it("resumes a stopped vendor that has no attribution or commission left", async () => {
    mocks.stopFindUnique.mockResolvedValueOnce(activeStop);
    mocks.vendorFindFirst.mockResolvedValue(null);

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "resume" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?status=vendor_resumed#referred-vendors");

    expect(mocks.stopUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "stop-1", vendorId: "vendor-1", resumedAt: null } }));
  });

  it("does nothing (no write, no audit) when the vendor is already in the requested state", async () => {
    mocks.stopFindUnique.mockResolvedValueOnce(activeStop);
    // A second stop with a new reason keeps the first reason and says so (review A8 NIT-1).
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "重複送出" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=vendor_already_stopped#referred-vendors");
    mocks.stopFindUnique.mockResolvedValueOnce(null);
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "resume" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=vendor_not_stopped#referred-vendors");

    expect(mocks.stopCreate).not.toHaveBeenCalled();
    expect(mocks.stopUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing reason", { vendorId: "vendor-1", mode: "stop" }],
    ["a blank reason", { vendorId: "vendor-1", mode: "stop", reason: "   " }],
    ["a reason over 500 characters", { vendorId: "vendor-1", mode: "stop", reason: "原".repeat(501) }],
    ["a missing vendor id", { mode: "stop", reason: "原因" }],
    ["an over-long vendor id", { vendorId: "v".repeat(65), mode: "stop", reason: "原因" }],
    ["an unknown mode", { vendorId: "vendor-1", mode: "delete", reason: "原因" }],
  ])("rejects %s before opening a transaction", async (_label, values) => {
    await expect(setPlatformReferralVendorStopAction(stopForm(values as Record<string, string>)))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=invalid_vendor_stop#referred-vendors");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("accepts a reason of exactly 500 characters", async () => {
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原".repeat(500) })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?status=vendor_stopped#referred-vendors");
    expect(mocks.stopCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ reason: "原".repeat(500) }) });
  });

  it.each(["stop", "resume"])("refuses (%s) an unknown vendor or one without a platform referral, writing nothing", async (mode) => {
    mocks.vendorFindFirst.mockResolvedValueOnce(null);

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-unreferred", mode, reason: "原因" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=vendor_not_referred#referred-vendors");

    expect(mocks.stopCreate).not.toHaveBeenCalled();
    expect(mocks.stopUpdateMany).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("reports a conflict when another request changed the stop first", async () => {
    mocks.stopFindUnique.mockResolvedValueOnce(activeStop);
    mocks.stopUpdateMany.mockResolvedValueOnce({ count: 0 });

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "resume" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=vendor_conflict#referred-vendors");
    expect(mocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it.each(["P2002", "P2034"])("maps a %s from a concurrent stop or a serialization failure to a conflict", async (code) => {
    mocks.stopCreate.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code, clientVersion: "test" }));

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因" })))
      .rejects.toThrow("redirect:/admin/billing/platform-referral-payouts?error=vendor_conflict#referred-vendors");
  });

  it("is stopped by the CSRF check before anything else", async () => {
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("csrf_rejected"));

    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因" }))).rejects.toThrow("csrf_rejected");

    expect(mocks.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("requires a recent MFA step-up and stops a non-platform user before any database access", async () => {
    mocks.requireFinanceAdmin.mockResolvedValueOnce({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { mfaVerifiedAt: null } });
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因" })))
      .rejects.toThrow(/^redirect:\/mfa\/verify\?reason=step_up/u);

    // The MFA page returns to the same search and page; the path stays this page's own.
    for (const [listQuery, next] of [
      ["小明 & 店", "/admin/billing/platform-referral-payouts?q=%E5%B0%8F%E6%98%8E+%26+%E5%BA%97&page=3#referred-vendors"],
      ["//evil.test/x", "/admin/billing/platform-referral-payouts?q=%2F%2Fevil.test%2Fx&page=3#referred-vendors"],
    ] as const) {
      mocks.redirect.mockClear();
      mocks.requireFinanceAdmin.mockResolvedValueOnce({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { mfaVerifiedAt: null } });
      await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因", listQuery, listPage: "3" }))).rejects.toThrow("redirect:/mfa/verify");
      const target = new URL(String(mocks.redirect.mock.calls[0]?.[0]), "https://app.test");
      expect(target.origin).toBe("https://app.test");
      expect(target.searchParams.get("next")).toBe(next);
    }

    mocks.requireFinanceAdmin.mockRejectedValueOnce(new Error("redirect:/dashboard"));
    await expect(setPlatformReferralVendorStopAction(stopForm({ vendorId: "vendor-1", mode: "stop", reason: "原因" }))).rejects.toThrow("redirect:/dashboard");

    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
