import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const testRuntime = vi.hoisted(() => {
  const tx = {
    affiliateCommission: {
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
  };
  const db = {
    affiliateCommission: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  return {
    tx,
    db,
    member: { id: "finance-admin-1", role: "finance_admin" },
    commission: {
      id: "commission-1",
      vendorId: "vendor-1",
      affiliateId: "affiliate-1" as string | null,
      monthKey: "2026-11",
      status: "pending",
      commissionAmountCents: 500,
    },
    updatedCommission: {
      id: "commission-1",
      vendorId: "vendor-1",
      affiliateId: "affiliate-1",
      status: "void",
      commissionAmountCents: 500,
    },
    assertServerActionSecurity: vi.fn(),
    requireFinanceAdmin: vi.fn(),
    commissionLedgerPayableState: vi.fn(),
    appendCommissionLedgerEntry: vi.fn(),
    reconcileAffiliatePendingPayout: vi.fn(),
    closeAffiliatePayoutWithNothingPayable: vi.fn(),
    assertAffiliateCommissionTransition: vi.fn(),
    writeAuditLogInTransaction: vi.fn(),
    revalidatePath: vi.fn(),
    redirect: vi.fn((path: string): never => {
      throw new Error(`redirect:${path}`);
    }),
  };
});

vi.mock("next/cache", () => ({ revalidatePath: testRuntime.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: testRuntime.redirect }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: testRuntime.requireFinanceAdmin }));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: (value: unknown) => value,
  writeAuditLogInTransaction: testRuntime.writeAuditLogInTransaction,
}));
vi.mock("@/lib/affiliate-commission-accounting", () => ({
  appendCommissionLedgerEntry: testRuntime.appendCommissionLedgerEntry,
  commissionLedgerPayableState: testRuntime.commissionLedgerPayableState,
}));
vi.mock("@/lib/affiliate-payout-accounting", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/affiliate-payout-accounting")>()),
  reconcileAffiliatePendingPayout: testRuntime.reconcileAffiliatePendingPayout,
  closeAffiliatePayoutWithNothingPayable: testRuntime.closeAffiliatePayoutWithNothingPayable,
}));
vi.mock("@/lib/affiliate-commission", () => ({
  assertAffiliateCommissionTransition: testRuntime.assertAffiliateCommissionTransition,
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: testRuntime.assertServerActionSecurity }));
vi.mock("@/lib/db", () => ({ getDb: () => testRuntime.db }));

import { voidAffiliateCommissionAction } from "@/app/actions/affiliate-actions";

function formData({ id = "commission-1", reason = "  duplicate payout  " } = {}) {
  const value = new FormData();
  value.set("id", id);
  value.set("reason", reason);
  return value;
}

function payable(balanceCents: number, hasOpenDispute = false) {
  return { balanceCents, hasOpenDispute, heldCents: hasOpenDispute ? balanceCents : 0, payableCents: hasOpenDispute ? 0 : balanceCents };
}

beforeEach(() => {
  vi.clearAllMocks();
  testRuntime.commission.status = "pending";
  testRuntime.commission.affiliateId = "affiliate-1";
  testRuntime.reconcileAffiliatePendingPayout.mockResolvedValue(undefined);
  testRuntime.db.affiliateCommission.findUnique.mockResolvedValue(testRuntime.commission);
  testRuntime.requireFinanceAdmin.mockResolvedValue({ member: testRuntime.member, user: { id: "finance-admin", mfaFactor: { id: "factor-finance-admin" } }, session: { get mfaVerifiedAt() { return new Date(); } } });
  testRuntime.commissionLedgerPayableState.mockResolvedValue(payable(500));
  testRuntime.appendCommissionLedgerEntry.mockResolvedValue({ id: "ledger-reversal-1" });
  testRuntime.tx.affiliateCommission.updateMany.mockResolvedValue({ count: 1 });
  testRuntime.tx.affiliateCommission.findUniqueOrThrow.mockResolvedValue(testRuntime.updatedCommission);
  testRuntime.db.$transaction.mockImplementation(
    async (callback: (tx: typeof testRuntime.tx) => Promise<unknown>) => callback(testRuntime.tx),
  );
});

describe("voidAffiliateCommissionAction", () => {
  it("appends one immutable reversal before voiding a non-paid commission", async () => {
    // A20-10 (M1): the dashboard is told which commission was voided.
    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      new Error("redirect:/admin/billing/dashboard?result=voided&commission=commission-1"),
    );

    expect(testRuntime.assertServerActionSecurity).toHaveBeenCalledWith(expect.any(FormData));
    expect(testRuntime.commissionLedgerPayableState).toHaveBeenCalledWith(testRuntime.tx, "vendor-1", "commission-1");
    expect(testRuntime.appendCommissionLedgerEntry).toHaveBeenCalledWith(testRuntime.tx, expect.objectContaining({
      vendorId: "vendor-1",
      affiliateCommissionId: "commission-1",
      entryType: "reversal",
      providerName: "admin",
      eventIdentity: "admin:void:commission-1",
      amountCents: -500,
    }));
    expect(testRuntime.tx.affiliateCommission.updateMany).toHaveBeenCalledWith({
      where: { id: "commission-1", vendorId: "vendor-1", status: "pending" },
      data: { status: "void", settledAt: expect.any(Date) },
    });
    // A pending commission is not part of any merchant payout yet, but it may
    // be what kept a payout of 0 open: checked once it is void.
    expect(testRuntime.reconcileAffiliatePendingPayout).not.toHaveBeenCalled();
    expect(testRuntime.closeAffiliatePayoutWithNothingPayable).toHaveBeenCalledExactlyOnceWith(testRuntime.tx, { vendorId: "vendor-1", affiliateId: "affiliate-1", monthKey: "2026-11" });
    expect(testRuntime.closeAffiliatePayoutWithNothingPayable.mock.invocationCallOrder[0]).toBeGreaterThan(testRuntime.tx.affiliateCommission.updateMany.mock.invocationCallOrder[0]!);
    expect(testRuntime.writeAuditLogInTransaction).toHaveBeenCalledWith(testRuntime.tx, expect.objectContaining({
      actorId: "finance-admin-1",
      action: "void_affiliate_commission",
      targetId: "commission-1",
      after: { commission: testRuntime.updatedCommission, reason: "duplicate payout", reversedAmountCents: 500 },
    }));
    expect(testRuntime.revalidatePath).toHaveBeenCalledWith("/admin/billing/dashboard");
    expect(testRuntime.revalidatePath).toHaveBeenCalledWith("/affiliates/commissions");
  });

  it("writes nothing for a paid commission with zero ledger balance, and says it was already reversed (A20-07)", async () => {
    testRuntime.commission.status = "paid";
    testRuntime.commissionLedgerPayableState.mockResolvedValue(payable(0));

    await expect(voidAffiliateCommissionAction(formData({ reason: "paid correction" }))).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=already_reversed",
    );

    expect(testRuntime.assertAffiliateCommissionTransition).not.toHaveBeenCalled();
    expect(testRuntime.appendCommissionLedgerEntry).not.toHaveBeenCalled();
    expect(testRuntime.tx.affiliateCommission.updateMany).not.toHaveBeenCalled();
    // The paid payout is history; it is never recalculated.
    expect(testRuntime.reconcileAffiliatePendingPayout).not.toHaveBeenCalled();
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("reverses and audits a paid commission that still has a balance, without rewriting it or its payout", async () => {
    testRuntime.commission.status = "paid";
    testRuntime.tx.affiliateCommission.findUniqueOrThrow.mockResolvedValue({ ...testRuntime.commission, status: "paid" });

    await expect(voidAffiliateCommissionAction(formData({ reason: "paid correction" }))).rejects.toThrow(new Error("redirect:/admin/billing/dashboard?result=reversed&commission=commission-1"));

    expect(testRuntime.assertAffiliateCommissionTransition).not.toHaveBeenCalled();
    expect(testRuntime.appendCommissionLedgerEntry).toHaveBeenCalledExactlyOnceWith(testRuntime.tx, expect.objectContaining({ entryType: "reversal", amountCents: -500 }));
    expect(testRuntime.tx.affiliateCommission.updateMany).not.toHaveBeenCalled();
    expect(testRuntime.reconcileAffiliatePendingPayout).not.toHaveBeenCalled();
    expect(testRuntime.writeAuditLogInTransaction).toHaveBeenCalledExactlyOnceWith(testRuntime.tx, expect.objectContaining({
      after: { commission: { ...testRuntime.commission, status: "paid" }, reason: "paid correction", reversedAmountCents: 500 },
    }));
  });

  describe("from the commission list (A20-07)", () => {
    const listUrl = "/admin/billing/affiliate-commissions";
    const search = "q=%E6%98%9F%E5%85%89+%26&by=affiliate&month=2026-11&status=pending&page=3";
    function listForm(overrides: Record<string, string> = {}) {
      const value = formData();
      const fields = { origin: "affiliate-commissions", listQuery: "星光 &", listBy: "affiliate", listMonth: "2026-11", listStatus: "pending", listPage: "3", ...overrides };
      for (const [key, field] of Object.entries(fields)) value.set(key, field);
      return value;
    }

    it.each([["pending", "voided"], ["locked", "voided"], ["paid", "reversed"]])("returns a %s commission to the same search and page with result=%s", async (status, result) => {
      testRuntime.commission.status = status;
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?result=${result}&commission=commission-1&${search}`));
      expect(testRuntime.revalidatePath).toHaveBeenCalledWith(listUrl);
    });

    it.each(["pending", "locked"])("does not claim a reversal entry for a %s commission with nothing to take back", async (status) => {
      testRuntime.commission.status = status;
      testRuntime.commissionLedgerPayableState.mockResolvedValue(payable(0));
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?result=voided_without_entry&commission=commission-1&${search}`));
      expect(testRuntime.appendCommissionLedgerEntry).not.toHaveBeenCalled();
      expect(testRuntime.writeAuditLogInTransaction).toHaveBeenCalledExactlyOnceWith(testRuntime.tx, expect.objectContaining({ after: expect.objectContaining({ reversedAmountCents: 0 }) }));
    });

    it("returns every refusal to the same search and page", async () => {
      testRuntime.commissionLedgerPayableState.mockResolvedValueOnce(payable(500, true));
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?error=dispute_open&${search}`));
      testRuntime.tx.affiliateCommission.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?error=conflict&${search}`));
      testRuntime.db.affiliateCommission.findUnique.mockResolvedValueOnce(null);
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?error=commission&${search}`));
      testRuntime.commission.status = "paid";
      testRuntime.commissionLedgerPayableState.mockResolvedValueOnce(payable(0));
      await expect(voidAffiliateCommissionAction(listForm())).rejects.toThrow(new Error(`redirect:${listUrl}?error=already_reversed&${search}`));
    });

    it("comes back to the same search and page after a stale MFA is verified again, before reading anything", async () => {
      testRuntime.requireFinanceAdmin.mockResolvedValue({ member: testRuntime.member, user: { id: "finance-admin", mfaFactor: { id: "factor" } }, session: { mfaVerifiedAt: new Date(0) } });
      const redirected = await voidAffiliateCommissionAction(listForm()).then(() => "", (error: Error) => error.message.slice("redirect:".length));
      const url = new URL(redirected, "https://app.invalid");
      expect(url.pathname).toBe("/mfa/verify");
      expect(url.searchParams.get("next")).toBe(`${listUrl}?${search}`);
      expect(testRuntime.db.affiliateCommission.findUnique).not.toHaveBeenCalled();
    });

    it("never redirects to a path from the form", async () => {
      await expect(voidAffiliateCommissionAction(listForm({ origin: "https://attacker.example" }))).rejects.toThrow(new Error("redirect:/admin/billing/dashboard?result=voided&commission=commission-1"));
      await expect(voidAffiliateCommissionAction(listForm({ listQuery: "//attacker.example", listBy: "x", listMonth: "2026-13", listStatus: "x", listPage: "-1" })))
        .rejects.toThrow(new Error(`redirect:${listUrl}?result=voided&commission=commission-1&q=%2F%2Fattacker.example`));
    });
  });

  it("recalculates the same affiliate-month pending payout in the void transaction for a locked commission", async () => {
    testRuntime.commission.status = "locked";

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );

    expect(testRuntime.tx.affiliateCommission.updateMany).toHaveBeenCalledWith({
      where: { id: "commission-1", vendorId: "vendor-1", status: "locked" },
      data: { status: "void", settledAt: expect.any(Date) },
    });
    // Identity comes from the server record, never the form.
    expect(testRuntime.reconcileAffiliatePendingPayout).toHaveBeenCalledTimes(1);
    expect(testRuntime.reconcileAffiliatePendingPayout).toHaveBeenCalledWith(testRuntime.tx, {
      vendorId: "vendor-1",
      affiliateId: "affiliate-1",
      monthKey: "2026-11",
    });
    // After the reversal (balance 0) and before the commission row write, so
    // the payout row is locked first like the merchant payout outcome does.
    const reconcileOrder = testRuntime.reconcileAffiliatePendingPayout.mock.invocationCallOrder[0]!;
    expect(testRuntime.appendCommissionLedgerEntry.mock.invocationCallOrder[0]).toBeLessThan(reconcileOrder);
    expect(testRuntime.tx.affiliateCommission.updateMany.mock.invocationCallOrder[0]).toBeGreaterThan(reconcileOrder);
    expect(testRuntime.db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(testRuntime.writeAuditLogInTransaction).toHaveBeenCalledWith(testRuntime.tx, expect.objectContaining({ action: "void_affiliate_commission" }));
  });

  it("does not reconcile a payout for a locked commission without an affiliate", async () => {
    testRuntime.commission.status = "locked";
    testRuntime.commission.affiliateId = null;

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard",
    );
    expect(testRuntime.reconcileAffiliatePendingPayout).not.toHaveBeenCalled();
  });

  it.each(["pending", "locked", "paid"])("refuses a %s commission with an open chargeback dispute without writing anything", async (status) => {
    testRuntime.commission.status = status;
    testRuntime.commissionLedgerPayableState.mockResolvedValue(payable(500, true));

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=dispute_open",
    );
    // Checked inside the Serializable void transaction, before any write.
    expect(testRuntime.commissionLedgerPayableState).toHaveBeenCalledWith(testRuntime.tx, "vendor-1", "commission-1");
    expect(testRuntime.db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(testRuntime.appendCommissionLedgerEntry).not.toHaveBeenCalled();
    expect(testRuntime.reconcileAffiliatePendingPayout).not.toHaveBeenCalled();
    expect(testRuntime.tx.affiliateCommission.updateMany).not.toHaveBeenCalled();
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("redirects to conflict without an audit row when the status changed concurrently", async () => {
    testRuntime.commission.status = "locked";
    testRuntime.tx.affiliateCommission.updateMany.mockResolvedValue({ count: 0 });

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=conflict",
    );
    // The recompute ran inside the transaction that the failed claim rolls back.
    expect(testRuntime.reconcileAffiliatePendingPayout).toHaveBeenCalledTimes(1);
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("fails the whole void when the audit row cannot be written in the transaction (A19-03)", async () => {
    testRuntime.writeAuditLogInTransaction.mockRejectedValueOnce(new Error("synthetic audit failure"));
    let transactionFailed = false;
    testRuntime.db.$transaction.mockImplementationOnce(async (callback: (tx: typeof testRuntime.tx) => Promise<unknown>) => {
      try {
        return await callback(testRuntime.tx);
      } catch (error) {
        transactionFailed = true;
        throw error;
      }
    });

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow("synthetic audit failure");
    // Rejected inside the callback, so the database rolls the void back.
    expect(transactionFailed).toBe(true);
    expect(testRuntime.revalidatePath).not.toHaveBeenCalled();
  });

  it("redirects to conflict on a serializable write conflict and rethrows other failures", async () => {
    testRuntime.commission.status = "locked";
    testRuntime.db.$transaction.mockRejectedValueOnce(Object.assign(new Error("serialization failure"), { code: "P2034" }));

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=conflict",
    );
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();

    testRuntime.db.$transaction.mockRejectedValueOnce(new Prisma.PrismaClientUnknownRequestError("deadlock detected", { clientVersion: "test" }));
    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=conflict",
    );
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();

    testRuntime.reconcileAffiliatePendingPayout.mockRejectedValueOnce(new Error("聯盟出款需先修正不合法的調整金額。"));
    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow("聯盟出款需先修正不合法的調整金額。");
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["already void", { ...testRuntime.commission, status: "void" }],
  ])("redirects without a transaction for %s commission", async (_label, commission) => {
    testRuntime.db.affiliateCommission.findUnique.mockResolvedValue(commission);

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow(
      "redirect:/admin/billing/dashboard?error=commission",
    );
    expect(testRuntime.db.$transaction).not.toHaveBeenCalled();
    expect(testRuntime.writeAuditLogInTransaction).not.toHaveBeenCalled();
  });

  it.each([["empty", ""], ["blank", " \u3000\n "], ["one character", " 錯 "], ["one emoji", "\u{1f600}"], ["too long", "字".repeat(501)]])("refuses a reason that is %s before reading the commission", async (_label, reason) => {
    await expect(voidAffiliateCommissionAction(formData({ reason }))).rejects.toThrow(new Error("redirect:/admin/billing/dashboard?error=void_reason"));
    expect(testRuntime.requireFinanceAdmin).toHaveBeenCalledOnce();
    expect(testRuntime.db.affiliateCommission.findUnique).not.toHaveBeenCalled();
    expect(testRuntime.db.$transaction).not.toHaveBeenCalled();
  });

  it.each([["錯帳"], ["字".repeat(500)]])("accepts a reason at either limit", async (reason) => {
    await expect(voidAffiliateCommissionAction(formData({ reason: ` ${reason} ` }))).rejects.toThrow(new Error("redirect:/admin/billing/dashboard?result=voided&commission=commission-1"));
    expect(testRuntime.writeAuditLogInTransaction).toHaveBeenCalledExactlyOnceWith(testRuntime.tx, expect.objectContaining({ after: expect.objectContaining({ reason }) }));
  });

  it("checks server action security before reading finance data", async () => {
    testRuntime.assertServerActionSecurity.mockRejectedValueOnce(new Error("csrf rejected"));

    await expect(voidAffiliateCommissionAction(formData())).rejects.toThrow("csrf rejected");
    expect(testRuntime.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(testRuntime.db.affiliateCommission.findUnique).not.toHaveBeenCalled();
  });
});
