import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Owner rule 2026-12-19 (review R1/R2): a course payment only adopts a team
// attribution whose content owner is the instructor frozen in the checkout's
// course policy snapshot and whose promoter is still an ACTIVE member of that
// team. Otherwise no team conversion is created and the whole course revenue
// goes to the instructor; the payment itself must always complete.
//
// The checkout writer (reservation + canonical order) and the provider-paid
// callback (processPaymentWebhook) are real and run against the disposable
// PostgreSQL database. Only the post-commit e-mail dispatch hook is replaced.
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: vi.fn(),
}));

import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { coursePolicySnapshotFromProduct } from "@/lib/course-policy-snapshot";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";

const db = getDb();
const vendorIds: string[] = [];
const planIds: string[] = [];
const userIds: string[] = [];
const PRICE_CENTS = 100_000;

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "ci-csrf-fixture-32-bytes-safe-key");
  vi.stubEnv("JOB_SECRET", "ci-job-secret-123456");
});

afterEach(async () => {
  const vendors = vendorIds.splice(0);
  // Team rows reference memberships and vendor members with ON DELETE
  // RESTRICT, so they go before the vendor cascade.
  await db.courseCommissionLedgerEntry.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.courseCommissionAllocation.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.teamConversionAttribution.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.teamClickAttribution.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.teamLeadAttribution.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.commerceOrder.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.product.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.teamMembership.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: planIds.splice(0) } } });
  await db.user.deleteMany({ where: { id: { in: userIds.splice(0) } } });
  vi.unstubAllEnvs();
});

async function member(vendorId: string, teamId: string, label: string) {
  const key = randomUUID();
  const user = await db.user.create({ data: { name: `${label} ${key.slice(0, 6)}`, email: `${label.toLowerCase()}-${key}@example.test`, passwordHash: "synthetic-only" } });
  userIds.push(user.id);
  const vendorMember = await db.vendorMember.create({ data: { vendorId, userId: user.id } });
  return db.teamMembership.create({ data: { vendorId, teamId, vendorMemberId: vendorMember.id } });
}

/** One merchant with one team: instructors A and B and promoter G. */
async function tenant(label: string) {
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `Fallback ${label}`, code: `fallback-${key}`, monthlyPriceCents: 100_000 } });
  planIds.push(plan.id);
  const vendor = await db.vendor.create({
    data: {
      name: `Fallback ${label}`,
      slug: `fallback-${label.toLowerCase()}-${key}`,
      email: `fallback-${key}@example.test`,
      subscriptions: { create: { planId: plan.id, paymentMode: "platform", status: "active" } },
    },
  });
  vendorIds.push(vendor.id);
  const team = await db.salesTeam.create({ data: { vendorId: vendor.id, name: `Team ${label}`, slug: `team-${key}` } });
  const instructorA = await member(vendor.id, team.id, "InstructorA");
  const instructorB = await member(vendor.id, team.id, "InstructorB");
  const promoter = await member(vendor.id, team.id, "Promoter");
  return { vendor, team, instructorA, instructorB, promoter };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function deliverableProduct(vendorId: string, input: { kind: "course"; contentOwnerMembershipId: string } | { kind: "digital" }) {
  const key = randomUUID();
  const fulfillmentType = input.kind === "course" ? "course" : "digital";
  const product = await db.product.create({
    data: {
      vendorId,
      name: `合成${input.kind === "course" ? "課程" : "數位商品"} ${key.slice(0, 6)}`,
      slug: `${input.kind}-${key}`,
      priceCents: PRICE_CENTS,
      currency: "TWD",
      inventory: 5,
      isActive: true,
      commerceDomain: input.kind === "course" ? "course" : "merchant",
      fulfillmentType,
      fulfillmentTypeConfirmed: true,
      ...(input.kind === "course" ? {
        courseContentOwnerMembershipId: input.contentOwnerMembershipId,
        coursePromoterShareBps: 2_000,
        coursePolicyVersion: 1,
      } : {}),
    },
  });
  const delivery = validateProductDeliveryDraft({
    fulfillmentType, isActive: true, title: "合成交付",
    destinationUrl: `https://delivery.example.com/${input.kind}/content`, instructions: "付款後從學員中心進入。", hostConfirmed: true,
  })!;
  const allowlist = await db.vendorDeliveryUrlAllowlist.findFirst({ where: { vendorId, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix! } })
    ?? await db.vendorDeliveryUrlAllowlist.create({
      data: { vendorId, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" },
    });
  const configId = randomUUID();
  await db.productDeliveryConfig.create({
    data: {
      id: configId, vendorId, productId: product.id, allowlistId: allowlist.id, revision: 1, status: "active", fulfillmentType,
      deliveryKind: delivery.deliveryKind, title: delivery.title,
      ...protectProductDeliveryConfig(delivery, { vendorId, productId: product.id, configId, revision: 1 }),
      activatedAt: new Date(),
    },
  });
  return product;
}

type AttributionPeople = { teamId: string; leaderMembershipId: string; promoterMembershipId: string; contentOwnerMembershipId: string };

async function clickAttribution(vendorId: string, people: AttributionPeople) {
  const click = await db.affiliateClick.create({ data: { vendorId, visitorId: `visitor-${randomUUID()}`, landingPath: "/p/synthetic" } });
  await db.teamClickAttribution.create({ data: { vendorId, affiliateClickId: click.id, source: "REFERRAL", ...people } });
  return click.id;
}

async function leadAttribution(vendorId: string, people: AttributionPeople) {
  const key = randomUUID();
  const form = await db.registrationForm.create({ data: { vendorId, name: "合成報名", slug: `fallback-form-${key}`, headline: "合成報名", fields: [] } });
  const submission = await db.formSubmission.create({ data: { formId: form.id, name: "合成買家", email: `buyer-${key}@example.test` } });
  const lead = await db.teamLeadAttribution.create({ data: { vendorId, formSubmissionId: submission.id, source: "REFERRAL", ...people } });
  return { formSubmissionId: submission.id, leadAttributionId: lead.id };
}

async function checkout(vendorId: string, product: Awaited<ReturnType<typeof deliverableProduct>>, attribution: { affiliateClickId?: string; formSubmissionId?: string }) {
  const orderNumber = `FALLBACK-${randomUUID()}`;
  const checkoutIdempotencyKey = randomUUID();
  const coursePolicySnapshot = coursePolicySnapshotFromProduct(product);
  const transaction = await createReservedPaymentTransaction({
    vendorId,
    productId: product.id,
    checkoutIdempotencyKey,
    transactionData: {
      vendorId, checkoutIdempotencyKey, providerName: "demo", orderNumber,
      grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, currency: "TWD", status: "pending",
      metadata: {
        productId: product.id,
        ...(coursePolicySnapshot ? { coursePolicySnapshot } : {}),
        ...attribution,
      },
    },
    createCommerceOrder: async (tx, payment) => {
      await createCommerceOrderForCheckout(tx, {
        vendorId, productId: product.id, orderNumber, checkoutIdempotencyKey, paymentTransactionId: payment.id,
        totalAmountCents: PRICE_CENTS, currency: "TWD", buyer: { name: "合成買家", email: `buyer-${randomUUID()}@example.test` }, shipping: null,
      });
    },
  });
  return { transactionId: transaction.id, orderNumber };
}

function paidEvent(vendorId: string, orderNumber: string, eventId = `fallback-paid-${randomUUID()}`) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventType: "paid", eventId, vendorId, orderNumber, grossAmountCents: PRICE_CENTS, currency: "TWD" });
}

async function outcome(vendorId: string, transactionId: string) {
  const [transaction, order, conversions, allocations] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } }),
    db.commerceOrder.findFirstOrThrow({ where: { vendorId, primaryPaymentTransactionId: transactionId }, include: { items: { include: { entitlement: true } } } }),
    db.teamConversionAttribution.findMany({ where: { paymentTransactionId: transactionId } }),
    db.courseCommissionAllocation.findMany({ where: { paymentTransactionId: transactionId }, orderBy: { recipientRole: "asc" } }),
  ]);
  return { transaction, order, conversions, allocations };
}

function expectPaidAndDelivered(result: Awaited<ReturnType<typeof outcome>>) {
  expect(result.transaction.status).toBe("paid");
  expect(result.order.status).toBe("paid");
  expect(result.order.items.map((item) => item.entitlement?.status)).toEqual(["granted"]);
}

function expectWholeRevenueTo(result: Awaited<ReturnType<typeof outcome>>, instructorMembershipId: string) {
  expect(result.conversions).toEqual([]);
  expect(result.allocations).toEqual([
    expect.objectContaining({
      recipientMembershipId: instructorMembershipId,
      recipientRole: "content_owner",
      shareBps: 10_000,
      amountCents: PRICE_CENTS,
      teamConversionAttributionId: null,
    }),
  ]);
}

function people(t: Tenant, contentOwnerMembershipId: string, promoterMembershipId = t.promoter.id): AttributionPeople {
  return { teamId: t.team.id, leaderMembershipId: contentOwnerMembershipId, promoterMembershipId, contentOwnerMembershipId };
}

describe("course payment team attribution fallback (PostgreSQL)", () => {
  it("control: a matching instructor and active promoter keep the F/G split", async () => {
    const t = await tenant("Control");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expect(result.conversions).toEqual([
      expect.objectContaining({ vendorId: t.vendor.id, contentOwnerMembershipId: t.instructorB.id, promoterMembershipId: t.promoter.id, leadAttributionId: null }),
    ]);
    expect(result.allocations).toEqual([
      expect.objectContaining({ recipientMembershipId: t.instructorB.id, recipientRole: "content_owner", shareBps: 8_000, amountCents: 80_000, teamConversionAttributionId: result.conversions[0]!.id }),
      expect.objectContaining({ recipientMembershipId: t.promoter.id, recipientRole: "promoter", shareBps: 2_000, amountCents: 20_000, teamConversionAttributionId: result.conversions[0]!.id }),
    ]);
  });

  it("R1: a click for instructor A does not attach to a course of instructor B", async () => {
    const t = await tenant("R1");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorA.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expectWholeRevenueTo(result, t.instructorB.id);
  });

  it("R1 variant: a mismatched lead falls back to a matching click", async () => {
    const t = await tenant("R1Lead");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const { formSubmissionId } = await leadAttribution(t.vendor.id, people(t, t.instructorA.id));
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { formSubmissionId, affiliateClickId });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expect(result.conversions).toEqual([
      expect.objectContaining({ leadAttributionId: null, contentOwnerMembershipId: t.instructorB.id, promoterMembershipId: t.promoter.id }),
    ]);
    expect(result.allocations.map((allocation) => [allocation.recipientMembershipId, allocation.amountCents])).toEqual([
      [t.instructorB.id, 80_000],
      [t.promoter.id, 20_000],
    ]);

    // A later paid event still meets the mismatched lead first; the committed
    // click conversion must be accepted, not rejected as an identity conflict.
    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));
    const replayed = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(replayed);
    expect(replayed.conversions).toEqual(result.conversions);
    expect(replayed.allocations).toEqual(result.allocations);
  });

  it("R2: a promoter who left the team before payment gets nothing and the instructor takes all", async () => {
    const t = await tenant("R2Left");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });
    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { leftAt: new Date() } });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expectWholeRevenueTo(result, t.instructorB.id);
  });

  it("R2: a promoter who rejoins after payment does not gain a conversion on a later paid event", async () => {
    const t = await tenant("R2Rejoin");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });
    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { status: "INACTIVE", leftAt: new Date() } });
    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));
    const first = await outcome(t.vendor.id, payment.transactionId);
    expectWholeRevenueTo(first, t.instructorB.id);

    // Rejoining reuses the same membership id (team-membership-actions).
    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { status: "ACTIVE", leftAt: null } });
    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const replayed = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(replayed);
    expectWholeRevenueTo(replayed, t.instructorB.id);
    expect(replayed.allocations).toEqual(first.allocations);
  });

  it("R2: a deactivated promoter gets nothing and the instructor takes all", async () => {
    const t = await tenant("R2Inactive");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const { formSubmissionId } = await leadAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { formSubmissionId });
    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { status: "INACTIVE" } });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expectWholeRevenueTo(result, t.instructorB.id);
  });

  it("replays keep the committed attribution even after the promoter leaves", async () => {
    const t = await tenant("Replay");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });
    const paid = paidEvent(t.vendor.id, payment.orderNumber);
    await processPaymentWebhook(paid);
    const first = await outcome(t.vendor.id, payment.transactionId);
    expect(first.allocations).toHaveLength(2);

    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { status: "INACTIVE", leftAt: new Date() } });
    await processPaymentWebhook(paid);
    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const replayed = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(replayed);
    expect(replayed.conversions).toEqual(first.conversions);
    expect(replayed.allocations).toEqual(first.allocations);
    expect(await db.courseCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id, courseCommissionAllocationId: { in: first.allocations.map((allocation) => allocation.id) } } })).toBe(2);
  });

  it("replays a fallback payment without creating a team conversion later", async () => {
    const t = await tenant("ReplayFallback");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorA.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId });
    const paid = paidEvent(t.vendor.id, payment.orderNumber);

    await processPaymentWebhook(paid);
    await processPaymentWebhook(paid);
    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expectWholeRevenueTo(result, t.instructorB.id);
  });

  it("never adopts another merchant's team attribution", async () => {
    const t = await tenant("Home");
    const other = await tenant("Other");
    const product = await deliverableProduct(t.vendor.id, { kind: "course", contentOwnerMembershipId: t.instructorB.id });
    const foreignClickId = await clickAttribution(other.vendor.id, people(other, other.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { affiliateClickId: foreignClickId });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expectWholeRevenueTo(result, t.instructorB.id);
    expect(await db.teamConversionAttribution.count({ where: { vendorId: other.vendor.id } })).toBe(0);
  });

  it("non-course products keep the existing attribution behaviour", async () => {
    const t = await tenant("Merchant");
    const product = await deliverableProduct(t.vendor.id, { kind: "digital" });
    // Neither the instructor nor the promoter's membership gates a non-course
    // conversion: the lead wins over the click and a departed promoter still
    // gets the team conversion, exactly as before.
    const lead = await leadAttribution(t.vendor.id, people(t, t.instructorA.id));
    const affiliateClickId = await clickAttribution(t.vendor.id, people(t, t.instructorB.id));
    const payment = await checkout(t.vendor.id, product, { formSubmissionId: lead.formSubmissionId, affiliateClickId });
    await db.teamMembership.update({ where: { id: t.promoter.id }, data: { status: "INACTIVE", leftAt: new Date() } });

    await processPaymentWebhook(paidEvent(t.vendor.id, payment.orderNumber));

    const result = await outcome(t.vendor.id, payment.transactionId);
    expectPaidAndDelivered(result);
    expect(result.conversions).toEqual([
      expect.objectContaining({ leadAttributionId: lead.leadAttributionId, contentOwnerMembershipId: t.instructorA.id, promoterMembershipId: t.promoter.id }),
    ]);
    expect(result.allocations).toEqual([]);
  });
});
