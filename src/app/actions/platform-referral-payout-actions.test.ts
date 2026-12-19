import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  payoutFindUnique: vi.fn(),
  payoutUpdateMany: vi.fn(),
  payoutFindUniqueAfter: vi.fn(),
  auditLogCreate: vi.fn(),
  voidPlatformReferralPayout: vi.fn(),
  syncPlatformReferralPayoutsForMonth: vi.fn(),
  createPlatformReferralPayoutBatch: vi.fn(),
  transaction: vi.fn(),
  redirect: vi.fn(),
  codeFindFirst: vi.fn(),
  codeUpdateMany: vi.fn(),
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
  };
});
vi.mock("@/lib/db", () => ({ getDb: () => ({ $transaction: mocks.transaction }) }));

import { recordPlatformReferralPayoutOutcomeAction, setPlatformReferralCodeActiveAction } from "./platform-referral-payout-actions";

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
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    platformReferralPayout: {
      findUnique: mocks.payoutFindUnique,
      updateMany: mocks.payoutUpdateMany,
    },
    auditLog: { create: mocks.auditLogCreate },
    platformReferralCode: { findFirst: mocks.codeFindFirst, updateMany: mocks.codeUpdateMany },
  }));
  mocks.codeFindFirst.mockResolvedValue({ id: "code-1", code: "k7p3mx9qrt", ownerUserId: "user-referrer", isActive: true });
  mocks.codeUpdateMany.mockResolvedValue({ count: 1 });
  mocks.redirect.mockImplementation((path: string) => { throw new Error(`redirect:${path}`); });
});

describe("recordPlatformReferralPayoutOutcomeAction", () => {
  it("records paid only for a batched payout and requires a human reference", async () => {
    mocks.payoutFindUnique
      .mockResolvedValueOnce(payout)
      .mockResolvedValueOnce({ ...payout, status: "paid" });

    await expect(recordPlatformReferralPayoutOutcomeAction(formData("paid", "manual-platform-ref-2026-07"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts",
    );
    expect(mocks.payoutUpdateMany).toHaveBeenCalledWith({
      where: { id: payout.id, status: "batched", finalAmountCents: 500 },
      data: expect.objectContaining({ status: "paid", outcomeReference: "manual-platform-ref-2026-07" }),
    });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "mark_platform_referral_payout_paid", vendorId: null }) });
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
    const { createPlatformReferralPayoutBatchAction } = await import("./platform-referral-payout-actions");
    await expect(createPlatformReferralPayoutBatchAction(batchFormData())).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts",
    );
    expect(mocks.syncPlatformReferralPayoutsForMonth).toHaveBeenCalledWith(expect.anything(), { monthKey: "2026-07" });
    expect(mocks.createPlatformReferralPayoutBatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      monthKey: "2026-07",
      batchNumber: "PRP-202607-001",
    }));
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "create_platform_referral_payout_batch" }) });
  });

  it("rejects an invalid batch month before opening a transaction", async () => {
    const { createPlatformReferralPayoutBatchAction } = await import("./platform-referral-payout-actions");
    await expect(createPlatformReferralPayoutBatchAction(batchFormData("2026-13"))).rejects.toThrow(
      "redirect:/admin/billing/platform-referral-payouts?error=invalid_batch",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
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
