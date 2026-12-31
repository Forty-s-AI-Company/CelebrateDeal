import { FORM_SUBMISSION_CHAT_SESSION_COOKIE, createFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  // F-036: the route resolves the vendor's suspension before anything else.
  vendor: { findFirst: vi.fn() },
  product: { findFirst: vi.fn() },
  affiliateClick: { findFirst: vi.fn() },
  formSubmission: { findFirst: vi.fn() },
  teamMembership: { findFirst: vi.fn() },
  paymentTransaction: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  salesProjectProduct: { count: vi.fn() },
};

const inventoryMocks = vi.hoisted(() => {
  class InventoryUnavailableError extends Error {}
  class ProductChangedError extends Error {}
  class CheckoutIdempotencyConflictError extends Error {
    constructor(public readonly transactionId: string) {
      super("Checkout idempotency key is already in use.");
    }
  }
  return {
    InventoryUnavailableError,
    ProductChangedError,
    CheckoutIdempotencyConflictError,
    createReservedPaymentTransaction: vi.fn(),
    failPendingCheckoutAndReleaseInventory: vi.fn(),
  };
});

const createCheckoutSession = vi.fn();
const checkoutReadiness = vi.fn();
const paymentProviderMocks = vi.hoisted(() => ({ getPaymentProvider: vi.fn() }));
const commerceOrderMocks = vi.hoisted(() => ({ createCommerceOrderForCheckout: vi.fn() }));
const affiliatePolicyMocks = vi.hoisted(() => ({ freezeMerchantAffiliateCheckout: vi.fn(), MerchantAffiliatePolicyConflict: class MerchantAffiliatePolicyConflict extends Error {}, MerchantAffiliatePolicyDenied: class MerchantAffiliatePolicyDenied extends Error {} }));
const buyerSupportMocks = vi.hoisted(() => ({ issueBuyerSupportGrant: vi.fn() }));
const postPurchaseMocks = vi.hoisted(() => ({ quote: vi.fn(), consume: vi.fn(), replay: vi.fn() }));
const funnelMocks = vi.hoisted(() => ({ resolvePublishedFunnelCheckout: vi.fn() }));
const liveInteractionMocks = vi.hoisted(() => ({ resolveEligibleAutomationVoucherClaim: vi.fn(), resolveEligibleVoucherClaim: vi.fn(), consumeLive: vi.fn() }));
const admissionMocks = vi.hoisted(() => ({
  checkoutSessionTokenFromRequest: vi.fn(),
  verifyCheckoutAdmission: vi.fn(),
}));
const currencyAuditMocks = vi.hoisted(() => ({ recordUnsupportedCurrencyRefusal: vi.fn() }));

vi.mock("@/lib/db", () => ({ getDb: () => db }));
// A20-06: decided against PostgreSQL in replay-confirming.db.test.ts; here a pending order may be resent unless a test says otherwise.
const replayMocks = vi.hoisted(() => ({ loadPendingCheckoutHold: vi.fn(), loadBuyerRepayDecisions: vi.fn() }));
vi.mock("@/lib/buyer-repay-guard", async (original) => ({ ...await original<typeof import("@/lib/buyer-repay-guard")>(), ...replayMocks }));
vi.mock("@/lib/checkout-currency-audit", () => currencyAuditMocks);
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/payment-providers", () => ({
  getPaymentProvider: paymentProviderMocks.getPaymentProvider,
}));
vi.mock("@/lib/inventory-reservations", () => inventoryMocks);
vi.mock("@/lib/commerce-orders", () => commerceOrderMocks);
vi.mock("@/lib/merchant-affiliate-policy-service", () => affiliatePolicyMocks);
vi.mock("@/lib/buyer-support-access", () => ({
  BUYER_SUPPORT_COOKIE_PREFIX: "celebrate_support_",
  resolveBuyerSupportGrant: vi.fn(),
  issueBuyerSupportGrant: buyerSupportMocks.issueBuyerSupportGrant,
  buyerSupportCookieOptions: ({ expiresAt, secure }: { expiresAt: Date; secure: boolean }) => ({
    httpOnly: true, sameSite: "lax", secure, path: "/", expires: expiresAt,
  }),
}));
vi.mock("@/lib/checkout-admission", () => admissionMocks);
vi.mock("@/lib/post-purchase-credit", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/post-purchase-credit")>();
  return { ...original, resolvePostPurchaseCreditQuote: postPurchaseMocks.quote,
    consumePostPurchaseCredit: postPurchaseMocks.consume, assertPostPurchaseCreditReplay: postPurchaseMocks.replay };
});
vi.mock("@/lib/funnel-commerce-service", () => funnelMocks);
vi.mock("@/lib/live-interaction", () => ({
  LiveVoucherAlreadyUsedError: class LiveVoucherAlreadyUsedError extends Error {},
  FLASH_VOUCHER_COOKIE: "celebratedeal_flash_voucher",
  resolveEligibleVoucherClaim: liveInteractionMocks.resolveEligibleVoucherClaim,
  AUTOMATION_VOUCHER_COOKIE: "celebratedeal_automation_voucher",
  resolveEligibleAutomationVoucherClaim: liveInteractionMocks.resolveEligibleAutomationVoucherClaim,
}));

import { POST } from "@/app/api/payments/checkout/route";
import { createCommerceOrderIdentityHash } from "@/lib/commerce-order-pii";
import { createCustomCheckoutIdentityHash } from "@/lib/commerce-custom-checkout";
import { encodeAttributionCookie, encodeRegistrationEntryCookie } from "@/lib/team-funnel-attribution";
import { postPurchaseCreditQuoteHash, PostPurchaseUnavailableError } from "@/lib/post-purchase-credit";

const idempotencyKey = "123e4567-e89b-12d3-a456-426614174000";
const admissionToken = `ca1.${"a".repeat(64)}.${"b".repeat(43)}`;
const postPurchaseToken = `ppu1.synthetic.${"b".repeat(43)}`;
const upgradeQuote = { vendorId: "vendor-1", sourceOrderId: "source-order", buyerGrantId: "source-grant",
  sourceProductId: "source-product", targetProductId: "product-1", kind: "upsell" as const, currency: "TWD",
  creditAmountCents: 700, offerDiscountCents: 100, targetPriceCents: 1200, checkoutAmountCents: 400 };
const buyer = { name: "王小明", email: "buyer@example.test", phone: "0912345678" };
const shipping = {
  recipientName: "王小明",
  phone: "0912345678",
  countryCode: "TW",
  postalCode: "100",
  administrativeArea: "台北市",
  locality: "中正區",
  addressLine1: "測試路 1 號",
};

function identityHash(
  input = { buyer, shipping },
  definitions: unknown = [],
  answers: unknown = undefined,
) {
  return createCustomCheckoutIdentityHash({
    vendorId: "vendor-1",
    productId: "product-1",
    basePiiHash: createCommerceOrderIdentityHash(input, "vendor-1"),
    definitions,
    answers,
  });
}

function orderSnapshot(checkoutIdentityHash: string, customCheckoutFields: unknown = []) {
  return {
    id: "order-1",
    vendorId: "vendor-1",
    checkoutIdempotencyKey: idempotencyKey,
    checkoutIdentityHash,
    totalAmountCents: 1200,
    currency: "TWD",
    items: [{
      productId: "product-1",
      productSlug: "test-product",
      lineIndex: 0,
      fulfillmentType: "physical",
      unitPriceCents: 1200,
      nonSensitiveSnapshot: { customCheckoutFields },
    }],
  };
}

function checkoutRequest(cookie?: string, body: Record<string, unknown> = {}) {
  return new Request("https://app.example.test/api/payments/checkout", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      referer: "https://app.example.test/products/product-1",
      "x-celebratedeal-client": "web",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      vendorId: "vendor-1",
      productId: "product-1",
      idempotencyKey,
      admissionToken,
      buyer,
      shipping,
      ...body,
    }),
  });
}

function funnelResolution(overrides: Record<string, unknown> = {}) {
  return {
    reference: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
    vendorId: "vendor-1", projectId: "project-1", pageId: "page-1", version: 2,
    binding: { schemaVersion: 1, productId: "product-1", formMode: "single", agreement: { label: "我同意" } },
    product: { id: "product-1", vendorId: "vendor-1", name: "Test product", description: null, priceCents: 1200, currency: "TWD", fulfillmentType: "physical", inventory: 3, revision: 4, customCheckoutFields: [] },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  replayMocks.loadPendingCheckoutHold.mockResolvedValue(null);
  replayMocks.loadBuyerRepayDecisions.mockResolvedValue(new Map());
  postPurchaseMocks.quote.mockResolvedValue(upgradeQuote);
  postPurchaseMocks.consume.mockResolvedValue({ id: "credit-1" });
  postPurchaseMocks.replay.mockResolvedValue(upgradeQuote);
  vi.stubEnv("CSRF_SECRET", "checkout-route-test-secret-that-is-at-least-32-bytes");
  db.vendor.findFirst.mockResolvedValue({ id: "vendor-1" });
  db.product.findFirst.mockResolvedValue({
    id: "product-1",
    name: "Test product",
    vendorId: "vendor-1",
    inventory: 3,
    priceCents: 1200,
    currency: "TWD",
    fulfillmentType: "physical",
    commerceDomain: "merchant",
    courseContentOwnerMembershipId: null,
    coursePromoterShareBps: null,
    coursePolicyVersion: 1,
    revision: 4,
    checkoutUrl: null,
    deliveryConfig: null,
    vendor: { id: "vendor-1" },
  });
  db.affiliateClick.findFirst.mockResolvedValue(null);
  db.formSubmission.findFirst.mockResolvedValue({ id: "submission-1", liveId: "live-1" });
  db.paymentTransaction.findUnique.mockResolvedValue(null);
  // Every requested product is linked to the queried project unless a test says otherwise.
  db.salesProjectProduct.count.mockImplementation(async ({ where }: { where: { productId: { in: string[] } } }) => where.productId.in.length);
  funnelMocks.resolvePublishedFunnelCheckout.mockReset();
  liveInteractionMocks.resolveEligibleAutomationVoucherClaim.mockResolvedValue(null);
  liveInteractionMocks.resolveEligibleVoucherClaim.mockReset().mockResolvedValue(null);
  liveInteractionMocks.consumeLive.mockResolvedValue({ count: 1 });
  db.paymentTransaction.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ id: "transaction-1", ...data }));
  db.paymentTransaction.update.mockResolvedValue({ id: "transaction-1" });
  checkoutReadiness.mockReturnValue("local_only");
  paymentProviderMocks.getPaymentProvider.mockReturnValue({ id: "demo", checkoutReadiness, createCheckoutSession });
  commerceOrderMocks.createCommerceOrderForCheckout.mockResolvedValue({ id: "order-1" });
  buyerSupportMocks.issueBuyerSupportGrant.mockResolvedValue({
    name: `celebrate_support_${"a".repeat(32)}`,
    value: "b".repeat(43),
    expiresAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  admissionMocks.checkoutSessionTokenFromRequest.mockReturnValue("s".repeat(43));
  admissionMocks.verifyCheckoutAdmission.mockReturnValue({
    vendorId: "vendor-1",
    productId: "product-1",
    productRevision: 4,
    idempotencyKey,
    expiresAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  inventoryMocks.createReservedPaymentTransaction.mockImplementation(async (
    { transactionData, createCommerceOrder }: {
      transactionData: unknown;
      createCommerceOrder?: (tx: unknown, transaction: Record<string, unknown>, reservations: unknown[]) => Promise<void>;
    },
  ) => {
    const transaction = await db.paymentTransaction.create({ data: transactionData });
    if (createCommerceOrder) {
      await createCommerceOrder({
        salesProjectProduct: db.salesProjectProduct,
        liveInteractionResponse: { updateMany: liveInteractionMocks.consumeLive },
        automationVoucherGrant: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      }, transaction, [{ vendorId: "vendor-1", productId: "product-1", revision: 4, quantity: 1, inventoryAfter: 2 }]);
    }
    return transaction;
  });
  inventoryMocks.failPendingCheckoutAndReleaseInventory.mockImplementation(
    ({ transactionId }: { transactionId: string }) => db.paymentTransaction.update({
      where: { id: transactionId },
      data: { status: "failed" },
    }),
  );
  createCheckoutSession.mockResolvedValue({
    provider: "demo",
    mode: "manual",
    checkoutUrl: null,
    nextAction: "demo_checkout_transaction_created",
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function attributionCookie(value: { clickId: string; visitorId: string; issuedAt: number }) {
  return `celebratedeal_attribution=${encodeAttributionCookie(value)}`;
}

function expectNoAffiliateAttribution() {
  const transaction = db.paymentTransaction.create.mock.calls[0]?.[0];
  expect(transaction?.data.metadata).not.toHaveProperty("affiliateClickId");
  expect(transaction?.data.metadata).not.toHaveProperty("referralCode");
  expect(createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
    referralCode: undefined,
  }));
}

describe("successful checkout response", () => {
  it("charges only the signed upgrade difference and consumes credit in the reservation transaction", async () => {
    admissionMocks.verifyCheckoutAdmission.mockReturnValue({ productRevision: 4, idempotencyKey,
      vendorId: "vendor-1", productId: "product-1", offerHash: postPurchaseCreditQuoteHash(upgradeQuote) });
    const response = await POST(checkoutRequest(undefined, { postPurchaseToken }));
    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      grossAmountCents: 400, netAmountCents: 400, metadata: expect.objectContaining({ postPurchaseCredit: upgradeQuote }),
    }) });
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      totalAmountCents: 400, discountAmountCents: 800,
    }));
    expect(postPurchaseMocks.consume).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      token: postPurchaseToken, quote: upgradeQuote, targetOrderId: "order-1",
      reserved: { vendorId: "vendor-1", productId: "product-1", revision: 4, quantity: 1, inventoryAfter: 2 },
    });
    expect(createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      transaction: expect.objectContaining({ grossAmountCents: 400, netAmountCents: 400 }),
    }));
    expect(liveInteractionMocks.resolveEligibleVoucherClaim).not.toHaveBeenCalled();
    expect(JSON.stringify(db.paymentTransaction.create.mock.calls[0][0])).not.toContain(postPurchaseToken);
  });
  it("rejects a changed upgrade hash before reserving inventory or contacting the provider", async () => {
    const response = await POST(checkoutRequest(undefined, { postPurchaseToken }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "POST_PURCHASE_UNAVAILABLE" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });
  it("rejects revoked upgrade rights without silently charging full price", async () => {
    postPurchaseMocks.quote.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(checkoutRequest(undefined, { postPurchaseToken }));
    expect(response.status).toBe(409);
    expect(db.paymentTransaction.create).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });
  it("rejects a failed credit consumer before provider checkout", async () => {
    admissionMocks.verifyCheckoutAdmission.mockReturnValue({ productRevision: 4, idempotencyKey,
      vendorId: "vendor-1", productId: "product-1", offerHash: postPurchaseCreditQuoteHash(upgradeQuote) });
    postPurchaseMocks.consume.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(checkoutRequest(undefined, { postPurchaseToken }));
    expect(response.status).toBe(409);
    expect(postPurchaseMocks.consume).toHaveBeenCalledTimes(1);
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });
  it("maps a database-level credit rejection to the post-purchase 409 code, not a provider 502", async () => {
    admissionMocks.verifyCheckoutAdmission.mockReturnValue({ productRevision: 4, idempotencyKey,
      vendorId: "vendor-1", productId: "product-1", offerHash: postPurchaseCreditQuoteHash(upgradeQuote) });
    // consumePostPurchaseCredit converts SQLSTATE 23514/23505 to this error (see post-purchase-credit.db.test.ts).
    postPurchaseMocks.consume.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(checkoutRequest(undefined, { postPurchaseToken }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "POST_PURCHASE_UNAVAILABLE" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });
  it("does not silently charge full price when a previous order consumed the live voucher", async () => {
    const { LiveVoucherAlreadyUsedError } = await import("@/lib/live-interaction");
    liveInteractionMocks.resolveEligibleVoucherClaim.mockRejectedValueOnce(new LiveVoucherAlreadyUsedError());
    const response = await POST(checkoutRequest(`celebratedeal_flash_voucher=${"A".repeat(43)}`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "LIVE_VOUCHER_ALREADY_USED" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("applies a live voucher and atomically binds its redemption to the order", async () => {
    liveInteractionMocks.resolveEligibleVoucherClaim.mockResolvedValueOnce({ id: "live-claim", discountAmountCents: 200 });
    const response = await POST(checkoutRequest(`celebratedeal_flash_voucher=${"A".repeat(43)}`));
    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ grossAmountCents: 1000 }) }));
    expect(liveInteractionMocks.consumeLive).toHaveBeenCalledWith({
      where: { id: "live-claim", vendorId: expect.any(String), eventType: "flash_voucher", usedOrderId: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedOrderId: expect.any(String), discountAmountCents: 200 },
    });
  });

  it("rejects a concurrently consumed live voucher before starting provider checkout", async () => {
    liveInteractionMocks.resolveEligibleVoucherClaim.mockResolvedValueOnce({ id: "live-claim", discountAmountCents: 200 });
    liveInteractionMocks.consumeLive.mockResolvedValueOnce({ count: 0 });
    const response = await POST(checkoutRequest(`celebratedeal_flash_voucher=${"A".repeat(43)}`));
    expect(response.status).toBe(409);
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("applies a server-resolved automation voucher and consumes it in the reservation transaction", async () => {
    liveInteractionMocks.resolveEligibleAutomationVoucherClaim.mockResolvedValueOnce({
      id: "grant-1",
      source: "automation",
      discountAmountCents: 300,
    });

    const response = await POST(checkoutRequest(`celebratedeal_automation_voucher=${"A".repeat(43)}`));

    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ grossAmountCents: 900, netAmountCents: 900 }),
    }));
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      totalAmountCents: 900,
      discountAmountCents: 300,
    }));
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data?.metadata).toMatchObject({
      voucherClaimId: "grant-1",
      discountAmountCents: 300,
      checkoutAmountCents: 900,
    });
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledWith(expect.objectContaining({
      transactionData: expect.objectContaining({ grossAmountCents: 900 }),
    }));
  });

  it("re-resolves Funnel scope and persists only the server-derived project", async () => {
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce(funnelResolution());
    const response = await POST(checkoutRequest(undefined, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
    }));

    expect(response.status).toBe(200);
    expect(funnelMocks.resolvePublishedFunnelCheckout).toHaveBeenCalledWith(expect.objectContaining({ slug: "offer", stepId: "order_form" }), db, undefined);
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ projectId: "project-1" }));
  });

  it.each([{ priceCents: 1100 }, { currency: "USD" }])("rejects changed Funnel price terms even at the same revision: %j", async (terms) => {
    const resolved = funnelResolution();
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce({ ...resolved, product: { ...resolved.product, ...terms } });
    const response = await POST(checkoutRequest(undefined, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 }, agreementAccepted: true,
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CHECKOUT_OFFER_CHANGED" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("rejects a stale published Funnel snapshot before reserving stock", async () => {
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce(funnelResolution({ version: 3 }));
    const response = await POST(checkoutRequest(undefined, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CHECKOUT_OFFER_CHANGED" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("requires a bounded caller idempotency key", async () => {
    const response = await POST(checkoutRequest(undefined, { idempotencyKey: undefined }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid checkout request" });
    expect(db.product.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a direct checkout without a server-issued admission before reading products", async () => {
    admissionMocks.verifyCheckoutAdmission.mockReturnValueOnce(null);

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Checkout admission expired or invalid", code: "CHECKOUT_ADMISSION_EXPIRED" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // Nothing about an order may depend on it: none was looked up.
    expect(db.paymentTransaction.findUnique).not.toHaveBeenCalled();
    expect(db.product.findFirst).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("rejects an admission rebound to another product, vendor, or idempotency key", async () => {
    for (const binding of [
      { vendorId: "vendor-2", productId: "product-1", idempotencyKey },
      { vendorId: "vendor-1", productId: "product-2", idempotencyKey },
      { vendorId: "vendor-1", productId: "product-1", idempotencyKey: "223e4567-e89b-12d3-a456-426614174000" },
    ]) {
      admissionMocks.verifyCheckoutAdmission.mockReturnValueOnce({
        ...binding,
        productRevision: 4,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      });
      const response = await POST(checkoutRequest());
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "CHECKOUT_ADMISSION_EXPIRED" });
    }
    expect(db.product.findFirst).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("rejects a new checkout when the product revision changed after admission", async () => {
    admissionMocks.verifyCheckoutAdmission.mockReturnValueOnce({
      vendorId: "vendor-1",
      productId: "product-1",
      productRevision: 3,
      idempotencyKey,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Product changed; reload checkout", code: "CHECKOUT_PRODUCT_CHANGED" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("fails before creating an order or reserving stock when the provider is unavailable", async () => {
    checkoutReadiness.mockReturnValueOnce("unavailable");

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Checkout is temporarily unavailable" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(commerceOrderMocks.createCommerceOrderForCheckout).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("returns a bounded response without writes when the configured provider is unsupported", async () => {
    paymentProviderMocks.getPaymentProvider.mockImplementationOnce(() => {
      throw new Error("unsupported provider: synthetic-config-detail");
    });

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(503);
    expect(serializedResponse).toBe('{"error":"Checkout is temporarily unavailable"}');
    expect(serializedResponse).not.toContain("synthetic-config-detail");
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(commerceOrderMocks.createCommerceOrderForCheckout).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("does not allow the synthetic demo checkout to create production orders", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(503);
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("fails and releases the reservation when a ready provider returns no payment destination", async () => {
    checkoutReadiness.mockReturnValueOnce("ready");
    createCheckoutSession.mockResolvedValueOnce({
      provider: "payuni",
      mode: "manual",
      checkoutUrl: null,
      nextAction: "provider_checkout_adapter_pending",
      externalRequired: true,
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: "Unable to start checkout" });
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
    expect(inventoryMocks.failPendingCheckoutAndReleaseInventory).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      transactionId: "transaction-1",
      reason: "provider_checkout_failed",
    });
    expect(buyerSupportMocks.issueBuyerSupportGrant).toHaveBeenCalledWith(db, expect.objectContaining({
      vendorId: "vendor-1", orderId: "order-1",
    }));
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("Secure");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(db.paymentTransaction.update).toHaveBeenCalledTimes(1);
  });

  it("rejects a client-marked checkout with no same-origin evidence before reading products", async () => {
    const response = await POST(new Request("https://app.example.test/api/payments/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-celebratedeal-client": "web",
      },
      body: JSON.stringify({ vendorId: "vendor-1", productId: "product-1" }),
    }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Missing request origin" });
    expect(db.product.findFirst).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("prevents caching while preserving the checkout payload", async () => {
    createCheckoutSession.mockResolvedValue({
      provider: "demo",
      mode: "form_post",
      checkoutUrl: "https://provider.example.test/checkout/fake-provider-session-token",
      formAction: "https://provider.example.test/submit",
      formMethod: "POST",
      formPayload: { MerchantOrderNo: "example-order", HashKey: "fake-form-payload-value" },
      nextAction: "submit_provider_form",
      externalRequired: true,
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toContain(`celebrate_support_${"a".repeat(32)}`);
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(buyerSupportMocks.issueBuyerSupportGrant).toHaveBeenCalledWith(db, expect.objectContaining({
      vendorId: "vendor-1", orderId: "order-1",
    }));
    await expect(response.json()).resolves.toStrictEqual({
      ok: true,
      provider: "demo",
      orderNumber: expect.stringMatching(/^CD-\d{6}-[0-9A-HJKMNP-TV-Z]{14}$/),
      transactionId: "transaction-1",
      amountCents: 1200,
      currency: "TWD",
      checkoutUrl: "https://provider.example.test/checkout/fake-provider-session-token",
      formAction: "https://provider.example.test/submit",
      formMethod: "POST",
      formPayload: { MerchantOrderNo: "example-order", HashKey: "fake-form-payload-value" },
      nextAction: "submit_provider_form",
      externalRequired: true,
    });
  });

  it("only starts checkout for an active product owned by the requested vendor", async () => {
    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    expect(db.product.findFirst).toHaveBeenCalledWith({
      where: {
        id: "product-1",
        vendorId: "vendor-1",
        isActive: true,
        fulfillmentTypeConfirmed: true,
        priceCents: { gt: 0 },
      },
      include: {
        vendor: true,
        deliveryConfig: { select: { id: true, status: true, fulfillmentType: true } },
      },
    });
  });

  it("fails closed when an external-checkout product calls the internal payment API", async () => {
    db.product.findFirst.mockResolvedValueOnce({ ...(await db.product.findFirst()), checkoutUrl: "https://external.example.test/buy" });
    const response = await POST(checkoutRequest());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "External checkout required", code: "CHECKOUT_NOT_SELLABLE" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("refuses a non-TWD product before reserving stock or contacting the provider (F-041)", async () => {
    db.product.findFirst.mockResolvedValueOnce({ ...(await db.product.findFirst()), currency: "USD", priceCents: 5000 });
    const response = await POST(checkoutRequest());
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: "Product currency is not supported", code: "UNSUPPORTED_CURRENCY" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
    // The refusal is audited against the server product record, not client input.
    expect(currencyAuditMocks.recordUnsupportedCurrencyRefusal).toHaveBeenCalledTimes(1);
    expect(currencyAuditMocks.recordUnsupportedCurrencyRefusal).toHaveBeenCalledWith({
      vendorId: "vendor-1", targetType: "Product", targetId: "product-1", currency: "USD", surface: "checkout_product",
    });
  });

  it("refuses a total PayUni cannot charge at once before using stock, vouchers or the provider (A21-06)", async () => {
    const product = await db.product.findFirst();
    paymentProviderMocks.getPaymentProvider.mockReturnValue({ id: "payuni", checkoutReadiness, createCheckoutSession });
    checkoutReadiness.mockReturnValue("ready");
    createCheckoutSession.mockResolvedValue({ provider: "payuni", mode: "form_post", checkoutUrl: null, formAction: "https://provider.example.test/submit",
      formMethod: "POST", formPayload: { EncryptInfo: "synthetic" }, nextAction: "submit_provider_form", externalRequired: true });
    db.product.findFirst.mockResolvedValueOnce({ ...product, priceCents: 20_000_000 });
    const refused = await POST(checkoutRequest());
    expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 422,
      body: { error: "Order total exceeds the payment provider's limit", code: "CHECKOUT_AMOUNT_OVER_LIMIT" } });
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(liveInteractionMocks.consumeLive).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();

    // An add-on counts (review m-4): NT$199,999 with one for NT$3 is too much.
    db.product.findFirst.mockResolvedValueOnce({ ...product, priceCents: 19_999_900 }).mockResolvedValueOnce({ ...product, id: "bump-1", slug: "bump-1", priceCents: 300 });
    const withBump = await POST(checkoutRequest(undefined, { orderBump: { productId: "bump-1" } }));
    expect({ status: withBump.status, body: await withBump.json() }).toMatchObject({ status: 422, body: { code: "CHECKOUT_AMOUNT_OVER_LIMIT" } });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();

    // It is PayUni's limit, nobody else's.
    paymentProviderMocks.getPaymentProvider.mockReturnValueOnce({ id: "demo", checkoutReadiness, createCheckoutSession });
    db.product.findFirst.mockResolvedValueOnce({ ...product, priceCents: 20_000_000 });
    expect((await POST(checkoutRequest())).status).not.toBe(422);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
    inventoryMocks.createReservedPaymentTransaction.mockClear();

    // The limit itself is still chargeable; what counts is the total after the discount.
    db.product.findFirst.mockResolvedValueOnce({ ...product, priceCents: 19_999_900 });
    expect((await POST(checkoutRequest())).status).toBe(200);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
    liveInteractionMocks.resolveEligibleVoucherClaim.mockResolvedValueOnce({ id: "claim-1", source: "live", discountAmountCents: 100 });
    db.product.findFirst.mockResolvedValueOnce({ ...product, priceCents: 20_000_000 });
    expect((await POST(checkoutRequest())).status).toBe(200);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(2);
  });

  it("fails before stock reservation when a non-physical product has no active delivery config", async () => {
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      fulfillmentType: "digital",
      deliveryConfig: null,
    });

    const response = await POST(checkoutRequest(undefined, { shipping: null }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Product delivery is not ready", code: "CHECKOUT_NOT_SELLABLE" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("asks the buyer to reload when the product changes before stock reservation", async () => {
    inventoryMocks.createReservedPaymentTransaction.mockRejectedValueOnce(new inventoryMocks.ProductChangedError());
    const response = await POST(checkoutRequest());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Product changed; reload checkout", code: "CHECKOUT_PRODUCT_CHANGED" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("validates fulfillment-specific PII before reserving stock", async () => {
    const missingShipping = await POST(checkoutRequest(undefined, { shipping: null }));
    expect(missingShipping.status).toBe(400);

    const malformedBuyer = await POST(checkoutRequest(undefined, {
      buyer: { name: "王小明", email: "not-an-email", phone: "0912345678" },
    }));
    expect(malformedBuyer.status).toBe(400);
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("creates the canonical order inside the stock/payment transaction without plaintext PII metadata", async () => {
    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        vendorId: "vendor-1",
        productId: "product-1",
        paymentTransactionId: "transaction-1",
        buyer,
        shipping,
      }),
    );
    const metadata = db.paymentTransaction.create.mock.calls[0]?.[0]?.data?.metadata;
    expect(JSON.stringify(metadata)).not.toContain(buyer.email);
    expect(JSON.stringify(metadata)).not.toContain(shipping.addressLine1);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledWith(expect.objectContaining({ expectedProductRevision: 4 }));
  });

  it("strictly validates custom answers from the database definition and never writes them to transaction metadata", async () => {
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      customCheckoutFields: [{ key: "engraving", label: "刻字內容", type: "text", required: true }],
    });
    const response = await POST(checkoutRequest(undefined, { customCheckoutAnswers: { engraving: "生日快樂" } }));
    expect(response.status).toBe(200);
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ customCheckoutAnswers: { engraving: "生日快樂" } }));
    expect(JSON.stringify(db.paymentTransaction.create.mock.calls[0]?.[0]?.data?.metadata)).not.toContain("生日快樂");

    const invalid = await POST(checkoutRequest(undefined, { customCheckoutAnswers: { engraving: "生日快樂", forged: "x" } }));
    expect(invalid.status).toBe(400);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
  });

  it("starts no checkout, not even an idempotent replay, for a suspended vendor (F-036)", async () => {
    db.vendor.findFirst.mockResolvedValue(null);
    const response = await POST(checkoutRequest(undefined, { shipping: null }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Product not available" });
    expect(db.vendor.findFirst).toHaveBeenCalledWith({ where: { id: "vendor-1", suspendedAt: null }, select: { id: true } });
    expect(db.paymentTransaction.findUnique).not.toHaveBeenCalled();
    expect(db.product.findFirst).not.toHaveBeenCalled();
    expect(db.paymentTransaction.create).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("refuses to sell a course product while the vendor's courses module is closed (F-001)", async () => {
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      fulfillmentType: "course",
      commerceDomain: "course",
      deliveryConfig: { id: "delivery-config-1", status: "active", fulfillmentType: "course" },
      vendor: { id: "vendor-1", betaFeatureGrants: [] },
    });
    const response = await POST(checkoutRequest(undefined, { shipping: null }));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: "FEATURE_DISABLED" });
    expect(db.paymentTransaction.create).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("refuses a course order bump while the vendor's courses module is closed (F-001)", async () => {
    const main = await db.product.findFirst();
    db.product.findFirst.mockReset();
    db.product.findFirst
      .mockResolvedValueOnce({ ...main, vendor: { id: "vendor-1", betaFeatureGrants: [] } })
      .mockResolvedValueOnce({
        ...main, id: "bump-course", slug: "bump-course", priceCents: 500, fulfillmentType: "course", commerceDomain: "course",
        deliveryConfig: { id: "delivery-config-2", status: "active", fulfillmentType: "course" },
      });
    const response = await POST(checkoutRequest(undefined, { orderBump: { productId: "bump-course" } }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "FEATURE_DISABLED" });
    expect(db.paymentTransaction.create).not.toHaveBeenCalled();
  });

  it("locks a course policy snapshot into trusted checkout metadata", async () => {
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      vendor: { id: "vendor-1", betaFeatureGrants: ["courses"] },
      fulfillmentType: "course",
      commerceDomain: "course",
      courseContentOwnerMembershipId: "membership-f",
      coursePromoterShareBps: 2_500,
      coursePolicyVersion: 6,
      deliveryConfig: { id: "delivery-config-1", status: "active", fulfillmentType: "course" },
    });
    const response = await POST(checkoutRequest(undefined, { shipping: null }));
    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data?.metadata).toMatchObject({
      billingPurpose: "buyer_order",
      coursePolicySnapshot: { productId: "product-1", contentOwnerMembershipId: "membership-f", promoterShareBps: 2_500, policyVersion: 6 },
    });
  });

  it("replays the persisted checkout session without creating a second transaction or provider session", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: {
        productId: "product-1",
        checkoutSession: {
          provider: "demo",
          mode: "manual",
          formPayload: { orderNumber: "CD-20260807120000-ABC123", transactionId: "transaction-existing" },
          nextAction: "demo_checkout_transaction_created",
          externalRequired: false,
        },
      },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      transactionId: "transaction-existing",
      orderNumber: "CD-20260807120000-ABC123",
      formPayload: { transactionId: "transaction-existing" },
    });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("replays a pending session from its order snapshot after the product is deactivated", async () => {
    db.product.findFirst.mockResolvedValue(null);
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "payuni",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: {
        productId: "product-1",
        checkoutSession: {
          provider: "payuni",
          mode: "form_post",
          formAction: "https://sandbox.payuni.com.tw/checkout",
          formMethod: "POST",
          formPayload: { MerID: "synthetic-merchant", TradeInfo: "synthetic-payload" },
          nextAction: "submit_provider_form",
          externalRequired: true,
        },
      },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      transactionId: "transaction-existing",
      formAction: "https://sandbox.payuni.com.tw/checkout",
      formMethod: "POST",
    });
    expect(db.product.findFirst).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("replays an unchanged buyer request after the published Funnel and custom fields change", async () => {
    const originalFields = [{ key: "engraving", label: "刻字內容", type: "text", required: true }];
    db.product.findFirst.mockResolvedValue(null);
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValue(null);
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(
        identityHash({ buyer, shipping }, originalFields, { engraving: "原本內容" }),
        originalFields,
      ),
      metadata: {
        productId: "product-1",
        funnel: { slug: "offer", stepId: "order_form", version: 2, productRevision: 4, agreementLabel: "我同意" },
        checkoutSession: {
          provider: "demo", mode: "manual", nextAction: "demo_checkout_transaction_created", externalRequired: false,
        },
      },
    });

    const response = await POST(checkoutRequest(undefined, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
      customCheckoutAnswers: { engraving: "原本內容" },
    }));

    expect(response.status).toBe(200);
    expect(funnelMocks.resolvePublishedFunnelCheckout).not.toHaveBeenCalled();
    expect(db.product.findFirst).not.toHaveBeenCalled();
  });

  it("replays the saved bump terms without looking up a changed bump product", async () => {
    const bumpId = "bump-1";
    const boundIdentity = createHash("sha256")
      .update(`${identityHash()}\u0000order-bump\u0000${bumpId}`)
      .digest("base64url");
    const order = orderSnapshot(boundIdentity);
    order.totalAmountCents = 1500;
    order.items.push({
      productId: bumpId,
      productSlug: "original-bonus",
      lineIndex: 1,
      fulfillmentType: "digital",
      unitPriceCents: 300,
      nonSensitiveSnapshot: { customCheckoutFields: [] },
    });
    db.product.findFirst.mockResolvedValue(null);
    db.paymentTransaction.findUnique.mockResolvedValue({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1500,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: order,
      metadata: {
        productId: "product-1",
        orderBumpProductId: bumpId,
        checkoutAmountCents: 1500,
        checkoutSession: {
          provider: "demo", mode: "manual", nextAction: "demo_checkout_transaction_created", externalRequired: false,
        },
      },
    });

    const replay = await POST(checkoutRequest(undefined, { orderBump: { sku: "original-bonus" } }));
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({ amountCents: 1500 });
    const changedBump = await POST(checkoutRequest(undefined, { orderBump: { sku: "different-bonus" } }));
    expect(changedBump.status).toBe(409);
    await expect(changedBump.json()).resolves.toMatchObject({ code: "CHECKOUT_DETAILS_DIFFER" });
    expect(db.product.findFirst).not.toHaveBeenCalled();
  });

  it("returns a bounded finished response when a paid checkout is retried", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-paid",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-PAID01",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "paid",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: { productId: "product-1" },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Checkout request already finished", code: "CHECKOUT_PAID" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  function resentCheckout(status: string) {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing", vendorId: "vendor-1", providerName: "payuni", checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123", grossAmountCents: 1200, currency: "TWD", status,
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: { productId: "product-1", checkoutSession: {
        provider: "payuni", mode: "form_post", formAction: "https://sandbox.payuni.com.tw/checkout", formMethod: "POST",
        formPayload: { TradeInfo: "synthetic-payload" }, nextAction: "submit_provider_form", externalRequired: true,
      } },
    });
    return POST(checkoutRequest());
  }

  it("does not hand out the stored form of a pending payment on hold (A20-06 review n-3)", async () => {
    replayMocks.loadPendingCheckoutHold.mockResolvedValueOnce({ decision: "confirming_evidence", repurchaseHref: null });
    const response = await resentCheckout("pending");
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING" });
    expect(replayMocks.loadPendingCheckoutHold).toHaveBeenCalledWith(db, expect.objectContaining({ id: "order-1", vendorId: "vendor-1" }), expect.any(Date));
    expect(buyerSupportMocks.issueBuyerSupportGrant).not.toHaveBeenCalled();
  });

  it.each([
    ["paid", undefined, "CHECKOUT_PAID"],
    ["partially_refunded", undefined, "CHECKOUT_PAID"],
    ["refunded", undefined, "CHECKOUT_FINISHED"],
    ["failed", "retry", "CHECKOUT_FINISHED"],
    ["expired", "retry", "CHECKOUT_FINISHED"],
    ["expired", "confirming_window", "PAYMENT_CONFIRMING"],
    ["failed", "confirming_evidence", "PAYMENT_CONFIRMING"],
  ])("answers a resent %s checkout (%s) with the code %s and no form (A20-06 review m-2)", async (status, decision, code) => {
    if (decision) replayMocks.loadBuyerRepayDecisions.mockResolvedValueOnce(new Map([["order-1", { decision, repurchaseHref: null }]]));
    const response = await resentCheckout(status);
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toEqual({ error: expect.any(String), code });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("replays an existing checkout without resolving the current provider", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: {
        productId: "product-1",
        checkoutSession: {
          provider: "demo",
          mode: "manual",
          formPayload: { orderNumber: "CD-20260807120000-ABC123", transactionId: "transaction-existing" },
          nextAction: "demo_checkout_transaction_created",
          externalRequired: false,
        },
      },
    });
    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ transactionId: "transaction-existing" });
    expect(paymentProviderMocks.getPaymentProvider).not.toHaveBeenCalled();
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("fails closed when an idempotency key is bound to another product", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: { productId: "another-product" },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Idempotency key already used for another checkout" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("rejects an idempotency replay when buyer or shipping identity changes", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: { productId: "product-1" },
    });

    const response = await POST(checkoutRequest(undefined, {
      buyer: { ...buyer, email: "different@example.test" },
    }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Idempotency key already used for another checkout", code: "CHECKOUT_DETAILS_DIFFER" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("rejects a direct idempotency replay when custom answers change", async () => {
    const customCheckoutFields = [{ key: "engraving", label: "刻字內容", type: "text", required: true }];
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      customCheckoutFields,
    });
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(
        identityHash({ buyer, shipping }, customCheckoutFields, { engraving: "原本內容" }),
        customCheckoutFields,
      ),
      metadata: { productId: "product-1" },
    });

    const response = await POST(checkoutRequest(undefined, { customCheckoutAnswers: { engraving: "改過內容" } }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Idempotency key already used for another checkout", code: "CHECKOUT_DETAILS_DIFFER" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
  });

  it("rejects a concurrent winner when custom answers differ", async () => {
    const customCheckoutFields = [{ key: "engraving", label: "刻字內容", type: "text", required: true }];
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      customCheckoutFields,
    });
    inventoryMocks.createReservedPaymentTransaction.mockRejectedValueOnce(
      new inventoryMocks.CheckoutIdempotencyConflictError("transaction-winner"),
    );
    db.paymentTransaction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "transaction-winner",
        vendorId: "vendor-1",
        providerName: "demo",
        checkoutIdempotencyKey: idempotencyKey,
        orderNumber: "CD-20260807120000-WINNER",
        grossAmountCents: 1200,
        currency: "TWD",
        status: "pending",
        primaryCommerceOrder: orderSnapshot(
          identityHash({ buyer, shipping }, customCheckoutFields, { engraving: "原本內容" }),
          customCheckoutFields,
        ),
        metadata: { productId: "product-1" },
      });

    const response = await POST(checkoutRequest(undefined, { customCheckoutAnswers: { engraving: "改過內容" } }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Idempotency key already used for another checkout", code: "CHECKOUT_DETAILS_DIFFER" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("returns a bounded in-progress response when a concurrent winner has not persisted provider metadata yet", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: orderSnapshot(identityHash()),
      metadata: { productId: "product-1" },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(425);
    await expect(response.json()).resolves.toEqual({ error: "Checkout already in progress" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("keeps the same checkout identity while the concurrent canonical order is not visible yet", async () => {
    db.paymentTransaction.findUnique.mockResolvedValueOnce({
      id: "transaction-existing",
      vendorId: "vendor-1",
      providerName: "demo",
      checkoutIdempotencyKey: idempotencyKey,
      orderNumber: "CD-20260807120000-ABC123",
      grossAmountCents: 1200,
      currency: "TWD",
      status: "pending",
      primaryCommerceOrder: null,
      metadata: {
        productId: "product-1",
        checkoutSession: {
          provider: "demo",
          mode: "manual",
          nextAction: "demo_checkout_transaction_created",
          externalRequired: false,
        },
      },
    });

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(425);
    await expect(response.json()).resolves.toEqual({ error: "Checkout already in progress" });
    expect(inventoryMocks.createReservedPaymentTransaction).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(buyerSupportMocks.issueBuyerSupportGrant).not.toHaveBeenCalled();
  });

  it("replays the same checkout after buyer support access briefly fails", async () => {
    db.paymentTransaction.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "transaction-1",
        vendorId: "vendor-1",
        providerName: "demo",
        checkoutIdempotencyKey: idempotencyKey,
        orderNumber: "CD-20260807120000-ABC123",
        grossAmountCents: 1200,
        currency: "TWD",
        status: "pending",
        primaryCommerceOrder: orderSnapshot(identityHash()),
        metadata: {
          productId: "product-1",
          checkoutSession: {
            provider: "demo",
            mode: "manual",
            nextAction: "demo_checkout_transaction_created",
            externalRequired: false,
          },
        },
      });
    buyerSupportMocks.issueBuyerSupportGrant.mockRejectedValueOnce(new Error("synthetic support grant outage"));

    const first = await POST(checkoutRequest());
    expect(first.status).toBe(503);
    await expect(first.json()).resolves.toEqual({ error: "Checkout support access unavailable" });

    const retry = await POST(checkoutRequest());
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({ transactionId: "transaction-1" });
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
    expect(createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(buyerSupportMocks.issueBuyerSupportGrant).toHaveBeenCalledTimes(2);
  });
});

describe("checkout affiliate click attribution", () => {
  const visitorId = "visitor-123456789012345";

  it("stores a server-verified, current same-visitor affiliate click and its resolved referral code", async () => {
    db.affiliateClick.findFirst.mockResolvedValue({
      id: "click-1",
      affiliateId: "affiliate-1",
      referralCode: "VALIDCODE",
      affiliate: { code: "VALIDCODE", vendorId: "vendor-1", isActive: true },
    });

    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "click-1", visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1", referralCode: "FORGEDCODE" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "click-1", vendorId: "vendor-1", visitorId }),
    }));
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ affiliateClickId: "click-1", referralCode: "VALIDCODE" }),
      }),
    }));
    expect(createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({ referralCode: "VALIDCODE" }));
    expect(affiliatePolicyMocks.freezeMerchantAffiliateCheckout).toHaveBeenCalledWith(
      commerceOrderMocks.createCommerceOrderForCheckout.mock.calls[0]![0],
      { vendorId: "vendor-1", transactionId: "transaction-1", orderId: "order-1", affiliateId: "affiliate-1", referralCode: "VALIDCODE" },
    );
  });

  it("stores a server-owned team click for conversion attribution without inventing affiliate commission", async () => {
    db.affiliateClick.findFirst.mockResolvedValue({
      id: "click-team-1",
      affiliateId: null,
      referralCode: null,
      affiliate: null,
      live: { quotaPolicy: { affiliateMode: "disabled" } },
      teamAttribution: { id: "team-click-1" },
    });

    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "click-team-1", visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "click-team-1",
        vendorId: "vendor-1",
        visitorId,
        OR: [
          { affiliate: { is: { vendorId: "vendor-1", isActive: true } } },
          { teamAttribution: { is: { vendorId: "vendor-1" } } },
        ],
      }),
      select: expect.objectContaining({ teamAttribution: { select: { id: true } } }),
    }));
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ affiliateClickId: "click-team-1" }),
      }),
    }));
    const metadata = db.paymentTransaction.create.mock.calls[0]?.[0].data.metadata;
    expect(metadata).not.toHaveProperty("referralCode");
    expect(createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({ referralCode: undefined }));
  });

  it("fails closed when a live policy disables legacy affiliate attribution", async () => {
    db.affiliateClick.findFirst.mockResolvedValue({
      id: "click-1",
      affiliateId: "affiliate-1",
      referralCode: "VALIDCODE",
      affiliate: { code: "VALIDCODE", vendorId: "vendor-1", isActive: true },
      live: { quotaPolicy: { affiliateMode: "disabled" } },
    });

    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "click-1", visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1" },
    ));

    expect(response.status).toBe(200);
    expectNoAffiliateAttribution();
  });

  it("does not use an attribution cookie for a different visitor", async () => {
    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "click-1", visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=visitor-987654321098765`,
      { vendorId: "vendor-1", productId: "product-1", referralCode: "FORGEDCODE" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
    expectNoAffiliateAttribution();
  });

  it("does not use an expired attribution cookie", async () => {
    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "click-1", visitorId, issuedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 })}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1", referralCode: "FORGEDCODE" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
    expectNoAffiliateAttribution();
  });

  it("does not use an unknown attribution click", async () => {
    const response = await POST(checkoutRequest(
      `${attributionCookie({ clickId: "unknown-click", visitorId, issuedAt: Date.now() })}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1", referralCode: "FORGEDCODE" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).toHaveBeenCalled();
    expectNoAffiliateAttribution();
  });

  it("does not use a forged referral code when the attribution cookie is missing", async () => {
    const response = await POST(checkoutRequest(
      undefined,
      { vendorId: "vendor-1", productId: "product-1", referralCode: "FORGEDCODE" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
    expectNoAffiliateAttribution();
  });

  it("ignores an unsigned legacy attribution cookie and still completes checkout", async () => {
    const legacyValue = Buffer.from(JSON.stringify({ clickId: "click-1", visitorId, issuedAt: Date.now() })).toString("base64url");
    const response = await POST(checkoutRequest(
      `celebratedeal_attribution=${legacyValue}; celebratedeal_visitor=${visitorId}`,
      { vendorId: "vendor-1", productId: "product-1" },
    ));

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
    expectNoAffiliateAttribution();
  });
});

describe("checkout form submission attribution", () => {
  it.each(["project-1", "project-other", null])("bounds signed registration attribution to Funnel project: %s", async (projectId) => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId } });
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce(funnelResolution());
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
    }));
    expect(response.status).toBe(200);
    const metadata = db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata;
    if (projectId === "project-1") {
      expect(metadata).toMatchObject({ formSubmissionId: "submission-1", sourceLiveId: "live-1" });
    } else {
      expect(metadata).not.toHaveProperty("formSubmissionId");
      expect(metadata).not.toHaveProperty("sourceLiveId");
    }
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ projectId: "project-1" }));
  });

  it.each([[true, "project-1"], [false, undefined]])("looks for a newer registration only in the funnel's own sales project (funnel: %s)", async (inFunnel, projectId) => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: "project-1", quotaPolicy: null },
      teamAttribution: { vendorId: "vendor-1", teamId: "team-1", promoterMembershipId: "member-a", contentOwnerMembershipId: "member-f", attributedAt: new Date(Date.now() - 60_000) } });
    if (inFunnel) funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce(funnelResolution());
    const visitorId = "visitor-12345678901234567890";
    const entry = encodeRegistrationEntryCookie({ clickId: "click-newer", visitorId, issuedAt: Date.now() });
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}; celebratedeal_visitor=${visitorId}; celebratedeal_registration_entry=${entry}`,
      inFunnel ? { funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 }, agreementAccepted: true } : {}));
    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "click-newer", vendorId: "vendor-1", ...(projectId ? { live: { is: { projectId } } } : {}) }),
    }));
    if (!projectId) expect(db.affiliateClick.findFirst.mock.calls.find(([query]) => query.where.id === "click-newer")?.[0].where).not.toHaveProperty("live");
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata).not.toHaveProperty("teamConversionClickId");
  });

  it("books a non-Funnel order under the verified live project when the product is linked to it", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: "project-1" } });
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`));
    expect(response.status).toBe(200);
    expect(db.salesProjectProduct.count).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", projectId: "project-1", productId: { in: ["product-1"] } } });
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ projectId: "project-1" }));
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata).toMatchObject({ formSubmissionId: "submission-1", sourceLiveId: "live-1" });
  });

  it("checks out a product outside the verified live project without a project scope and keeps the registration attribution", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: "project-1" } });
    db.salesProjectProduct.count.mockResolvedValueOnce(0);
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`));
    expect(response.status).toBe(200);
    const orderInput = commerceOrderMocks.createCommerceOrderForCheckout.mock.calls[0]?.[1];
    expect(orderInput).toMatchObject({ vendorId: "vendor-1", productId: "product-1" });
    expect(orderInput?.projectId).toBeUndefined();
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata).toMatchObject({ formSubmissionId: "submission-1", sourceLiveId: "live-1" });
  });

  it.each([[2, "project-1"], [1, undefined]])("requires the order bump to be in the verified live project too (%s linked)", async (linked, projectId) => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: "project-1" } });
    const main = await db.product.findFirst();
    db.product.findFirst.mockReset();
    db.product.findFirst.mockResolvedValueOnce(main).mockResolvedValueOnce({ ...main, id: "bump-1", slug: "bump-1", priceCents: 300 });
    db.salesProjectProduct.count.mockResolvedValueOnce(linked);
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`, {
      orderBump: { productId: "bump-1" },
    }));
    expect(response.status).toBe(200);
    expect(db.salesProjectProduct.count).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", projectId: "project-1", productId: { in: ["product-1", "bump-1"] } } });
    expect(commerceOrderMocks.createCommerceOrderForCheckout.mock.calls[0]?.[1]).toMatchObject({ orderBumpProductId: "bump-1" });
    expect(commerceOrderMocks.createCommerceOrderForCheckout.mock.calls[0]?.[1]?.projectId).toBe(projectId);
  });

  it.each([
    ["another F", { vendorId: "vendor-1", contentOwnerMembershipId: "membership-f1" }, false],
    ["the same F", { vendorId: "vendor-1", contentOwnerMembershipId: "membership-f2" }, true],
    ["another vendor's lead", { vendorId: "vendor-2", contentOwnerMembershipId: "membership-f1" }, true],
    ["no team lead", null, true],
  ])("carries a registration's team lead into a course checkout only when it names the course's F: %s", async (_label, teamAttribution, carried) => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: null }, teamAttribution });
    db.product.findFirst.mockResolvedValueOnce({
      ...(await db.product.findFirst()),
      vendor: { id: "vendor-1", betaFeatureGrants: ["courses"] },
      fulfillmentType: "course", commerceDomain: "course",
      courseContentOwnerMembershipId: "membership-f2", coursePromoterShareBps: 2_500, coursePolicyVersion: 6,
      deliveryConfig: { id: "delivery-config-1", status: "active", fulfillmentType: "course" },
    });
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`, { shipping: null }));
    expect(response.status).toBe(200);
    const metadata = db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata;
    // The live keeps the sale either way; only the team lead is withheld.
    expect(metadata).toMatchObject({ sourceLiveId: "live-1", coursePolicySnapshot: { contentOwnerMembershipId: "membership-f2" } });
    if (carried) expect(metadata).toMatchObject({ formSubmissionId: "submission-1" });
    else expect(metadata).not.toHaveProperty("formSubmissionId");
  });

  it("keeps a registration's team lead for a non-course product whatever F it names", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: null },
      teamAttribution: { vendorId: "vendor-1", contentOwnerMembershipId: "membership-f1" } });
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`));
    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata).toMatchObject({ formSubmissionId: "submission-1", sourceLiveId: "live-1" });
  });

  it("does not look up project links for a registration whose live has no project", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: null } });
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`));
    expect(response.status).toBe(200);
    expect(db.salesProjectProduct.count).not.toHaveBeenCalled();
    expect(commerceOrderMocks.createCommerceOrderForCheckout.mock.calls[0]?.[1]?.projectId).toBeUndefined();
  });

  it("keeps the Funnel project as the product-scope guard without a project link lookup", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce({ id: "submission-1", liveId: "live-1", live: { projectId: "project-1" } });
    funnelMocks.resolvePublishedFunnelCheckout.mockResolvedValueOnce(funnelResolution());
    db.salesProjectProduct.count.mockResolvedValue(0);
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`, {
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
    }));
    expect(response.status).toBe(200);
    expect(db.salesProjectProduct.count).not.toHaveBeenCalled();
    expect(commerceOrderMocks.createCommerceOrderForCheckout).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ projectId: "project-1" }));
  });

  it.each(["raw", "tampered"])("does not assign a registration from a %s cookie", async (kind) => {
    const cookie = kind === "raw" ? "celebratedeal_form_submission=submission-1"
      : `${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}tampered`;
    expect((await POST(checkoutRequest(cookie))).status).toBe(200);
    expect(db.formSubmission.findFirst).not.toHaveBeenCalled();
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.metadata).not.toHaveProperty("formSubmissionId");
  });

  it("carries a verified same-vendor live registration into transaction metadata", async () => {
    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`));

    expect(response.status).toBe(200);
    expect(db.formSubmission.findFirst).toHaveBeenCalledWith({
      where: {
        id: "submission-1",
        verificationStatus: "VERIFIED",
        form: { vendorId: "vendor-1" },
        live: { is: { vendorId: "vendor-1" } },
      },
      select: { id: true, liveId: true, live: { select: { projectId: true, quotaPolicy: true } },
        teamAttribution: { select: { vendorId: true, teamId: true, promoterMembershipId: true, contentOwnerMembershipId: true, attributedAt: true } } },
    });
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.objectContaining({ formSubmissionId: "submission-1", sourceLiveId: "live-1" }) }),
    }));
    expect(db.paymentTransaction.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.objectContaining({ formSubmissionId: "submission-1", sourceLiveId: "live-1" }) }),
    }));
    expect(response.headers.getSetCookie().join("\n")).toContain("celebratedeal_form_submission=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=lax");
    expect(response.headers.getSetCookie().join("\n")).not.toContain(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=`);
  });

  it("ignores a cross-vendor or invalid submission cookie without blocking checkout", async () => {
    db.formSubmission.findFirst.mockResolvedValue(null);

    const response = await POST(checkoutRequest(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "foreign-submission" })}`));

    expect(response.status).toBe(200);
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.not.objectContaining({ formSubmissionId: expect.anything() }) }),
    }));
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toContain("celebrate_support_");
  });

  it("checks out normally when the attribution cookie is missing", async () => {
    const response = await POST(checkoutRequest());

    expect(response.status).toBe(200);
    expect(db.formSubmission.findFirst).not.toHaveBeenCalled();
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.not.objectContaining({ formSubmissionId: expect.anything() }) }),
    }));
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toContain("celebrate_support_");
  });

  it("ignores a malformed attribution cookie without blocking checkout", async () => {
    const response = await POST(checkoutRequest("celebratedeal_form_submission=not/a-submission-id"));

    expect(response.status).toBe(200);
    expect(db.formSubmission.findFirst).not.toHaveBeenCalled();
    expect(db.paymentTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.not.objectContaining({ formSubmissionId: expect.anything() }) }),
    }));
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toContain("celebrate_support_");
  });
});

describe("checkout provider failures", () => {
  it("keeps the original discount binding and blocks a new-key retry after provider failure", async () => {
    const { LiveVoucherAlreadyUsedError } = await import("@/lib/live-interaction");
    liveInteractionMocks.resolveEligibleVoucherClaim
      .mockResolvedValueOnce({ id: "live-claim", discountAmountCents: 200 })
      .mockRejectedValueOnce(new LiveVoucherAlreadyUsedError());
    createCheckoutSession.mockRejectedValueOnce(new Error("synthetic provider outage"));
    const cookie = `celebratedeal_flash_voucher=${"A".repeat(43)}`;
    const first = await POST(checkoutRequest(cookie));
    expect(first.status).toBe(502);
    expect(liveInteractionMocks.consumeLive).toHaveBeenCalledTimes(1);
    expect(inventoryMocks.failPendingCheckoutAndReleaseInventory).toHaveBeenCalledTimes(1);
    admissionMocks.verifyCheckoutAdmission.mockReturnValueOnce({
      vendorId: "vendor-1", productId: "product-1", productRevision: 4,
      idempotencyKey: "11111111-1111-4111-8111-111111111111", expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    const retry = await POST(checkoutRequest(cookie, { idempotencyKey: "11111111-1111-4111-8111-111111111111" }));
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ code: "LIVE_VOUCHER_ALREADY_USED" });
    expect(createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(inventoryMocks.createReservedPaymentTransaction).toHaveBeenCalledTimes(1);
    expect(db.paymentTransaction.create.mock.calls[0]?.[0]?.data.grossAmountCents).toBe(1000);
  });

  it("returns a retryable 503 when the reservation exhausts its Serializable retries (B-2)", async () => {
    const { Prisma } = await import("@prisma/client");
    inventoryMocks.createReservedPaymentTransaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(
      "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
      { code: "P2034", clientVersion: "6.19.3" },
    ));

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ error: "Checkout is busy; nothing was charged. Please try again.", code: "CHECKOUT_BUSY" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(inventoryMocks.failPendingCheckoutAndReleaseInventory).not.toHaveBeenCalled();
  });

  it("keeps a generic 502 for a non-retryable reservation failure", async () => {
    inventoryMocks.createReservedPaymentTransaction.mockRejectedValueOnce(new Error("synthetic reservation failure"));
    const response = await POST(checkoutRequest());
    expect(response.status).toBe(502);
    expect(response.headers.get("Retry-After")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: "Unable to start checkout" });
  });

  it("returns sold out when inventory is consumed between product lookup and reservation", async () => {
    inventoryMocks.createReservedPaymentTransaction.mockRejectedValueOnce(
      new inventoryMocks.InventoryUnavailableError(),
    );

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Product is sold out", code: "CHECKOUT_SOLD_OUT" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("fails the transaction without trusting the request Host when the production app URL is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    checkoutReadiness.mockReturnValueOnce("ready");

    const response = await POST(checkoutRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: "Unable to start checkout" });
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(db.paymentTransaction.update).toHaveBeenCalledWith({
      where: { id: "transaction-1" },
      data: { status: "failed" },
    });
  });

  it("returns a generic 502 and does not create a provider checkout when transaction creation fails", async () => {
    const databaseError = new Error(
      "database create failed for order CD-20330101010101-ABC123 via payuni: fake-database-secret-token",
    );
    db.paymentTransaction.create.mockRejectedValue(databaseError);

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(502);
    expect(serializedResponse).toBe('{"error":"Unable to start checkout"}');
    expect(serializedResponse).not.toContain("CD-20330101010101-ABC123");
    expect(serializedResponse).not.toContain("payuni");
    expect(serializedResponse).not.toContain("fake-database-secret-token");
    expect(createCheckoutSession).not.toHaveBeenCalled();
    expect(db.paymentTransaction.update).not.toHaveBeenCalled();
  });

  it("returns a generic 502 after marking the transaction failed without leaking provider details", async () => {
    const providerError = new Error("provider checkout failed: fake-provider-secret-token");
    createCheckoutSession.mockRejectedValue(providerError);

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(502);
    expect(serializedResponse).toBe('{"error":"Unable to start checkout"}');
    expect(serializedResponse).not.toContain("fake-provider-secret-token");
    expect(db.paymentTransaction.update).toHaveBeenCalledWith({
      where: { id: "transaction-1" },
      data: { status: "failed" },
    });
    expect(db.paymentTransaction.update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify({
      create: db.paymentTransaction.create.mock.calls,
      update: db.paymentTransaction.update.mock.calls,
    })).not.toContain("fake-provider-secret-token");
  });

  it("returns the same generic 502 when marking the transaction failed also fails", async () => {
    const providerError = new Error("provider checkout failed: fake-provider-secret-token");
    const databaseError = new Error("database update failed: fake-database-secret-token");
    createCheckoutSession.mockRejectedValue(providerError);
    db.paymentTransaction.update.mockRejectedValue(databaseError);

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(502);
    expect(serializedResponse).toBe('{"error":"Unable to start checkout"}');
    expect(serializedResponse).not.toContain("fake-provider-secret-token");
    expect(serializedResponse).not.toContain("fake-database-secret-token");
    expect(db.paymentTransaction.update).toHaveBeenCalledWith({
      where: { id: "transaction-1" },
      data: { status: "failed" },
    });
    expect(db.paymentTransaction.update).toHaveBeenCalledTimes(1);
  });

  it("marks the transaction failed and returns a generic 502 without a checkout payload when checkout-session metadata persistence fails", async () => {
    const databaseError = new Error("database update failed: fake-database-secret-token");
    db.paymentTransaction.update.mockRejectedValueOnce(databaseError);
    createCheckoutSession.mockResolvedValue({
      provider: "demo",
      mode: "redirect",
      checkoutUrl: "https://provider.example.test/checkout/fake-provider-session-token",
      nextAction: "continue_with_provider",
      externalRequired: true,
    });

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(502);
    expect(serializedResponse).toBe('{"error":"Unable to start checkout"}');
    expect(serializedResponse).not.toContain("fake-database-secret-token");
    expect(serializedResponse).not.toContain("fake-provider-session-token");
    expect(JSON.parse(serializedResponse)).not.toMatchObject({
      ok: true,
      provider: expect.anything(),
      orderNumber: expect.anything(),
      transactionId: expect.anything(),
      checkoutUrl: expect.anything(),
      nextAction: expect.anything(),
    });
    expect(db.paymentTransaction.update).toHaveBeenCalledTimes(2);
    expect(db.paymentTransaction.update).toHaveBeenNthCalledWith(1, {
      where: { id: "transaction-1" },
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          checkoutSession: expect.objectContaining({ provider: "demo", mode: "redirect" }),
        }),
      }),
    });
    expect(db.paymentTransaction.update).toHaveBeenNthCalledWith(2, {
      where: { id: "transaction-1" },
      data: { status: "failed" },
    });
  });

  it("returns the same generic 502 without checkout data when metadata-failure compensation also fails", async () => {
    const metadataError = new Error("metadata update failed: fake-database-secret-token");
    const compensationError = new Error("failed-status update failed: fake-compensation-secret-token");
    db.paymentTransaction.update.mockRejectedValueOnce(metadataError).mockRejectedValueOnce(compensationError);
    createCheckoutSession.mockResolvedValue({
      provider: "demo",
      mode: "redirect",
      checkoutUrl: "https://provider.example.test/checkout/fake-provider-session-token",
      nextAction: "continue_with_provider",
      externalRequired: true,
    });

    const response = await POST(checkoutRequest());
    const serializedResponse = await response.text();

    expect(response.status).toBe(502);
    expect(serializedResponse).toBe('{"error":"Unable to start checkout"}');
    expect(serializedResponse).not.toContain("fake-database-secret-token");
    expect(serializedResponse).not.toContain("fake-compensation-secret-token");
    expect(serializedResponse).not.toContain("fake-provider-session-token");
    expect(JSON.parse(serializedResponse)).not.toMatchObject({
      ok: true,
      provider: expect.anything(),
      orderNumber: expect.anything(),
      transactionId: expect.anything(),
      checkoutUrl: expect.anything(),
      nextAction: expect.anything(),
    });
    expect(db.paymentTransaction.update).toHaveBeenCalledTimes(2);
    expect(db.paymentTransaction.update).toHaveBeenNthCalledWith(2, {
      where: { id: "transaction-1" },
      data: { status: "failed" },
    });
  });
});
