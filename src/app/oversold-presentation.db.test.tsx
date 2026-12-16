import { createHash, randomBytes, randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { BETA_AGREEMENT_CONTEXT, BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";

// A7 PR ③ (R-08) against PostgreSQL: how a payment collected after its stock
// sold out is shown to the buyer, the merchant (two tenants) and platform
// finance, and that live analytics never count it as a sale. Real session
// lookup and guards; only cookies, redirects and cache revalidation are
// synthetic. Every vendor, account, order and payment row is synthetic.
const state = vi.hoisted(() => ({ token: "", buyerCookies: [] as Array<{ name: string; value: string }> }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "__Host-celebrate_session" && state.token ? { value: state.token } : undefined),
    getAll: () => state.buyerCookies,
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf-synthetic" /> }));

import OrdersPage from "@/app/(app)/orders/page";
import OrderDetailPage from "@/app/(app)/orders/[id]/page";
import LiveAnalyticsPage from "@/app/(app)/lives/[id]/analytics/page";
import AdminBillingRefundsPage from "@/app/admin/billing/refunds/page";
import AdminBillingWebhookDetailPage from "@/app/admin/billing/webhooks/[id]/page";
import AdminBillingWebhooksPage from "@/app/admin/billing/webhooks/page";
import PaymentResultPage from "@/app/checkout/result/page";
import BuyerOrderDetailPage from "@/app/support/orders/[grantId]/page";
import { refundPaymentTransactionAction } from "@/app/actions";
import { issueBuyerSupportGrant, resolveBuyerOrderDetail, resolveBuyerSupportGrants } from "@/lib/buyer-support-access";
import { recordCommerceOrderOversoldPayment } from "@/lib/commerce-orders";
import { calculateSettlement } from "@/lib/billing";
import { closeManualReconciliationEvent } from "@/lib/payment-webhook-manual-reconciliation-close";
import { loadLiveAffiliateAttribution } from "@/lib/live-engagement-analytics";
import {
  MANUAL_RECONCILIATION_EVENT_TYPE,
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  openOversoldReconciliationWhere,
  oversoldReconciliationEventId,
} from "@/lib/payment-webhook-manual-reconciliation";

const MINUTE = 60_000;
const AMOUNT_CENTS = 10_000;
/** Stored in every synthetic payment's metadata; it must never reach a page. */
const METADATA_CANARY = "metadata-canary-never-rendered";
const created = { vendorIds: [] as string[], userIds: [] as string[], planIds: [] as string[] };

async function settle(promise: Promise<unknown>) {
  try {
    return { value: await promise, error: undefined as string | undefined };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

function unique(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

async function createUser(label: string, options: { platformRole?: string } = {}) {
  const user = await getDb().user.create({
    data: {
      name: `A7 ${label}`,
      email: `a7-${label}-${randomUUID()}@example.test`,
      passwordHash: "synthetic-only",
      platformRole: options.platformRole ?? "none",
      mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } },
    },
  });
  created.userIds.push(user.id);
  return user;
}

async function createTenant(label: string) {
  const suffix = randomUUID();
  const vendor = await getDb().vendor.create({
    data: { name: `A7 ${label}`, slug: `a7-ui-${label}-${suffix}`, email: `a7-ui-${suffix}@example.test` },
  });
  created.vendorIds.push(vendor.id);
  const owner = await createUser(`${label}-owner`);
  await getDb().vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner" } });
  // O-11: the back office waits for the vendor's acceptance of the beta agreement.
  await getDb().userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
  return { vendor, owner };
}

async function signIn(userId: string, vendorId: string | null) {
  const token = randomBytes(32).toString("base64url");
  await getDb().userSession.create({
    data: {
      userId,
      vendorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      mfaVerifiedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * MINUTE),
    },
  });
  state.token = token;
}

type OrderKind = "oversold" | "paid" | "expired";

/**
 * One canonical order with its primary payment. An oversold order is what
 * A7 PR ② leaves behind: payment paid, order still expired, the
 * `payment.oversold` order event and the open A8 refund work item.
 */
async function createOrder(vendorId: string, kind: OrderKind, metadata: Record<string, unknown> = {}, fees: { gatewayFeeCents?: number; platformFeeCents?: number } = {}) {
  const db = getDb();
  const orderNumber = unique("CD-A7");
  const now = new Date();
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId,
      providerName: "demo",
      providerTradeNo: unique("TRADE"),
      orderNumber,
      grossAmountCents: AMOUNT_CENTS,
      gatewayFeeCents: fees.gatewayFeeCents ?? 0,
      platformFeeCents: fees.platformFeeCents ?? 0,
      netAmountCents: AMOUNT_CENTS - (fees.gatewayFeeCents ?? 0) - (fees.platformFeeCents ?? 0),
      status: kind === "expired" ? "expired" : "paid",
      occurredAt: now,
      metadata: { ...metadata, canary: METADATA_CANARY, ...(kind === "oversold" ? { paymentOversold: { reason: "oversold_after_expiry", note: METADATA_CANARY } } : {}) },
    },
  });
  const order = await db.commerceOrder.create({
    data: {
      vendorId,
      orderNumber,
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      primaryPaymentTransactionId: payment.id,
      status: kind === "paid" ? "paid" : "expired",
      paidAmountCents: kind === "paid" ? AMOUNT_CENTS : 0,
      paidAt: kind === "paid" ? now : null,
      subtotalAmountCents: AMOUNT_CENTS,
      totalAmountCents: AMOUNT_CENTS,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
    },
  });
  let workItem: { id: string } | null = null;
  if (kind === "oversold") {
    await db.$transaction((tx) => recordCommerceOrderOversoldPayment(tx, {
      vendorId, paymentTransactionId: payment.id, paidAmountCents: AMOUNT_CENTS, releaseReason: "expired", cause: "insufficient", occurredAt: now,
    }));
    workItem = await db.webhookEvent.create({
      data: {
        vendorId,
        provider: "demo",
        eventId: oversoldReconciliationEventId(payment.id),
        eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        status: MANUAL_RECONCILIATION_STATUS,
        maxRetries: 0,
        errorMessage: "Manual reconciliation required: oversold_after_expiry",
        payload: { reconciliation: { reason: "oversold_after_expiry", orderNumber, tradeStatus: "1", matchedTransaction: payment.id, releaseReason: "expired", cause: "insufficient" } },
      },
      select: { id: true },
    });
  }
  return { payment, order, workItem };
}

let tenantA: Awaited<ReturnType<typeof createTenant>>;
let tenantB: Awaited<ReturnType<typeof createTenant>>;

beforeEach(async () => {
  state.token = "";
  state.buyerCookies = [];
  tenantA = await createTenant("a");
  tenantB = await createTenant("b");
});

afterEach(async () => {
  const db = getDb();
  const vendorIds = created.vendorIds.splice(0);
  const userIds = created.userIds.splice(0);
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { vendorId: { in: vendorIds } }] } });
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.buyerSupportOrderGrant.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.commerceOrder.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.refundRecord.deleteMany({ where: { vendorId: { in: vendorIds } } }).catch(() => undefined);
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: vendorIds } } }).catch(() => undefined);
  await db.formSubmission.deleteMany({ where: { form: { vendorId: { in: vendorIds } } } });
  await db.registrationForm.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.affiliateClick.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.live.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.userPolicyConsent.deleteMany({ where: { userId: { in: userIds } } });
  await db.userSession.deleteMany({ where: { userId: { in: userIds } } });
  await db.vendorMember.deleteMany({ where: { userId: { in: userIds } } });
  await db.userMfaFactor.deleteMany({ where: { userId: { in: userIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  // Append-only refund ledger rows can block a vendor delete; they stay in the
  // disposable database like the other payment DB tests leave them.
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendorIds } } });
  for (const vendorId of vendorIds) await db.vendor.delete({ where: { id: vendorId } }).catch(() => undefined);
  await db.billingPlan.deleteMany({ where: { id: { in: created.planIds.splice(0) } } }).catch(() => undefined);
});

afterAll(async () => {
  await getDb().$disconnect();
});

describe("A7 PR ③ merchant orders: two tenants (PostgreSQL)", { timeout: 30_000 }, () => {
  it("shows vendor A its oversold order as 超賣待處理 and filters to it, never leaking payment metadata", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const expired = await createOrder(tenantA.vendor.id, "expired");
    await signIn(tenantA.owner.id, tenantA.vendor.id);

    const list = renderToStaticMarkup(await OrdersPage({}));
    expect(list).toContain(oversold.order.orderNumber);
    expect(list).toContain(expired.order.orderNumber);
    expect(list).toMatch(/<span class="[^"]*text-red-700[^"]*">超賣待處理<\/span><p[^>]*>已收款、平台將退款，不需出貨<\/p>/u);
    expect(list.match(/付款逾期<\/span>/gu)).toHaveLength(1);
    expect(list).not.toContain(METADATA_CANARY);

    const filtered = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) }));
    expect(filtered).toContain(oversold.order.orderNumber);
    expect(filtered).not.toContain(expired.order.orderNumber);

    const detail = renderToStaticMarkup(await OrderDetailPage({ params: Promise.resolve({ id: oversold.order.id }), searchParams: Promise.resolve({}) }));
    expect(detail).toContain("超賣待處理");
    expect(detail).toContain("請不要出貨或開通");
    expect(detail).toContain("已收款，但商品已售完（待平台退款）");
    expect(detail).not.toContain(METADATA_CANARY);
  });

  it("two-tenant negative: vendor B sees none of vendor A's oversold orders or events", async () => {
    const oversoldA = await createOrder(tenantA.vendor.id, "oversold");
    const expiredB = await createOrder(tenantB.vendor.id, "expired");
    await signIn(tenantB.owner.id, tenantB.vendor.id);

    const list = renderToStaticMarkup(await OrdersPage({}));
    expect(list).toContain(expiredB.order.orderNumber);
    expect(list).not.toContain(oversoldA.order.orderNumber);
    expect(list).not.toMatch(/超賣(待處理|已退款)<\/span>/u);

    const filtered = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) }));
    expect(filtered).not.toContain(oversoldA.order.orderNumber);
    expect(filtered).toContain("沒有符合條件的訂單");

    // Searching A's order number inside B finds nothing either.
    const searched = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ q: oversoldA.order.orderNumber, status: "oversold" }) }));
    // (The search box echoes the typed number; no order row is listed.)
    expect(searched).not.toContain(`href="/orders/${oversoldA.order.id}"`);
    expect(searched).toContain("沒有符合條件的訂單");

    expect((await settle(OrderDetailPage({ params: Promise.resolve({ id: oversoldA.order.id }), searchParams: Promise.resolve({}) }))).error).toBe("not_found");
  });
});

describe("A7 PR ③ buyer pages (PostgreSQL)", { timeout: 30_000 }, () => {
  it("reads only the payment status and refunded amount through the buyer grant, and tells the truth", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const cookie = await issueBuyerSupportGrant(getDb(), { request: new Request("https://buyer.example.test/"), vendorId: tenantA.vendor.id, orderId: oversold.order.id });
    state.buyerCookies = [{ name: cookie.name, value: cookie.value }];

    const [grant] = await resolveBuyerSupportGrants(getDb(), { getAll: () => state.buyerCookies });
    expect(grant.order.primaryPaymentTransaction).toEqual({ status: "paid", refundedAmountCents: 0 });
    expect(grant.order.events).toHaveLength(1);
    const detail = await resolveBuyerOrderDetail(getDb(), { getAll: () => state.buyerCookies }, grant.id);
    expect(detail?.primaryPaymentTransaction).toEqual({ status: "paid", refundedAmountCents: 0 });
    expect(JSON.stringify([grant, detail])).not.toContain(METADATA_CANARY);

    const result = renderToStaticMarkup(await PaymentResultPage({ searchParams: Promise.resolve({ payment: "updated" }) }));
    expect(result).toContain("已收款・商品已售完");
    expect(result).toContain("請勿重新付款");
    for (const hidden of ["重新嘗試付款", "恢復原加購訂單", "查看購買後加購", "前往學員中心", "LINE 開播提醒"]) {
      expect(result).not.toContain(hidden);
    }
    expect(result).toContain('href="/support/requests"');

    const orderPage = renderToStaticMarkup(await BuyerOrderDetailPage({ params: Promise.resolve({ grantId: grant.id }) }));
    expect(orderPage).toContain("已收款・商品已售完");
    expect(orderPage).not.toContain(METADATA_CANARY);
  });
});

describe("A7 PR ③ platform finance (PostgreSQL)", { timeout: 30_000 }, () => {
  let adminId: string;
  beforeEach(async () => {
    adminId = (await createUser("platform-admin", { platformRole: "platform_admin" })).id;
  });

  it("lists only open oversold work items under filter=oversold and links the refund page to it", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const other = await getDb().webhookEvent.create({
      data: {
        vendorId: tenantA.vendor.id, provider: "demo", eventId: `manual:${unique("CD")}:1:none`, eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0, payload: { reconciliation: { reason: "signature_mismatch" } },
      },
    });
    await signIn(adminId, null);

    const html = renderToStaticMarkup(await AdminBillingWebhooksPage({ searchParams: Promise.resolve({ filter: "oversold" }) }));
    expect(html).toContain(`/admin/billing/webhooks/${oversold.workItem!.id}`);
    expect(html).not.toContain(`/admin/billing/webhooks/${other.id}`);

    const openCount = await getDb().webhookEvent.count({ where: openOversoldReconciliationWhere() });
    const refunds = renderToStaticMarkup(await AdminBillingRefundsPage({ searchParams: Promise.resolve({}) }));
    expect(refunds).toMatch(new RegExp(`<a[^>]*href="/admin/billing/webhooks\\?filter=oversold"[^>]*>超賣待退款 ${openCount} 筆 →</a>`, "u"));
  });

  it("refunds from the work item, returns to it and closes it; the buyer and merchant then see 已退款", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const workItemId = oversold.workItem!.id;
    await signIn(adminId, null);

    const detail = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: workItemId }), searchParams: Promise.resolve({}) }));
    expect(detail).toContain("付款後商品已售完：待退款");
    expect(detail).toContain(`href="/admin/billing/refunds?q=${oversold.order.orderNumber}"`);
    expect(detail).toContain(`name="returnTo" value="/admin/billing/webhooks/${workItemId}"`);
    expect(detail).toMatch(/<input[^>]*name="refundAmount"[^>]*value="100"/u);
    expect(detail).not.toContain('value="provider_not_collected"');
    expect(detail).not.toContain(METADATA_CANARY.concat("</"));

    // The "前往退款" target really is the refund entry: the search finds the payment with its refund form.
    const search = renderToStaticMarkup(await AdminBillingRefundsPage({ searchParams: Promise.resolve({ q: oversold.order.orderNumber }) }));
    expect(search).toContain(`data-testid="billing-refund-${oversold.payment.id}"`);

    // Full refund through the platform's one refund action (local demo provider: no provider call).
    const form = new FormData();
    for (const [key, value] of Object.entries({ id: oversold.payment.id, refundAmount: "100", reason: "合成售完退款", returnTo: `/admin/billing/webhooks/${workItemId}` })) form.set(key, value);
    expect((await settle(refundPaymentTransactionAction(form))).error).toBe(`redirect:/admin/billing/webhooks/${workItemId}?result=refunded`);

    const db = getDb();
    expect(await db.webhookEvent.findUniqueOrThrow({ where: { id: workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_RESOLVED_STATUS });
    expect(await db.commerceOrder.findUniqueOrThrow({ where: { id: oversold.order.id }, select: { status: true, refundedAmountCents: true } })).toEqual({ status: "expired", refundedAmountCents: 0 });
    expect(await db.commerceOrderEvent.count({ where: { vendorId: tenantA.vendor.id, orderId: oversold.order.id, eventType: "refund.oversold" } })).toBe(1);

    const after = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: workItemId }), searchParams: Promise.resolve({ result: "refunded" }) }));
    expect(after).toContain('data-testid="webhook-refund-completed"');
    expect(after).not.toContain(`data-testid="billing-refund-${oversold.payment.id}"`);
    expect(after).not.toContain("待人工對帳：結案");

    await signIn(tenantA.owner.id, tenantA.vendor.id);
    const merchant = renderToStaticMarkup(await OrderDetailPage({ params: Promise.resolve({ id: oversold.order.id }), searchParams: Promise.resolve({}) }));
    expect(merchant).toContain("超賣已退款");
    expect(merchant).toContain("平台退款（售完訂單）");
    expect(merchant).toMatch(/累計退款<\/p><p[^>]*>NT\$100<\/p>/u);

    const cookie = await issueBuyerSupportGrant(db, { request: new Request("https://buyer.example.test/"), vendorId: tenantA.vendor.id, orderId: oversold.order.id });
    state.buyerCookies = [{ name: cookie.name, value: cookie.value }];
    const buyer = renderToStaticMarkup(await PaymentResultPage({}));
    expect(buyer).toContain("已退款（商品售完）");
    expect(buyer).toMatch(/退款金額<\/dt><dd[^>]*>NT\$100<\/dd>/u);
  });

  it("does not show another vendor's payment on a work item whose vendor does not own it", async () => {
    const oversoldA = await createOrder(tenantA.vendor.id, "oversold");
    // A malformed work item of vendor B naming vendor A's payment.
    const forged = await getDb().webhookEvent.create({
      data: {
        vendorId: tenantB.vendor.id, provider: "demo", eventId: oversoldReconciliationEventId(`forged-${randomUUID()}`), eventType: MANUAL_RECONCILIATION_EVENT_TYPE,
        status: MANUAL_RECONCILIATION_STATUS, maxRetries: 0,
        payload: { reconciliation: { reason: "oversold_after_expiry", matchedTransaction: oversoldA.payment.id } },
      },
    });
    await signIn(adminId, null);
    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: forged.id }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("找不到這筆事件對應的交易");
    expect(html).not.toContain(`data-testid="billing-refund-${oversoldA.payment.id}"`);
  });
});

function formOf(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

function inputValue(html: string, name: string) {
  return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, "u"))?.[1] ?? null;
}

describe("A7 PR ③ review: fees, provider-side refunds, partial refunds (PostgreSQL)", { timeout: 30_000 }, () => {
  let adminId: string;
  beforeEach(async () => {
    adminId = (await createUser("platform-admin-review", { platformRole: "platform_admin" })).id;
  });

  it("M-1: the pre-filled full refund returns both fees, so the month nets 0 gateway and platform fee for the payment", async () => {
    const db = getDb();
    const plan = await db.billingPlan.create({ data: { name: `A7 ${randomUUID()}`, code: `a7-${randomUUID()}`, monthlyPriceCents: 0, transactionFeeRateBps: 100 } });
    created.planIds.push(plan.id);
    await db.vendorSubscription.create({ data: { vendorId: tenantA.vendor.id, planId: plan.id, paymentMode: "platform", status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } });
    const oversold = await createOrder(tenantA.vendor.id, "oversold", {}, { gatewayFeeCents: 283, platformFeeCents: 100 });
    const workItemId = oversold.workItem!.id;
    await signIn(adminId, null);

    const detail = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: workItemId }), searchParams: Promise.resolve({}) }));
    expect(detail).toContain("已預填全額退款，金流費與平台費也全數退回商家");
    const prefilled = { refundAmount: inputValue(detail, "refundAmount"), gatewayFeeRefund: inputValue(detail, "gatewayFeeRefund"), platformFeeRefund: inputValue(detail, "platformFeeRefund") };
    expect(prefilled).toEqual({ refundAmount: "100", gatewayFeeRefund: "2.83", platformFeeRefund: "1" });

    // m-1: the A6 search page pre-fills the same values for this payment.
    const search = renderToStaticMarkup(await AdminBillingRefundsPage({ searchParams: Promise.resolve({ q: oversold.order.orderNumber }) }));
    expect(search).toContain(`data-testid="refund-search-oversold-${oversold.payment.id}"`);
    expect({ refundAmount: inputValue(search, "refundAmount"), gatewayFeeRefund: inputValue(search, "gatewayFeeRefund"), platformFeeRefund: inputValue(search, "platformFeeRefund") }).toEqual(prefilled);

    expect((await settle(refundPaymentTransactionAction(formOf({ id: oversold.payment.id, ...prefilled as Record<string, string>, reason: "合成售完退款", returnTo: `/admin/billing/webhooks/${workItemId}` })))).error)
      .toBe(`redirect:/admin/billing/webhooks/${workItemId}?result=refunded`);
    const refund = await db.refundRecord.findFirstOrThrow({ where: { vendorId: tenantA.vendor.id, paymentTransactionId: oversold.payment.id } });
    expect(refund).toMatchObject({ refundAmountCents: AMOUNT_CENTS, gatewayFeeRefundCents: 283, platformFeeRefundCents: 100, status: "processed" });

    const settlement = await calculateSettlement(tenantA.vendor.id, refund.monthKey);
    expect(settlement).toMatchObject({
      grossRevenueBeforeRefundCents: AMOUNT_CENTS,
      refundAmountCents: AMOUNT_CENTS,
      grossRevenueCents: 0,
      gatewayFeeRefundCents: 283,
      platformFeeRefundCents: 100,
      paymentGatewayFeeCents: 0,
      transactionServiceFeeCents: 0,
      payoutableAmountCents: 0,
    });
  });

  it("M-2: a work item closed as refunded at the provider shows as refunded to the buyer and the merchant; closing as other does not", async () => {
    const atProvider = await createOrder(tenantA.vendor.id, "oversold");
    const asOther = await createOrder(tenantA.vendor.id, "oversold");
    // Closed as refunded at the provider before A9-01, when the close booked nothing.
    const legacy = await createOrder(tenantA.vendor.id, "oversold");
    expect(await closeManualReconciliationEvent({ webhookEventId: atProvider.workItem!.id, actorId: adminId, reason: "refunded_at_provider", note: "PayUni 後台退款 合成" }))
      .toMatchObject({ status: "closed", providerRefund: { refundAmountCents: AMOUNT_CENTS } });
    expect(await closeManualReconciliationEvent({ webhookEventId: asOther.workItem!.id, actorId: adminId, reason: "other", note: "合成其他原因" }))
      .toMatchObject({ status: "closed" });
    await getDb().webhookEvent.update({
      where: { id: legacy.workItem!.id },
      data: { status: MANUAL_RECONCILIATION_RESOLVED_STATUS, processedAt: new Date(), errorMessage: "Closed manually by platform finance (refunded_at_provider)" },
    });
    // A9-01: the provider-side refund is booked, so the payment is refunded locally; "other" books nothing.
    expect(await getDb().paymentTransaction.findUniqueOrThrow({ where: { id: atProvider.payment.id }, select: { status: true, refundedAmountCents: true } }))
      .toEqual({ status: "refunded", refundedAmountCents: AMOUNT_CENTS });
    expect(await getDb().paymentTransaction.findUniqueOrThrow({ where: { id: asOther.payment.id }, select: { status: true } })).toEqual({ status: "paid" });
    expect(await getDb().paymentTransaction.findUniqueOrThrow({ where: { id: legacy.payment.id }, select: { status: true } })).toEqual({ status: "paid" });

    const cookies = await Promise.all([atProvider, asOther, legacy].map((entry) => issueBuyerSupportGrant(getDb(), { request: new Request("https://buyer.example.test/"), vendorId: tenantA.vendor.id, orderId: entry.order.id })));
    state.buyerCookies = cookies.map((cookie) => ({ name: cookie.name, value: cookie.value }));
    const buyer = renderToStaticMarkup(await PaymentResultPage({}));
    expect(buyer.match(/已退款（商品售完）/gu)).toHaveLength(2);
    expect(buyer.match(/已收款・商品已售完/gu)).toHaveLength(1);
    expect(buyer).toMatch(/退款金額<\/dt><dd[^>]*>NT\$100<\/dd>/u);
    expect(buyer).toMatch(/退款金額<\/dt><dd[^>]*>已由金流退款<\/dd>/u);
    const grants = await resolveBuyerSupportGrants(getDb(), { getAll: () => state.buyerCookies });
    const grantOf = (orderId: string) => grants.find((grant) => grant.orderId === orderId)!.id;
    const buyerOrder = renderToStaticMarkup(await BuyerOrderDetailPage({ params: Promise.resolve({ grantId: grantOf(atProvider.order.id) }) }));
    expect(buyerOrder).toContain("已退款（商品售完）");
    expect(buyerOrder).toContain("NT$100");
    const legacyBuyerOrder = renderToStaticMarkup(await BuyerOrderDetailPage({ params: Promise.resolve({ grantId: grantOf(legacy.order.id) }) }));
    expect(legacyBuyerOrder).toContain("已退款（商品售完）");
    expect(legacyBuyerOrder).toContain("已由金流退款");

    await signIn(tenantA.owner.id, tenantA.vendor.id);
    const list = renderToStaticMarkup(await OrdersPage({}));
    expect(list).toMatch(new RegExp(`${atProvider.order.orderNumber}[\\s\\S]*?超賣已退款`, "u"));
    expect(list).toMatch(new RegExp(`${legacy.order.orderNumber}[\\s\\S]*?超賣已退款`, "u"));
    expect(list).toMatch(new RegExp(`${asOther.order.orderNumber}[\\s\\S]*?超賣待處理`, "u"));
    const filtered = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) }));
    expect(filtered).not.toContain(`href="/orders/${atProvider.order.id}"`);
    expect(filtered).not.toContain(`href="/orders/${legacy.order.id}"`);
    expect(filtered).toContain(`href="/orders/${asOther.order.id}"`);
    const detail = renderToStaticMarkup(await OrderDetailPage({ params: Promise.resolve({ id: atProvider.order.id }), searchParams: Promise.resolve({}) }));
    expect(detail).toContain("超賣已退款");
    expect(detail).toMatch(/累計退款<\/p><p[^>]*>NT\$100<\/p>/u);
    const legacyDetail = renderToStaticMarkup(await OrderDetailPage({ params: Promise.resolve({ id: legacy.order.id }), searchParams: Promise.resolve({}) }));
    expect(legacyDetail).toContain("超賣已退款");
    expect(legacyDetail).toMatch(/累計退款<\/p><p[^>]*>已由金流退款<\/p>/u);

    // Two-tenant negative: vendor B sees none of the orders, closed or not.
    await signIn(tenantB.owner.id, tenantB.vendor.id);
    const listB = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) }));
    expect(listB).not.toContain(atProvider.order.orderNumber);
    expect(listB).not.toContain(asOther.order.orderNumber);
    expect(listB).not.toContain(legacy.order.orderNumber);
  });

  it("A9-01: the work item page says a provider-side close books the refund, and confirms it after closing", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    await signIn(adminId, null);
    const open = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: oversold.workItem!.id }), searchParams: Promise.resolve({}) }));
    expect(open).toContain('data-testid="close-books-provider-refund"');
    expect(open).not.toContain("結案不會在本系統建立退款紀錄");
    const booked = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: oversold.workItem!.id }), searchParams: Promise.resolve({ close: "refund_booked" }) }));
    expect(booked).toContain("並在本系統記下這筆金流後台退款");
    // Review NIT-1: the refund is booked into this month (or the first open month after it), per D-32.
    expect(booked).toContain("這筆退款記在本月的月結（本月已鎖定時記在之後第一個未鎖定的月份）");
    const refused = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: oversold.workItem!.id }), searchParams: Promise.resolve({ closeError: "refund_in_progress" }) }));
    expect(refused).toContain("還有一筆平台退款在等金流結果");
    // Review MINOR-4: the note is required for that close.
    expect(open).toContain("備註（選「其他」或「已在金流後台全額退款」時必填）");
    const noNote = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: oversold.workItem!.id }), searchParams: Promise.resolve({ closeError: "note_required_provider_refund" }) }));
    expect(noNote).toContain("請在備註填寫金流的退款編號或退款日期");
  });

  it("a partial refund keeps the order 待退款 for the buyer and the merchant with the partial amount, and the work item open", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const workItemId = oversold.workItem!.id;
    await signIn(adminId, null);
    expect((await settle(refundPaymentTransactionAction(formOf({ id: oversold.payment.id, refundAmount: "40", returnTo: `/admin/billing/webhooks/${workItemId}` })))).error)
      .toBe(`redirect:/admin/billing/webhooks/${workItemId}?result=refunded`);
    expect(await getDb().webhookEvent.findUniqueOrThrow({ where: { id: workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_STATUS });
    // The rest is pre-filled next time.
    const detail = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: workItemId }), searchParams: Promise.resolve({}) }));
    expect(inputValue(detail, "refundAmount")).toBe("60");

    const cookie = await issueBuyerSupportGrant(getDb(), { request: new Request("https://buyer.example.test/"), vendorId: tenantA.vendor.id, orderId: oversold.order.id });
    state.buyerCookies = [{ name: cookie.name, value: cookie.value }];
    const buyer = renderToStaticMarkup(await PaymentResultPage({}));
    expect(buyer).toContain("已收款・商品已售完");
    expect(buyer).toMatch(/退款金額<\/dt><dd[^>]*>NT\$40<\/dd>/u);

    await signIn(tenantA.owner.id, tenantA.vendor.id);
    const merchant = renderToStaticMarkup(await OrderDetailPage({ params: Promise.resolve({ id: oversold.order.id }), searchParams: Promise.resolve({}) }));
    expect(merchant).toContain("超賣待處理");
    expect(merchant).toMatch(/累計退款<\/p><p[^>]*>NT\$40<\/p>/u);
    const filtered = renderToStaticMarkup(await OrdersPage({ searchParams: Promise.resolve({ status: "oversold" }) }));
    expect(filtered).toContain(`href="/orders/${oversold.order.id}"`);
  });

  it("a rejected refund from the work item returns to it with ?error=refund and changes nothing", async () => {
    const oversold = await createOrder(tenantA.vendor.id, "oversold");
    const workItemId = oversold.workItem!.id;
    await signIn(adminId, null);
    expect((await settle(refundPaymentTransactionAction(formOf({ id: oversold.payment.id, refundAmount: "1e3", returnTo: `/admin/billing/webhooks/${workItemId}` })))).error)
      .toBe(`redirect:/admin/billing/webhooks/${workItemId}?error=refund`);
    // More than the payment is rejected the same way.
    expect((await settle(refundPaymentTransactionAction(formOf({ id: oversold.payment.id, refundAmount: "1000", returnTo: `/admin/billing/webhooks/${workItemId}` })))).error)
      .toBe(`redirect:/admin/billing/webhooks/${workItemId}?error=refund`);
    expect(await getDb().paymentTransaction.findUniqueOrThrow({ where: { id: oversold.payment.id }, select: { status: true, refundedAmountCents: true } })).toEqual({ status: "paid", refundedAmountCents: 0 });
    expect(await getDb().refundRecord.count({ where: { paymentTransactionId: oversold.payment.id } })).toBe(0);
    expect(await getDb().webhookEvent.findUniqueOrThrow({ where: { id: workItemId }, select: { status: true } })).toEqual({ status: MANUAL_RECONCILIATION_STATUS });

    const html = renderToStaticMarkup(await AdminBillingWebhookDetailPage({ params: Promise.resolve({ id: workItemId }), searchParams: Promise.resolve({ error: "refund" }) }));
    expect(html).toContain('data-testid="webhook-refund-error"');
    expect(html).toContain(`data-testid="billing-refund-${oversold.payment.id}"`);
  });
});

describe("A7 PR ③ live analytics (PostgreSQL)", { timeout: 30_000 }, () => {
  it("counts the fulfilled sale and its revenue but never the oversold payment, including affiliate sources", async () => {
    const db = getDb();
    const live = await db.live.create({ data: { vendorId: tenantA.vendor.id, title: "A7 合成直播", slug: `a7-live-${randomUUID()}`, scheduledAt: new Date(Date.now() - 60 * MINUTE) } });
    const form = await db.registrationForm.create({
      data: { vendorId: tenantA.vendor.id, name: "A7 form", slug: `a7-form-${randomUUID()}`, headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }], isActive: true },
    });
    const click = await db.affiliateClick.create({ data: { vendorId: tenantA.vendor.id, liveId: live.id, referralCode: "A7PARTNER", visitorId: randomUUID(), landingPath: "/" } });
    const submissions = await Promise.all([0, 1].map(async (index) => db.formSubmission.create({
      data: { formId: form.id, liveId: live.id, affiliateClickId: click.id, name: `合成 ${index}`, email: `a7-lead-${index}-${randomUUID()}@example.test` },
    })));
    await createOrder(tenantA.vendor.id, "paid", { sourceLiveId: live.id, formSubmissionId: submissions[0].id });
    await createOrder(tenantA.vendor.id, "oversold", { sourceLiveId: live.id, formSubmissionId: submissions[1].id });
    // Vendor B's paid order claiming A's live is never counted for A.
    await createOrder(tenantB.vendor.id, "paid", { sourceLiveId: live.id });

    const [source] = await loadLiveAffiliateAttribution(db, { vendorId: tenantA.vendor.id, liveId: live.id });
    expect(source).toMatchObject({ registrations: 2, confirmedOrders: 1, pendingOrders: 1, confirmedGrossCents: AMOUNT_CENTS });

    await signIn(tenantA.owner.id, tenantA.vendor.id);
    const html = renderToStaticMarkup(await LiveAnalyticsPage({ params: Promise.resolve({ id: live.id }) }));
    expect(html).toMatch(/直播來源訂單（含待付款、已付款、失敗）<\/p><p[^>]*>2<\/p>/u);
    expect(html).toMatch(/直播來源已付款訂單<\/p><p[^>]*>1<\/p>/u);
    expect(html).toMatch(/直播來源未付款訂單<\/p><p[^>]*>1<\/p>/u);
    expect(html).toMatch(/付費訂單<\/p><div[^>]*><div><span[^>]*>LIVE<\/span><strong[^>]*>1<\/strong>/u);
    expect(html).toMatch(/營收<\/p><div[^>]*><div><span[^>]*>LIVE<\/span><strong[^>]*>NT\$100<\/strong>/u);
  });
});
