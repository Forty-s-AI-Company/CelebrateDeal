import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { listPartnerCourseAccounts, readCourseEarningsCardTotals } from "@/lib/course-earnings-access";
import { getDb } from "@/lib/db";
import { createCourseTenant, type CourseTenant } from "@/test/course-settlement-fixture";

// A22-07 on real PostgreSQL: the member who sees the card, and only their own shares.
const db = getDb();

async function share(t: CourseTenant, membershipId: string, amountCents: number) {
  const occurredAt = new Date("2026-07-10T04:00:00.000Z");
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `A2207-${randomUUID()}`, paymentMode: "platform", currency: "TWD", status: "paid",
      grossAmountCents: 1_000_000, netAmountCents: 1_000_000, occurredAt,
    },
  });
  const allocation = await db.courseCommissionAllocation.create({
    data: {
      vendorId: t.vendor.id, paymentTransactionId: payment.id, productId: t.product.id, recipientMembershipId: membershipId, recipientRole: "promoter", policyVersion: 1,
      grossAmountCents: 1_000_000, shareBps: amountCents / 100, amountCents, currency: "TWD", deduplicationKey: randomUUID(),
    },
  });
  await db.courseCommissionLedgerEntry.create({
    data: { vendorId: t.vendor.id, courseCommissionAllocationId: allocation.id, entryType: "accrual", amountCents, deduplicationKey: randomUUID(), providerName: "demo", eventIdentity: randomUUID(), occurredAt },
  });
}

const card = (t: CourseTenant, vendorMemberId: string, role = "member", vendorId = t.vendor.id) =>
  readCourseEarningsCardTotals(db, { vendorId, vendorMemberId, role });

describe("course earnings card (A22-07)", { timeout: 60_000 }, () => {
  it("shows each member only their own shares of the current merchant", async () => {
    const t = await createCourseTenant(db, {});
    const other = await createCourseTenant(db, {});
    const peer = await t.addMember("合成同學");
    await share(t, t.student.id, 30_000);
    await share(t, peer.id, 70_000);
    await share(other, other.student.id, 90_000);

    await expect(card(t, t.student.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 30_000, pendingConfirmationCents: 30_000 });
    await expect(card(t, peer.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 70_000 });
    // Another merchant's member id or merchant id finds nothing.
    await expect(card(t, other.student.vendorMemberId)).resolves.toBeNull();
    await expect(card(t, t.student.vendorMemberId, "member", other.vendor.id)).resolves.toBeNull();
  });

  it("keeps the earned shares of a student who left the team, and hides the card from one who left without any", async () => {
    const t = await createCourseTenant(db, {});
    const idle = await t.addMember("合成同學");
    await share(t, t.student.id, 30_000);
    await db.teamMembership.updateMany({ where: { vendorId: t.vendor.id, id: { in: [t.student.id, idle.id] } }, data: { status: "INACTIVE", leftAt: new Date() } });

    await expect(card(t, t.student.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 30_000 });
    await expect(card(t, idle.vendorMemberId)).resolves.toBeNull();
  });

  it("shows an active promoter a zero card, but not an owner who never earned, nor a member outside every team", async () => {
    const t = await createCourseTenant(db, {});
    const user = await db.user.create({ data: { name: "合成管理員", email: `a2207-${randomUUID()}@example.test`, passwordHash: "disposable-test-only" } });
    const outsider = await db.vendorMember.create({ data: { vendorId: t.vendor.id, userId: user.id, role: "admin" } });

    await expect(card(t, t.student.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 0 });
    await expect(card(t, t.student.vendorMemberId, "owner")).resolves.toBeNull();
    await expect(card(t, outsider.id, "admin")).resolves.toBeNull();

    await share(t, t.student.id, 30_000);
    await expect(card(t, t.student.vendorMemberId, "owner")).resolves.toMatchObject({ lifetimeCents: 30_000 });
  });

  it("hides the card from a member whose promoter account is switched off, and keeps it for one who earned before (A22-04)", async () => {
    const t = await createCourseTenant(db, {});
    const idle = await t.addMember("合成同學");
    for (const membership of [t.student, idle]) {
      const affiliate = await db.affiliate.create({ data: { vendorId: t.vendor.id, name: "合成推廣者", code: `a2207-${randomUUID()}` } });
      await db.teamMembership.update({ where: { id: membership.id }, data: { affiliateId: affiliate.id } });
    }
    await share(t, t.student.id, 30_000);
    await expect(card(t, idle.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 0 });

    await db.affiliate.updateMany({ where: { vendorId: t.vendor.id }, data: { isActive: false } });
    // Still an ACTIVE team member, but the payment webhook pays this promoter nothing more.
    await expect(card(t, idle.vendorMemberId)).resolves.toBeNull();
    await expect(card(t, t.student.vendorMemberId)).resolves.toMatchObject({ lifetimeCents: 30_000, pendingConfirmationCents: 30_000 });
  });

  it("lists only the session user's own active partner memberships with courses open", async () => {
    const t = await createCourseTenant(db, {});
    const closed = await createCourseTenant(db, {});
    const other = await createCourseTenant(db, {});
    const member = await db.vendorMember.findUniqueOrThrow({ where: { id: t.student.vendorMemberId }, select: { userId: true } });
    await db.vendorMember.update({ where: { id: t.student.vendorMemberId }, data: { role: "partner" } });
    await db.vendorMember.create({ data: { vendorId: closed.vendor.id, userId: member.userId, role: "partner" } });
    await db.vendor.update({ where: { id: closed.vendor.id }, data: { betaFeatureGrants: ["billing"] } });
    await db.vendorMember.create({ data: { vendorId: other.vendor.id, userId: member.userId, role: "admin" } });

    await expect(listPartnerCourseAccounts(db, { userId: member.userId })).resolves.toEqual([
      { vendorId: t.vendor.id, vendorMemberId: t.student.vendorMemberId, vendorSlug: t.vendor.slug, vendorName: t.vendor.name, role: "partner" },
    ]);
    for (const vendorSlug of [closed.vendor.slug, other.vendor.slug, "no-such-merchant"]) {
      await expect(listPartnerCourseAccounts(db, { userId: member.userId, vendorSlug })).resolves.toEqual([]);
    }
    await db.vendor.update({ where: { id: t.vendor.id }, data: { suspendedAt: new Date(), suspendedReason: "合成停權原因" } });
    await expect(listPartnerCourseAccounts(db, { userId: member.userId, vendorSlug: t.vendor.slug })).resolves.toEqual([]);
  });
});
