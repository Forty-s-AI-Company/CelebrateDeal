import { renderToStaticMarkup } from "react-dom/server";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// A22-06 on real PostgreSQL: the three finance pages read real rows (mocked
// reads cannot show a wrong relation). Only the session is synthetic.
const mocks = vi.hoisted(() => ({ requireVendorFinance: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: vi.fn(async () => ({ member: { id: "finance" } })), requireVendorFinance: mocks.requireVendorFinance }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/app/actions/course-payout-actions", () => ({ recordCoursePayoutOutcomeAction: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: (): never => { throw new Error("not_found"); } }));

import AdminCoursePayoutsPage from "@/app/admin/billing/course-payouts/page";
import MerchantCoursePayoutDetailPage from "@/app/(app)/billing/course-payouts/[id]/page";
import MerchantCoursePayoutsPage from "@/app/(app)/billing/course-payouts/page";
import { getDb } from "@/lib/db";
import { createCourseTenant, type CourseTenant } from "@/test/course-settlement-fixture";

const db = getDb();

/** One locked July sale with a student's share, refunded in part in August. */
async function lockedSale(t: CourseTenant, amountCents: number) {
  const occurredAt = new Date("2026-07-10T00:00:00.000Z");
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `A2206-${randomUUID()}`, paymentMode: "platform", currency: "TWD", status: "paid",
      grossAmountCents: amountCents * 10, netAmountCents: amountCents * 10, occurredAt,
    },
  });
  const allocation = await db.courseCommissionAllocation.create({
    data: {
      vendorId: t.vendor.id, paymentTransactionId: payment.id, productId: t.product.id, recipientMembershipId: t.student.id, recipientRole: "promoter", policyVersion: 1,
      grossAmountCents: amountCents * 10, shareBps: 1_000, amountCents, currency: "TWD", deduplicationKey: randomUUID(),
    },
  });
  for (const entry of [{ entryType: "accrual" as const, amountCents }, { entryType: "refund" as const, amountCents: -1_200, settlementMonthKey: "2026-08" }]) {
    await db.courseCommissionLedgerEntry.create({
      data: { vendorId: t.vendor.id, courseCommissionAllocationId: allocation.id, deduplicationKey: randomUUID(), providerName: "demo", eventIdentity: randomUUID(), occurredAt, ...entry },
    });
  }
  await db.settlement.create({ data: { vendorId: t.vendor.id, monthKey: "2026-07", status: "locked", lockedAt: new Date(), coursePromoterPayer: "platform", coursePromoterShareCents: amountCents } });
  return db.coursePayout.create({
    data: { vendorId: t.vendor.id, recipientMembershipId: t.student.id, monthKey: "2026-07", recipientRole: "promoter", payer: "platform", commissionAmountCents: amountCents, finalAmountCents: amountCents },
  });
}

describe("course payout pages on PostgreSQL (A22-06)", { timeout: 60_000 }, () => {
  it("shows finance what each student can be paid, and what was recorded", async () => {
    const [payable, paid] = [await createCourseTenant(db, {}), await createCourseTenant(db, {})];
    const row = await lockedSale(payable, 70_000);
    const done = await lockedSale(paid, 80_000);
    await db.coursePayout.update({ where: { id: done.id }, data: { status: "paid", outcomeReference: `wire-${done.id}`, paidAt: new Date() } });
    const html = renderToStaticMarkup(await AdminCoursePayoutsPage({ searchParams: Promise.resolve({}) }));
    const card = html.split('data-testid="course-promoter-balance"').find((part) => part.includes(row.id))!;
    expect(card).toContain(`${payable.vendor.name} · 合成團隊`);
    expect(card).toContain("合成學生");
    expect(card).toContain("之後要扣的退款 NT$12");
    expect(card).toContain("記錄已匯款");
    expect(html).toContain(`wire-${done.id}`);
  });

  it("shows a merchant only its own rows, with the entries of that month and no form", async () => {
    const [own, other] = [await createCourseTenant(db, {}), await createCourseTenant(db, {})];
    const row = await lockedSale(own, 70_000), foreign = await lockedSale(other, 90_000);
    mocks.requireVendorFinance.mockResolvedValue({ vendor: own.vendor });
    const list = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(list).toContain(`/billing/course-payouts/${row.id}`);
    expect(list).not.toContain(foreign.id);
    expect(list).toContain("由平台付款");

    const detail = renderToStaticMarkup(await MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: row.id }) }));
    expect(detail).toContain("金額一致");
    expect(detail).toContain("分潤入帳");
    // The refund belongs to August.
    expect(detail).not.toContain("退款扣回");
    expect(list + detail).not.toContain("<form");
    await expect(MerchantCoursePayoutDetailPage({ params: Promise.resolve({ id: foreign.id }) })).rejects.toThrow("not_found");
  });

  it("adds up every unpaid student row of the merchant, not only the rows the list shows (review MINOR-4)", async () => {
    const t = await createCourseTenant(db, {});
    const months = Array.from({ length: 101 }, (_, index) => `${2001 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`);
    const row = (monthKey: string, payer: string, finalAmountCents: number) => ({
      vendorId: t.vendor.id, recipientMembershipId: t.student.id, monthKey, recipientRole: "promoter", payer, commissionAmountCents: finalAmountCents, finalAmountCents,
    });
    await db.coursePayout.createMany({ data: [...months.map((monthKey) => row(monthKey, "platform", 1_000)), row("2001-01", "merchant", 500), row("2001-02", "merchant", 500)] });
    await db.coursePayout.create({ data: { ...row("2001-03", "merchant", 0), recipientMembershipId: t.teacher.id, recipientRole: "content_owner", payer: "settlement", commissionAmountCents: 90_000, finalAmountCents: 90_000 } });
    mocks.requireVendorFinance.mockResolvedValue({ vendor: t.vendor });
    const html = renderToStaticMarkup(await MerchantCoursePayoutsPage());
    expect(html).toMatch(/學生分潤，平台待付<\/p><p[^>]*>NT\$1,010</u);
    expect(html).toMatch(/學生分潤累計，由商家付款<\/p><p[^>]*>NT\$10</u);
  });
});
