import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { issueBuyerSupportGrant } from "@/lib/buyer-support-access";
import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { getDb } from "@/lib/db";
import { createDiscountCode, parseDiscountCodeForm } from "@/lib/discount-code-admin";
import { releaseExpiredInventoryReservations } from "@/lib/inventory-reservations";
import { publishMerchantAffiliatePolicy } from "@/lib/merchant-affiliate-policy-service";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { issuePostPurchaseCheckoutToken } from "@/lib/post-purchase-upsell";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";
import { encodeAttributionCookie } from "@/lib/team-funnel-attribution";
import { retryWebhookEvent } from "@/lib/webhook-retry";
import { POST as admitCheckout } from "./admission/route";
import { POST as checkout } from "./route";

// PAY-10: a course order's promoter commission uses the rate of the checkout,
// not the rate when the payment is booked. Admission, checkout, order, paid
// and refund events, commissions and ledger rows are real on PostgreSQL; only
// the per-IP limiter, outbound mail, e-invoicing and alerts are isolated. Synthetic data.
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

const ORIGIN = "http://127.0.0.1:31029";
const SNAPSHOT_KEY = "affiliateCommissionSnapshot";
const PRICE_CENTS = 100_000;
const db = getDb();
const vendorIds: string[] = [];
const userIds: string[] = [];
const shipping = { recipientName: "合成買家", phone: "0912345678", countryCode: "TW", postalCode: "100",
  administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

beforeEach(() => {
  monitoring.captureOperationalError.mockReset();
  vi.stubEnv("CSRF_SECRET", "synthetic-course-commission-rate-db-secret-over-32-bytes");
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

type BuyInput = { vendorId: string; productId: string; cookie: string; physical?: boolean; orderBumpProductId?: string; discountCode?: string; postPurchaseToken?: string; extra?: Record<string, unknown> };

async function admit(input: BuyInput) {
  const response = await admitCheckout(post("/api/payments/checkout/admission", { vendorId: input.vendorId, productId: input.productId,
    ...(input.postPurchaseToken ? { postPurchaseToken: input.postPurchaseToken } : {}) }, input.cookie));
  expect(response.status).toBe(200);
  const body = await response.json() as { admissionToken: string; idempotencyKey: string };
  const session = response.cookies.get(CHECKOUT_ADMISSION_COOKIE)!;
  return { ...body, sessionCookie: `${session.name}=${session.value}` };
}

function send(input: BuyInput, admission: Awaited<ReturnType<typeof admit>>) {
  return checkout(post("/api/payments/checkout", {
    vendorId: input.vendorId, productId: input.productId, admissionToken: admission.admissionToken, idempotencyKey: admission.idempotencyKey,
    buyer: { name: "合成買家", email: "course-rate-buyer@example.test", phone: "0912345678" },
    ...(input.physical ? { shipping } : {}),
    ...(input.orderBumpProductId ? { orderBump: { productId: input.orderBumpProductId } } : {}),
    ...(input.discountCode ? { discountCode: input.discountCode } : {}),
    ...(input.postPurchaseToken ? { postPurchaseToken: input.postPurchaseToken } : {}),
    ...input.extra,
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

function metadataOf(payment: Payment) {
  return payment.metadata as Prisma.JsonObject;
}
/** Replaces (or, with undefined, removes) the stored snapshot, e.g. to reproduce a checkout created before this feature. */
async function storeSnapshot(payment: Payment, snapshot?: Prisma.JsonValue) {
  const metadata = { ...metadataOf(payment) };
  delete metadata[SNAPSHOT_KEY];
  await db.paymentTransaction.update({ where: { id: payment.id },
    data: { metadata: { ...metadata, ...(snapshot === undefined ? {} : { [SNAPSHOT_KEY]: snapshot }) } as Prisma.InputJsonObject } });
}

describe("course order promoter rate is the rate of the checkout (PAY-10)", () => {
  it.each([3_000, 200, 0])("keeps the checkout's 1000 bps when the merchant sets %i bps before the payment is booked", async (laterRate) => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    expect(metadataOf(payment)[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: 1_000 });
    await setRate(t.promoter.id, laterRate);

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await ledger(payment)).toEqual([["accrual", 10_000]]);
    // The next checkout uses the new rate.
    expect(metadataOf(await buyCourse(t))[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: laterRate });
  });

  it("keeps a 0% checkout at zero after the rate is raised, also when the paid notice is sent again", async () => {
    const t = await tenant(0);
    const payment = await buyCourse(t);
    expect(metadataOf(payment)[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: 0 });
    await setRate(t.promoter.id, 2_000);

    await processPaymentWebhook(paidEvent(payment));
    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
  });

  it("applies the frozen rate to the discounted amount", async () => {
    const t = await tenant(1_000);
    const form = new FormData();
    for (const [key, value] of Object.entries({ code: "Save200", discountType: "fixed_amount", discountValue: "200", isActive: "on" })) form.append(key, value);
    const code = parseDiscountCodeForm(form, "Asia/Taipei");
    if (!code.ok) throw new Error(code.error);
    await createDiscountCode(db, t.vendor.id, code.draft);
    const payment = await buyCourse(t, { discountCode: "SAVE200" });
    expect(payment.grossAmountCents).toBe(80_000);
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 8_000, "pending"]]);
  });

  it("reverses refunds from the booked commission, whatever the rate is by then", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await setRate(t.promoter.id, 3_000);
    await processPaymentWebhook(paidEvent(payment));
    await setRate(t.promoter.id, 0);

    await processPaymentWebhook(refundEvent(payment, "partially_refunded", 40_000));
    expect(await ledger(payment)).toEqual([["accrual", 10_000], ["refund", -4_000]]);
    await processPaymentWebhook(refundEvent(payment, "refunded", 60_000));

    expect(await ledger(payment)).toEqual([["accrual", 10_000], ["refund", -4_000], ["refund", -6_000]]);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "void"]]);
  });

  it("books once when the paid notice is sent again after another rate change", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await setRate(t.promoter.id, 3_000);
    const event = paidEvent(payment);
    await processPaymentWebhook(event);
    await setRate(t.promoter.id, 500);

    await processPaymentWebhook(event);
    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await ledger(payment)).toEqual([["accrual", 10_000]]);
  });

  it("uses the frozen rate when a failed paid notice is re-booked later", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    const payload = paidEvent(payment);
    const event = await db.webhookEvent.create({ data: { vendorId: t.vendor.id, provider: "demo", eventId: payload.eventId, eventType: "paid",
      status: "failed", payload: payload as Prisma.InputJsonObject } });
    await setRate(t.promoter.id, 3_000);

    await expect(retryWebhookEvent(event.id)).resolves.toMatchObject({ status: "processed" });

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });

  it("uses the frozen rate for a payment that arrives after the reservation expired", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await db.inventoryReservation.update({ where: { paymentTransactionId: payment.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    await releaseExpiredInventoryReservations();
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("expired");
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });
});

describe("who is paid", () => {
  it("pays nobody when the promoter was deactivated before the payment, and still completes the payment", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await db.affiliate.update({ where: { id: t.promoter.id }, data: { isActive: false } });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
  });

  it("keeps each checkout with its own promoter and rate when the buyer switches links", async () => {
    const t = await tenant(1_000);
    const second = await promoter(t.vendor.id, 2_000);
    const first = await clickThrough(t.promoter);
    const switched = await clickThrough(second);
    const input = { vendorId: t.vendor.id, productId: t.course.id, cookie: first.cookie };
    const admission = await admit(input);
    const before = await submit(input, admission);
    // The same checkout resubmitted with the second promoter's link is a replay, not a re-attribution.
    const replay = await submit({ ...input, cookie: switched.cookie }, admission);
    expect(replay.id).toBe(before.id);
    expect(metadataOf(replay)[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: 1_000 });
    const after = await buy({ ...input, cookie: switched.cookie });
    await setRate(t.promoter.id, 5_000);
    await setRate(second.id, 5_000);

    await processPaymentWebhook(paidEvent(before));
    await processPaymentWebhook(paidEvent(after));

    expect(await booked(before)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await booked(after)).toEqual([[second.id, 2_000, 20_000, "pending"]]);
  });

  it("pays the checkout's promoter when the code moved to somebody else meanwhile", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await db.affiliate.update({ where: { id: t.promoter.id }, data: { code: `${t.promoter.code}-OLD` } });
    await promoter(t.vendor.id, 4_000, t.promoter.code);

    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });

  it("does not change the instructor and team promoter split of the same payment", async () => {
    const t = await tenant(1_000);
    const team = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成團隊", slug: `team-${randomUUID()}` } });
    const member = async () => {
      const user = await db.user.create({ data: { name: "合成成員", email: `${randomUUID()}@example.test`, passwordHash: "disposable-test-only" } });
      userIds.push(user.id);
      const vendorMember = await db.vendorMember.create({ data: { vendorId: t.vendor.id, userId: user.id } });
      return db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: team.id, vendorMemberId: vendorMember.id } });
    };
    const instructor = await member();
    const teamPromoter = await member();
    const product = await course(t.vendor.id, { contentOwnerMembershipId: instructor.id, promoterShareBps: 2_000 });
    const { click, cookie } = await clickThrough(t.promoter);
    await db.teamClickAttribution.create({ data: { vendorId: t.vendor.id, teamId: team.id, affiliateClickId: click.id, leaderMembershipId: instructor.id,
      promoterMembershipId: teamPromoter.id, contentOwnerMembershipId: instructor.id, source: "REFERRAL", referralCode: t.promoter.code } });
    const payment = await buy({ vendorId: t.vendor.id, productId: product.id, cookie });
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    const split = await db.courseCommissionAllocation.findMany({ where: { vendorId: t.vendor.id, paymentTransactionId: payment.id }, orderBy: { amountCents: "desc" } });
    expect(split.map((row) => [row.recipientMembershipId, row.amountCents])).toEqual([[instructor.id, 80_000], [teamPromoter.id, 20_000]]);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });
});

describe("checkouts without a usable snapshot", () => {
  it("books a checkout created before the snapshot existed with the rate at payment time", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    await storeSnapshot(payment);
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 3_000, 30_000, "pending"]]);
    expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
  });

  it("falls back to the rate at payment time and alerts, without failing, on an unreadable snapshot", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    // For example a field a newer release added, read by an older release after a rollback.
    await storeSnapshot(payment, { affiliateId: t.promoter.id, commissionRateBps: 1_000, addedLater: "value" });
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 3_000, 30_000, "pending"]]);
    expect(monitoring.captureOperationalError).toHaveBeenCalledTimes(1);
    const [error, context, options] = monitoring.captureOperationalError.mock.calls[0]!;
    expect((error as Error).message).toBe("Checkout commission snapshot is unreadable");
    expect(context).toEqual({ source: "payment_webhook", operation: "affiliate_commission_snapshot_unreadable", provider: "demo",
      status: "payment_time_rate_used", webhookEventId: undefined });
    expect(options).toEqual({ level: "error", fingerprint: ["payment-affiliate-commission-snapshot-unreadable"] });
  });

  it("completes the payment without a commission when the snapshot has no referral code beside it", async () => {
    const t = await tenant(1_000);
    const payment = await buyCourse(t);
    const metadata = { ...metadataOf(payment) };
    delete metadata.referralCode;
    await db.paymentTransaction.update({ where: { id: payment.id }, data: { metadata: metadata as Prisma.InputJsonObject } });

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([]);
    expect(await ledger(payment)).toEqual([]);
  });
});

describe("tenant and product boundaries", () => {
  it("keeps two tenants on their own promoter and rate", async () => {
    const a = await tenant(1_000);
    const b = await tenant(2_000);
    const paymentA = await buyCourse(a);
    const paymentB = await buyCourse(b);
    await setRate(a.promoter.id, 5_000);

    await processPaymentWebhook(paidEvent(paymentA));
    await processPaymentWebhook(paidEvent(paymentB));

    expect(await booked(paymentA)).toEqual([[a.promoter.id, 1_000, 10_000, "pending"]]);
    expect(await booked(paymentB)).toEqual([[b.promoter.id, 2_000, 20_000, "pending"]]);
  });

  it("never freezes or pays another tenant's promoter", async () => {
    const a = await tenant(1_000);
    const b = await tenant(2_000);
    // A buyer holding A's signed click checks out at B.
    const crossed = await buy({ vendorId: b.vendor.id, productId: b.course.id, cookie: (await clickThrough(a.promoter)).cookie });
    expect(metadataOf(crossed)).not.toHaveProperty(SNAPSHOT_KEY);
    // Even a stored snapshot naming A's promoter cannot be paid from B's payment.
    const payment = await buyCourse(b);
    await storeSnapshot(payment, { affiliateId: a.promoter.id, commissionRateBps: 9_000 });

    await processPaymentWebhook(paidEvent(crossed));
    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await db.affiliateCommission.count({ where: { vendorId: { in: [a.vendor.id, b.vendor.id] } } })).toBe(0);
  });

  it("ignores a rate or snapshot sent by the browser or the payment provider", async () => {
    const t = await tenant(1_000);
    const forged = { affiliateId: t.promoter.id, commissionRateBps: 9_000 };
    const input = { vendorId: t.vendor.id, productId: t.course.id, cookie: (await clickThrough(t.promoter)).cookie };
    const admission = await admit(input);
    for (const extra of [{ commissionRateBps: 9_000 }, { [SNAPSHOT_KEY]: forged }, { metadata: { [SNAPSHOT_KEY]: forged } }]) {
      expect((await send({ ...input, extra }, admission)).status).toBe(400);
    }
    expect(await db.paymentTransaction.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    const payment = await submit(input, admission);
    expect(metadataOf(payment)[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: 1_000 });

    await processPaymentWebhook({ ...paidEvent(payment), metadata: { [SNAPSHOT_KEY]: forged } });

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });

  it("freezes a mixed order (goods with a course order bump), which has no merchant plan either", async () => {
    const t = await tenant(1_000);
    const goods = await merchantProduct(t.vendor.id, 50_000);
    const payment = await buyCourse(t, { productId: goods.id, orderBumpProductId: t.course.id, physical: true });
    expect(await db.merchantAffiliateCheckoutSnapshot.count({ where: { vendorId: t.vendor.id } })).toBe(0);
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 15_000, "pending"]]);
  });

  it("keeps a mixed order on the promoter's own rate while a tiered goods policy is active", async () => {
    const t = await tenant(1_000);
    await db.vendor.update({ where: { id: t.vendor.id }, data: { enabledFeatureModules: { push: "affiliate_program" } } });
    const owner = await db.user.create({ data: { name: "合成擁有者", email: `${randomUUID()}@example.test`, passwordHash: "disposable-test-only",
      memberships: { create: { vendorId: t.vendor.id, role: "owner", status: "active" } } } });
    userIds.push(owner.id);
    await publishMerchantAffiliatePolicy(db, { vendorId: t.vendor.id, userId: owner.id }, { expectedRevision: 0,
      terms: { schemaVersion: 1, currency: "TWD", maxTotalBps: 10_000, tiers: [{ minQuantity: 1, maxQuantity: null, rateBps: 2_500 }], uplines: [], productOverrides: [] } });
    const goods = await merchantProduct(t.vendor.id, 50_000);
    const mixed = await buyCourse(t, { productId: goods.id, orderBumpProductId: t.course.id, physical: true });
    const goodsOnly = await buyCourse(t, { productId: goods.id, physical: true });
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(mixed));
    await processPaymentWebhook(paidEvent(goodsOnly));

    expect(await booked(mixed)).toEqual([[t.promoter.id, 1_000, 15_000, "pending"]]);
    // Control: the active policy does apply to goods.
    expect(await booked(goodsOnly)).toEqual([[t.promoter.id, 2_500, 12_500, "pending"]]);
  });

  it("freezes a course bought as a post-purchase upgrade and pays on the amount after the credit", async () => {
    const t = await tenant(1_000);
    const source = await db.product.update({ where: { id: (await merchantProduct(t.vendor.id, 10_000)).id }, data: { upsellProductId: t.course.id, upsellDiscountCents: 500 } });
    const { cookie } = await clickThrough(t.promoter);
    const sourcePayment = await buy({ vendorId: t.vendor.id, productId: source.id, cookie, physical: true });
    await processPaymentWebhook(paidEvent(sourcePayment));
    const order = await db.commerceOrder.findFirstOrThrow({ where: { vendorId: t.vendor.id, primaryPaymentTransactionId: sourcePayment.id } });
    const support = await issueBuyerSupportGrant(db, { vendorId: t.vendor.id, orderId: order.id, request: new Request(`${ORIGIN}/synthetic`) });
    const grant = await db.buyerSupportOrderGrant.findUniqueOrThrow({ where: { vendorId_orderId: { vendorId: t.vendor.id, orderId: order.id } } });
    // NT$1,000 course − NT$100 already paid − NT$5 upgrade discount.
    const postPurchaseToken = issuePostPurchaseCheckoutToken({ grantId: grant.id, orderId: order.id, vendorId: t.vendor.id,
      sourceProductId: source.id, productId: t.course.id, kind: "upsell", amountCents: 89_500 });
    const payment = await buy({ vendorId: t.vendor.id, productId: t.course.id, postPurchaseToken, cookie: `${support.name}=${support.value}; ${cookie}` });
    expect(payment.grossAmountCents).toBe(89_500);
    expect(metadataOf(payment)[SNAPSHOT_KEY]).toEqual({ affiliateId: t.promoter.id, commissionRateBps: 1_000 });
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    await expectPaid(payment);
    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 8_950, "pending"]]);
    expect(await booked(sourcePayment)).toEqual([[t.promoter.id, 1_000, 1_000, "pending"]]);
  });

  it("leaves an ordinary goods checkout on its merchant plan snapshot only", async () => {
    const t = await tenant(1_000);
    const goods = await merchantProduct(t.vendor.id);
    const payment = await buyCourse(t, { productId: goods.id, physical: true });
    expect(metadataOf(payment)).not.toHaveProperty(SNAPSHOT_KEY);
    expect(await db.merchantAffiliateCheckoutSnapshot.findFirstOrThrow({ where: { vendorId: t.vendor.id, paymentTransactionId: payment.id } }))
      .toMatchObject({ fixedRateBps: 1_000, promoterAffiliateId: t.promoter.id });
    await setRate(t.promoter.id, 3_000);

    await processPaymentWebhook(paidEvent(payment));

    expect(await booked(payment)).toEqual([[t.promoter.id, 1_000, 10_000, "pending"]]);
  });
});
