import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { buildCommissionDeduplicationKey } from "@/lib/affiliate-commission";
import { appendCommissionLedgerEntry } from "@/lib/affiliate-commission-accounting";
import { explainMissingAffiliateCommission } from "@/lib/affiliate-commission-expectation";
import { getDb } from "@/lib/db";
import { publishMerchantAffiliatePolicy } from "@/lib/merchant-affiliate-policy-service";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";
import { encodeAttributionCookie } from "@/lib/team-funnel-attribution";
import { POST as admitCheckout } from "./admission/route";
import { POST as checkout } from "./route";

// Owner rules 2026-12-29 (A22-04): no promoter commission on a course order, on
// the promoter's own purchase, or when the promoter was switched off before the
// payment. Admission, checkout, order, paid and refund events, commissions and
// ledger rows are real on PostgreSQL; only the per-IP limiter, outbound mail,
// e-invoicing and alerts are isolated. Synthetic data.
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

const ORIGIN = "http://127.0.0.1:31029";
const PRICE_CENTS = 100_000;
const db = getDb();
const vendorIds: string[] = [];
const userIds: string[] = [];
const shipping = { recipientName: "合成買家", phone: "0912345678", countryCode: "TW", postalCode: "100",
  administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-affiliate-commission-rules-db-secret-32-bytes");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  const ids = vendorIds.splice(0);
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: ids } } });
  await db.auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  // Append-only commission and snapshot rows can block a vendor delete; they
  // stay in the disposable database like the other payment DB tests leave them.
  for (const id of ids) await db.vendor.delete({ where: { id } }).catch(() => undefined);
  await db.user.deleteMany({ where: { id: { in: userIds.splice(0) } } }).catch(() => undefined);
});

async function tenant(rateBps: number) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "合成課程商家", slug: `course-rate-${key}`, email: `${key}@example.test`, betaFeatureGrants: ["courses"] } });
  vendorIds.push(vendor.id);
  return { vendor, promoter: await promoter(vendor.id, rateBps), course: await course(vendor.id) };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

function promoter(vendorId: string, commissionRateBps: number, code = `RATE${randomUUID().slice(0, 8).toUpperCase()}`) {
  return db.affiliate.create({ data: { vendorId, name: "合成推廣者", code, commissionRateBps, isActive: true } });
}

async function course(vendorId: string, split: { contentOwnerMembershipId: string; promoterShareBps: number } | null = null) {
  const product = await db.product.create({ data: { vendorId, name: "合成課程", slug: `course-${randomUUID()}`, priceCents: PRICE_CENTS,
    inventory: 10, fulfillmentTypeConfirmed: true, commerceDomain: "course", fulfillmentType: "course",
    ...(split ? { courseContentOwnerMembershipId: split.contentOwnerMembershipId, coursePromoterShareBps: split.promoterShareBps } : {}) } });
  const delivery = validateProductDeliveryDraft({ fulfillmentType: "course", isActive: true, title: "合成課程入口",
    destinationUrl: `https://delivery.example.test/course/${product.id}`, instructions: "付款後從學員中心進入。", hostConfirmed: true })!;
  const allowlist = await db.vendorDeliveryUrlAllowlist.create({ data: { vendorId, hostname: delivery.destinationHostname!,
    pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" } });
  const configId = randomUUID();
  await db.productDeliveryConfig.create({ data: { id: configId, vendorId, productId: product.id, allowlistId: allowlist.id,
    revision: 1, status: "active", fulfillmentType: "course", deliveryKind: delivery.deliveryKind, title: delivery.title,
    ...protectProductDeliveryConfig(delivery, { vendorId, productId: product.id, configId, revision: 1 }), activatedAt: new Date() } });
  return product;
}

function merchantProduct(vendorId: string, priceCents = PRICE_CENTS) {
  return db.product.create({ data: { vendorId, name: "合成商品", slug: `goods-${randomUUID()}`, priceCents, inventory: 10, fulfillmentTypeConfirmed: true } });
}

/** The signed click cookie of a buyer who arrived through this promoter's link. */
async function clickThrough(affiliate: { id: string; vendorId: string; code: string }) {
  const visitorId = `visitor-${randomUUID()}`;
  const click = await db.affiliateClick.create({ data: { vendorId: affiliate.vendorId, affiliateId: affiliate.id, referralCode: affiliate.code, visitorId, landingPath: "/" } });
  return { click, cookie: `celebratedeal_attribution=${encodeAttributionCookie({ clickId: click.id, visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=${visitorId}` };
}

function post(path: string, body: unknown, cookie: string) {
  return new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body),
    headers: { origin: ORIGIN, "content-type": "application/json", "x-celebratedeal-client": "web", cookie } });
}

type BuyInput = { vendorId: string; productId: string; cookie: string; physical?: boolean; orderBumpProductId?: string; buyerEmail?: string };

async function admit(input: BuyInput) {
  const response = await admitCheckout(post("/api/payments/checkout/admission", { vendorId: input.vendorId, productId: input.productId }, input.cookie));
  expect(response.status).toBe(200);
  const body = await response.json() as { admissionToken: string; idempotencyKey: string };
  const session = response.cookies.get(CHECKOUT_ADMISSION_COOKIE)!;
  return { ...body, sessionCookie: `${session.name}=${session.value}` };
}

function send(input: BuyInput, admission: Awaited<ReturnType<typeof admit>>) {
  return checkout(post("/api/payments/checkout", {
    vendorId: input.vendorId, productId: input.productId, admissionToken: admission.admissionToken, idempotencyKey: admission.idempotencyKey,
    buyer: { name: "合成買家", email: input.buyerEmail ?? "course-rate-buyer@example.test", phone: "0912345678" },
    ...(input.physical ? { shipping } : {}),
    ...(input.orderBumpProductId ? { orderBump: { productId: input.orderBumpProductId } } : {}),
  }, `${admission.sessionCookie}; ${input.cookie}`));
}

async function submit(input: BuyInput, admission: Awaited<ReturnType<typeof admit>>) {
  const response = await send(input, admission);
  expect(response.status).toBe(200);
  const { transactionId } = await response.json() as { transactionId: string };
  return db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
}

async function buy(input: BuyInput) {
  return submit(input, await admit(input));
}

async function buyCourse(t: Tenant, extra: Partial<BuyInput> = {}) {
  const { cookie } = await clickThrough(t.promoter);
  return buy({ vendorId: t.vendor.id, productId: t.course.id, cookie, ...extra });
}

type Payment = Awaited<ReturnType<typeof buy>>;

function paidEvent(payment: Payment, eventId = `paid-${randomUUID()}`) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventType: "paid", eventId, vendorId: payment.vendorId,
    orderNumber: payment.orderNumber, grossAmountCents: payment.grossAmountCents, currency: "TWD" });
}
function refundEvent(payment: Payment, eventType: "partially_refunded" | "refunded", refundAmountCents: number) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventType, eventId: `refund-${randomUUID()}`, vendorId: payment.vendorId,
    orderNumber: payment.orderNumber, refundAmountCents, currency: "TWD" });
}

function setRate(affiliateId: string, commissionRateBps: number) {
  return db.affiliate.update({ where: { id: affiliateId }, data: { commissionRateBps } });
}

/** [promoter, rate, amount, status] of every commission booked for this payment. */
async function booked(payment: Payment) {
  const rows = await db.affiliateCommission.findMany({ where: { vendorId: payment.vendorId, sourceId: payment.id } });
  return rows.map((row) => [row.affiliateId, row.commissionRateBps, row.commissionAmountCents, row.status]);
}
async function ledger(payment: Payment) {
  const rows = await db.affiliateCommissionLedgerEntry.findMany({ where: { vendorId: payment.vendorId, commission: { sourceId: payment.id } }, orderBy: { createdAt: "asc" } });
  return rows.map((row) => [row.entryType, row.amountCents]);
}
async function expectPaid(payment: Payment) {
  const row = await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id }, include: { primaryCommerceOrder: true } });
  expect([row.status, row.primaryCommerceOrder?.status]).toEqual(["paid", "paid"]);
}

/** The deal counter that decides the promoter's tier. */
async function soldQuantity(affiliateId: string) {
  return Number((await db.merchantAffiliateSalesCounter.findFirst({ where: { affiliateId } }))?.quantity ?? 0);
}
/** What the reconciliation page says about a payment without a commission. */
async function verdict(payment: Payment, referralCode: string) {
  const transaction = await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id }, include: { refunds: true } });
  return explainMissingAffiliateCommission(db, { vendorId: payment.vendorId, referralCode, transaction: { ...transaction, orderNumber: transaction.orderNumber! } });
}
async function account(vendorId: string, email = `${randomUUID()}@example.test`) {
  const user = await db.user.create({ data: { name: "合成成員", email, passwordHash: "disposable-test-only" } });
  userIds.push(user.id);
  return db.vendorMember.create({ data: { vendorId, userId: user.id } });
}
async function goodsTenant(rateBps = 1_000) {
  const t = await tenant(rateBps);
  const goods = await merchantProduct(t.vendor.id);
  const buyGoods = async (extra: Partial<BuyInput> = {}) => buyCourse(t, { productId: goods.id, physical: true, ...extra });
  return { ...t, goods, buyGoods };
}

describe("a course order pays no promoter commission", () => {
  it("books none for a course bought through a promoter's link, whatever is sent again", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    const event = paidEvent(payment);

    await processPaymentWebhook(event);
    await processPaymentWebhook(event);
    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
    expect(await verdict(payment, t.promoter.code)).toEqual({ state: "not_owed", detail: "課程訂單不另外付推廣佣金。" });
    // The promoter's link still counts as converted.
    expect(await db.affiliateClick.count({ where: { vendorId: t.vendor.id, convertedAt: { not: null } } })).toBe(1);
  });

  it("books none for a checkout that froze a course promoter rate before this rule", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata: { ...payment.metadata as Prisma.JsonObject,
      affiliateCommissionSnapshot: { affiliateId: t.promoter.id, commissionRateBps: 1_000 } } } });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
  });

  it("books none when the course is the order bump of a goods order", async () => {
    const t = await goodsTenant();
    const payment = await t.buyGoods({ orderBumpProductId: t.course.id });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
    expect(await soldQuantity(t.promoter.id)).toBe(0);
  });

  it("keeps instructor + team promoter = price", async () => {
    const t = await tenant(1_000);
    const c = await splitCourse(t);
    const payment = await c.buy();

    await processPaymentWebhook(paidEvent(payment));

    expect(await c.split(payment)).toEqual([[c.instructor.id, 80_000], [c.student.id, 20_000]]);
    expect(await booked(payment)).toEqual([]);
  });

  it("leaves a course commission booked before this rule alone and still reverses it on a refund", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await processPaymentWebhook(paidEvent(payment));
    const old = await db.affiliateCommission.create({ data: { vendorId: t.vendor.id, affiliateId: t.promoter.id, monthKey: "2026-12", sourceType: "webhook", sourceId: payment.id,
      deduplicationKey: buildCommissionDeduplicationKey({ affiliateId: t.promoter.id, sourceType: "webhook", sourceId: payment.id }), referralCode: t.promoter.code, orderNumber: payment.orderNumber,
      orderAmountCents: PRICE_CENTS, commissionBaseAmountCents: PRICE_CENTS, netReferenceAmountCents: PRICE_CENTS, commissionRateBps: 1_000, commissionAmountCents: 10_000, status: "pending" } });
    await db.$transaction((tx) => appendCommissionLedgerEntry(tx, { vendorId: t.vendor.id, affiliateCommissionId: old.id, entryType: "accrual", providerName: "demo", eventIdentity: `old-${payment.id}`, amountCents: 10_000, occurredAt: new Date() }));

    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    await processPaymentWebhook(refundEvent(payment, "refunded", PRICE_CENTS));

    expect(await ledger(payment)).toEqual([["accrual", 10_000], ["refund", -10_000]]);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "void"]]);
  });
});

/** A course of an instructor with a 20% team promoter (the student), bought through the student's link. */
async function splitCourse(t: Tenant, studentEmail?: string) {
  const team = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成團隊", slug: `team-${randomUUID()}` } });
  const join = async (email?: string) => db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: team.id, vendorMemberId: (await account(t.vendor.id, email)).id } });
  const instructor = await join();
  const student = await join(studentEmail);
  const other = await join();
  const product = await course(t.vendor.id, { contentOwnerMembershipId: instructor.id, promoterShareBps: 2_000 });
  const attribution = (promoterMembershipId: string) => ({ vendorId: t.vendor.id, teamId: team.id, leaderMembershipId: instructor.id, promoterMembershipId,
    contentOwnerMembershipId: instructor.id, source: "REFERRAL" as const });
  return {
    instructor, student, other, product, attribution,
    async buy(extra: Partial<BuyInput> = {}, promoterMembershipId = student.id) {
      const { click, cookie } = await clickThrough(t.promoter);
      await db.teamClickAttribution.create({ data: { ...attribution(promoterMembershipId), affiliateClickId: click.id } });
      return buy({ vendorId: t.vendor.id, productId: product.id, cookie, ...extra });
    },
    async split(payment: Payment) {
      const rows = await db.courseCommissionAllocation.findMany({ where: { vendorId: t.vendor.id, paymentTransactionId: payment.id }, orderBy: { amountCents: "desc" } });
      return rows.map((row) => [row.recipientMembershipId, row.amountCents]);
    },
  };
}

describe("the promoter's own purchase", () => {
  const SELF = { state: "not_owed", detail: "買家就是推廣者本人，不產生佣金。" };

  it.each([
    ["the contact e-mail", async (t: Tenant, email: string) => { await db.affiliate.update({ where: { id: t.promoter.id }, data: { contactEmail: `  ${email.toUpperCase()} ` } }); }],
    ["the portal account", async (t: Tenant, email: string) => {
      const member = await account(t.vendor.id, email);
      await db.affiliatePortalAccess.create({ data: { vendorId: t.vendor.id, affiliateId: t.promoter.id, vendorMemberId: member.id } });
    }],
    ["the team account", async (t: Tenant, email: string) => {
      const team = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成團隊", slug: `team-${randomUUID()}` } });
      await db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: team.id, vendorMemberId: (await account(t.vendor.id, email)).id, affiliateId: t.promoter.id } });
    }],
  ])("pays none and counts no sale when the buyer e-mail is %s; the order itself is unchanged", async (_name, bind) => {
    const t = await goodsTenant();
    const email = `self-${randomUUID()}@example.test`;
    await bind(t, email);
    const payment = await t.buyGoods({ buyerEmail: `Self${email.slice(4).toUpperCase()}` });
    const event = paidEvent(payment);

    await processPaymentWebhook(event);

    await expectPaid(payment);
    expect(payment.grossAmountCents).toBe(PRICE_CENTS);
    expect(await booked(payment)).toEqual([]);
    expect(await soldQuantity(t.promoter.id)).toBe(0);
    expect(await verdict(payment, t.promoter.code)).toEqual(SELF);

    // The first paid notice decided; nothing that changes afterwards books it later.
    await db.affiliate.update({ where: { id: t.promoter.id }, data: { contactEmail: null } });
    await db.affiliatePortalAccess.deleteMany({ where: { affiliateId: t.promoter.id } });
    await db.teamMembership.updateMany({ where: { affiliateId: t.promoter.id }, data: { affiliateId: null } });
    await processPaymentWebhook(event);
    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([]);
    expect(await verdict(payment, t.promoter.code)).toEqual(SELF);

    // A refund of an order without a commission has nothing to reverse.
    await processPaymentWebhook(refundEvent(payment, "partially_refunded", 40_000));
    await processPaymentWebhook(refundEvent(payment, "refunded", 60_000));
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("refunded");
    expect(await ledger(payment)).toEqual([]);
    // The next buyer's sale is the promoter's first.
    const next = await t.buyGoods();
    await processPaymentWebhook(paidEvent(next));
    expect(await booked(next)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await soldQuantity(t.promoter.id)).toBe(1);
  });

  it("answers the checkout of the promoter exactly like anybody else's", async () => {
    const t = await goodsTenant();
    const email = `self-${randomUUID()}@example.test`;
    await db.affiliate.update({ where: { id: t.promoter.id }, data: { contactEmail: email } });
    const shape = async (buyerEmail: string) => {
      const { cookie } = await clickThrough(t.promoter);
      const input = { vendorId: t.vendor.id, productId: t.goods.id, cookie, physical: true, buyerEmail };
      const response = await send(input, await admit(input));
      const body = await response.json() as Record<string, unknown>;
      const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: body.transactionId as string } });
      return { status: response.status, body: Object.keys(body).sort(), cookies: response.cookies.getAll().map((cookie) => cookie.name.replace(/_[0-9a-f]{32}$/u, "")).sort(), metadata: Object.keys(payment.metadata as object).sort(), amount: payment.grossAmountCents };
    };
    expect(await shape(email)).toEqual(await shape(`other-${randomUUID()}@example.test`));
  });

  it("still pays another buyer, and ignores the same e-mail at another merchant", async () => {
    const [t, other] = [await goodsTenant(), await goodsTenant()];
    const email = `self-${randomUUID()}@example.test`;
    // Same person, same name, but a promoter of the other merchant only.
    await db.affiliate.update({ where: { id: other.promoter.id }, data: { contactEmail: email } });
    const payment = await t.buyGoods({ buyerEmail: email });

    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });

  it("gives the whole course price to the instructor when the student buys it", async () => {
    const t = await tenant(0);
    const email = `student-${randomUUID()}@example.test`;
    const c = await splitCourse(t, email);
    const payment = await c.buy({ buyerEmail: email.toUpperCase() });

    await processPaymentWebhook(paidEvent(payment));
    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await c.split(payment)).toEqual([[c.instructor.id, PRICE_CENTS]]);
    expect(await db.teamConversionAttribution.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    await processPaymentWebhook(refundEvent(payment, "refunded", PRICE_CENTS));
    expect((await db.courseCommissionLedgerEntry.aggregate({ where: { vendorId: t.vendor.id }, _sum: { amountCents: true } }))._sum.amountCents).toBe(0);
  });

  it("does not hand the student's own purchase to an older promoter's click", async () => {
    const t = await tenant(0);
    const email = `student-${randomUUID()}@example.test`;
    const c = await splitCourse(t, email);
    const payment = await c.buy({ buyerEmail: email }, c.other.id);
    const form = await db.registrationForm.create({ data: { vendorId: t.vendor.id, name: "合成報名", slug: `form-${randomUUID()}`, headline: "合成報名", fields: [] } });
    const submission = await db.formSubmission.create({ data: { formId: form.id, name: "合成買家", email } });
    await db.teamLeadAttribution.create({ data: { ...c.attribution(c.student.id), formSubmissionId: submission.id } });
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata: { ...payment.metadata as Prisma.JsonObject, formSubmissionId: submission.id } } });

    await processPaymentWebhook(paidEvent(payment));

    expect(await c.split(payment)).toEqual([[c.instructor.id, PRICE_CENTS]]);
  });
});

describe("a promoter switched off before the payment", () => {
  const OFF = { state: "not_owed", detail: "推廣者在付款時已停用，不產生佣金。" };
  const setActive = (id: string, isActive: boolean) => db.affiliate.update({ where: { id }, data: { isActive } });

  it("earns nothing from terms frozen while active, also when switched on again before a repeated notice", async () => {
    const t = await goodsTenant();
    const payment = await t.buyGoods();
    await setActive(t.promoter.id, false);

    await processPaymentWebhook(paidEvent(payment));
    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
    expect(await soldQuantity(t.promoter.id)).toBe(0);

    await setActive(t.promoter.id, true);
    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([]);
    expect(await verdict(payment, t.promoter.code)).toEqual(OFF);
    await processPaymentWebhook(refundEvent(payment, "refunded", PRICE_CENTS));
    expect(await ledger(payment)).toEqual([]);
  });

  it("earns nothing on an older order without frozen terms either", async () => {
    const t = await tenant(1_000);
    const payment = await db.paymentTransaction.create({ data: { vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `OLD-${randomUUID()}`,
      currency: "TWD", status: "pending", grossAmountCents: PRICE_CENTS, netAmountCents: PRICE_CENTS, metadata: { referralCode: t.promoter.code } } });
    await setActive(t.promoter.id, false);
    await processPaymentWebhook(paidEvent(payment));
    await setActive(t.promoter.id, true);
    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([]);
    expect(await verdict(payment, t.promoter.code)).toEqual(OFF);
  });

  it("keeps the rate frozen at checkout and a commission that was already booked", async () => {
    const t = await goodsTenant();
    const payment = await t.buyGoods();
    await setRate(t.promoter.id, 3_000);
    await processPaymentWebhook(paidEvent(payment));
    await setActive(t.promoter.id, false);
    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await ledger(payment)).toEqual([["accrual", 10_000]]);
    expect(await soldQuantity(t.promoter.id)).toBe(1);
  });

  it("goods follow the promoter's own switch, not the team membership", async () => {
    const t = await goodsTenant();
    const team = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成團隊", slug: `team-${randomUUID()}` } });
    const membership = await db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: team.id, vendorMemberId: (await account(t.vendor.id)).id, affiliateId: t.promoter.id } });
    const payment = await t.buyGoods();
    await db.teamMembership.update({ where: { id: membership.id }, data: { status: "INACTIVE", leftAt: new Date(), affiliateId: null } });
    await processPaymentWebhook(paidEvent(payment));
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });

  it("gives a student none of the course price once their promoter account is switched off, also after it is switched on again (M-3)", async () => {
    const t = await tenant(1_000);
    const c = await splitCourse(t);
    // Not bound to a promoter account: the membership alone decides, as before.
    const unbound = await c.buy();
    await processPaymentWebhook(paidEvent(unbound));
    expect(await c.split(unbound)).toEqual([[c.instructor.id, 80_000], [c.student.id, 20_000]]);

    await db.teamMembership.update({ where: { id: c.student.id }, data: { affiliateId: t.promoter.id } });
    const [before, after] = [await c.buy(), await c.buy()];
    await processPaymentWebhook(paidEvent(before));
    await setActive(t.promoter.id, false);
    await processPaymentWebhook(paidEvent(after));
    await expectPaid(after);
    expect(await c.split(after)).toEqual([[c.instructor.id, PRICE_CENTS]]);
    expect(await db.teamConversionAttribution.count({ where: { vendorId: t.vendor.id, paymentTransactionId: after.id } })).toBe(0);

    await setActive(t.promoter.id, true);
    await processPaymentWebhook(paidEvent(after));
    await processPaymentWebhook(paidEvent(before));
    expect(await c.split(after)).toEqual([[c.instructor.id, PRICE_CENTS]]);
    expect(await c.split(before)).toEqual([[c.instructor.id, 80_000], [c.student.id, 20_000]]);
  });

  it("gives the whole course price to the instructor when the student left the team, and completes the payment", async () => {
    const t = await tenant(1_000);
    const c = await splitCourse(t);
    const payment = await c.buy();
    await db.teamMembership.update({ where: { id: c.student.id }, data: { status: "INACTIVE", leftAt: new Date() } });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await c.split(payment)).toEqual([[c.instructor.id, PRICE_CENTS]]);
  });

  it("completes the payment for the instructor when a stored team conversion names a student who has left", async () => {
    const t = await tenant(0);
    const c = await splitCourse(t);
    const payment = await c.buy();
    await db.teamConversionAttribution.create({ data: { ...c.attribution(c.student.id), paymentTransactionId: payment.id } });
    await db.teamMembership.update({ where: { id: c.student.id }, data: { status: "INACTIVE", leftAt: new Date() } });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await c.split(payment)).toEqual([[c.instructor.id, PRICE_CENTS]]);
  });
});

describe("a chargeback notice of an order that paid nobody (m-4)", () => {
  it.each(["dispute_opened", "dispute_released", "dispute_lost"] as const)("closes the %s notice and alerts finance once", async (eventType) => {
    const t = await goodsTenant();
    await db.affiliate.update({ where: { id: t.promoter.id }, data: { contactEmail: "course-rate-buyer@example.test" } });
    const payment = await t.buyGoods();
    await processPaymentWebhook(paidEvent(payment));
    const payload = PaymentWebhookPayload.parse({ provider: "demo", eventType, eventId: `dispute-${randomUUID()}`, disputeCaseId: "synthetic-case", vendorId: payment.vendorId, orderNumber: payment.orderNumber, currency: "TWD" });
    const event = await db.webhookEvent.create({ data: { vendorId: t.vendor.id, provider: "demo", eventId: payload.eventId, eventType, status: "received", payload: payload as Prisma.InputJsonObject } });
    monitoring.captureOperationalError.mockClear();

    await processPaymentWebhook(payload, event);

    expect((await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id } })).status).toBe("processed");
    await expectPaid(payment);
    expect(await ledger(payment)).toEqual([]);
    expect(monitoring.captureOperationalError.mock.calls).toEqual([[expect.any(Error),
      { source: "payment_webhook", operation: "dispute_without_commission", provider: "demo", status: eventType, webhookEventId: event.id, paymentTransactionId: payment.id },
      { level: "error", fingerprint: ["payment-dispute-without-commission", "demo"] }]]);
  });

  it("keeps a notice that comes before the paid one failing, so it is retried onto the commission (recheck R-m3)", async () => {
    const t = await goodsTenant();
    const payment = await t.buyGoods();
    const dispute = PaymentWebhookPayload.parse({ provider: "demo", eventType: "dispute_opened", eventId: `dispute-${randomUUID()}`, disputeCaseId: "synthetic-case", vendorId: payment.vendorId, orderNumber: payment.orderNumber, currency: "TWD" });
    monitoring.captureOperationalError.mockClear();

    await expect(processPaymentWebhook(dispute)).rejects.toThrow("dispute webhook 找不到對應的佣金或課程分潤 snapshot。");
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("pending");
    expect(monitoring.captureOperationalError).not.toHaveBeenCalled();

    await processPaymentWebhook(paidEvent(payment));
    await processPaymentWebhook(dispute);
    expect(await ledger(payment)).toEqual([["accrual", 10_000], ["dispute_opened", 0]]);
  });

  it("does not alert for an order whose commission takes the dispute", async () => {
    const t = await goodsTenant();
    const payment = await t.buyGoods();
    await processPaymentWebhook(paidEvent(payment));
    monitoring.captureOperationalError.mockClear();
    await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventType: "dispute_opened", eventId: randomUUID(), disputeCaseId: "synthetic-case", vendorId: payment.vendorId, orderNumber: payment.orderNumber, currency: "TWD" }));
    expect(await ledger(payment)).toEqual([["accrual", 10_000], ["dispute_opened", 0]]);
    expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
  });
});

describe("tenant and rate boundaries of a goods order", () => {
  it("never freezes or pays another tenant's promoter", async () => {
    const [a, b] = [await goodsTenant(), await goodsTenant()];
    // A buyer holding A's signed click checks out at B.
    const crossed = await buy({ vendorId: b.vendor.id, productId: b.goods.id, cookie: (await clickThrough(a.promoter)).cookie, physical: true });
    await processPaymentWebhook(paidEvent(crossed));
    await expectPaid(crossed);
    expect(await db.affiliateCommission.count({ where: { vendorId: { in: [a.vendor.id, b.vendor.id] } } })).toBe(0);
  });

  it("keeps each checkout with its own promoter and rate when the buyer switches links", async () => {
    const t = await goodsTenant();
    const second = await promoter(t.vendor.id, 2_000);
    const [first, switched] = [await clickThrough(t.promoter), await clickThrough(second)];
    const input = { vendorId: t.vendor.id, productId: t.goods.id, cookie: first.cookie, physical: true };
    const admission = await admit(input);
    const before = await submit(input, admission);
    // The same checkout resubmitted with the second promoter's link is a replay, not a re-attribution.
    expect((await submit({ ...input, cookie: switched.cookie }, admission)).id).toBe(before.id);
    const after = await buy({ ...input, cookie: switched.cookie });
    await setRate(t.promoter.id, 5_000);
    await setRate(second.id, 5_000);

    await processPaymentWebhook(paidEvent(before));
    await processPaymentWebhook(paidEvent(after));

    expect(await booked(before)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await booked(after)).toEqual([[second.id, 2_000, 20_000, "pending"]]);
  });

  it("uses the active goods policy, and none of it for a mixed order", async () => {
    const t = await goodsTenant();
    await db.vendor.update({ where: { id: t.vendor.id }, data: { enabledFeatureModules: { push: "affiliate_program" } } });
    const owner = await account(t.vendor.id);
    await publishMerchantAffiliatePolicy(db, { vendorId: t.vendor.id, userId: owner.userId }, { expectedRevision: 0,
      terms: { schemaVersion: 1, currency: "TWD", maxTotalBps: 10_000, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 2_500 }], uplines: [], productOverrides: [] } });
    const mixed = await t.buyGoods({ orderBumpProductId: t.course.id });
    const goodsOnly = await t.buyGoods();
    await processPaymentWebhook(paidEvent(mixed));
    await processPaymentWebhook(paidEvent(goodsOnly));
    expect(await booked(mixed)).toEqual([]);
    expect(await booked(goodsOnly)).toEqual([[t.promoter.id, 2_500, 25_000, "pending"]]);
  });
});
