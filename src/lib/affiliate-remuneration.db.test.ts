import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "./db";
import { createBankAccountKeyring } from "./bank-account";
import { AffiliatePayeeConflict, approveAffiliatePayeeProfile, submitAffiliatePayeeProfile } from "./affiliate-payee-profile";
import { affiliateRemunerationPaymentProof, createAffiliateRemunerationQuote, exportAffiliateRemunerationQuote, signAffiliateRemunerationQuote } from "./affiliate-remuneration-quotes";
import { AffiliatePayoutMutationConflict } from "./affiliate-payout-accounting";
import { AffiliatePayoutsDisabledError } from "./affiliate-payout-switch";
import { appendCommissionLedgerEntry } from "./affiliate-commission-accounting";
import { affiliateOutstandingCommissionCents } from "./affiliate-outstanding-commission";
import { MerchantAffiliatePayoutPolicyConflict, setMerchantAffiliatePayoutPolicy } from "./merchant-affiliate-payout-policy";
import { getAffiliateRemunerationDashboard } from "./affiliate-remuneration-dashboard";
const db = getDb();
const keyring = createBankAccountKeyring({ activeKeyId: "synthetic", keys: { synthetic: Buffer.alloc(32, 4).toString("base64url") } });
const submission = { expectedRevision: 0, bank: { accountName: "Synthetic", bankCode: "999", accountNumber: "123456789" }, taxIdentity: "SYNTHETIC123", recipientType: "resident_individual", nhiTreatment: "subject_execution_business" };
async function grant(f: Awaited<ReturnType<typeof fixture>>, role = "partner") {
  const user = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: "Synthetic member", passwordHash: "synthetic-only", memberships: { create: { vendorId: f.vendor.id, role, status: "active" } } }, include: { memberships: true } });
  if (role === "partner") await db.affiliatePortalAccess.create({ data: { vendorId: f.vendor.id, affiliateId: f.affiliate.id, vendorMemberId: user.memberships[0]!.id } });
  return { userId: user.id };
}
async function fixture() {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic payee shop", slug: `payee-${suffix}`, email: `${suffix}@example.test` } });
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: "Synthetic payee", code: `PAYEE-${suffix}` } });
  const payout = await db.affiliatePayout.create({ data: { vendorId: vendor.id, affiliateId: affiliate.id, monthKey: "2026-10", finalAmountCents: 3_000_000 } });
  const profile = { vendorId: vendor.id, affiliateId: affiliate.id, bankEncrypted: "synthetic-envelope", taxIdentityEncrypted: "synthetic-envelope", recipientType: "resident_individual", nhiTreatment: "subject_execution_business" };
  const snapshot = { ...profile, payoutId: payout.id, revision: 0, profileRevision: 0, ruleVersion: "synthetic-v1", grossAmountCents: 3_000_000, withholdingTaxCents: 300_000, nhiSupplementaryTaxCents: 63_300, bankFeeCents: 1_500, netPayoutAmountCents: 2_635_200 };
  return { vendor, affiliate, payout, profile, snapshot };
}
async function payableFixture() {
  const f = await fixture(), actor = await grant(f), manager = await grant(f, "owner");
  const scope = { vendorId: f.vendor.id, affiliateId: f.affiliate.id };
  await setMerchantAffiliatePayoutPolicy(db, manager, f.vendor.id, { expectedRevision: 0, bankFeeCents: 1500, enabled: true });
  await submitAffiliatePayeeProfile(db, actor, scope, submission, keyring);
  await approveAffiliatePayeeProfile(db, manager, scope, 1);
  const commission = await db.affiliateCommission.create({ data: { ...scope, monthKey: "2026-10", status: "locked", deduplicationKey: randomUUID(), orderAmountCents: 30_000_000, commissionBaseAmountCents: 30_000_000, commissionRateBps: 1000, commissionAmountCents: 3_000_000 } });
  const event = { vendorId: scope.vendorId, affiliateCommissionId: commission.id, providerName: "synthetic", eventIdentity: randomUUID(), occurredAt: new Date() };
  await db.$transaction(tx => appendCommissionLedgerEntry(tx, { ...event, entryType: "opening_balance", amountCents: 3_000_000 }));
  return { ...f, actor, manager, scope, commission, event };
}
describe("affiliate remuneration private database contracts", () => {
  it("preserves version approval provenance after later edits without storing private identifiers", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    const first = await db.auditLog.findFirstOrThrow({ where: { vendorId: f.vendor.id, targetId: f.affiliate.id, action: "approve_affiliate_payee_profile" } });
    expect(first.after).toMatchObject({ profileRevision: 1, approvedByUserId: f.manager.userId });
    expect((first.after as { approvedAt: string }).approvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    await submitAffiliatePayeeProfile(db, f.actor, f.scope, { ...submission, expectedRevision: 1 }, keyring);
    await approveAffiliatePayeeProfile(db, f.manager, f.scope, 2);
    const rows = await db.auditLog.findMany({ where: { vendorId: f.vendor.id, targetId: f.affiliate.id, action: "approve_affiliate_payee_profile" } });
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === first.id)?.after).toEqual(first.after);
    for (const row of rows) {
      expect(Object.keys(row.after as object).sort()).toEqual(["affiliateId", "approvedAt", "approvedByUserId", "profileRevision"]);
      expect(JSON.stringify(row.after)).not.toContain(submission.taxIdentity);
      expect(JSON.stringify(row.after)).not.toContain(submission.bank.accountNumber);
    }
    await expect(approveAffiliatePayeeProfile(db, f.manager, f.scope, 1)).rejects.toBeInstanceOf(AffiliatePayeeConflict);
    expect(await db.auditLog.count({ where: { vendorId: f.vendor.id, targetId: f.affiliate.id, action: "approve_affiliate_payee_profile" } })).toBe(2);
  });
  it("paid snapshot binding rejects foreign payouts and incomplete net payment records", async () => {
    const a = await fixture(), b = await fixture();
    const snapshot = await db.affiliateRemunerationSnapshot.create({ data: a.snapshot });
    await expect(db.affiliatePayout.update({ where: { id: b.payout.id }, data: { status: "paid", paidAt: new Date(), remunerationSnapshotId: snapshot.id, paidNetAmountCents: snapshot.netPayoutAmountCents } })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.affiliatePayout.update({ where: { id: a.payout.id }, data: { remunerationSnapshotId: snapshot.id, paidNetAmountCents: snapshot.netPayoutAmountCents } })).rejects.toThrow();
    await expect(db.affiliatePayout.update({ where: { id: a.payout.id }, data: { status: "paid", paidAt: new Date(), remunerationSnapshotId: snapshot.id } })).rejects.toThrow();
    await expect(db.affiliatePayout.update({ where: { id: a.payout.id }, data: { status: "paid", paidAt: new Date(), remunerationSnapshotId: snapshot.id, paidNetAmountCents: a.payout.finalAmountCents + 1 } })).rejects.toThrow();
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: a.payout.id } })).toMatchObject({ status: "pending", remunerationSnapshotId: null, paidNetAmountCents: null });
  });

  it("a refund invalidates exported payment proof without marking the payout paid", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    await db.$transaction(tx => appendCommissionLedgerEntry(tx, { ...f.event, eventIdentity: randomUUID(), entryType: "refund", amountCents: -500_000 }));
    const confirmation = new FormData();
    confirmation.set("remunerationSnapshotId", quote!.id);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.set("paidNetConfirmed", "on");
    await expect(db.$transaction(tx => affiliateRemunerationPaymentProof(tx, f.scope, f.payout.id, confirmation))).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } })).toMatchObject({ status: "pending", paidAt: null, paidNetAmountCents: null });
  });
  it("payment proof requires export, exact net amount and explicit confirmation", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    const confirmation = new FormData();
    confirmation.set("remunerationSnapshotId", quote!.id);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.set("paidNetConfirmed", "on");
    const proof = () => db.$transaction(tx => affiliateRemunerationPaymentProof(tx, f.scope, f.payout.id, confirmation));
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    // Re-fetching unchanged terms must preserve the already signed/exported revision.
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toMatchObject({ id: quote!.id, revision: quote!.revision, status: "exported" });
    confirmation.set("paidNetAmountCents", String(quote!.grossAmountCents));
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.delete("paidNetConfirmed");
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    confirmation.set("paidNetConfirmed", "on");
    expect(await proof()).toEqual({ snapshotId: quote!.id, netPayoutAmountCents: quote!.netPayoutAmountCents });
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } })).toMatchObject({ status: "pending", paidAt: null });
    // A21-04: ending the partner's portal access afterwards does not undo the exported transfer.
    await db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: f.scope }, data: { active: false } });
    expect(await proof()).toEqual({ snapshotId: quote!.id, netPayoutAmountCents: quote!.netPayoutAmountCents });
  });

  it("an exported transfer stays recordable after the portal access or the signer is switched off, but nothing new is quoted, signed or exported (A21-04)", async () => {
    const f = await payableFixture(), foreign = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    const confirmation = new FormData();
    confirmation.set("remunerationSnapshotId", quote!.id);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.set("paidNetConfirmed", "on");
    const proof = (scope = f.scope) => db.$transaction(tx => affiliateRemunerationPaymentProof(tx, scope, f.payout.id, confirmation));
    const paid = { snapshotId: quote!.id, netPayoutAmountCents: quote!.netPayoutAmountCents };
    const member = await db.vendorMember.findFirstOrThrow({ where: { vendorId: f.vendor.id, userId: f.actor.userId } });
    // Each switch on its own, then restored, then all of them together.
    const switches: Array<(on: boolean) => Promise<unknown>> = [
      on => db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: f.scope }, data: { active: on } }),
      on => db.vendorMember.update({ where: { id: member.id }, data: { status: on ? "active" : "inactive" } }),
      on => db.user.update({ where: { id: f.actor.userId }, data: { status: on ? "active" : "suspended" } }),
    ];
    for (const set of switches) {
      await set(false);
      expect(await proof()).toEqual(paid);
      expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
      expect(await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision)).toBeNull();
      expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
      await set(true);
    }
    for (const set of switches) await set(false);
    expect(await proof()).toEqual(paid);
    await expect(proof(foreign.scope)).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    // What the merchant still owes, per merchant and partner, after refunds; shown when switching a partner off.
    const outstanding = (scope: { vendorId: string; affiliateId: string }) => affiliateOutstandingCommissionCents(db, scope);
    expect(await outstanding(f.scope)).toBe(f.payout.finalAmountCents);
    expect(await outstanding({ vendorId: foreign.vendor.id, affiliateId: f.affiliate.id })).toBe(0);
    // The books must still match the exported snapshot, event by event: a dispute that
    // was opened and released leaves every amount as it was and still refuses the proof.
    const payoutBefore = await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } });
    for (const entryType of ["dispute_opened", "dispute_released"] as const) {
      await db.$transaction(tx => appendCommissionLedgerEntry(tx, { ...f.event, eventIdentity: randomUUID(), disputeCaseId: "synthetic-case", entryType, amountCents: 0 }));
    }
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } })).toMatchObject({ finalAmountCents: payoutBefore.finalAmountCents, heldAmountCents: 0, status: "pending" });
    await db.$transaction(tx => appendCommissionLedgerEntry(tx, { ...f.event, eventIdentity: randomUUID(), entryType: "refund", amountCents: -500_000 }));
    await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    expect(await outstanding(f.scope)).toBe(f.payout.finalAmountCents - 500_000);
  });

  it("commission earned before the partner was switched off is still quoted, signed, exported and recorded as paid (A22-04)", async () => {
    const f = await payableFixture();
    await db.affiliate.update({ where: { id: f.affiliate.id }, data: { isActive: false } });

    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate")).not.toBeNull();
    expect(await getAffiliateRemunerationDashboard(db, f.manager, f.scope, "manager")).not.toBeNull();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    expect(await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision)).toMatchObject({ status: "signed" });
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toMatchObject({ snapshotId: quote!.id });
    const confirmation = new FormData();
    confirmation.set("remunerationSnapshotId", quote!.id);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.set("paidNetConfirmed", "on");
    expect(await db.$transaction(tx => affiliateRemunerationPaymentProof(tx, f.scope, f.payout.id, confirmation))).toEqual({ snapshotId: quote!.id, netPayoutAmountCents: quote!.netPayoutAmountCents });

    // Once nothing is owed any more, the switched-off partner has no access left.
    await db.affiliateCommission.updateMany({ where: f.scope, data: { status: "paid" } });
    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate")).toBeNull();
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
  });

  it("payment proof rejects unenrolled payouts, the platform payout switch and foreign scope (F-052)", async () => {
    const f = await fixture(), foreign = await fixture();
    // No enabled policy and no withholding snapshot is no longer a manual paid path.
    await expect(db.$transaction(tx => affiliateRemunerationPaymentProof(tx, { vendorId: f.vendor.id, affiliateId: f.affiliate.id }, f.payout.id, new FormData()))).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    const enrolled = await payableFixture();
    await expect(db.$transaction(tx => affiliateRemunerationPaymentProof(tx, { vendorId: enrolled.vendor.id, affiliateId: foreign.affiliate.id }, enrolled.payout.id, new FormData()))).rejects.toBeInstanceOf(AffiliatePayoutMutationConflict);
    const quote = await createAffiliateRemunerationQuote(db, enrolled.actor, enrolled.scope, enrolled.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, enrolled.actor, enrolled.scope, quote!.id, quote!.revision);
    const confirmation = new FormData();
    confirmation.set("remunerationSnapshotId", quote!.id);
    confirmation.set("paidNetAmountCents", String(quote!.netPayoutAmountCents));
    confirmation.set("paidNetConfirmed", "on");
    const proof = () => db.$transaction(tx => affiliateRemunerationPaymentProof(tx, enrolled.scope, enrolled.payout.id, confirmation));
    vi.stubEnv("AFFILIATE_PAYOUTS_DISABLED", "true");
    try {
      // While the switch is on, bank data is not exported and nothing is paid.
      expect(await exportAffiliateRemunerationQuote(db, enrolled.manager, enrolled.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
      expect(await db.affiliateRemunerationExport.count({ where: { snapshotId: quote!.id } })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    await exportAffiliateRemunerationQuote(db, enrolled.manager, enrolled.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    vi.stubEnv("AFFILIATE_PAYOUTS_DISABLED", "true");
    try {
      await expect(proof()).rejects.toBeInstanceOf(AffiliatePayoutsDisabledError);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await proof()).toEqual({ snapshotId: quote!.id, netPayoutAmountCents: quote!.netPayoutAmountCents });
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: enrolled.payout.id } })).toMatchObject({ status: "pending", paidAt: null });
  });
  it("rejects foreign tenant and affiliate references", async () => {
    const a = await fixture(), b = await fixture();
    await expect(db.affiliatePayeeProfile.create({ data: { ...a.profile, affiliateId: b.affiliate.id } })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.affiliateRemunerationSnapshot.create({ data: { ...a.snapshot, payoutId: b.payout.id } })).rejects.toMatchObject({ code: "P2003" });
  });
  it("approval is all-or-none and belongs to the current profile revision", async () => {
    const f = await fixture();
    await expect(db.affiliatePayeeProfile.create({ data: { ...f.profile, approvedByUserId: "synthetic-approver", approvedAt: new Date() } })).rejects.toThrow();
    const profile = await db.affiliatePayeeProfile.create({ data: { ...f.profile, approvedRevision: 0, approvedByUserId: "synthetic-approver", approvedAt: new Date() } });
    await expect(db.affiliatePayeeProfile.update({ where: { vendorId_affiliateId: { vendorId: profile.vendorId, affiliateId: profile.affiliateId } }, data: { revision: 1 } })).rejects.toThrow();
    const next = await db.affiliatePayeeProfile.update({ where: { vendorId_affiliateId: { vendorId: f.vendor.id, affiliateId: f.affiliate.id } }, data: { revision: 1, approvedRevision: null, approvedByUserId: null, approvedAt: null } });
    expect(next.approvedRevision).toBeNull();
  });
  it("rejects invalid classification and incomplete exemption", async () => {
    const f = await fixture();
    await expect(db.affiliatePayeeProfile.create({ data: { ...f.profile, nhiTreatment: "documented_exemption" } })).rejects.toThrow();
    await expect(db.affiliatePayeeProfile.create({ data: { ...f.profile, recipientType: "domestic_invoice_business" } })).rejects.toThrow();
  });
  it("rejects monetary imbalance, negative deductions and signature omissions", async () => {
    const f = await fixture();
    await expect(db.affiliateRemunerationSnapshot.create({ data: { ...f.snapshot, netPayoutAmountCents: 1 } })).rejects.toThrow();
    await expect(db.affiliateRemunerationSnapshot.create({ data: { ...f.snapshot, bankFeeCents: -1 } })).rejects.toThrow();
    await expect(db.affiliateRemunerationSnapshot.create({ data: { ...f.snapshot, status: "signed" } })).rejects.toThrow();
    await expect(db.affiliateRemunerationSnapshot.create({ data: { ...f.snapshot, status: "exported", signedAt: new Date(), signedByUserId: "synthetic-signer" } })).rejects.toThrow();
  });
  it("enforces one quote per revision under concurrent creation", async () => {
    const f = await fixture();
    const result = await Promise.allSettled(Array.from({ length: 4 }, () => db.affiliateRemunerationSnapshot.create({ data: f.snapshot })));
    expect(result.filter(item => item.status === "fulfilled")).toHaveLength(1);
    for (const item of result) if (item.status === "rejected") expect(item.reason).toMatchObject({ code: "P2002" });
  });
  it("keeps private tables protected by RLS without public policies", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; policies: bigint }[]>`SELECT c.relname, c.relrowsecurity, (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies FROM pg_class c WHERE c.relname IN ('AffiliatePayeeProfile', 'AffiliateRemunerationSnapshot')`;
    expect(rows).toHaveLength(2);
    for (const row of rows) { expect(row.relrowsecurity).toBe(true); expect(row.policies).toBe(BigInt(0)); }
  });
  it("denies foreign or revoked submitters and partner approval", async () => {
    const f = await fixture(), foreign = await fixture();
    const actor = await grant(f), other = await grant(foreign);
    const scope = { vendorId: f.vendor.id, affiliateId: f.affiliate.id };
    expect(await submitAffiliatePayeeProfile(db, other, scope, submission, keyring)).toBeNull();
    await submitAffiliatePayeeProfile(db, actor, scope, submission, keyring);
    expect(await approveAffiliatePayeeProfile(db, actor, scope, 1)).toBeNull();
    await db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: scope }, data: { active: false } });
    expect(await submitAffiliatePayeeProfile(db, actor, scope, { ...submission, expectedRevision: 1 }, keyring)).toBeNull();
  });
  it("edits revoke exact-revision approval and invalidate pending signed quotes", async () => {
    const f = await fixture(), actor = await grant(f), manager = await grant(f, "owner");
    const scope = { vendorId: f.vendor.id, affiliateId: f.affiliate.id };
    const initial = await submitAffiliatePayeeProfile(db, actor, scope, submission, keyring);
    expect(initial).toEqual({ revision: 1, recipientType: "resident_individual", nhiTreatment: "subject_execution_business", approvedRevision: null });
    expect(await approveAffiliatePayeeProfile(db, manager, scope, 1)).toMatchObject({ approvedRevision: 1 });
    await db.affiliateRemunerationSnapshot.create({ data: { ...f.snapshot, status: "signed", signedByUserId: actor.userId, signedAt: new Date(), profileRevision: 1 } });
    expect(await submitAffiliatePayeeProfile(db, actor, scope, { ...submission, expectedRevision: 1 }, keyring)).toMatchObject({ revision: 2, approvedRevision: null });
    expect(await db.affiliateRemunerationSnapshot.findFirst({ where: scope })).toMatchObject({ status: "invalidated", signedByUserId: actor.userId });
    await expect(approveAffiliatePayeeProfile(db, manager, scope, 1)).rejects.toBeInstanceOf(AffiliatePayeeConflict);
    const stored = await db.affiliatePayeeProfile.findUniqueOrThrow({ where: { vendorId_affiliateId: scope } });
    expect(stored.bankEncrypted).not.toContain("123456789");
    expect(stored.taxIdentityEncrypted).not.toContain("SYNTHETIC123");
  });
  it("concurrent first submissions cannot overwrite each other", async () => {
    const f = await fixture(), actor = await grant(f);
    const scope = { vendorId: f.vendor.id, affiliateId: f.affiliate.id };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => submitAffiliatePayeeProfile(db, actor, scope, submission, keyring)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(result.reason instanceof AffiliatePayeeConflict || ["P2002", "P2034"].includes(result.reason.code)).toBe(true);
    expect(await db.affiliatePayeeProfile.count({ where: scope })).toBe(1);
  });
  it("quotes the immutable ledger with deductions and idempotent signatures", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    expect(quote).toMatchObject({ grossAmountCents: 3_000_000, withholdingTaxCents: 300_000, nhiSupplementaryTaxCents: 63_300, netPayoutAmountCents: 2_635_200, status: "quoted" });
    expect(quote).not.toHaveProperty("bankEncrypted");
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toEqual(quote);
    const signed = await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    expect(signed).toMatchObject({ status: "signed" });
    expect(await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision)).toEqual(signed);
  });
  it("refund makes the old quote stale and creates a new exact net quote", async () => {
    const f = await payableFixture();
    const before = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await db.$transaction(tx => appendCommissionLedgerEntry(tx, { ...f.event, eventIdentity: randomUUID(), entryType: "refund", amountCents: -1_500_000 }));
    expect(await signAffiliateRemunerationQuote(db, f.actor, f.scope, before!.id, before!.revision)).toEqual({ status: "stale" });
    expect(await db.affiliateRemunerationSnapshot.findUniqueOrThrow({ where: { id: before!.id } })).toMatchObject({ status: "invalidated" });
    const after = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    expect(after).toMatchObject({ revision: 1, grossAmountCents: 1_500_000, withholdingTaxCents: 0, nhiSupplementaryTaxCents: 0, netPayoutAmountCents: 1_498_500 });
  });
  it("rejects foreign and revoked signatures without mutating the owner's quote", async () => {
    const f = await payableFixture(), foreign = await fixture(), stranger = await grant(foreign);
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    expect(await signAffiliateRemunerationQuote(db, stranger, f.scope, quote!.id, quote!.revision)).toBeNull();
    expect(await createAffiliateRemunerationQuote(db, f.actor, { vendorId: foreign.vendor.id, affiliateId: f.affiliate.id }, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
    await db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: f.scope }, data: { active: false } });
    expect(await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision)).toBeNull();
    expect(await db.affiliateRemunerationSnapshot.findUniqueOrThrow({ where: { id: quote!.id } })).toMatchObject({ status: "quoted", signedAt: null });
  });
  it("concurrent quote creation produces one current snapshot", async () => {
    const f = await payableFixture();
    const result = await Promise.allSettled(Array.from({ length: 4 }, () => createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })));
    expect(result.some(item => item.status === "fulfilled")).toBe(true);
    for (const item of result) if (item.status === "rejected") expect(["P2002", "P2034"]).toContain(item.reason.code);
    expect(await db.affiliateRemunerationSnapshot.count({ where: { ...f.scope, payoutId: f.payout.id, status: "quoted" } })).toBe(1);
  });
  it("database rejects immutable quote payload changes and deletion", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await expect(db.affiliateRemunerationSnapshot.update({ where: { id: quote!.id }, data: { bankEncrypted: "substitution" } })).rejects.toThrow();
    await expect(db.affiliateRemunerationSnapshot.delete({ where: { id: quote!.id } })).rejects.toThrow();
    expect(await db.affiliateRemunerationSnapshot.count({ where: { id: quote!.id } })).toBe(1);
  });
  it("database rejects rewriting signatures or resurrecting invalidated quotes", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await expect(db.affiliateRemunerationSnapshot.update({ where: { id: quote!.id }, data: { signedByUserId: "another-signer" } })).rejects.toThrow();
    await db.affiliateRemunerationSnapshot.update({ where: { id: quote!.id }, data: { status: "invalidated", invalidatedAt: new Date() } });
    await expect(db.affiliateRemunerationSnapshot.update({ where: { id: quote!.id }, data: { status: "signed", invalidatedAt: null } })).rejects.toThrow();
  });
  it("manager export is idempotent and records no payment", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    const first = await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    expect(first).toMatchObject({ bank: submission.bank, taxIdentity: submission.taxIdentity, netPayoutAmountCents: 2_635_200 });
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toEqual(first);
    expect(await db.affiliateRemunerationExport.count({ where: { snapshotId: quote!.id } })).toBe(1);
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } })).toMatchObject({ status: "pending", paidAt: null, payoutItemId: null });
  });
  it("export rejects partner, foreign manager, fee change and revoked signer", async () => {
    const f = await payableFixture(), other = await fixture(), foreignManager = await grant(other, "owner");
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    expect(await exportAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    expect(await exportAffiliateRemunerationQuote(db, foreignManager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1600 }, keyring)).toBeNull();
    await db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: f.scope }, data: { active: false } });
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    expect(await db.affiliateRemunerationExport.count({ where: { snapshotId: quote!.id } })).toBe(0);
  });
  it("refund/export race never permits a stale re-download or marks payment", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    const refund = { ...f.event, eventIdentity: randomUUID(), entryType: "refund" as const, amountCents: -500_000 };
    const results = await Promise.allSettled([
      exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring),
      db.$transaction(tx => appendCommissionLedgerEntry(tx, refund)),
    ]);
    expect(results[1]!.status).toBe("fulfilled");
    if (results[0]!.status === "rejected") expect(results[0]!.reason).toMatchObject({ code: "P2034" });
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    expect(await db.affiliateRemunerationExport.count({ where: { snapshotId: quote!.id } })).toBeLessThanOrEqual(1);
    expect(await db.affiliatePayout.findUniqueOrThrow({ where: { id: f.payout.id } })).toMatchObject({ status: "pending", paidAt: null });
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toMatchObject({ revision: 1, grossAmountCents: 2_500_000 });
  });
  it("export receipts reject mutation and deletion", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    await expect(db.affiliateRemunerationExport.update({ where: { snapshotId: quote!.id }, data: { exportedByUserId: "substitution" } })).rejects.toThrow();
    await expect(db.affiliateRemunerationExport.delete({ where: { snapshotId: quote!.id } })).rejects.toThrow();
  });
  it("policy changes require current manager membership and exact CAS", async () => {
    const f = await payableFixture(), other = await fixture(), foreign = await grant(other, "owner");
    const change = { expectedRevision: 1, bankFeeCents: 1600, enabled: true };
    expect(await setMerchantAffiliatePayoutPolicy(db, f.actor, f.vendor.id, change)).toBeNull();
    expect(await setMerchantAffiliatePayoutPolicy(db, foreign, f.vendor.id, change)).toBeNull();
    await expect(setMerchantAffiliatePayoutPolicy(db, f.manager, f.vendor.id, { ...change, expectedRevision: 0 })).rejects.toBeInstanceOf(MerchantAffiliatePayoutPolicyConflict);
    expect(await setMerchantAffiliatePayoutPolicy(db, f.manager, f.vendor.id, change)).toMatchObject({ revision: 2, bankFeeCents: 1600 });
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1600 })).toMatchObject({ bankFeeCents: 1600 });
  });
  it("missing or disabled policy blocks quotes and old exported revision replay", async () => {
    const f = await payableFixture();
    const quote = await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 });
    await signAffiliateRemunerationQuote(db, f.actor, f.scope, quote!.id, quote!.revision);
    await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring);
    await setMerchantAffiliatePayoutPolicy(db, f.manager, f.vendor.id, { expectedRevision: 1, bankFeeCents: 1500, enabled: false });
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    await setMerchantAffiliatePayoutPolicy(db, f.manager, f.vendor.id, { expectedRevision: 2, bankFeeCents: 1500, enabled: true });
    expect(await exportAffiliateRemunerationQuote(db, f.manager, f.scope, quote!.id, { bankFeeCents: 1500 }, keyring)).toBeNull();
    await db.merchantAffiliatePayoutPolicy.delete({ where: { vendorId: f.vendor.id } });
    expect(await createAffiliateRemunerationQuote(db, f.actor, f.scope, f.payout.id, { bankFeeCents: 1500 })).toBeNull();
  });
  it("concurrent first policy creation cannot silently overwrite a manager's fee", async () => {
    const f = await fixture(), manager = await grant(f, "owner");
    const result = await Promise.allSettled(Array.from({ length: 4 }, () => setMerchantAffiliatePayoutPolicy(db, manager, f.vendor.id, { expectedRevision: 0, bankFeeCents: 1500, enabled: true })));
    expect(result.filter(item => item.status === "fulfilled")).toHaveLength(1);
    for (const item of result) if (item.status === "rejected") expect(item.reason instanceof MerchantAffiliatePayoutPolicyConflict || ["P2002", "P2034"].includes(item.reason.code)).toBe(true);
    expect(await db.merchantAffiliatePayoutPolicy.count({ where: { vendorId: f.vendor.id } })).toBe(1);
  });
  it("private dashboard enforces current grant/manager/tenant without exposing encrypted identifiers", async () => {
    const f = await payableFixture(), other = await fixture(), stranger = await grant(other);
    expect(await getAffiliateRemunerationDashboard(db, stranger, f.scope, "affiliate")).toBeNull();
    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "manager")).toBeNull();
    expect(await getAffiliateRemunerationDashboard(db, f.manager, { vendorId: other.vendor.id, affiliateId: f.affiliate.id }, "manager")).toBeNull();
    const member = await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate");
    expect(member).toMatchObject({ profile: { revision: 1, approvedRevision: 1 } });
    expect(member!.profile).not.toHaveProperty("bankEncrypted");
    expect(member!.profile).not.toHaveProperty("taxIdentityEncrypted");
    expect(await getAffiliateRemunerationDashboard(db, f.manager, f.scope, "manager")).not.toBeNull();
    await db.affiliatePortalAccess.update({ where: { vendorId_affiliateId: f.scope }, data: { active: false } });
    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate")).toBeNull();
  });
  it("dashboard pages exact tenant payouts and rejects foreign cursor or disabled feature", async () => {
    const f = await payableFixture(), other = await fixture();
    await db.affiliatePayout.createMany({ data: Array.from({ length: 23 }, (_, index) => ({ ...f.scope, monthKey: `${2027 + Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, "0")}`, finalAmountCents: 1000 })) });
    const first = await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate");
    expect(first!.payouts).toHaveLength(20); expect(first!.nextCursor).not.toBeNull();
    const second = await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate", first!.nextCursor!);
    expect(second!.payouts).toHaveLength(4); expect(second!.nextCursor).toBeNull();
    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate", other.payout.id)).toBeNull();
    await db.vendor.update({ where: { id: f.vendor.id }, data: { enabledFeatureModules: ["affiliate_program"] } });
    expect(await getAffiliateRemunerationDashboard(db, f.actor, f.scope, "affiliate")).toBeNull();
  });
});
