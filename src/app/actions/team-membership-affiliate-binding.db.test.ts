import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ database: null as unknown, auth: null as unknown }));
vi.mock("@/lib/db", () => ({ getDb: () => runtime.database }));
vi.mock("@/lib/auth", () => ({ requireVendorOwner: async () => runtime.auth }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

import { deactivateTeamMembershipAction, setTeamMembershipAffiliateAction, transferTeamMemberAction } from "./team-membership-actions";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { accrueMerchantAffiliatePlan, freezeMerchantAffiliateCheckout, publishMerchantAffiliatePolicy } from "@/lib/merchant-affiliate-policy-service";
import { UPLINE_COMMISSION_DISABLED_MESSAGE } from "@/lib/affiliate-tier-policy";

// Synthetic secret: this file must not depend on a CSRF_SECRET from the developer's environment.
const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
beforeEach(() => { vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET); });

// Actual PostgreSQL writes; only the request/session boundary is synthetic.
// Commission ledgers are append-only, so rows stay until the disposable
// database is destroyed (same contract as merchant-affiliate-policy.db.test).
const db = new PrismaClient();
runtime.database = db;
afterAll(async () => db.$disconnect());

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function tenant() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic team binding", slug: `bind-${id}`, email: `${id}@example.test`, enabledFeatureModules: ["affiliate_program"] } });
  const owner = await db.user.create({ data: { name: "Synthetic owner", email: `owner-${id}@example.test`, passwordHash: "synthetic-only", memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } } }, include: { memberships: true } });
  const team = await db.salesTeam.create({ data: { vendorId: vendor.id, name: "Synthetic team", slug: id } });
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "Synthetic physical", slug: id, priceCents: 1000, currency: "TWD", inventory: 10, isActive: true, fulfillmentTypeConfirmed: true, commerceDomain: "merchant", fulfillmentType: "physical" } });
  const member = async (label: string) => {
    const user = await db.user.create({ data: { name: `Synthetic ${label}`, email: `${label}-${id}@example.test`, passwordHash: "synthetic-only", memberships: { create: { vendorId: vendor.id, role: "partner", status: "active" } } }, include: { memberships: true } });
    const membership = await db.teamMembership.create({ data: { vendorId: vendor.id, teamId: team.id, vendorMemberId: user.memberships[0]!.id } });
    const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: `Synthetic ${label}`, code: `${label.toUpperCase()}-${id}`.slice(0, 40), contactEmail: `${label}-${id}@example.test` } });
    return { membership, affiliate };
  };
  return {
    vendor, team, product, member,
    actor: { vendorId: vendor.id, userId: owner.id },
    auth: { user: { id: owner.id }, vendor: { id: vendor.id }, member: { id: owner.memberships[0]!.id, role: "owner" } },
  };
}

function bindForm(membershipId: string, affiliateId: string | null) {
  const form = new FormData();
  form.set("membershipId", membershipId);
  form.set("affiliateId", affiliateId ?? "");
  return form;
}

async function bind(as: Tenant, membershipId: string, affiliateId: string | null) {
  runtime.auth = as.auth;
  return setTeamMembershipAffiliateAction(bindForm(membershipId, affiliateId)).then(
    () => { throw new Error("action must redirect"); },
    (error: Error) => error.message,
  );
}

/** Runs a redirecting action as the given owner and returns the redirect target. */
async function run(as: Tenant, action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  runtime.auth = as.auth;
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return action(form).then(
    () => { throw new Error("action must redirect"); },
    (error: Error) => error.message,
  );
}

type CommissionRow = { merchantLevel: number | null; affiliateId: string | null; commissionAmountCents: number };
const summary = (rows: CommissionRow[]) => rows.map(row => [row.merchantLevel, row.affiliateId, row.commissionAmountCents]);

async function linkUpline(t: Tenant, uplineMembershipId: string, downlineMembershipId: string, period: { effectiveAt?: Date; endedAt?: Date } = {}) {
  await db.teamMembershipRelationship.create({ data: { teamId: t.team.id, uplineMembershipId, downlineMembershipId, effectiveAt: period.effectiveAt ?? new Date("2026-01-01T00:00:00Z"), endedAt: period.endedAt ?? null } });
}

/** Mirrors the checkout route: the verified referral code is frozen into the
 * server-created transaction metadata and the commission snapshot together. */
async function checkout(t: Tenant, affiliate: { id: string; code: string }) {
  const key = randomUUID();
  return createReservedPaymentTransaction({ vendorId: t.vendor.id, productId: t.product.id, checkoutIdempotencyKey: key,
    transactionData: { vendorId: t.vendor.id, providerName: "demo", orderNumber: key, checkoutIdempotencyKey: key, grossAmountCents: 900, netAmountCents: 900, currency: "TWD", status: "pending", metadata: { productId: t.product.id, referralCode: affiliate.code } },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, { vendorId: t.vendor.id, productId: t.product.id, orderNumber: key, checkoutIdempotencyKey: key, paymentTransactionId: payment.id, totalAmountCents: 900, discountAmountCents: 100, currency: "TWD", buyer: { name: "Synthetic buyer", email: "buyer@example.test", phone: "0912345678" }, shipping: { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" } });
      await freezeMerchantAffiliateCheckout(tx, { vendorId: t.vendor.id, orderId: order.id, transactionId: payment.id, affiliateId: affiliate.id, referralCode: affiliate.code });
    } });
}

type Person = Awaited<ReturnType<Tenant["member"]>>;

/** What a checkout frozen by the code before D-35 looks like: the snapshot was
 * created with the upline recipients already in its immutable recipient terms. */
async function legacyCheckout(t: Tenant, promoter: Person, uplines: ReadonlyArray<readonly [number, Person]>) {
  const key = randomUUID();
  const state = await db.merchantAffiliatePolicyState.findUniqueOrThrow({ where: { vendorId: t.vendor.id } });
  return createReservedPaymentTransaction({ vendorId: t.vendor.id, productId: t.product.id, checkoutIdempotencyKey: key,
    transactionData: { vendorId: t.vendor.id, providerName: "demo", orderNumber: key, checkoutIdempotencyKey: key, grossAmountCents: 900, netAmountCents: 900, currency: "TWD", status: "pending", metadata: { productId: t.product.id, referralCode: promoter.affiliate.code } },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, { vendorId: t.vendor.id, productId: t.product.id, orderNumber: key, checkoutIdempotencyKey: key, paymentTransactionId: payment.id, totalAmountCents: 900, discountAmountCents: 100, currency: "TWD", buyer: { name: "Synthetic buyer", email: "buyer@example.test", phone: "0912345678" }, shipping: { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" } });
      const recipients = [[0, promoter] as const, ...uplines].map(([level, person]) => ({ id: randomUUID(), affiliateId: person.affiliate.id, level, teamId: t.team.id, teamMembershipId: person.membership.id }));
      await tx.merchantAffiliateCheckoutSnapshot.create({ data: { vendorId: t.vendor.id, paymentTransactionId: payment.id, orderId: order.id, policyId: state.activePolicyId, fixedRateBps: null, promoterAffiliateId: promoter.affiliate.id, currency: "TWD", grossAmountCents: 900, lines: [{ productId: t.product.id, quantity: 1, amountCents: 900 }], recipientTerms: recipients as Prisma.InputJsonValue, recipients: { create: recipients } } });
    } });
}

async function pay(t: Tenant, paymentId: string) {
  const occurredAt = new Date("2026-10-06T00:00:00Z");
  return db.$transaction(async tx => {
    await tx.paymentTransaction.update({ where: { id: paymentId }, data: { status: "paid" } });
    await reconcileCommerceOrderPaymentTransition(tx, { vendorId: t.vendor.id, paymentTransactionId: paymentId, transition: "paid", eventIdentity: `paid:${paymentId}`, occurredAt });
    return accrueMerchantAffiliatePlan(tx, { vendorId: t.vendor.id, transactionId: paymentId, providerName: "demo", occurredAt });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

const tiers = [{ minQuantity: 1, maxQuantity: null, rateBps: 1000 }];
const policy = (uplines: Array<{ level: number; rateBps: number }>) => ({ schemaVersion: 1, currency: "TWD", maxTotalBps: 10000, tiers, uplines, productOverrides: [] });

/**
 * Team upline commission is disabled (D-35). A policy published before that
 * still has upline levels in the database; it can no longer be published, so it
 * is written the way an old version is stored and must be read as zero levels.
 */
async function storeLegacyUplinePolicy(t: Tenant, uplines: Array<{ level: number; rateBps: number }>) {
  const stored = policy(uplines);
  await expect(publishMerchantAffiliatePolicy(db, t.actor, { terms: stored, expectedRevision: 0 })).rejects.toThrow(UPLINE_COMMISSION_DISABLED_MESSAGE);
  const saved = await db.merchantAffiliatePolicy.create({ data: { vendorId: t.vendor.id, version: 1, terms: stored as Prisma.InputJsonValue } });
  await db.merchantAffiliatePolicyState.create({ data: { vendorId: t.vendor.id, revision: 1, activePolicyId: saved.id } });
}

async function frozenRecipients(t: Tenant, paymentId: string) {
  const snapshot = await db.merchantAffiliateCheckoutSnapshot.findFirstOrThrow({ where: { vendorId: t.vendor.id, paymentTransactionId: paymentId }, include: { recipients: { orderBy: { level: "asc" } } } });
  return snapshot.recipients.map(row => [row.level, row.affiliateId]);
}

beforeEach(() => { runtime.database = db; });

describe("team membership affiliate binding on PostgreSQL", () => {
  it("binds both members; a downline's paid order pays only the downline, with the order's referral code", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, a.membership.id, b.membership.id);

    expect(await bind(t, a.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    expect(await bind(t, b.membership.id, b.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ affiliateId: a.affiliate.id });
    const audit = await db.auditLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, targetId: a.membership.id, action: "bind_team_membership_affiliate" } });
    expect(audit).toMatchObject({
      actorId: t.actor.userId,
      targetType: "TeamMembership",
      before: { membershipId: a.membership.id, teamId: t.team.id, affiliateId: null },
      after: { membershipId: a.membership.id, teamId: t.team.id, affiliateId: a.affiliate.id },
    });

    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }]);
    const payment = await checkout(t, b.affiliate);
    const result = await pay(t, payment.id);

    expect(result!.commissions.map(row => ({ level: row.merchantLevel, affiliateId: row.affiliateId, amount: row.commissionAmountCents, rate: row.commissionRateBps, referralCode: row.referralCode }))).toEqual([
      { level: 0, affiliateId: b.affiliate.id, amount: 90, rate: 1000, referralCode: b.affiliate.code },
    ]);
    expect(await frozenRecipients(t, payment.id)).toEqual([[0, b.affiliate.id]]);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id, affiliateId: a.affiliate.id } })).toBe(0);
    // A later code edit cannot rewrite which code this order used.
    await db.affiliate.update({ where: { id: b.affiliate.id }, data: { code: randomUUID() } });
    const replay = await pay(t, payment.id);
    expect(replay!.commissions.map(row => row.referralCode)).toEqual([b.affiliate.code]);
  });

  it("rejects binding a foreign affiliate and editing another vendor's membership", async () => {
    const x = await tenant(), y = await tenant(), xa = await x.member("xa"), ya = await y.member("ya");
    await db.teamMembership.update({ where: { id: ya.membership.id }, data: { affiliateId: ya.affiliate.id } });

    expect(await bind(x, xa.membership.id, ya.affiliate.id)).toBe("redirect:/settings/team?error=affiliate_invalid");
    expect(await bind(x, ya.membership.id, xa.affiliate.id)).toBe("redirect:/settings/team?error=membership_invalid");
    expect(await bind(x, ya.membership.id, null)).toBe("redirect:/settings/team?error=membership_invalid");

    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: xa.membership.id } })).toMatchObject({ affiliateId: null });
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: ya.membership.id } })).toMatchObject({ affiliateId: ya.affiliate.id });
    expect(await db.auditLog.count({ where: { targetId: { in: [xa.membership.id, ya.membership.id] } } })).toBe(0);
  });

  it("rejects binding an affiliate that already holds another membership, including concurrent attempts", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b"), c = await t.member("c");

    expect(await bind(t, a.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    expect(await bind(t, b.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?error=affiliate_taken");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ affiliateId: a.affiliate.id });
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: b.membership.id } })).toMatchObject({ affiliateId: null });

    await db.affiliate.update({ where: { id: c.affiliate.id }, data: { isActive: false } });
    expect(await bind(t, b.membership.id, c.affiliate.id)).toBe("redirect:/settings/team?error=affiliate_inactive");
    await db.affiliate.update({ where: { id: c.affiliate.id }, data: { isActive: true } });

    runtime.auth = t.auth;
    const outcomes = await Promise.all([b.membership.id, c.membership.id].map(membershipId =>
      setTeamMembershipAffiliateAction(bindForm(membershipId, c.affiliate.id)).catch((error: Error) => error.message)));
    expect(outcomes.filter(outcome => outcome === "redirect:/settings/team?updated=affiliate_bound")).toHaveLength(1);
    for (const outcome of outcomes.filter(value => value !== "redirect:/settings/team?updated=affiliate_bound")) {
      expect(["redirect:/settings/team?error=affiliate_taken", "redirect:/settings/team?error=affiliate_binding_conflict"]).toContain(outcome);
    }
    expect(await db.teamMembership.count({ where: { vendorId: t.vendor.id, affiliateId: c.affiliate.id } })).toBe(1);
  });

  it("records unbinding an upline; checkouts before and after pay only the promoter", async () => {
    const t = await tenant(), g = await t.member("g"), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, g.membership.id, a.membership.id);
    await linkUpline(t, a.membership.id, b.membership.id);
    for (const person of [g, a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }, { level: 2, rateBps: 100 }]);

    const frozenBefore = await checkout(t, b.affiliate);
    expect(await bind(t, a.membership.id, null)).toBe("redirect:/settings/team?updated=affiliate_unbound");
    expect(await db.auditLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, targetId: a.membership.id, action: "unbind_team_membership_affiliate" } })).toMatchObject({
      before: { affiliateId: a.affiliate.id },
      after: { affiliateId: null },
    });
    const after = await checkout(t, b.affiliate);

    expect(summary((await pay(t, frozenBefore.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
    expect(summary((await pay(t, after.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
    expect(await frozenRecipients(t, frozenBefore.id)).toEqual([[0, b.affiliate.id]]);
    expect(await frozenRecipients(t, after.id)).toEqual([[0, b.affiliate.id]]);
  });

  it.each(["affiliate", "member", "user"] as const)("pays only the promoter when the upline %s is deactivated", async (mode) => {
    const t = await tenant(), g = await t.member("g"), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, g.membership.id, a.membership.id);
    await linkUpline(t, a.membership.id, b.membership.id);
    for (const person of [g, a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }, { level: 2, rateBps: 100 }]);

    // The membership and its relationships stay ACTIVE; only availability changes.
    const vendorMember = await db.vendorMember.findUniqueOrThrow({ where: { id: a.membership.vendorMemberId } });
    if (mode === "affiliate") await db.affiliate.update({ where: { id: a.affiliate.id }, data: { isActive: false } });
    if (mode === "member") await db.vendorMember.update({ where: { id: vendorMember.id }, data: { status: "inactive" } });
    if (mode === "user") await db.user.update({ where: { id: vendorMember.userId }, data: { status: "disabled" } });

    const payment = await checkout(t, b.affiliate);
    expect(summary((await pay(t, payment.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ status: "ACTIVE", affiliateId: a.affiliate.id });
  });

  it("moves the binding with a transferred member under the real unique index and keeps frozen checkouts", async () => {
    const t = await tenant(), u = await t.member("u"), a = await t.member("a");
    const otherTeam = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "Synthetic second team", slug: randomUUID() } });
    await linkUpline(t, u.membership.id, a.membership.id);
    for (const person of [u, a]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }]);
    const frozen = await checkout(t, a.affiliate);

    expect(await run(t, transferTeamMemberAction, { sourceTeamId: t.team.id, targetTeamId: otherTeam.id, membershipId: a.membership.id })).toBe("redirect:/settings/team?updated=member_transferred");
    const moved = await db.teamMembership.findFirstOrThrow({ where: { teamId: otherTeam.id, vendorMemberId: a.membership.vendorMemberId } });
    expect(moved).toMatchObject({ status: "ACTIVE", affiliateId: a.affiliate.id });
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ status: "INACTIVE", affiliateId: null });
    expect(await db.auditLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, targetId: moved.id, action: "transfer_team_member" } })).toMatchObject({
      before: { sourceMembershipId: a.membership.id, sourceAffiliateId: a.affiliate.id, targetMembershipId: null, targetAffiliateId: null },
      after: { sourceMembershipId: a.membership.id, targetMembershipId: moved.id, affiliateId: a.affiliate.id },
    });

    // Before and after the move, only the promoter is paid.
    expect(summary((await pay(t, frozen.id))!.commissions)).toEqual([[0, a.affiliate.id, 90]]);
    expect(summary((await pay(t, (await checkout(t, a.affiliate)).id))!.commissions)).toEqual([[0, a.affiliate.id, 90]]);

    // Moving back reactivates the original record and reclaims the binding.
    expect(await run(t, transferTeamMemberAction, { sourceTeamId: otherTeam.id, targetTeamId: t.team.id, membershipId: moved.id })).toBe("redirect:/settings/team?updated=member_transferred");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ status: "ACTIVE", affiliateId: a.affiliate.id });
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: moved.id } })).toMatchObject({ status: "INACTIVE", affiliateId: null });
    expect(await db.auditLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, targetId: a.membership.id, action: "transfer_team_member" } })).toMatchObject({
      before: { sourceMembershipId: moved.id, sourceAffiliateId: a.affiliate.id, targetMembershipId: a.membership.id, targetAffiliateId: null },
    });
  });

  it("rebinds an already bound membership to another affiliate and frees the previous one", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b"), spare = await t.member("spare");

    expect(await bind(t, a.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    expect(await bind(t, a.membership.id, spare.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ affiliateId: spare.affiliate.id });
    const rebinds = await db.auditLog.findMany({ where: { vendorId: t.vendor.id, targetId: a.membership.id, action: "bind_team_membership_affiliate" } });
    expect(rebinds.map(row => [(row.before as { affiliateId: string | null }).affiliateId, (row.after as { affiliateId: string | null }).affiliateId])).toEqual(expect.arrayContaining([
      [null, a.affiliate.id],
      [a.affiliate.id, spare.affiliate.id],
    ]));
    expect(rebinds).toHaveLength(2);
    expect(await bind(t, a.membership.id, spare.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_unchanged");
    expect(await bind(t, b.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
  });

  it("releases the binding on deactivation and only allows releasing a stale binding on an inactive record", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b");
    expect(await bind(t, a.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");

    expect(await run(t, deactivateTeamMembershipAction, { teamId: t.team.id, membershipId: a.membership.id })).toBe("redirect:/settings/team?updated=member_deactivated");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ status: "INACTIVE", affiliateId: null });
    expect(await db.auditLog.findFirstOrThrow({ where: { vendorId: t.vendor.id, targetId: a.membership.id, action: "deactivate_team_membership" } })).toMatchObject({
      before: { status: "ACTIVE", affiliateId: a.affiliate.id },
      after: { status: "INACTIVE", affiliateId: null },
    });

    // A stale binding on an inactive record (e.g. written before this release rule).
    await db.teamMembership.update({ where: { id: a.membership.id }, data: { affiliateId: a.affiliate.id } });
    expect(await bind(t, b.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?error=affiliate_taken_inactive");
    expect(await bind(t, a.membership.id, b.affiliate.id)).toBe("redirect:/settings/team?error=membership_invalid");
    expect(await bind(t, a.membership.id, null)).toBe("redirect:/settings/team?updated=affiliate_unbound");
    expect(await db.teamMembership.findUniqueOrThrow({ where: { id: a.membership.id } })).toMatchObject({ status: "INACTIVE", affiliateId: null });
    expect(await bind(t, b.membership.id, a.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
  });

  it("keeps paying the promoter when its own member account is deactivated but the affiliate is active", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, a.membership.id, b.membership.id);
    for (const person of [a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }]);
    await db.vendorMember.update({ where: { id: b.membership.vendorMemberId }, data: { status: "inactive" } });

    const payment = await checkout(t, b.affiliate);
    expect(summary((await pay(t, payment.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
  });

  it.each(["status", "leftAt"] as const)("pays only the promoter when the upline membership has an inactive %s but an effective relationship", async (mode) => {
    const t = await tenant(), g = await t.member("g"), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, g.membership.id, a.membership.id);
    await linkUpline(t, a.membership.id, b.membership.id);
    for (const person of [g, a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }, { level: 2, rateBps: 100 }]);
    // Written directly, bypassing the action that would end the relationships.
    await db.teamMembership.update({ where: { id: a.membership.id }, data: mode === "status" ? { status: "INACTIVE" } : { leftAt: new Date() } }); // lifecycle check: leftAt >= joinedAt

    const payment = await checkout(t, b.affiliate);
    expect(summary((await pay(t, payment.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
  });

  it("no longer reads the upline chain: two effective upline relationships do not block the checkout", async () => {
    const t = await tenant(), a = await t.member("a"), c = await t.member("c"), b = await t.member("b");
    await linkUpline(t, a.membership.id, b.membership.id);
    // The partial unique index allows one open edge; a second edge with a future
    // end date is still effective now, which is the inconsistency under test.
    await linkUpline(t, c.membership.id, b.membership.id, { effectiveAt: new Date("2026-01-02T00:00:00Z"), endedAt: new Date("2099-01-01T00:00:00Z") });
    for (const person of [a, c, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }]);

    const payment = await checkout(t, b.affiliate);
    expect(await frozenRecipients(t, payment.id)).toEqual([[0, b.affiliate.id]]);
    expect(summary((await pay(t, payment.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
  });

  it("no longer reads the upline chain: a cycle does not block the checkout", async () => {
    const t = await tenant(), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, a.membership.id, b.membership.id);
    await linkUpline(t, b.membership.id, a.membership.id);
    for (const person of [a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }, { level: 2, rateBps: 100 }]);

    const payment = await checkout(t, b.affiliate);
    expect(await frozenRecipients(t, payment.id)).toEqual([[0, b.affiliate.id]]);
    expect(summary((await pay(t, payment.id))!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
  });

  it("pays only the promoter for a checkout frozen before the change that still lists upline recipients", async () => {
    const t = await tenant(), g = await t.member("g"), a = await t.member("a"), b = await t.member("b");
    await linkUpline(t, g.membership.id, a.membership.id);
    await linkUpline(t, a.membership.id, b.membership.id);
    for (const person of [g, a, b]) expect(await bind(t, person.membership.id, person.affiliate.id)).toBe("redirect:/settings/team?updated=affiliate_bound");
    await storeLegacyUplinePolicy(t, [{ level: 1, rateBps: 200 }, { level: 2, rateBps: 100 }]);
    const payment = await legacyCheckout(t, b, [[1, a], [2, g]]);
    const snapshot = await db.merchantAffiliateCheckoutSnapshot.findFirstOrThrow({ where: { vendorId: t.vendor.id, paymentTransactionId: payment.id } });
    expect(await frozenRecipients(t, payment.id)).toEqual([[0, b.affiliate.id], [1, a.affiliate.id], [2, g.affiliate.id]]);

    const result = await pay(t, payment.id);
    expect(summary(result!.commissions)).toEqual([[0, b.affiliate.id, 90]]);
    const calculation = await db.merchantAffiliateCalculation.findFirstOrThrow({ where: { vendorId: t.vendor.id, checkoutId: snapshot.id } });
    const plan = calculation.plan as { commissionAmountCents: number; recipients: Array<{ level: number; amountCents: number; effectiveRateBps: number }> };
    expect(plan.recipients.map(row => [row.level, row.amountCents, row.effectiveRateBps])).toEqual([[0, 90, 1000], [1, 0, 0], [2, 0, 0]]);
    expect(plan.commissionAmountCents).toBe(90);
    expect(await db.affiliateCommission.count({ where: { vendorId: t.vendor.id, affiliateId: { in: [a.affiliate.id, g.affiliate.id] } } })).toBe(0);
    expect(await db.affiliateCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id } })).toBe(1);
  });
});
