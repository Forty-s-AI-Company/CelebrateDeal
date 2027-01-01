import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// C4-1 (money audit 2026-12-16, commission section) against PostgreSQL: a
// order without frozen terms, bought through a promoter whose commission works
// out to 0 cents, and a course split that rounds to 0. The legacy flat-rate path used to write a 0-cent accrual, which the
// ledger refuses, so the whole paid callback rolled back on every retry
// (money taken, order stuck pending). Payment, order, commission, course
// allocation and refund rows are real; all data is synthetic.
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { generatePaymentOrderNumber } from "@/lib/payment-order-number";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";

const db = getDb();
const vendorIds: string[] = [];
const userIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-zero-commission-db-test-secret-0123456789");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://zero-commission.example.test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  // Append-only commission and refund rows can block a vendor delete; they stay
  // in the disposable database like the other payment DB tests leave them.
  for (const vendorId of vendorIds.splice(0)) {
    await db.vendor.delete({ where: { id: vendorId } }).catch(() => undefined);
  }
  await db.user.deleteMany({ where: { id: { in: userIds.splice(0) } } }).catch(() => undefined);
});

type CourseSplit = { promoterShareBps: number };

/** A product with an active delivery, sold at `priceCents`, and a promoter at `commissionRateBps`: a course with `split`,
 * else a digital product, as a course order pays no promoter commission (A22-04). */
async function courseTenant(input: { priceCents: number; commissionRateBps: number; split?: CourseSplit }) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: "合成課程商家", slug: `zero-commission-${key}`, email: `zero-commission-${key}@example.test` },
  });
  vendorIds.push(vendor.id);

  const team = input.split ? await courseTeam(vendor.id, key) : null;
  const [commerceDomain, fulfillmentType] = input.split ? ["course", "course"] as const : ["merchant", "digital"] as const;
  const product = await db.product.create({
    data: {
      vendorId: vendor.id, name: "合成課程", slug: `zero-commission-course-${key}`, priceCents: input.priceCents, currency: "TWD",
      inventory: 10, isActive: true, commerceDomain, fulfillmentType, fulfillmentTypeConfirmed: true,
      ...(team && input.split ? { courseContentOwnerMembershipId: team.contentOwner.id, coursePromoterShareBps: input.split.promoterShareBps } : {}),
    },
  });
  const delivery = validateProductDeliveryDraft({
    fulfillmentType, isActive: true, title: "合成課程入口",
    destinationUrl: "https://delivery.example.com/course/zero-commission", instructions: "付款後從學員中心進入。", hostConfirmed: true,
  })!;
  const allowlist = await db.vendorDeliveryUrlAllowlist.create({
    data: { vendorId: vendor.id, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" },
  });
  const configId = randomUUID();
  await db.productDeliveryConfig.create({
    data: {
      id: configId, vendorId: vendor.id, productId: product.id, allowlistId: allowlist.id, revision: 1, status: "active",
      fulfillmentType, deliveryKind: delivery.deliveryKind, title: delivery.title,
      ...protectProductDeliveryConfig(delivery, { vendorId: vendor.id, productId: product.id, configId, revision: 1 }),
      activatedAt: new Date(),
    },
  });
  const affiliate = await db.affiliate.create({
    data: { vendorId: vendor.id, name: "合成推廣者", code: `ZERO${key.slice(0, 8).toUpperCase()}`, commissionRateBps: input.commissionRateBps, isActive: true },
  });
  return { vendor, product, affiliate, team };
}
type CourseTenant = Awaited<ReturnType<typeof courseTenant>>;

/** A sales team with content owner F and promoter G, as the course F/G split needs. */
async function courseTeam(vendorId: string, key: string) {
  const salesTeam = await db.salesTeam.create({ data: { vendorId, name: "合成團隊", slug: `zero-commission-team-${key}` } });
  const membership = async (label: string) => {
    const user = await db.user.create({
      data: { name: `合成成員 ${label}`, email: `zero-commission-${label}-${key}@example.test`, passwordHash: "disposable-test-only" },
    });
    userIds.push(user.id);
    const member = await db.vendorMember.create({ data: { vendorId, userId: user.id, role: "member" } });
    return db.teamMembership.create({ data: { vendorId, teamId: salesTeam.id, vendorMemberId: member.id } });
  };
  const contentOwner = await membership("f");
  const promoter = await membership("g");
  return { salesTeam, contentOwner, promoter };
}

/** The checkout route's writer: signed click, frozen referral and course split, pending payment and order. */
async function checkout(t: CourseTenant) {
  const click = await db.affiliateClick.create({
    data: { vendorId: t.vendor.id, affiliateId: t.affiliate.id, referralCode: t.affiliate.code, visitorId: randomUUID(), landingPath: "/" },
  });
  if (t.team) {
    await db.teamClickAttribution.create({
      data: {
        vendorId: t.vendor.id, teamId: t.team.salesTeam.id, affiliateClickId: click.id,
        leaderMembershipId: t.team.contentOwner.id, promoterMembershipId: t.team.promoter.id, contentOwnerMembershipId: t.team.contentOwner.id,
        source: "REFERRAL", referralCode: t.affiliate.code,
      },
    });
  }
  const coursePolicySnapshot = t.team && t.product.coursePromoterShareBps !== null
    ? { productId: t.product.id, contentOwnerMembershipId: t.team.contentOwner.id, promoterShareBps: t.product.coursePromoterShareBps, policyVersion: t.product.coursePolicyVersion }
    : undefined;
  const orderNumber = generatePaymentOrderNumber();
  const checkoutIdempotencyKey = randomUUID();
  const tradeNo = `TRADE-${randomUUID().slice(0, 12)}`;
  const amount = t.product.priceCents;
  const transaction = await createReservedPaymentTransaction({
    vendorId: t.vendor.id,
    productId: t.product.id,
    checkoutIdempotencyKey,
    transactionData: {
      vendorId: t.vendor.id, purpose: "buyer_order", checkoutIdempotencyKey, providerName: "payuni", orderNumber, providerTradeNo: tradeNo,
      paymentMode: "platform", grossAmountCents: amount, netAmountCents: amount, currency: "TWD", status: "pending",
      metadata: {
        productId: t.product.id, productName: t.product.name, referralCode: t.affiliate.code, affiliateClickId: click.id,
        ...(coursePolicySnapshot ? { coursePolicySnapshot } : {}),
      },
    },
    createCommerceOrder: async (tx, payment) => {
      await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId: t.product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: amount, currency: "TWD", buyer: { name: "合成學員", email: "zero-commission-buyer@example.test" }, shipping: null,
      });
    },
  });
  return { transactionId: transaction.id, orderNumber, tradeNo, amount, clickId: click.id };
}
type Checkout = Awaited<ReturnType<typeof checkout>>;

function paid(t: CourseTenant, c: Checkout, eventId = `${c.tradeNo}:1`) {
  return PaymentWebhookPayload.parse({
    provider: "payuni", eventId, eventType: "paid", vendorId: t.vendor.id, orderNumber: c.orderNumber,
    providerTradeNo: c.tradeNo, grossAmountCents: c.amount, currency: "TWD",
  });
}

function fullRefund(t: CourseTenant, c: Checkout) {
  return PaymentWebhookPayload.parse({
    provider: "payuni", eventId: `refund-${randomUUID()}`, eventType: "refunded", vendorId: t.vendor.id, orderNumber: c.orderNumber,
    providerTradeNo: c.tradeNo, refundAmountCents: c.amount, currency: "TWD",
  });
}

async function state(t: CourseTenant, c: Checkout) {
  const [transaction, order, commissions, ledger, click] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id: c.transactionId } }),
    db.commerceOrder.findFirstOrThrow({ where: { vendorId: t.vendor.id, primaryPaymentTransactionId: c.transactionId } }),
    db.affiliateCommission.findMany({ where: { vendorId: t.vendor.id } }),
    db.affiliateCommissionLedgerEntry.findMany({ where: { vendorId: t.vendor.id }, orderBy: { createdAt: "asc" } }),
    db.affiliateClick.findUniqueOrThrow({ where: { id: c.clickId } }),
  ]);
  return { transaction, order, commissions, ledger, click };
}

describe("C4-1 legacy commission that works out to 0 cents", () => {
  it("completes the payment of a 0% promoter without a commission row or ledger entry, and on a resend", async () => {
    const t = await courseTenant({ priceCents: 120_000, commissionRateBps: 0 });
    const c = await checkout(t);

    await processPaymentWebhook(paid(t, c));

    const after = await state(t, c);
    expect(after.transaction.status).toBe("paid");
    expect(after.order.status).toBe("paid");
    expect(after.commissions).toEqual([]);
    expect(after.ledger).toEqual([]);
    // The attribution itself still converts; only the money is zero.
    expect(after.click.convertedAt).not.toBeNull();

    // A provider resend and a reconciliation retry with another event id read back the same result.
    await processPaymentWebhook(paid(t, c));
    await processPaymentWebhook(paid(t, c, `${c.tradeNo}:retry`));
    const retried = await state(t, c);
    expect(retried.transaction.status).toBe("paid");
    expect(retried.commissions).toEqual([]);
    expect(retried.ledger).toEqual([]);
  });

  it("completes the payment when a low rate rounds the commission to 0 cents", async () => {
    // NT$1 at 0.49%: round(100 × 49 / 10000) = round(0.49) = 0.
    const t = await courseTenant({ priceCents: 100, commissionRateBps: 49 });
    const c = await checkout(t);

    await processPaymentWebhook(paid(t, c));

    const after = await state(t, c);
    expect(after.transaction.status).toBe("paid");
    expect(after.order.status).toBe("paid");
    expect(after.commissions).toEqual([]);
    expect(after.ledger).toEqual([]);
  });

  it("refunds a zero-commission payment in full as usual", async () => {
    const t = await courseTenant({ priceCents: 120_000, commissionRateBps: 0 });
    const c = await checkout(t);
    await processPaymentWebhook(paid(t, c));

    await processPaymentWebhook(fullRefund(t, c));

    const after = await state(t, c);
    expect(after.transaction).toMatchObject({ status: "refunded", refundedAmountCents: c.amount });
    expect(after.order.status).toBe("refunded");
    expect(await db.refundRecord.findMany({ where: { vendorId: t.vendor.id, paymentTransactionId: c.transactionId }, select: { refundAmountCents: true, status: true } }))
      .toEqual([{ refundAmountCents: c.amount, status: "processed" }]);
    expect(after.commissions).toEqual([]);
    expect(after.ledger).toEqual([]);
  });

  it("still accrues and reverses a positive legacy commission", async () => {
    // Just above the rounding edge: round(100 × 50 / 10000) = round(0.5) = 1.
    const edge = await courseTenant({ priceCents: 100, commissionRateBps: 50 });
    const edgeCheckout = await checkout(edge);
    await processPaymentWebhook(paid(edge, edgeCheckout));
    expect((await state(edge, edgeCheckout)).commissions).toEqual([
      expect.objectContaining({ affiliateId: edge.affiliate.id, commissionRateBps: 50, commissionAmountCents: 1, status: "pending" }),
    ]);

    const t = await courseTenant({ priceCents: 120_000, commissionRateBps: 1_000 });
    const c = await checkout(t);
    await processPaymentWebhook(paid(t, c));
    await processPaymentWebhook(paid(t, c, `${c.tradeNo}:retry`));

    const after = await state(t, c);
    expect(after.transaction.status).toBe("paid");
    expect(after.commissions).toEqual([
      expect.objectContaining({ affiliateId: t.affiliate.id, sourceId: c.transactionId, commissionRateBps: 1_000, commissionAmountCents: 12_000, status: "pending" }),
    ]);
    expect(after.ledger.map((entry) => [entry.entryType, entry.amountCents])).toEqual([["accrual", 12_000]]);

    await processPaymentWebhook(fullRefund(t, c));
    const refunded = await state(t, c);
    expect(refunded.transaction.status).toBe("refunded");
    expect(refunded.commissions).toEqual([expect.objectContaining({ status: "void" })]);
    expect(refunded.ledger.map((entry) => [entry.entryType, entry.amountCents])).toEqual([["accrual", 12_000], ["refund", -12_000]]);
  });
});

describe("C4-1 course F/G split where one side rounds to 0 cents", () => {
  async function allocations(t: CourseTenant, c: Checkout) {
    const rows = await db.courseCommissionAllocation.findMany({ where: { vendorId: t.vendor.id, paymentTransactionId: c.transactionId } });
    const ledger = await db.courseCommissionLedgerEntry.findMany({ where: { vendorId: t.vendor.id }, orderBy: { createdAt: "asc" } });
    return { rows, ledger };
  }

  it("gives F the whole NT$1 payment when G's 0.49% rounds to 0, and refunds it in full", async () => {
    const t = await courseTenant({ priceCents: 100, commissionRateBps: 0, split: { promoterShareBps: 49 } });
    const c = await checkout(t);

    await processPaymentWebhook(paid(t, c));

    const after = await state(t, c);
    expect(after.transaction.status).toBe("paid");
    expect(after.order.status).toBe("paid");
    expect(after.commissions).toEqual([]);
    const course = await allocations(t, c);
    expect(course.rows).toEqual([expect.objectContaining({
      recipientMembershipId: t.team!.contentOwner.id, recipientRole: "content_owner", shareBps: 10_000, amountCents: 100, grossAmountCents: 100,
    })]);
    expect(course.ledger.map((entry) => [entry.entryType, entry.amountCents])).toEqual([["accrual", 100]]);

    await processPaymentWebhook(paid(t, c, `${c.tradeNo}:retry`));
    expect((await allocations(t, c)).rows).toHaveLength(1);

    await processPaymentWebhook(fullRefund(t, c));
    expect((await state(t, c)).transaction.status).toBe("refunded");
    expect((await allocations(t, c)).ledger.map((entry) => [entry.entryType, entry.amountCents])).toEqual([["accrual", 100], ["refund", -100]]);
  });

  it("gives G the whole NT$1 payment when F's share rounds to 0", async () => {
    const t = await courseTenant({ priceCents: 100, commissionRateBps: 0, split: { promoterShareBps: 9_951 } });
    const c = await checkout(t);

    await processPaymentWebhook(paid(t, c));

    expect((await state(t, c)).transaction.status).toBe("paid");
    expect((await allocations(t, c)).rows).toEqual([expect.objectContaining({
      recipientMembershipId: t.team!.promoter.id, recipientRole: "promoter", shareBps: 10_000, amountCents: 100,
    })]);
  });
});
