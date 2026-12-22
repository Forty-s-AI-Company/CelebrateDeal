import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appendCommissionLedgerEntry, appendDisputeLedgerEntry, commissionLedgerBalance } from "@/lib/affiliate-commission-accounting";
import { approveAffiliatePayeeProfile, submitAffiliatePayeeProfile } from "@/lib/affiliate-payee-profile";
import { createAffiliateRemunerationQuote, exportAffiliateRemunerationQuote, signAffiliateRemunerationQuote } from "@/lib/affiliate-remuneration-quotes";
import { createBankAccountKeyring } from "@/lib/bank-account";
import { getDb } from "@/lib/db";
import { setMerchantAffiliatePayoutPolicy } from "@/lib/merchant-affiliate-payout-policy";

// A7 / PAY-07 on real PostgreSQL: a platform finance void of a locked merchant
// affiliate commission must recompute that affiliate-month's pending payout in
// the same transaction, so the merchant can still record the payout outcome.
// Only the session, step-up, CSRF, navigation and cache boundaries are
// synthetic; every row below is synthetic test data.
const runtime = vi.hoisted(() => ({
  merchant: null as unknown,
  admin: { member: { id: "a7-void-finance-admin", role: "finance_admin" }, user: { id: "a7-void-finance-admin" }, session: {} },
}));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
  notFound: (): never => {
    throw new Error("not_found");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => runtime.admin) }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireVendorFinance: vi.fn(async () => runtime.merchant),
}));

import { recordAffiliatePayoutOutcomeAction } from "@/app/actions";
import { voidAffiliateCommissionAction } from "./affiliate-actions";

const db = getDb();
const vendorIds: string[] = [];
const monthKey = "2099-07";
// Synthetic payee-data keyring for the withholding flow; never a deployed key.
const payeeKeyring = createBankAccountKeyring({ activeKeyId: "synthetic", keys: { synthetic: Buffer.alloc(32, 7).toString("base64url") } });

afterEach(async () => {
  runtime.merchant = null;
  const ids = vendorIds.splice(0);
  // The append-only commission ledger blocks vendor deletion; the disposable
  // database keeps those synthetic fixtures (same as settlement-affiliate-commission.db.test.ts).
  try {
    await db.vendor.deleteMany({ where: { id: { in: ids } } });
  } catch (error) {
    if (!(error instanceof Error) || !/append-only|foreign key constraint|RESTRICT setting/i.test(error.message)) throw error;
  }
});

async function outcome(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}

function voidCommissionForm(id: string) {
  const form = new FormData();
  form.set("id", id);
  form.set("reason", "synthetic duplicate attribution");
  return form;
}

function payoutOutcomeForm(id: string, status: "paid" | "void") {
  const form = new FormData();
  form.set("id", id);
  form.set("status", status);
  form.set("reason", "synthetic merchant outcome");
  if (status === "paid") form.set("outcomeReference", "a7-void-transfer-ref");
  return form;
}

/** One merchant, one affiliate, three locked commissions and the pending
 * payout settlement lock would have derived from them (1,000 + 2,000 + 3,000). */
async function tenant(label: string) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `A7 void ${label}`, slug: `a7-void-${label}-${suffix}`, email: `a7-void-${label}-${suffix}@example.test` },
  });
  vendorIds.push(vendor.id);
  const affiliate = await db.affiliate.create({
    data: { vendorId: vendor.id, name: `A7 void affiliate ${label}`, code: `A7V-${suffix}`.toUpperCase(), commissionRateBps: 1000 },
  });
  const commissions = [];
  for (const amountCents of [1_000, 2_000, 3_000]) {
    const key = randomUUID();
    const commission = await db.affiliateCommission.create({
      data: {
        vendorId: vendor.id, affiliateId: affiliate.id, monthKey, sourceType: "product",
        deduplicationKey: `a7-void-commission-${key}`, referralCode: affiliate.code, orderNumber: `A7V-${key}`,
        orderAmountCents: amountCents * 10, commissionBaseAmountCents: amountCents * 10, netReferenceAmountCents: amountCents * 10,
        commissionRateBps: 1000, commissionAmountCents: amountCents, status: "locked", settledAt: new Date("2099-08-01T00:00:00.000Z"),
      },
    });
    await appendCommissionLedgerEntry(db, {
      vendorId: vendor.id, affiliateCommissionId: commission.id, entryType: "accrual", providerName: "synthetic",
      eventIdentity: `paid-${key}`, amountCents, occurredAt: new Date("2099-07-15T00:00:00.000Z"),
    });
    commissions.push(commission);
  }
  const payout = await db.affiliatePayout.create({
    data: { vendorId: vendor.id, affiliateId: affiliate.id, monthKey, commissionAmountCents: 6_000, finalAmountCents: 6_000, status: "pending" },
  });
  const owner = await db.user.create({
    data: {
      email: `a7-void-owner-${suffix}@example.test`, name: "Synthetic owner", passwordHash: "synthetic-password-hash",
      memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } },
    },
    include: { memberships: true },
  });
  const merchant = {
    vendor,
    member: owner.memberships[0]!,
    user: { ...owner, mfaFactor: { secretEncrypted: "synthetic-not-decrypted" } },
    session: { mfaVerifiedAt: new Date() },
  };
  return { vendor, affiliate, commissions, payout, owner, merchant };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function tenantSnapshot(vendorId: string) {
  const byVendor = { where: { vendorId }, orderBy: { id: "asc" as const } };
  return JSON.stringify([
    await db.affiliatePayout.findMany(byVendor),
    await db.affiliateCommission.findMany(byVendor),
    await db.affiliateCommissionLedgerEntry.findMany(byVendor),
  ]);
}

/** The real F-052 withholding enrolment: policy, partner portal access and an approved payee. */
async function enrolWithholding(t: Tenant) {
  const scope = { vendorId: t.vendor.id, affiliateId: t.affiliate.id };
  const manager = { userId: t.owner.id };
  const partner = await db.user.create({
    data: {
      email: `a7-void-partner-${randomUUID()}@example.test`, name: "Synthetic partner", passwordHash: "synthetic-password-hash",
      memberships: { create: { vendorId: t.vendor.id, role: "partner", status: "active" } },
    },
    include: { memberships: true },
  });
  await db.affiliatePortalAccess.create({ data: { ...scope, vendorMemberId: partner.memberships[0]!.id } });
  await setMerchantAffiliatePayoutPolicy(db, manager, t.vendor.id, { expectedRevision: 0, bankFeeCents: 0, enabled: true });
  await submitAffiliatePayeeProfile(db, { userId: partner.id }, scope, { expectedRevision: 0, bank: { accountName: "Synthetic", bankCode: "999", accountNumber: "123456789" }, taxIdentity: "SYNTHETIC123", recipientType: "resident_individual", nhiTreatment: "subject_execution_business" }, payeeKeyring);
  await approveAffiliatePayeeProfile(db, manager, scope, 1);
  return { scope, manager, partner };
}

/** A partner-signed, manager-exported quote for the payout as it stands now. */
async function exportQuote(t: Tenant, enrolment: Awaited<ReturnType<typeof enrolWithholding>>) {
  const { scope, manager, partner } = enrolment;
  const quote = await createAffiliateRemunerationQuote(db, { userId: partner.id }, scope, t.payout.id, { bankFeeCents: 0 });
  expect(quote).not.toBeNull();
  await signAffiliateRemunerationQuote(db, { userId: partner.id }, scope, quote!.id, quote!.revision);
  expect(await exportAffiliateRemunerationQuote(db, manager, scope, quote!.id, { bankFeeCents: 0 }, payeeKeyring)).not.toBeNull();
  return quote!;
}

async function exportedQuote(t: Tenant) {
  return exportQuote(t, await enrolWithholding(t));
}

function paidOutcomeForm(payoutId: string, quote: { id: string; netPayoutAmountCents: number }) {
  const form = payoutOutcomeForm(payoutId, "paid");
  form.set("remunerationSnapshotId", quote.id);
  form.set("paidNetAmountCents", String(quote.netPayoutAmountCents));
  form.set("paidNetConfirmed", "on");
  return form;
}

describe("voidAffiliateCommissionAction recomputes the merchant's pending affiliate payout (A7 PAY-07)", () => {
  it("removes a voided locked commission from the pending payout, then the payout is paid at the remaining amount", async () => {
    const a = await tenant("a");
    const b = await tenant("b");
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    const [first, voided, third] = a.commissions;

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe("/admin/billing/dashboard");

    // Same transaction: the payout equals the remaining locked commissions.
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "pending", payoutItemId: null, commissionAmountCents: 4_000, heldAmountCents: 0, adjustmentAmountCents: 0, finalAmountCents: 4_000,
    });
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: voided!.id } })).resolves.toMatchObject({ status: "void", commissionAmountCents: 2_000 });
    expect(await commissionLedgerBalance(db, a.vendor.id, voided!.id)).toBe(0);
    await expect(db.affiliateCommissionLedgerEntry.findMany({ where: { vendorId: a.vendor.id, affiliateCommissionId: voided!.id, entryType: "reversal" } }))
      .resolves.toEqual([expect.objectContaining({ providerName: "admin", eventIdentity: `admin:void:${voided!.id}`, amountCents: -2_000 })]);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission", targetId: voided!.id } })).resolves.toBe(1);

    // Repeating the same void request changes nothing.
    const afterFirstVoid = await tenantSnapshot(a.vendor.id);
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe("/admin/billing/dashboard?error=commission");
    expect(await tenantSnapshot(a.vendor.id)).toBe(afterFirstVoid);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission" } })).resolves.toBe(1);

    // The merchant pays the reconciled amount against a current exported quote.
    const quote = await exportedQuote(a);
    expect(quote.grossAmountCents).toBe(4_000);
    runtime.merchant = a.merchant;
    const paid = payoutOutcomeForm(a.payout.id, "paid");
    paid.set("remunerationSnapshotId", quote.id);
    paid.set("paidNetAmountCents", String(quote.netPayoutAmountCents));
    paid.set("paidNetConfirmed", "on");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paid))).resolves.toBe("/affiliates/commissions");

    const paidPayout = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    expect(paidPayout).toMatchObject({
      status: "paid", commissionAmountCents: 4_000, finalAmountCents: 4_000, remunerationSnapshotId: quote.id, paidNetAmountCents: quote.netPayoutAmountCents,
    });
    const statuses = await db.affiliateCommission.findMany({ where: { vendorId: a.vendor.id }, select: { id: true, status: true } });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({ [first!.id]: "paid", [voided!.id]: "void", [third!.id]: "paid" });

    // Voiding an already-paid commission appends the reversal only; the paid
    // payout history is never rewritten.
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(first!.id)))).resolves.toBe("/admin/billing/dashboard");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toEqual(paidPayout);
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: first!.id } })).resolves.toMatchObject({ status: "paid" });
    expect(await commissionLedgerBalance(db, a.vendor.id, first!.id)).toBe(0);

    // The other merchant's commissions, ledger and payout are untouched.
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it("lets the merchant void the reconciled payout right after a commission void", async () => {
    const a = await tenant("void-outcome");
    const [first, voided, third] = a.commissions;

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe("/admin/billing/dashboard");
    runtime.merchant = a.merchant;
    // Before PAY-07 this conflicted: the payout still counted the voided 2,000.
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions");

    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "void", finalAmountCents: 4_000, paidAt: null });
    for (const commission of [first!, voided!, third!]) {
      await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: commission.id } })).resolves.toMatchObject({ status: "void" });
      expect(await commissionLedgerBalance(db, a.vendor.id, commission.id)).toBe(0);
    }
    // The admin-voided commission is reversed exactly once.
    await expect(db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id, affiliateCommissionId: voided!.id, entryType: "reversal" } })).resolves.toBe(1);
  });

  it("does not touch the payout when a pending commission is voided", async () => {
    const a = await tenant("pending");
    const key = randomUUID();
    const pending = await db.affiliateCommission.create({
      data: {
        vendorId: a.vendor.id, affiliateId: a.affiliate.id, monthKey, sourceType: "product",
        deduplicationKey: `a7-void-pending-${key}`, referralCode: a.affiliate.code, orderNumber: `A7V-P-${key}`,
        orderAmountCents: 5_000, commissionBaseAmountCents: 5_000, netReferenceAmountCents: 5_000,
        commissionRateBps: 1000, commissionAmountCents: 500, status: "pending",
      },
    });
    await appendCommissionLedgerEntry(db, {
      vendorId: a.vendor.id, affiliateCommissionId: pending.id, entryType: "accrual", providerName: "synthetic",
      eventIdentity: `paid-${key}`, amountCents: 500, occurredAt: new Date("2099-07-20T00:00:00.000Z"),
    });
    const before = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(pending.id)))).resolves.toBe("/admin/billing/dashboard");

    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toEqual(before);
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: pending.id } })).resolves.toMatchObject({ status: "void" });
  });

  it("keeps the ledger and payout consistent when a commission void races the merchant's payout void", async () => {
    const a = await tenant("race");
    const voided = a.commissions[1]!;
    runtime.merchant = a.merchant;

    const results = await Promise.allSettled([
      outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided.id))),
      outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void"))),
    ]);
    // Both sides fail closed with a conflict redirect, never an unhandled error.
    for (const result of results) expect(result.status).toBe("fulfilled");
    const [adminOutcome, merchantOutcome] = results.map((result) => (result as PromiseFulfilledResult<string>).value);
    // `commission`: the merchant's payout void committed before the admin
    // action's pre-read, which then sees the commission already void.
    expect(["/admin/billing/dashboard", "/admin/billing/dashboard?error=conflict", "/admin/billing/dashboard?error=commission"]).toContain(adminOutcome);
    expect(["/affiliates/commissions", "/affiliates/commissions?error=conflict"]).toContain(merchantOutcome);
    expect(merchantOutcome === "/affiliates/commissions" || adminOutcome === "/admin/billing/dashboard").toBe(true);

    const payout = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    const commissions = await db.affiliateCommission.findMany({ where: { vendorId: a.vendor.id } });
    let lockedTotal = 0;
    for (const commission of commissions) {
      const balance = await commissionLedgerBalance(db, a.vendor.id, commission.id);
      expect(balance).toBeGreaterThanOrEqual(0);
      if (commission.status === "void") expect(balance).toBe(0);
      if (commission.status === "locked") lockedTotal += balance;
      // No commission is ever reversed twice by the two paths.
      const reversals = await db.affiliateCommissionLedgerEntry.aggregate({ where: { vendorId: a.vendor.id, affiliateCommissionId: commission.id, entryType: "reversal" }, _sum: { amountCents: true } });
      expect(reversals._sum.amountCents ?? 0).toBeGreaterThanOrEqual(-commission.commissionAmountCents);
    }
    if (payout.status === "void") {
      expect(commissions.every((commission) => commission.status === "void")).toBe(true);
    } else {
      expect(payout.status).toBe("pending");
      expect(payout.commissionAmountCents).toBe(lockedTotal);
      expect(payout.finalAmountCents).toBe(lockedTotal);
    }
  });

  it("refuses to void a commission with an open chargeback dispute, then voids it once the dispute is released", async () => {
    const a = await tenant("dispute");
    const disputed = a.commissions[1]!;
    const dispute = { vendorId: a.vendor.id, affiliateCommissionId: disputed.id, providerName: "synthetic", disputeCaseId: `case-${randomUUID()}`, occurredAt: new Date("2099-07-25T00:00:00.000Z") };
    await appendDisputeLedgerEntry(db, { ...dispute, entryType: "dispute_opened", eventIdentity: `dispute-opened-${disputed.id}` });
    const before = await tenantSnapshot(a.vendor.id);

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(disputed.id)))).resolves.toBe("/admin/billing/dashboard?error=dispute_open");

    // Nothing written: no reversal, no status change, no payout recompute, no audit.
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission" } })).resolves.toBe(0);

    await appendDisputeLedgerEntry(db, { ...dispute, entryType: "dispute_released", eventIdentity: `dispute-released-${disputed.id}` });
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(disputed.id)))).resolves.toBe("/admin/billing/dashboard");
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: disputed.id } })).resolves.toMatchObject({ status: "void" });
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "pending", commissionAmountCents: 4_000, heldAmountCents: 0, finalAmountCents: 4_000,
    });
  });

  it("invalidates a quote exported before the void: paying with it is refused, a fresh quote pays the new amount", async () => {
    const a = await tenant("stale-quote");
    const voided = a.commissions[1]!;
    const enrolment = await enrolWithholding(a);
    const staleQuote = await exportQuote(a, enrolment);
    expect(staleQuote.grossAmountCents).toBe(6_000);

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided.id)))).resolves.toBe("/admin/billing/dashboard");

    runtime.merchant = a.merchant;
    const beforeStalePayment = await tenantSnapshot(a.vendor.id);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paidOutcomeForm(a.payout.id, staleQuote)))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(beforeStalePayment);
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: 4_000, paidAt: null });

    const freshQuote = await exportQuote(a, enrolment);
    expect(freshQuote.id).not.toBe(staleQuote.id);
    expect(freshQuote.grossAmountCents).toBe(4_000);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paidOutcomeForm(a.payout.id, freshQuote)))).resolves.toBe("/affiliates/commissions");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "paid", finalAmountCents: 4_000, remunerationSnapshotId: freshQuote.id, paidNetAmountCents: freshQuote.netPayoutAmountCents,
    });
  });
});
