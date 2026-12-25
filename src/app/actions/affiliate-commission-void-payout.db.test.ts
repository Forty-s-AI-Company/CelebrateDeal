import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appendCommissionLedgerEntry, appendDisputeLedgerEntry, commissionLedgerBalance } from "@/lib/affiliate-commission-accounting";
import { AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON } from "@/lib/affiliate-payout-accounting";
import { approveAffiliatePayeeProfile, submitAffiliatePayeeProfile } from "@/lib/affiliate-payee-profile";
import { createAffiliateRemunerationQuote, exportAffiliateRemunerationQuote, signAffiliateRemunerationQuote } from "@/lib/affiliate-remuneration-quotes";
import { createBankAccountKeyring } from "@/lib/bank-account";
import { listTransferredClosures } from "@/lib/admin-affiliate-commissions";
import { getDb } from "@/lib/db";
import { setMerchantAffiliatePayoutPolicy } from "@/lib/merchant-affiliate-payout-policy";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { isTransientTransactionConflict } from "@/lib/serializable-retry";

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

import AffiliatePayoutDetailPage from "@/app/(app)/affiliates/commissions/[id]/page";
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
 * payout settlement lock would have derived from them (1,000 + 2,000 + 3,000).
 * Each commission belongs to its own paid demo payment, so provider refund and
 * dispute callbacks reach it through the real webhook path. */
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
    const payment = await db.paymentTransaction.create({
      data: {
        vendorId: vendor.id, providerName: "demo", orderNumber: `A7V-${key}`, currency: "TWD", status: "paid",
        grossAmountCents: amountCents * 10, netAmountCents: amountCents * 10, occurredAt: new Date("2099-07-15T00:00:00.000Z"),
      },
    });
    const commission = await db.affiliateCommission.create({
      data: {
        vendorId: vendor.id, affiliateId: affiliate.id, monthKey, sourceType: "webhook", sourceId: payment.id,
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

/** A provider callback for the payment behind one commission, through the real webhook path. */
function providerCallback(t: Tenant, commission: Tenant["commissions"][number], event: { eventType: "dispute_opened" | "dispute_released" | "dispute_lost"; disputeCaseId: string; eventId?: string } | { eventType: "refunded" | "partially_refunded"; refundAmountCents: number }) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `a19-${event.eventType}-${randomUUID()}`, vendorId: t.vendor.id, orderNumber: commission.orderNumber, currency: "TWD",
    occurredAt: "2099-08-05T00:00:00.000Z", ...event,
  }));
}

function ledgerTotals(vendorId: string, affiliateCommissionId: string) {
  return db.affiliateCommissionLedgerEntry.findMany({
    where: { vendorId, affiliateCommissionId, amountCents: { not: 0 } }, orderBy: { createdAt: "asc" }, select: { entryType: true, amountCents: true },
  });
}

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

/** A20-10: a void from the dashboard returns with the result and the commission it was about. */
const voidedOnDashboard = (id: string, result = "voided") => `/admin/billing/dashboard?result=${result}&commission=${id}`;

describe("voidAffiliateCommissionAction recomputes the merchant's pending affiliate payout (A7 PAY-07)", () => {
  it("removes a voided locked commission from the pending payout, then the payout is paid at the remaining amount", async () => {
    const a = await tenant("a");
    const b = await tenant("b");
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    const [first, voided, third] = a.commissions;

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe(voidedOnDashboard(voided!.id));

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
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paid))).resolves.toBe("/affiliates/commissions?success=saved");

    const paidPayout = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    expect(paidPayout).toMatchObject({
      status: "paid", commissionAmountCents: 4_000, finalAmountCents: 4_000, remunerationSnapshotId: quote.id, paidNetAmountCents: quote.netPayoutAmountCents,
    });
    const statuses = await db.affiliateCommission.findMany({ where: { vendorId: a.vendor.id }, select: { id: true, status: true } });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({ [first!.id]: "paid", [voided!.id]: "void", [third!.id]: "paid" });

    // Voiding an already-paid commission appends the reversal only; the paid
    // payout history is never rewritten.
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(first!.id)))).resolves.toBe(voidedOnDashboard(first!.id, "reversed"));
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toEqual(paidPayout);
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: first!.id } })).resolves.toMatchObject({ status: "paid" });
    expect(await commissionLedgerBalance(db, a.vendor.id, first!.id)).toBe(0);

    // The other merchant's commissions, ledger and payout are untouched.
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  // A20-07 (A19-03 review NIT-3): a paid commission keeps the status `paid`, so
  // the status cannot stop a repeat; the ledger balance has to.
  it("reverses a paid commission once: a repeat writes nothing and says so", async () => {
    const a = await tenant("paid-repeat");
    const [paid] = a.commissions;
    await db.affiliateCommission.update({ where: { id: paid!.id }, data: { status: "paid" } });
    const audits = () => db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission", targetId: paid!.id } });

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(paid!.id)))).resolves.toBe(voidedOnDashboard(paid!.id, "reversed"));
    expect(await commissionLedgerBalance(db, a.vendor.id, paid!.id)).toBe(0);
    expect(await audits()).toBe(1);
    // The status stays `paid`, so the audit row itself has to say how much was reversed.
    await expect(db.auditLog.findFirstOrThrow({ where: { vendorId: a.vendor.id, targetId: paid!.id } })).resolves.toMatchObject({
      after: expect.objectContaining({ reversedAmountCents: 1_000, reason: "synthetic duplicate attribution", commission: expect.objectContaining({ status: "paid" }) }),
    });
    const afterFirst = await tenantSnapshot(a.vendor.id);

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(paid!.id)))).resolves.toBe("/admin/billing/dashboard?error=already_reversed");
    expect(await tenantSnapshot(a.vendor.id)).toBe(afterFirst);
    expect(await audits()).toBe(1);
  });

  it("writes one reversal and one audit row when a paid commission is voided twice at the same time", async () => {
    const a = await tenant("paid-double");
    const [paid] = a.commissions;
    await db.affiliateCommission.update({ where: { id: paid!.id }, data: { status: "paid" } });

    const outcomes = await Promise.all([0, 1].map(() => outcome(() => voidAffiliateCommissionAction(voidCommissionForm(paid!.id)))));
    expect(outcomes.filter((url) => url === voidedOnDashboard(paid!.id, "reversed"))).toHaveLength(1);
    expect(outcomes.filter((url) => ["/admin/billing/dashboard?error=conflict", "/admin/billing/dashboard?error=already_reversed"].includes(url))).toHaveLength(1);
    expect(await ledgerTotals(a.vendor.id, paid!.id)).toEqual([{ entryType: "accrual", amountCents: 1_000 }, { entryType: "reversal", amountCents: -1_000 }]);
    expect(await db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission", targetId: paid!.id } })).toBe(1);
  });

  it("lets the merchant void the reconciled payout right after a commission void", async () => {
    const a = await tenant("void-outcome");
    const [first, voided, third] = a.commissions;

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe(voidedOnDashboard(voided!.id));
    runtime.merchant = a.merchant;
    // Before PAY-07 this conflicted: the payout still counted the voided 2,000.
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");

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

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(pending.id)))).resolves.toBe(voidedOnDashboard(pending.id));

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
    expect([voidedOnDashboard(voided.id), "/admin/billing/dashboard?error=conflict", "/admin/billing/dashboard?error=commission"]).toContain(adminOutcome);
    expect(["/affiliates/commissions?success=saved", "/affiliates/commissions?error=conflict"]).toContain(merchantOutcome);
    expect(merchantOutcome === "/affiliates/commissions?success=saved" || adminOutcome === voidedOnDashboard(voided.id)).toBe(true);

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
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(disputed.id)))).resolves.toBe(voidedOnDashboard(disputed.id));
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

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided.id)))).resolves.toBe(voidedOnDashboard(voided.id));

    runtime.merchant = a.merchant;
    const beforeStalePayment = await tenantSnapshot(a.vendor.id);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paidOutcomeForm(a.payout.id, staleQuote)))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(beforeStalePayment);
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: 4_000, paidAt: null });

    const freshQuote = await exportQuote(a, enrolment);
    expect(freshQuote.id).not.toBe(staleQuote.id);
    expect(freshQuote.grossAmountCents).toBe(4_000);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paidOutcomeForm(a.payout.id, freshQuote)))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "paid", finalAmountCents: 4_000, remunerationSnapshotId: freshQuote.id, paidNetAmountCents: freshQuote.netPayoutAmountCents,
    });
  });
});

describe("a partner switched off after the quote was exported (A21-04)", () => {
  it("is still recorded as paid by the merchant's finance, not by another merchant or without the finance role", async () => {
    const a = await tenant("switched-off");
    const b = await tenant("switched-off-other");
    const enrolment = await enrolWithholding(a);
    const form = paidOutcomeForm(a.payout.id, await exportQuote(a, enrolment));
    await db.affiliate.update({ where: { id: a.affiliate.id }, data: { isActive: false } });
    await db.affiliatePortalAccess.updateMany({ where: enrolment.scope, data: { active: false } });
    await db.user.update({ where: { id: enrolment.partner.id }, data: { status: "suspended" } });

    const before = await tenantSnapshot(a.vendor.id);
    runtime.merchant = b.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?error=conflict");
    runtime.merchant = a.merchant;
    const owner = await db.vendorMember.findFirstOrThrow({ where: { vendorId: a.vendor.id, userId: a.owner.id } });
    await db.vendorMember.update({ where: { id: owner.id }, data: { role: "partner" } });
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);

    await db.vendorMember.update({ where: { id: owner.id }, data: { role: owner.role } });
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "paid", finalAmountCents: 6_000 });
  });
});

describe("a refund or chargeback that arrives after the void (A19-03)", () => {
  it.each(["paid", "void"] as const)("does not block the merchant from recording the payout as %s when a voided commission is disputed later", async (status) => {
    const a = await tenant(`late-dispute-${status}`);
    const b = await tenant("late-dispute-other");
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    const [first, voided, third] = a.commissions;
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe(voidedOnDashboard(voided!.id));

    const disputeCaseId = `case-${randomUUID()}`;
    await providerCallback(a, voided!, { eventType: "dispute_opened", disputeCaseId });
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "pending", commissionAmountCents: 4_000, heldAmountCents: 0, finalAmountCents: 4_000,
    });

    const form = status === "paid" ? paidOutcomeForm(a.payout.id, await exportedQuote(a)) : payoutOutcomeForm(a.payout.id, "void");
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");

    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status, commissionAmountCents: 4_000, finalAmountCents: 4_000 });
    const statuses = await db.affiliateCommission.findMany({ where: { vendorId: a.vendor.id }, select: { id: true, status: true } });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({ [first!.id]: status, [voided!.id]: "void", [third!.id]: status });

    // The lost chargeback has nothing left to take back: the void is the only reversal.
    await providerCallback(a, voided!, { eventType: "dispute_lost", disputeCaseId });
    expect(await ledgerTotals(a.vendor.id, voided!.id)).toEqual([{ entryType: "accrual", amountCents: 2_000 }, { entryType: "reversal", amountCents: -2_000 }]);
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status, finalAmountCents: 4_000 });
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it.each([
    ["partially_refunded", 5_000],
    ["refunded", 20_000],
  ] as const)("takes nothing back twice and stays payable when the voided commission's payment is %s later", async (eventType, refundAmountCents) => {
    const a = await tenant(`late-${eventType}`);
    const [first, voided, third] = a.commissions;
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(voided!.id)))).resolves.toBe(voidedOnDashboard(voided!.id));

    await providerCallback(a, voided!, { eventType, refundAmountCents });
    // A chargeback on the same, already refunded payment still changes nothing.
    await providerCallback(a, voided!, { eventType: "dispute_opened", disputeCaseId: `case-${randomUUID()}` });

    expect(await ledgerTotals(a.vendor.id, voided!.id)).toEqual([{ entryType: "accrual", amountCents: 2_000 }, { entryType: "reversal", amountCents: -2_000 }]);
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", commissionAmountCents: 4_000, heldAmountCents: 0, finalAmountCents: 4_000 });

    const form = paidOutcomeForm(a.payout.id, await exportedQuote(a));
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "paid", finalAmountCents: 4_000 });
    const statuses = await db.affiliateCommission.findMany({ where: { vendorId: a.vendor.id }, select: { id: true, status: true } });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({ [first!.id]: "paid", [voided!.id]: "void", [third!.id]: "paid" });
  });

  it("still refuses to pay while a commission that is part of the payout is disputed", async () => {
    const a = await tenant("live-dispute");
    const form = paidOutcomeForm(a.payout.id, await exportedQuote(a));
    await providerCallback(a, a.commissions[0]!, { eventType: "dispute_opened", disputeCaseId: `case-${randomUUID()}` });
    const before = await tenantSnapshot(a.vendor.id);
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);
  });
});

describe("a pending payout with nothing left to pay (A19-03)", () => {
  it("closes as void, audited, when every commission of the month is voided", async () => {
    const a = await tenant("zero-void");
    const b = await tenant("zero-void-other");
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    for (const commission of a.commissions) {
      await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending" });
      await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)))).resolves.toBe(voidedOnDashboard(commission.id));
    }

    const closed = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    expect(closed).toMatchObject({
      status: "void", commissionAmountCents: 0, heldAmountCents: 0, finalAmountCents: 0, paidAt: null, outcomeReference: null, paidNetAmountCents: null,
      outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON,
    });
    await expect(db.auditLog.findMany({ where: { vendorId: a.vendor.id, targetType: "AffiliatePayout", targetId: a.payout.id } })).resolves.toEqual([
      expect.objectContaining({ action: "close_affiliate_payout_nothing_payable", actorId: null, actorLabel: "system:affiliate_payout_reconcile" }),
    ]);

    // Never recorded as a transfer of 0, whatever the form says.
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "paid")))).resolves.toBe("/affiliates/commissions?error=conflict");
    // Voiding it again is the same outcome: nothing is written.
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");
    // But an answer that money was transferred is never dropped silently (A20-04 m-1).
    const transferred = payoutOutcomeForm(a.payout.id, "void");
    transferred.set("exportedTransfer", "transferred");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(transferred))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toEqual(closed);
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it("closes the same way when refunds and lost chargebacks take back the rest", async () => {
    const a = await tenant("zero-mixed");
    const [first, second, third] = a.commissions;
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(first!.id)))).resolves.toBe(voidedOnDashboard(first!.id));
    await providerCallback(a, second!, { eventType: "refunded", refundAmountCents: 20_000 });
    const disputeCaseId = `case-${randomUUID()}`;
    await providerCallback(a, third!, { eventType: "dispute_opened", disputeCaseId });
    // An open dispute is a hold, not a loss: the payout waits for its outcome.
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: 3_000, heldAmountCents: 3_000 });
    await providerCallback(a, third!, { eventType: "dispute_lost", disputeCaseId });

    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({
      status: "void", commissionAmountCents: 0, heldAmountCents: 0, finalAmountCents: 0, paidAt: null, outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON,
    });
    for (const [commission, amountCents] of [[first!, 1_000], [second!, 2_000], [third!, 3_000]] as const) {
      expect((await ledgerTotals(a.vendor.id, commission.id)).map((entry) => entry.amountCents)).toEqual([amountCents, -amountCents]);
    }
  });

  /** One more commission of the same affiliate-month, outside the settled payout. */
  async function extraCommission(t: Tenant, status: "pending" | "approved" | "locked", options: { ledger: boolean }) {
    const key = randomUUID();
    const payment = await db.paymentTransaction.create({
      data: { vendorId: t.vendor.id, providerName: "demo", orderNumber: `A7V-L-${key}`, currency: "TWD", status: "paid", grossAmountCents: 5_000, netAmountCents: 5_000, occurredAt: new Date("2099-07-30T00:00:00.000Z") },
    });
    const commission = await db.affiliateCommission.create({
      data: {
        vendorId: t.vendor.id, affiliateId: t.affiliate.id, monthKey, sourceType: "webhook", sourceId: payment.id,
        deduplicationKey: `a19-extra-${key}`, referralCode: t.affiliate.code, orderNumber: payment.orderNumber,
        orderAmountCents: 5_000, commissionBaseAmountCents: 5_000, netReferenceAmountCents: 5_000,
        commissionRateBps: 1000, commissionAmountCents: 500, status,
      },
    });
    if (options.ledger) {
      await appendCommissionLedgerEntry(db, {
        vendorId: t.vendor.id, affiliateCommissionId: commission.id, entryType: "accrual", providerName: "synthetic",
        eventIdentity: `paid-${key}`, amountCents: 500, occurredAt: new Date("2099-07-30T00:00:00.000Z"),
      });
    }
    return commission;
  }

  async function voidAll(t: Tenant) {
    for (const commission of t.commissions) {
      await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)))).resolves.toBe(voidedOnDashboard(commission.id));
    }
  }

  function payoutOf(t: Tenant) {
    return db.affiliatePayout.findUniqueOrThrow({ where: { id: t.payout.id } });
  }

  it("refuses to close by hand while a locked commission has no ledger entry, and closes once that commission is voided", async () => {
    const a = await tenant("zero-unknown-manual");
    const unknown = await extraCommission(a, "locked", { ledger: false });
    await voidAll(a);
    const before = await tenantSnapshot(a.vendor.id);

    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, targetId: a.payout.id } })).resolves.toBe(0);

    // Platform finance decided about that commission: nothing is unknown any more.
    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(unknown.id)))).resolves.toBe(voidedOnDashboard(unknown.id, "voided_without_entry"));
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "void", finalAmountCents: 0, outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON });
  });

  it.each(["pending", "approved"] as const)("keeps the payout open, also by hand, while a %s commission of the month has a balance, then closes when it is voided", async (status) => {
    const a = await tenant(`zero-unsettled-${status}`);
    const b = await tenant("zero-unsettled-other");
    const late = await extraCommission(a, status, { ledger: true });
    // Another merchant's unsettled commission never matters here, nor is it touched.
    await extraCommission(b, status, { ledger: true });
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    await voidAll(a);
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "pending", finalAmountCents: 0, outcomeReason: null });

    const before = await tenantSnapshot(a.vendor.id);
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);

    await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(late.id)))).resolves.toBe(voidedOnDashboard(late.id));
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "void", finalAmountCents: 0, paidAt: null, outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON });
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, action: "close_affiliate_payout_nothing_payable" } })).resolves.toBe(1);
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it.each(["refunded", "dispute_lost"] as const)("also closes when that unsettled commission is taken back by %s", async (event) => {
    const a = await tenant(`zero-unsettled-${event}`);
    const late = await extraCommission(a, "pending", { ledger: true });
    await voidAll(a);
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "pending", finalAmountCents: 0 });
    if (event === "refunded") {
      await providerCallback(a, late, { eventType: "refunded", refundAmountCents: 5_000 });
    } else {
      const disputeCaseId = `case-${randomUUID()}`;
      await providerCallback(a, late, { eventType: "dispute_opened", disputeCaseId });
      await expect(payoutOf(a)).resolves.toMatchObject({ status: "pending" });
      await providerCallback(a, late, { eventType: "dispute_lost", disputeCaseId });
    }
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "void", finalAmountCents: 0, outcomeReason: AFFILIATE_PAYOUT_NOTHING_PAYABLE_REASON });
  });

  it.each([
    ["not_transferred", "商家確認沒有轉帳"],
    ["transferred", "商家回報已經轉帳"],
  ] as const)("waits for the merchant after a quote was exported, and closes with the declared answer (%s)", async (exportedTransfer, note) => {
    const a = await tenant(`zero-exported-${exportedTransfer}`);
    const quote = await exportedQuote(a);
    await voidAll(a);
    // The merchant may already have wired the exported amount: not closed silently.
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "pending", finalAmountCents: 0, outcomeReason: null });
    const before = await tenantSnapshot(a.vendor.id);

    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(paidOutcomeForm(a.payout.id, quote)))).resolves.toBe("/affiliates/commissions?error=conflict");
    // Closing without saying whether the money left is refused, and the page says why (A20-04 NIT-A).
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=transfer_answer_required");
    const invalid = payoutOutcomeForm(a.payout.id, "void");
    invalid.set("exportedTransfer", "maybe");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(invalid))).resolves.toBe("/affiliates/commissions?error=transfer_answer_required");
    // The recorded answer shares the 500 characters with the merchant's own text.
    const long = payoutOutcomeForm(a.payout.id, "void");
    long.set("exportedTransfer", exportedTransfer);
    long.set("reason", "長".repeat(490));
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(long))).resolves.toBe("/affiliates/commissions?error=reason_too_long");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);

    const form = payoutOutcomeForm(a.payout.id, "void");
    form.set("exportedTransfer", exportedTransfer);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");
    const closed = await payoutOf(a);
    expect(closed).toMatchObject({ status: "void", finalAmountCents: 0, paidAt: null, paidNetAmountCents: null });
    expect(closed.outcomeReason).toContain(note);
    expect(closed.outcomeReason).toContain("synthetic merchant outcome");
    // Sending the same answer and note again is a resend; the other answer is not (A20-04 m-1).
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");
    const opposite = payoutOutcomeForm(a.payout.id, "void");
    opposite.set("exportedTransfer", exportedTransfer === "transferred" ? "not_transferred" : "transferred");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(opposite))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, targetId: a.payout.id } })).resolves.toBe(1);
    const [audit] = await db.auditLog.findMany({ where: { vendorId: a.vendor.id, targetId: a.payout.id } });
    expect(audit).toMatchObject({ action: "mark_affiliate_payout_void", actorId: a.merchant.member.id, after: expect.objectContaining({ exportedTransfer, exportedSnapshotIds: [quote.id] }) });
    // A20-07: platform finance sees this real closure, with the amount the merchant was told to transfer.
    expect(quote.netPayoutAmountCents).toBeGreaterThan(0);
    const listed = (await listTransferredClosures(db)).rows.filter((row) => row.vendorName === a.vendor.name);
    expect(listed).toEqual(exportedTransfer === "transferred" ? [expect.objectContaining({
      affiliateName: a.affiliate.name, monthKey, outcomeReason: closed.outcomeReason, exportedNetCents: quote.netPayoutAmountCents,
    })] : []);
    // The exported quote is history and stays as it was.
    await expect(db.affiliateRemunerationSnapshot.findUniqueOrThrow({ where: { id: quote.id } })).resolves.toMatchObject({ status: "exported" });
  });

  it("still reverses the commissions when an adjustment, not a reversal, brought the payout to 0", async () => {
    const a = await tenant("zero-adjusted");
    const { commissionAmountCents } = a.payout;
    await db.affiliatePayout.update({ where: { id: a.payout.id }, data: { adjustmentAmountCents: -commissionAmountCents, finalAmountCents: 0 } });
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(payoutOf(a)).resolves.toMatchObject({ status: "void", commissionAmountCents, finalAmountCents: 0 });
    for (const commission of a.commissions) await expect(commissionLedgerBalance(db, a.vendor.id, commission.id)).resolves.toBe(0);
  });

  it("does not close a payout that still has a locked commission without any ledger entry", async () => {
    const a = await tenant("zero-unknown");
    const key = randomUUID();
    // Historical row whose amount never reached the ledger: unknown, not 0.
    await db.affiliateCommission.create({
      data: {
        vendorId: a.vendor.id, affiliateId: a.affiliate.id, monthKey, sourceType: "product",
        deduplicationKey: `a19-no-ledger-${key}`, referralCode: a.affiliate.code, orderNumber: `A7V-N-${key}`,
        orderAmountCents: 5_000, commissionBaseAmountCents: 5_000, netReferenceAmountCents: 5_000,
        commissionRateBps: 1000, commissionAmountCents: 500, status: "locked",
      },
    });
    for (const commission of a.commissions) {
      await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)))).resolves.toBe(voidedOnDashboard(commission.id));
    }
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: 0, outcomeReason: null });
  });

  /** As migration 20260728210000 left it: voided before the ledger existed, its whole amount as opening balance, no reversal. */
  async function voidedBeforeLedger(t: Tenant, amountCents: number, entries: Array<{ entryType: "opening_balance" | "accrual" | "reversal"; amountCents: number }> = [{ entryType: "opening_balance", amountCents }]) {
    const key = randomUUID();
    const commission = await db.affiliateCommission.create({
      data: { vendorId: t.vendor.id, affiliateId: t.affiliate.id, monthKey, sourceType: "webhook", sourceId: key, deduplicationKey: `a20-old-void-${key}`, orderAmountCents: amountCents * 10, commissionBaseAmountCents: amountCents * 10, commissionRateBps: 1000, commissionAmountCents: amountCents, status: "void" },
    });
    for (const entry of entries) {
      await appendCommissionLedgerEntry(db, { vendorId: t.vendor.id, affiliateCommissionId: commission.id, providerName: "migration", eventIdentity: `opening:${commission.id}`, occurredAt: new Date("2099-07-01T00:00:00.000Z"), ...entry });
    }
    return commission;
  }

  it.each(["automatic", "manual"] as const)("closes a payout of 0 (%s) beside a commission voided before the ledger existed (A20-04)", async (how) => {
    const a = await tenant(`old-void-${how}`);
    const b = await tenant(`old-void-${how}-other`);
    const old = await voidedBeforeLedger(a, 700);
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    for (const commission of a.commissions) await outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)));
    if (how === "manual") {
      await db.affiliatePayout.update({ where: { id: a.payout.id }, data: { status: "pending", outcomeReason: null } });
      runtime.merchant = a.merchant;
      await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "paid")))).resolves.toBe("/affiliates/commissions?error=conflict");
      await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");
    }
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "void", finalAmountCents: 0, paidAt: null });
    // The old row is ignored, not rewritten.
    expect(await ledgerTotals(a.vendor.id, old.id)).toEqual([{ entryType: "opening_balance", amountCents: 700 }]);
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it.each([
    ["an accrual that was never reversed", [{ entryType: "accrual", amountCents: 700 }]],
    ["an opening balance reversed only in part", [{ entryType: "opening_balance", amountCents: 700 }, { entryType: "reversal", amountCents: -300 }]],
  ] as const)("still keeps the payout open for a voided commission with %s (A20-04)", async (_label, entries) => {
    const a = await tenant("odd-void");
    await voidedBeforeLedger(a, 700, [...entries]);
    for (const commission of a.commissions) await outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)));
    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: 0 });
  });

  it.each(["paid", "void"] as const)("records a payout with an amount as %s beside such a commission, and the page agrees (A20-04 m-2)", async (status) => {
    const a = await tenant(`old-void-amount-${status}`);
    const old = await voidedBeforeLedger(a, 700);
    runtime.merchant = a.merchant;
    const page = async () => renderToStaticMarkup(await AffiliatePayoutDetailPage({ params: Promise.resolve({ id: a.payout.id }) }));
    const before = await page();
    expect(before).toContain("帳目餘額 NT$60，目前狀態預期 NT$60");
    expect(before).toContain("金額一致。");
    expect(before).toContain("另有 NT$7 不屬於這張出款");
    const form = status === "paid" ? paidOutcomeForm(a.payout.id, await exportedQuote(a)) : payoutOutcomeForm(a.payout.id, "void");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(form))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status, commissionAmountCents: 6_000, finalAmountCents: 6_000 });
    await expect(db.affiliateCommission.findUniqueOrThrow({ where: { id: old.id } })).resolves.toMatchObject({ status: "void", settledAt: null });
    expect(await ledgerTotals(a.vendor.id, old.id)).toEqual([{ entryType: "opening_balance", amountCents: 700 }]);
    expect(await page()).toContain("金額一致。");
  });

  it.each([
    ["an accrual that was never reversed", [{ entryType: "accrual", amountCents: 700 }]],
    ["an opening balance reversed only in part", [{ entryType: "opening_balance", amountCents: 700 }, { entryType: "reversal", amountCents: -300 }]],
  ] as const)("still refuses a payout with an amount beside a voided commission with %s (A20-04 m-2)", async (_label, entries) => {
    const a = await tenant("odd-void-amount");
    await voidedBeforeLedger(a, 700, [...entries]);
    runtime.merchant = a.merchant;
    const before = await tenantSnapshot(a.vendor.id);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=conflict");
    expect(await tenantSnapshot(a.vendor.id)).toBe(before);
    expect(renderToStaticMarkup(await AffiliatePayoutDetailPage({ params: Promise.resolve({ id: a.payout.id }) }))).toContain("金額不一致");
  });

  it.each(["pending", "locked"] as const)("does not treat a %s commission with an opening balance as nothing to pay (A20-04)", async (status) => {
    const a = await tenant(`old-${status}`);
    const old = await voidedBeforeLedger(a, 700);
    await db.affiliateCommission.update({ where: { id: old.id }, data: { status } });
    for (const commission of a.commissions) await outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)));
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending", finalAmountCents: status === "locked" ? 700 : 0 });
  });

  it("lets the merchant close a zero payout left pending before this rule, never as paid", async () => {
    const a = await tenant("zero-legacy");
    for (const commission of a.commissions) {
      await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(commission.id)))).resolves.toBe(voidedOnDashboard(commission.id));
    }
    // The state the previous code left behind.
    await db.affiliatePayout.update({ where: { id: a.payout.id }, data: { status: "pending", outcomeReason: null } });
    const ledgerCount = await db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id } });

    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "paid")))).resolves.toBe("/affiliates/commissions?error=conflict");
    const other = await tenant("zero-legacy-other");
    runtime.merchant = other.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "pending" });

    runtime.merchant = a.merchant;
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status: "void", finalAmountCents: 0, paidAt: null });
    await expect(db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id } })).resolves.toBe(ledgerCount);
  });
});

describe("a payout outcome that hits a transaction conflict (A20-04)", () => {
  /** Commits a write to the payout row while the action waits on it: PostgreSQL aborts the action's transaction. */
  async function collideOnce(payoutId: string, run: () => Promise<string>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.affiliatePayout.update({ where: { id: payoutId }, data: { heldAmountCents: 0 } });
      held();
      await released;
    }, { timeout: 30_000 });
    await holding;
    const result = run();
    // Awaited below; a failed wait must not leave this rejection unhandled.
    result.catch(() => undefined);
    try {
      let waiting = 0;
      for (const started = Date.now(); waiting < 1 && Date.now() - started < 10_000;) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [row] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ ${'^UPDATE "[^"]+"[.]"AffiliatePayout"'}`;
        waiting = row!.waiting;
      }
      expect(waiting).toBe(1);
    } finally {
      release();
      await holder;
    }
    return result;
  }

  it.each(["paid", "void"] as const)("records %s once, with one audit row, after the conflict", async (status) => {
    const a = await tenant(`conflict-${status}`);
    const b = await tenant(`conflict-${status}-other`);
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    const form = status === "paid" ? paidOutcomeForm(a.payout.id, await exportedQuote(a)) : payoutOutcomeForm(a.payout.id, "void");
    runtime.merchant = a.merchant;

    await expect(collideOnce(a.payout.id, () => outcome(() => recordAffiliatePayoutOutcomeAction(form)))).resolves.toBe("/affiliates/commissions?success=saved");

    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toMatchObject({ status });
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, targetId: a.payout.id, action: `mark_affiliate_payout_${status}` } })).resolves.toBe(1);
    for (const commission of a.commissions) {
      const reversals = await db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id, affiliateCommissionId: commission.id, entryType: "reversal" } });
      expect(reversals).toBe(status === "void" ? 1 : 0);
    }
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
  });

  it("two identical submissions at once settle the payout and write the audit row once", async () => {
    const a = await tenant("double-submit");
    runtime.merchant = a.merchant;
    const submit = () => outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")));
    await expect(Promise.all([submit(), submit()])).resolves.toEqual(["/affiliates/commissions?success=saved", "/affiliates/commissions?success=saved"]);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, targetId: a.payout.id } })).resolves.toBe(1);
    await expect(db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id, entryType: "reversal" } })).resolves.toBe(a.commissions.length);
  });
});

describe("two finance users record the same payout with different content (A20-04 m-1)", () => {
  it("records one paid transfer and tells the other user, not success, when the references differ", async () => {
    const a = await tenant("two-references");
    const quote = await exportedQuote(a);
    runtime.merchant = a.merchant;
    const submit = (reference: string) => {
      const form = paidOutcomeForm(a.payout.id, quote);
      form.set("outcomeReference", reference);
      return outcome(() => recordAffiliatePayoutOutcomeAction(form));
    };
    const references = ["transfer-ref-a", "transfer-ref-b"];
    const results = await Promise.all(references.map(submit));
    expect([...results].sort()).toEqual(["/affiliates/commissions?error=conflict", "/affiliates/commissions?success=saved"]);
    const recorded = references[results.indexOf("/affiliates/commissions?success=saved")]!;
    const payout = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    expect(payout).toMatchObject({ status: "paid", outcomeReference: recorded });
    // One after the other: the same content is a resend, any other content is not.
    await expect(submit(recorded)).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(submit("transfer-ref-c")).resolves.toBe("/affiliates/commissions?error=conflict");
    const otherReason = paidOutcomeForm(a.payout.id, quote);
    otherReason.set("outcomeReference", recorded);
    otherReason.set("reason", "another note");
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(otherReason))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).resolves.toEqual(payout);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id, targetId: a.payout.id } })).resolves.toBe(1);
  });

  it("does the same for two voids with different reasons, and for paid against void", async () => {
    const a = await tenant("two-reasons");
    runtime.merchant = a.merchant;
    const submit = (reason: string) => {
      const form = payoutOutcomeForm(a.payout.id, "void");
      form.set("reason", reason);
      return outcome(() => recordAffiliatePayoutOutcomeAction(form));
    };
    const results = await Promise.all([submit("reason a"), submit("reason b")]);
    expect([...results].sort()).toEqual(["/affiliates/commissions?error=conflict", "/affiliates/commissions?success=saved"]);
    await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "paid")))).resolves.toBe("/affiliates/commissions?error=conflict");
    await expect(db.affiliateCommissionLedgerEntry.count({ where: { vendorId: a.vendor.id, entryType: "reversal" } })).resolves.toBe(a.commissions.length);
  });
});

describe("the void and its audit row (A19-03)", () => {
  it("commits neither when the audit row cannot be written", async () => {
    const a = await tenant("audit-atomic");
    const before = await tenantSnapshot(a.vendor.id);
    const form = voidCommissionForm(a.commissions[1]!.id);
    // PostgreSQL jsonb refuses U+0000, so this audit row is really rejected by the database.
    form.set("reason", "synthetic\u0000reason");

    await expect(voidAffiliateCommissionAction(form)).rejects.toThrow();

    expect(await tenantSnapshot(a.vendor.id)).toBe(before);
    await expect(db.auditLog.count({ where: { vendorId: a.vendor.id } })).resolves.toBe(0);
  });
});

describe("a dispute callback and the void at the same time (A19-03 NIT-B)", () => {
  /** Holds the commission row until both sides have read their snapshot and wait on their ledger insert. */
  async function overlap(commissionId: string, runs: () => Promise<PromiseSettledResult<unknown>[]>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "AffiliateCommission" WHERE "id" = ${commissionId} FOR UPDATE`;
      held();
      await released;
    }, { timeout: 30_000 });
    await holding;
    const results = runs();
    let waiting = 0;
    try {
      for (const started = Date.now(); waiting < 2 && Date.now() - started < 10_000;) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [row] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%AffiliateCommissionLedgerEntry%'`;
        waiting = row!.waiting;
      }
    } finally {
      release();
      await holder;
    }
    const settled = await results;
    expect(waiting).toBe(2);
    return settled;
  }

  /** The stored event is processed again (webhook retry worker) when its own three
   * attempts all lost to a slow void. Only a transaction conflict is redelivered,
   * once per callback, and every redelivery is recorded for `expectRareRedelivery`. */
  const redeliveries: string[] = [];
  async function redeliveredCallback(deliver: () => Promise<unknown>) {
    try {
      return await deliver();
    } catch (error) {
      if (!isTransientTransactionConflict(error)) throw error;
      redeliveries.push(error instanceof Error ? error.message : String(error));
      console.warn(`[a19-03] dispute callback redelivered after a transaction conflict (${redeliveries.length})`);
      return deliver();
    }
  }

  /** The callback's own retries absorb the race; needing the worker is the exception. */
  function expectRareRedelivery() {
    expect(redeliveries.length).toBeLessThanOrEqual(1);
  }

  beforeEach(() => { redeliveries.length = 0; });

  it("redelivers only a transaction conflict, and only once", async () => {
    const conflict = new Prisma.PrismaClientUnknownRequestError("could not serialize access", { clientVersion: "synthetic" });
    const failing = vi.fn(async () => { throw conflict; });
    await expect(redeliveredCallback(failing)).rejects.toBe(conflict);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(redeliveries).toHaveLength(1);

    const broken = vi.fn(async () => { throw new Error("synthetic rule failure"); });
    await expect(redeliveredCallback(broken)).rejects.toThrow("synthetic rule failure");
    expect(broken).toHaveBeenCalledTimes(1);
    expect(redeliveries).toHaveLength(1);
  });

  async function race(status: "locked" | "pending", forceOverlap: boolean) {
    const a = await tenant(`dispute-race-${status}`);
    const b = await tenant("dispute-race-other");
    const otherTenantBefore = await tenantSnapshot(b.vendor.id);
    const disputed = a.commissions[1]!;
    if (status === "pending") {
      // Not in the payout yet: only the Serializable reads connect the two transactions.
      await db.affiliateCommission.update({ where: { id: disputed.id }, data: { status: "pending", settledAt: null } });
      await db.affiliatePayout.update({ where: { id: a.payout.id }, data: { commissionAmountCents: 4_000, finalAmountCents: 4_000 } });
    }
    const disputeCaseId = `case-${randomUUID()}`;
    const eventId = `a19-race-${randomUUID()}`;
    const both = () => Promise.allSettled([
      outcome(() => voidAffiliateCommissionAction(voidCommissionForm(disputed.id))),
      redeliveredCallback(() => providerCallback(a, disputed, { eventType: "dispute_opened", disputeCaseId, eventId })),
    ]);
    const [admin, webhook] = forceOverlap ? await overlap(disputed.id, both) : await both();

    // The provider callback is never lost; the void either wins or fails closed.
    // Rethrow, so a failure names its cause.
    for (const result of [admin!, webhook!]) if (result.status === "rejected") throw result.reason;
    const adminOutcome = (admin as PromiseFulfilledResult<string>).value;
    const opened = await db.affiliateCommissionLedgerEntry.findMany({ where: { vendorId: a.vendor.id, entryType: "dispute_opened" } });
    expect(opened).toEqual([expect.objectContaining({ affiliateCommissionId: disputed.id, disputeCaseId, amountCents: 0 })]);
    const commission = await db.affiliateCommission.findUniqueOrThrow({ where: { id: disputed.id } });
    const payout = await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } });
    const audits = await db.auditLog.count({ where: { vendorId: a.vendor.id, action: "void_affiliate_commission", targetId: disputed.id } });

    if (adminOutcome === voidedOnDashboard(disputed.id)) {
      expect(commission.status).toBe("void");
      // The dispute was recorded by a transaction that already saw the void: a
      // dispute opened first, unseen by the void, would be older than it.
      expect(opened[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(commission.settledAt!.getTime());
      expect(await ledgerTotals(a.vendor.id, disputed.id)).toEqual([{ entryType: "accrual", amountCents: 2_000 }, { entryType: "reversal", amountCents: -2_000 }]);
      expect(audits).toBe(1);
      expect(payout).toMatchObject({ status: "pending", commissionAmountCents: 4_000, heldAmountCents: 0, finalAmountCents: 4_000 });
      // And the merchant is not stuck behind that dispute.
      runtime.merchant = a.merchant;
      await expect(outcome(() => recordAffiliatePayoutOutcomeAction(payoutOutcomeForm(a.payout.id, "void")))).resolves.toBe("/affiliates/commissions?success=saved");
    } else {
      expect(["/admin/billing/dashboard?error=conflict", "/admin/billing/dashboard?error=dispute_open"]).toContain(adminOutcome);
      expect(commission.status).toBe(status);
      expect(await ledgerTotals(a.vendor.id, disputed.id)).toEqual([{ entryType: "accrual", amountCents: 2_000 }]);
      expect(audits).toBe(0);
      expect(payout).toMatchObject(status === "locked"
        ? { status: "pending", commissionAmountCents: 6_000, heldAmountCents: 2_000, finalAmountCents: 6_000 }
        : { status: "pending", commissionAmountCents: 4_000, heldAmountCents: 0, finalAmountCents: 4_000 });
      await expect(outcome(() => voidAffiliateCommissionAction(voidCommissionForm(disputed.id)))).resolves.toBe("/admin/billing/dashboard?error=dispute_open");
    }
    expect(await tenantSnapshot(b.vendor.id)).toBe(otherTenantBefore);
    return adminOutcome;
  }

  it.each(["locked", "pending"] as const)("aborts one of two overlapping transactions for a %s commission", async (status) => {
    for (let round = 0; round < 3; round += 1) {
      // Both read before either committed, so the void can never have seen the dispute.
      expect(await race(status, true)).not.toBe("/admin/billing/dashboard?error=dispute_open");
    }
    expectRareRedelivery();
  });

  it("keeps the same outcomes without a forced overlap", async () => {
    for (let round = 0; round < 3; round += 1) await race("locked", false);
    expectRareRedelivery();
  });
});
