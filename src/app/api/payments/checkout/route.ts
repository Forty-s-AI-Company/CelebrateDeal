import { paymentTransactionPurposeFor } from "@/lib/payment-transaction-purpose";
import { FORM_SUBMISSION_CHAT_SESSION_COOKIE, verifyFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { isSupportedCheckoutCurrency } from "@/lib/checkout-currency";
import { recordUnsupportedCurrencyRefusal } from "@/lib/checkout-currency-audit";
import { assertFlashSaleAdmission, consumeFlashSaleQuote, flashSaleBearerFromRequest, FlashSaleUnavailableError, resolveFlashSaleQuote } from "@/lib/live-flash-sale";
import { consumeCheckoutVoucherClaim, VoucherClaimConflictError, type EligibleCheckoutVoucherClaim } from "@/lib/checkout-voucher-claim";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { DISCOUNT_CODE_IP_RATE_LIMIT, resolveThrottledDiscountCodeQuote } from "@/lib/discount-code-lookup-throttle";
import { verifyDiscountCodePreviewToken } from "@/lib/discount-code-preview-token";
import {
  DISCOUNT_CODE_ERROR_CODES,
  DiscountCodeUnavailableError,
  normalizeDiscountCode,
  reserveDiscountCodeRedemption,
  discountCodeTryLaterReply,
  resolveDiscountCodeQuote,
  type DiscountCodeQuote,
  type DiscountCodeRejection,
} from "@/lib/discount-codes";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { getCanonicalAppUrl, getPaymentReturnAppUrl } from "@/lib/app-url";
import {
  CHECKOUT_AMOUNT_OVER_LIMIT_CODE,
  checkoutRequiresPhone,
  checkoutRequiresShipping,
  CommerceCheckoutRequestSchema,
  type CommerceCheckoutFulfillmentType,
} from "@/lib/commerce-checkout";
import {
  checkoutSessionTokenFromRequest,
  verifyCheckoutAdmission,
} from "@/lib/checkout-admission";
import {
  CommerceOrderPiiValidationError,
  createCommerceOrderIdentityHash,
  parseCommerceOrderPii,
  type CommerceOrderPii,
} from "@/lib/commerce-order-pii";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { registrationProjectForCheckoutProducts, registrationTeamLeadMatchesCourse } from "@/lib/checkout-registration-project";
import { captureTrackingBrowserContext } from "@/lib/tracking-browser-context";
import { newerRegistrationEntry, registrationAffiliate } from "@/lib/live-partner-entry";
import { freezeMerchantAffiliateCheckout, MerchantAffiliatePolicyConflict, MerchantAffiliatePolicyDenied } from "@/lib/merchant-affiliate-policy-service";
import { assertPostPurchaseCreditReplay, consumePostPurchaseCredit, postPurchaseCreditQuoteHash, postPurchaseRequestCookies,
  PostPurchaseUnavailableError, resolvePostPurchaseCreditQuote } from "@/lib/post-purchase-credit";
import {
  CommerceCustomCheckoutValidationError,
  createCustomCheckoutIdentityHash,
  parseCustomCheckoutFields,
  validateCustomCheckoutAnswers,
} from "@/lib/commerce-custom-checkout";
import {
  CHECKOUT_ADMISSION_EXPIRED_CODE,
  CHECKOUT_DETAILS_DIFFER_CODE,
  CHECKOUT_FINISHED_CODE,
  CHECKOUT_NOT_SELLABLE_CODE,
  CHECKOUT_OFFER_CHANGED_CODE,
  CHECKOUT_PAID_CODE,
  CHECKOUT_PRODUCT_CHANGED_CODE,
  CHECKOUT_SOLD_OUT_CODE,
  PAYMENT_CONFIRMING_CODE,
  REPLACED_ORDER_CHANGED_CODE,
} from "@/lib/buyer-repay-copy";
import { assertReplacedOrderMayBeBoughtAgain, ReplacedOrderChangedError } from "@/lib/checkout-replaced-order";
import { isRepayConfirming, loadBuyerRepayDecisions, loadPendingCheckoutHold } from "@/lib/buyer-repay-guard";
import { getDb } from "@/lib/db";
import {
  CheckoutIdempotencyConflictError,
  createReservedPaymentTransaction,
  failPendingCheckoutAndReleaseInventory,
  InventoryUnavailableError,
  ProductChangedError,
} from "@/lib/inventory-reservations";
import { coursePolicySnapshotFromProduct } from "@/lib/course-policy-snapshot";
import { isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { getPaymentProvider } from "@/lib/payment-providers";
import { PAYUNI_MAX_TRADE_AMOUNT_CENTS } from "@/lib/payment-providers/payuni-amount";
import { parseCheckoutInvoiceSelection } from "@/lib/taiwan-invoice-validator";
import { createInvoiceCheckoutIdentityHash } from "@/lib/taiwan-invoice-request";
import {
  checkoutReadinessAllowsNewTransaction,
  checkoutSessionHasUsableDestination,
  type CheckoutProviderReadiness,
  type CheckoutSessionResult,
} from "@/lib/payment-providers/types";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  buyerSupportCookieOptions,
  issueBuyerSupportGrant,
  type BuyerSupportCookie,
} from "@/lib/buyer-support-access";
import { allowsLegacyAffiliateAttribution } from "@/lib/live-quota-policy";
import { wp4SourceBoundTransactionMetadata } from "@/lib/wp4-source-bound-transaction";
import { withPaymentOrderNumberRetry } from "@/lib/payment-order-number";
import { resolvePublishedFunnelCheckout, type ResolvedFunnelCheckout } from "@/lib/funnel-commerce-service";
import {
  AUTOMATION_VOUCHER_COOKIE,
  FLASH_VOUCHER_COOKIE,
  LiveVoucherAlreadyUsedError,
  resolveEligibleVoucherClaim,
  resolveEligibleAutomationVoucherClaim,
} from "@/lib/live-interaction";
import {
  ATTRIBUTION_TTL_SECONDS,
  attributionCookieFromRequest,
  normalizeReferralCode,
  visitorIdFromRequest,
} from "@/lib/team-funnel-attribution";
import { featureDisabledResponse, isProductPurchasable } from "@/lib/feature-gates";
import { isVendorAvailableForPublic } from "@/lib/vendor-suspension-state";
import { isTransientTransactionConflict } from "@/lib/serializable-retry";

/**
 * B-2: buyers of one hot product queue inside the inventory reservation's
 * Serializable retry loop (inventory-reservations.ts: 12 attempts, backoff up
 * to 1 s, about 6.6 s of backoff in the worst case) before the provider call.
 * Give the request an explicit limit instead of relying on the platform
 * default; after() work is not scheduled here.
 */
export const maxDuration = 60;

/** Seconds a buyer waits before pressing pay again after CHECKOUT_BUSY. */
const CHECKOUT_BUSY_RETRY_AFTER_SECONDS = 3;

const CheckoutRequest = CommerceCheckoutRequestSchema.extend({
  // Kept only for backward-compatible request parsing. Attribution remains
  // server-owned and this value is never trusted or persisted.
  referralCode: z.string().max(128).optional(),
});

const FORM_SUBMISSION_COOKIE = "celebratedeal_form_submission";

type CheckoutRequestData = z.infer<typeof CheckoutRequest>;
type CheckoutAdmission = NonNullable<ReturnType<typeof verifyCheckoutAdmission>>;
const existingCheckoutInclude = {
  primaryCommerceOrder: {
    select: {
      id: true,
      vendorId: true,
      status: true,
      checkoutIdempotencyKey: true,
      checkoutIdentityHash: true,
      totalAmountCents: true,
      currency: true,
      items: {
        select: {
          productId: true,
          productSlug: true,
          lineIndex: true,
          fulfillmentType: true,
          unitPriceCents: true,
          nonSensitiveSnapshot: true,
        },
        orderBy: { lineIndex: "asc" },
      },
    },
  },
} as const satisfies Prisma.PaymentTransactionInclude;
type ExistingCheckoutTransaction = Prisma.PaymentTransactionGetPayload<{ include: typeof existingCheckoutInclude }>;
type CheckoutAdmissionResult =
  | { ok: true; admission: CheckoutAdmission }
  | { ok: false; response: NextResponse };

function validatedCheckoutAdmission(
  request: Request,
  data: CheckoutRequestData,
): CheckoutAdmissionResult {
  let admission;
  try {
    admission = verifyCheckoutAdmission({
      admissionToken: data.admissionToken,
      sessionToken: checkoutSessionTokenFromRequest(request),
    });
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Checkout admission unavailable" }, { status: 503 }),
    };
  }
  if (
    !admission
    || admission.vendorId !== data.vendorId
    || admission.productId !== data.productId
    || admission.idempotencyKey !== data.idempotencyKey
  ) {
    return {
      ok: false,
      response: savedIdentityRefusal("Checkout admission expired or invalid", CHECKOUT_ADMISSION_EXPIRED_CODE),
    };
  }
  return { ok: true, admission };
}

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function requestCookie(request: Request, name: string) {
  for (const segment of (request.headers.get("cookie") ?? "").split(";").slice(0, 100)) {
    const separator = segment.indexOf("=");
    if (separator <= 0 || segment.slice(0, separator).trim() !== name) continue;
    const value = segment.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : null;
  }
  return null;
}

function discountCodeErrorResponse(reason: DiscountCodeRejection) {
  return NextResponse.json({ error: "Discount code unavailable", code: DISCOUNT_CODE_ERROR_CODES[reason] }, {
    status: 409, headers: { "Cache-Control": "private, no-store" },
  });
}

function discountCodeTryLaterResponse(retryAfterSeconds: number) {
  const reply = discountCodeTryLaterReply(retryAfterSeconds);
  return NextResponse.json(reply.body, reply.init);
}

type CheckoutPromotion = { discountQuote: DiscountCodeQuote | null; voucherClaim: EligibleCheckoutVoucherClaim };

/**
 * Review MJ-1: a valid preview token (same vendor, product and code, not
 * expired) skips the guessing throttle and the per-IP discount-code limit;
 * without one, checkout passes both so it cannot become a guessing channel.
 * Either way the amount comes only from the DiscountCode row, and a token
 * issued for an older revision of the code is refused.
 */
async function checkoutDiscountCodeQuote(
  request: Request,
  data: CheckoutRequestData & { discountCode: string },
  input: { product: { id: string; priceCents: number; currency: string }; orderBumpProduct: { priceCents: number } | null },
): Promise<DiscountCodeQuote | NextResponse> {
  const now = new Date();
  const context = {
    vendorId: data.vendorId,
    productId: input.product.id,
    primaryPriceCents: input.product.priceCents,
    additionalAmountCents: input.orderBumpProduct?.priceCents ?? 0,
    currency: input.product.currency,
    now,
  };
  const normalizedCode = normalizeDiscountCode(data.discountCode);
  const token = normalizedCode
    ? verifyDiscountCodePreviewToken(data.discountCodeToken, { vendorId: data.vendorId, productId: input.product.id, normalizedCode, now })
    : null;
  if (!token) {
    const limited = await checkRateLimit(request, DISCOUNT_CODE_IP_RATE_LIMIT.key, DISCOUNT_CODE_IP_RATE_LIMIT.limit, DISCOUNT_CODE_IP_RATE_LIMIT.windowMs);
    if (limited) return limited;
  }
  const result = token
    ? await resolveDiscountCodeQuote(getDb(), data.discountCode, context)
    : await resolveThrottledDiscountCodeQuote(getDb(), data.discountCode, context);
  if (!result.ok) {
    return result.reason === "throttled" ? discountCodeTryLaterResponse(result.retryAfterSeconds) : discountCodeErrorResponse(result.reason);
  }
  if (token && token.revision !== result.quote.revision) return discountCodeErrorResponse("changed");
  if (data.expectedDiscountAmountCents !== undefined && data.expectedDiscountAmountCents !== result.quote.discountAmountCents) {
    return discountCodeErrorResponse("changed");
  }
  return result.quote;
}

/**
 * A4-01: one promotion per order. A typed discount code is refused next to a
 * flash sale or post-purchase credit, and otherwise takes the place of an
 * automation/live voucher (which is then left unused). The code is looked up
 * only within the vendor whose product is being bought.
 */
async function resolveCheckoutPromotion(
  request: Request,
  data: CheckoutRequestData,
  input: {
    product: { id: string; priceCents: number; currency: string };
    orderBumpProduct: { priceCents: number } | null;
    exclusiveOffer: boolean;
  },
): Promise<CheckoutPromotion | NextResponse> {
  if (data.discountCode !== undefined) {
    if (input.exclusiveOffer) return discountCodeErrorResponse("not_combinable");
    const discount = await checkoutDiscountCodeQuote(request, { ...data, discountCode: data.discountCode }, input);
    if (discount instanceof Response) return discount;
    return { discountQuote: discount, voucherClaim: null };
  }
  if (input.exclusiveOffer) return { discountQuote: null, voucherClaim: null };
  try {
    const voucherClaim = await eligibleCheckoutVoucherClaim(request, {
      vendorId: data.vendorId,
      productId: input.product.id,
      priceCents: input.product.priceCents,
      currency: input.product.currency,
    });
    return { discountQuote: null, voucherClaim };
  } catch (error) {
    if (error instanceof LiveVoucherAlreadyUsedError) return NextResponse.json({ error: "優惠券已綁定先前訂單，請確認原訂單付款狀態後再試。", code: "LIVE_VOUCHER_ALREADY_USED" }, { status: 409 });
    throw error;
  }
}

/** The normalized code a stored checkout used, or null. */
function storedDiscountCode(metadata: Record<string, unknown>) {
  const stored = metadataObject(metadata.discountCode);
  return typeof stored.normalizedCode === "string" ? stored.normalizedCode : null;
}

/**
 * A replay may omit the code (a recovered form does not resend it), but a code
 * it does send must be the one the stored order used.
 */
function replayDiscountCodeMatches(data: CheckoutRequestData, metadata: Record<string, unknown>) {
  if (data.discountCode === undefined) return true;
  const requested = normalizeDiscountCode(data.discountCode);
  return requested !== null && requested === storedDiscountCode(metadata);
}

async function eligibleCheckoutVoucherClaim(
  request: Request,
  input: { vendorId: string; productId: string; priceCents: number; currency: string },
): Promise<EligibleCheckoutVoucherClaim> {
  const automation = await resolveEligibleAutomationVoucherClaim(
    getDb(),
    requestCookie(request, AUTOMATION_VOUCHER_COOKIE),
    input,
  );
  // 維持既有自動化券優先順序，不疊加兩張優惠券。
  if (automation) return automation;
  const live = await resolveEligibleVoucherClaim(getDb(), requestCookie(request, FLASH_VOUCHER_COOKIE), { ...input, rejectUsed: true });
  return live ? { ...live, source: "live" } : null;
}


function hasReadyProductDelivery(product: {
  fulfillmentType: string;
  deliveryConfig: { status: string; fulfillmentType: string } | null;
}) {
  return product.fulfillmentType === "physical"
    || (
      product.deliveryConfig?.status === "active"
      && product.deliveryConfig.fulfillmentType === product.fulfillmentType
    );
}

function unavailableCheckoutProductResponse(product: {
  checkoutUrl: string | null;
  fulfillmentType: string;
  deliveryConfig: { status: string; fulfillmentType: string } | null;
}) {
  if (product.checkoutUrl) {
    return savedIdentityRefusal("External checkout required", CHECKOUT_NOT_SELLABLE_CODE);
  }
  if (!hasReadyProductDelivery(product)) {
    return savedIdentityRefusal("Product delivery is not ready", CHECKOUT_NOT_SELLABLE_CODE);
  }
  return null;
}

function checkoutTransactionMetadata(input: {
  productId: string;
  productName: string;
  coursePolicySnapshot: ReturnType<typeof coursePolicySnapshotFromProduct>;
  referralCode?: string;
  affiliateClickId?: string;
  /** A22-04: the sale counts for this registration's click instead of the verified registration's lead. */
  teamConversionClickId?: string;
  formSubmissionId?: string;
  /** Only assigned from a server-validated, verified registration. */
  sourceLiveId?: string;
  voucherClaimId?: string;
  discountCode?: DiscountCodeQuote | null;
  discountAmountCents?: number;
  checkoutAmountCents?: number;
  orderBumpProductId?: string;
  orderBumpPriceCents?: number;
  funnel?: ResolvedFunnelCheckout;
}) {
  return {
    // This server-owned marker distinguishes a merchant buyer checkout from
    // the two platform billing flows during the fixed WP4 Sandbox runner.
    // It is not supplied by the browser and is retained with the immutable
    // product identity below.
    billingPurpose: "buyer_order",
    productId: input.productId,
    productName: input.productName,
    ...(input.coursePolicySnapshot ? { coursePolicySnapshot: input.coursePolicySnapshot } : {}),
    ...(input.referralCode ? { referralCode: input.referralCode } : {}),
    ...(input.affiliateClickId ? { affiliateClickId: input.affiliateClickId } : {}),
    ...(input.teamConversionClickId ? { teamConversionClickId: input.teamConversionClickId } : {}),
    ...(input.formSubmissionId ? { formSubmissionId: input.formSubmissionId } : {}),
    ...(input.sourceLiveId ? { sourceLiveId: input.sourceLiveId } : {}),
    ...(input.voucherClaimId ? { voucherClaimId: input.voucherClaimId } : {}),
    // A4-01 snapshot; the order's DiscountCodeRedemption row is authoritative.
    ...(input.discountCode ? { discountCode: {
      id: input.discountCode.discountCodeId,
      code: input.discountCode.code,
      normalizedCode: input.discountCode.normalizedCode,
      discountAmountCents: input.discountCode.discountAmountCents,
    } } : {}),
    ...(input.discountAmountCents ? { discountAmountCents: input.discountAmountCents } : {}),
    ...(input.checkoutAmountCents ? { checkoutAmountCents: input.checkoutAmountCents } : {}),
    ...(input.orderBumpProductId ? { orderBumpProductId: input.orderBumpProductId } : {}),
    ...(input.orderBumpPriceCents ? { orderBumpPriceCents: input.orderBumpPriceCents } : {}),
    ...(input.funnel ? {
      funnel: {
        slug: input.funnel.reference.slug,
        stepId: input.funnel.reference.stepId,
        pageId: input.funnel.pageId,
        version: input.funnel.version,
        productRevision: input.funnel.product.revision,
        ...(input.funnel.orderBump ? { orderBumpRevision: input.funnel.orderBump.revision } : {}),
        ...(input.funnel.binding.agreement ? { agreementLabel: input.funnel.binding.agreement.label } : {}),
      },
    } : {}),
    ...(wp4SourceBoundTransactionMetadata("buyer_order", { productId: input.productId }) ?? {}),
  };
}

async function resolveFunnelCheckoutRequest(
  database: ReturnType<typeof getDb>,
  data: CheckoutRequestData,
  existing: { status: string } | null,
) {
  if (!data.funnel) return { ok: true as const, funnel: undefined };
  const funnel = await resolvePublishedFunnelCheckout(
    data.funnel,
    database,
    existing?.status === "pending" ? { allowReservedInventory: true } : undefined,
  );
  if (!funnel) return { ok: false as const, response: savedIdentityRefusal("Funnel checkout is no longer available", CHECKOUT_OFFER_CHANGED_CODE) };
  const requestMatchesBinding = data.vendorId === funnel.vendorId
    && data.productId === funnel.product.id
    && (!data.orderBump || Boolean(funnel.orderBump && data.orderBump.productId === funnel.orderBump.id))
    && (!funnel.binding.agreement || data.agreementAccepted === true);
  const snapshotMatches = data.funnel.expectedVersion === funnel.version
    && data.funnel.expectedProductRevision === funnel.product.revision
    && (!data.orderBump || data.funnel.expectedOrderBumpRevision === funnel.orderBump?.revision);
  if (!requestMatchesBinding || (existing?.status !== "pending" && !snapshotMatches)) {
    return { ok: false as const, response: savedIdentityRefusal("Funnel checkout details changed; reload checkout", CHECKOUT_OFFER_CHANGED_CODE) };
  }
  return { ok: true as const, funnel };
}

async function resolveCheckoutOrderBump(
  database: ReturnType<typeof getDb>,
  data: CheckoutRequestData,
  product: { id: string; currency: string; fulfillmentType: CommerceCheckoutFulfillmentType },
  projectId?: string,
) {
  const requested = data.orderBump;
  if (!requested) return { ok: true as const, orderBumpProduct: null };
  const orderBumpProduct = await database.product.findFirst({
    where: {
      vendorId: data.vendorId,
      ...(requested.productId ? { id: requested.productId } : { slug: requested.sku }),
      isActive: true,
      fulfillmentTypeConfirmed: true,
      priceCents: { gt: 0 },
      ...(projectId ? { salesProjectLinks: { some: { vendorId: data.vendorId, projectId } } } : {}),
    },
    include: { deliveryConfig: { select: { status: true, fulfillmentType: true } } },
  });
  if (
    !orderBumpProduct
    || orderBumpProduct.id === product.id
    || orderBumpProduct.currency !== product.currency
    || (product.fulfillmentType !== "physical" && orderBumpProduct.fulfillmentType === "physical")
    || unavailableCheckoutProductResponse(orderBumpProduct)
  ) {
    return { ok: false as const, response: savedIdentityRefusal("Order bump not available", CHECKOUT_OFFER_CHANGED_CODE) };
  }
  return { ok: true as const, orderBumpProduct };
}

function funnelProductSnapshotResponse(
  funnel: ResolvedFunnelCheckout | undefined,
  product: { id: string; revision: number; priceCents: number; currency: string },
  orderBumpProduct: { id: string; revision: number; priceCents: number; currency: string } | null,
) {
  if (funnel && (funnel.product.id !== product.id || funnel.product.revision !== product.revision
    || funnel.product.priceCents !== product.priceCents || funnel.product.currency !== product.currency)) {
    return savedIdentityRefusal("Funnel checkout details changed; reload checkout", CHECKOUT_OFFER_CHANGED_CODE);
  }
  if (funnel && orderBumpProduct && (!funnel.orderBump
    || funnel.orderBump.id !== orderBumpProduct.id
    || funnel.orderBump.revision !== orderBumpProduct.revision
    || funnel.orderBump.priceCents !== orderBumpProduct.priceCents
    || funnel.orderBump.currency !== orderBumpProduct.currency)) {
    return savedIdentityRefusal("Funnel checkout details changed; reload checkout", CHECKOUT_OFFER_CHANGED_CODE);
  }
  return null;
}

type ValidatedCheckoutIdentity =
  | { ok: true; pii: CommerceOrderPii; checkoutIdentityHash: string }
  | { ok: false; response: NextResponse };

function validateCheckoutIdentity(
  input: { buyer: unknown; shipping?: unknown },
  vendorId: string,
  fulfillmentType: CommerceCheckoutFulfillmentType,
  productId: string,
  customCheckoutFields: unknown,
  customCheckoutAnswers: unknown,
): ValidatedCheckoutIdentity {
  let pii: CommerceOrderPii;
  try {
    pii = parseCommerceOrderPii({ buyer: input.buyer, shipping: input.shipping ?? null });
  } catch (error) {
    const status = error instanceof CommerceOrderPiiValidationError ? 400 : 503;
    const message = status === 400
      ? "Invalid buyer or shipping details"
      : "Unable to validate checkout";
    return { ok: false, response: NextResponse.json({ error: message }, { status }) };
  }

  if (
    (checkoutRequiresShipping(fulfillmentType) && !pii.shipping)
    || (!checkoutRequiresShipping(fulfillmentType) && pii.shipping)
    || (checkoutRequiresPhone(fulfillmentType) && !pii.buyer.phone)
  ) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid buyer or shipping details" }, { status: 400 }),
    };
  }

  try {
    return {
      ok: true,
      pii,
      checkoutIdentityHash: createCustomCheckoutIdentityHash({
        vendorId,
        productId,
        basePiiHash: createCommerceOrderIdentityHash(pii, vendorId),
        definitions: customCheckoutFields,
        answers: customCheckoutAnswers,
      }),
    };
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unable to validate checkout" }, { status: 503 }),
    };
  }
}

function validateCheckoutInvoice(
  data: CheckoutRequestData,
  baseCheckoutIdentityHash: string,
) {
  const invoiceSelection = parseCheckoutInvoiceSelection(data.invoice ?? { type: "personal", carrier: "member" });
  if (!invoiceSelection) {
    return { ok: false as const, response: NextResponse.json({ error: "Invalid invoice selection" }, { status: 400 }) };
  }
  return {
    ok: true as const,
    invoiceSelection,
    hasExplicitInvoiceSelection: data.invoice !== undefined,
    checkoutIdentityHash: data.invoice === undefined
      ? baseCheckoutIdentityHash
      : createInvoiceCheckoutIdentityHash(baseCheckoutIdentityHash, invoiceSelection),
  };
}

function bindOrderBumpCheckoutIdentity(baseCheckoutIdentityHash: string, orderBumpProductId: string | null) {
  return orderBumpProductId
    ? createHash("sha256").update(`${baseCheckoutIdentityHash}\u0000order-bump\u0000${orderBumpProductId}`).digest("base64url")
    : baseCheckoutIdentityHash;
}

function validateCustomCheckoutAnswersForProduct(definitions: unknown, input: unknown) {
  try {
    const fields = parseCustomCheckoutFields(definitions);
    return { ok: true as const, fields, answers: validateCustomCheckoutAnswers(fields, input) };
  } catch (error) {
    return error instanceof CommerceCustomCheckoutValidationError
      ? { ok: false as const, response: NextResponse.json({ error: "Invalid custom checkout answers" }, { status: 400 }) }
      : { ok: false as const, response: NextResponse.json({ error: "Custom checkout fields unavailable" }, { status: 503 }) };
  }
}

function checkoutSessionMetadata(session: CheckoutSessionResult) {
  return {
    provider: session.provider,
    mode: session.mode,
    ...(session.checkoutUrl ? { checkoutUrl: session.checkoutUrl } : {}),
    ...(session.formAction ? { formAction: session.formAction } : {}),
    ...(session.formMethod ? { formMethod: session.formMethod } : {}),
    ...(session.formPayload ? { formPayload: session.formPayload } : {}),
    nextAction: session.nextAction,
    externalRequired: session.externalRequired ?? false,
  } as Prisma.InputJsonObject;
}

function admittedCheckoutProvider() {
  try {
    const provider = getPaymentProvider(process.env.PAYMENT_PROVIDER ?? "demo");
    const readiness = provider.checkoutReadiness();
    return checkoutReadinessAllowsNewTransaction(
      readiness,
      process.env.NODE_ENV,
      isExplicitLocalE2eRuntime(),
    ) ? { provider, readiness } : null;
  } catch {
    return null;
  }
}

async function createUsableCheckoutSession(
  provider: ReturnType<typeof getPaymentProvider>,
  readiness: CheckoutProviderReadiness,
  input: Parameters<NonNullable<ReturnType<typeof getPaymentProvider>["createCheckoutSession"]>>[0],
) {
  const session = provider.createCheckoutSession
    ? await provider.createCheckoutSession(input)
    : {
        provider: provider.id,
        mode: "manual" as const,
        checkoutUrl: null,
        nextAction: "provider_checkout_adapter_pending",
        externalRequired: true,
      };
  if (!checkoutSessionHasUsableDestination(session, readiness)) {
    throw new Error("Payment provider returned no usable checkout destination.");
  }
  return session;
}

function storedCheckoutSession(metadata: unknown): CheckoutSessionResult | null {
  const stored = metadataObject(metadataObject(metadata).checkoutSession);
  if (typeof stored.provider !== "string" || typeof stored.nextAction !== "string") return null;
  if (stored.mode !== "redirect" && stored.mode !== "form_post" && stored.mode !== "manual") return null;

  const rawPayload = metadataObject(stored.formPayload);
  const formPayload = Object.fromEntries(
    Object.entries(rawPayload).filter(([name, value]) => (
      /^[A-Za-z0-9_.-]{1,128}$/.test(name)
      && typeof value === "string"
      && value.length <= 4096
    )),
  ) as Record<string, string>;

  if (stored.mode === "redirect" && typeof stored.checkoutUrl !== "string") return null;
  if (stored.mode === "form_post" && (
    typeof stored.formAction !== "string"
    || stored.formMethod !== "POST"
    || Object.keys(formPayload).length === 0
  )) return null;

  return {
    provider: stored.provider,
    mode: stored.mode,
    checkoutUrl: typeof stored.checkoutUrl === "string" ? stored.checkoutUrl : null,
    ...(typeof stored.formAction === "string" ? { formAction: stored.formAction } : {}),
    ...(stored.formMethod === "POST" ? { formMethod: "POST" as const } : {}),
    ...(Object.keys(formPayload).length > 0 ? { formPayload } : {}),
    nextAction: stored.nextAction,
    externalRequired: typeof stored.externalRequired === "boolean" ? stored.externalRequired : false,
  };
}

async function failedCheckoutResponse(request: Request, vendorId: string, orderId: string | null) {
  const response = NextResponse.json({ error: "Unable to start checkout" }, {
    status: 502, headers: { "Cache-Control": "no-store" },
  });
  if (!orderId) return response;
  try {
    // 僅限本次已建立的訂單；失敗或延遲付款仍可從原瀏覽器查詢。
    const cookie = await issueBuyerSupportGrant(getDb(), { request, vendorId, orderId });
    response.cookies.set(cookie.name, cookie.value, buyerSupportCookieOptions({
      expiresAt: cookie.expiresAt,
      secure: process.env.NODE_ENV === "production" || new URL(request.url).protocol === "https:",
    }));
  } catch {
    // 查詢憑證服務失敗時維持一般錯誤，不揭露內部細節或放寬存取權限。
  }
  return response;
}

function checkoutResponse({
  request,
  transaction,
  product,
  checkoutSession,
  formSubmissionId,
  buyerSupportCookie,
}: {
  request: Request;
  transaction: { id: string; orderNumber: string | null; grossAmountCents: number; currency: string; metadata?: unknown };
  product: { priceCents: number; currency: string };
  checkoutSession: CheckoutSessionResult;
  formSubmissionId: string | null;
  buyerSupportCookie: BuyerSupportCookie;
}) {
  const secureCookie = process.env.NODE_ENV === "production"
    || new URL(request.url).protocol === "https:";
  const response = NextResponse.json(
    {
      ok: true,
      provider: checkoutSession.provider,
      orderNumber: transaction.orderNumber ?? transaction.id,
      transactionId: transaction.id,
      amountCents: transaction.grossAmountCents || product.priceCents,
      currency: transaction.currency || product.currency,
      checkoutUrl: checkoutSession.checkoutUrl,
      formAction: checkoutSession.formAction,
      formMethod: checkoutSession.formMethod,
      formPayload: checkoutSession.formPayload,
      nextAction: checkoutSession.nextAction,
      externalRequired: checkoutSession.externalRequired ?? false,
    },
    { headers: { "Cache-Control": "no-store" } },
  );

  if (formSubmissionId) {
    response.cookies.set(FORM_SUBMISSION_COOKIE, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookie,
      path: "/",
      maxAge: 0,
    });
  }
  response.cookies.set(
    buyerSupportCookie.name,
    buyerSupportCookie.value,
    buyerSupportCookieOptions({
      expiresAt: buyerSupportCookie.expiresAt,
      secure: secureCookie,
    }),
  );

  return response;
}

type ExistingCheckoutOrder = NonNullable<ExistingCheckoutTransaction["primaryCommerceOrder"]>;
type ExistingCheckoutOrderItem = ExistingCheckoutOrder["items"][number];

function replayBumpMatches(
  data: CheckoutRequestData,
  bumpId: string | null,
  bumpItem: ExistingCheckoutOrderItem | undefined,
) {
  if (bumpId === null) return data.orderBump === undefined;
  const requested = data.orderBump;
  return Boolean(
    requested
    && bumpItem?.productId === bumpId
    && (requested.productId === undefined || requested.productId === bumpId)
    && (requested.sku === undefined || requested.sku === bumpItem.productSlug),
  );
}

function replayOrderSnapshotMatches(
  transaction: ExistingCheckoutTransaction,
  order: ExistingCheckoutOrder,
  primaryItem: ExistingCheckoutOrderItem | undefined,
  data: CheckoutRequestData,
  bumpId: string | null,
  metadata: Record<string, unknown>,
) {
  return order.vendorId === data.vendorId
    && order.checkoutIdempotencyKey === data.idempotencyKey
    && order.totalAmountCents === transaction.grossAmountCents
    && order.currency === transaction.currency
    && (typeof metadata.checkoutAmountCents !== "number" || metadata.checkoutAmountCents === order.totalAmountCents)
    && order.items.length === (bumpId ? 2 : 1)
    && primaryItem?.productId === data.productId;
}

function replayFunnelMatches(data: CheckoutRequestData, metadata: Record<string, unknown>, bumpId: string | null) {
  if (!metadata.funnel) return data.funnel === undefined;
  if (!data.funnel) return false;
  const stored = metadataObject(metadata.funnel);
  return data.funnel.slug === stored.slug
    && data.funnel.stepId === stored.stepId
    && data.funnel.expectedVersion === stored.version
    && data.funnel.expectedProductRevision === stored.productRevision
    && (bumpId === null || data.funnel.expectedOrderBumpRevision === stored.orderBumpRevision)
    && (typeof stored.agreementLabel !== "string" || data.agreementAccepted === true);
}

async function existingCheckoutResponse({
  request,
  transaction,
  data,
}: {
  request: Request;
  transaction: ExistingCheckoutTransaction;
  data: CheckoutRequestData;
}) {
  const metadata = metadataObject(transaction.metadata);
  const order = transaction.primaryCommerceOrder;
  const primaryItem = order?.items.find((item) => item.lineIndex === 0);
  const bumpItem = order?.items.find((item) => item.lineIndex === 1);
  const bumpId = typeof metadata.orderBumpProductId === "string" ? metadata.orderBumpProductId : null;
  try {
    if (metadata.postPurchaseCredit) {
      if (!order) throw new PostPurchaseUnavailableError();
      await assertPostPurchaseCreditReplay(getDb(), postPurchaseRequestCookies(request), { vendorId: data.vendorId,
        productId: data.productId, targetOrderId: order.id, token: data.postPurchaseToken });
    } else if (data.postPurchaseToken) throw new PostPurchaseUnavailableError();
  } catch (error) {
    if (error instanceof PostPurchaseUnavailableError) return NextResponse.json({ error: "Post purchase unavailable", code: "POST_PURCHASE_UNAVAILABLE" },
      { status: 409, headers: { "Cache-Control": "private, no-store" } });
    throw error;
  }
  if (
    transaction.vendorId !== data.vendorId
    || transaction.checkoutIdempotencyKey !== data.idempotencyKey
    || metadata.productId !== data.productId
  ) {
    return NextResponse.json({ error: "Idempotency key already used for another checkout" }, { status: 409 });
  }
  if (!replayBumpMatches(data, bumpId, bumpItem) || !replayDiscountCodeMatches(data, metadata)) return detailsDifferResponse();

  if (!order) {
    return NextResponse.json({ error: "Checkout already in progress" }, { status: 425 });
  }
  if (!replayOrderSnapshotMatches(transaction, order, primaryItem, data, bumpId, metadata) || !primaryItem) {
    return NextResponse.json({ error: "Checkout snapshot unavailable" }, { status: 503 });
  }

  // Replays use the immutable order snapshot. A merchant may edit or deactivate
  // the product, bump, delivery settings, or Funnel after the session was saved.
  const snapshot = metadataObject(primaryItem.nonSensitiveSnapshot);
  if (!Array.isArray(snapshot.customCheckoutFields)) {
    return NextResponse.json({ error: "Checkout snapshot unavailable" }, { status: 503 });
  }
  if (!replayFunnelMatches(data, metadata, bumpId)) return detailsDifferResponse();
  const customCheckout = validateCustomCheckoutAnswersForProduct(snapshot.customCheckoutFields, data.customCheckoutAnswers);
  if (!customCheckout.ok) return customCheckout.response;
  const identity = validateCheckoutIdentity(
    data,
    data.vendorId,
    primaryItem.fulfillmentType,
    data.productId,
    customCheckout.fields,
    customCheckout.answers,
  );
  if (!identity.ok) return identity.response;
  const invoice = validateCheckoutInvoice(data, identity.checkoutIdentityHash);
  if (!invoice.ok) return invoice.response;
  const checkoutIdentityHash = bindOrderBumpCheckoutIdentity(invoice.checkoutIdentityHash, bumpId);
  if (order.checkoutIdentityHash !== checkoutIdentityHash) return detailsDifferResponse();

  const checkoutSession = storedCheckoutSession(transaction.metadata);
  if (transaction.status !== "pending") {
    return endedCheckoutResponse(transaction.status, order);
  }
  // A20-06: past the order's deadline, or while something says it was paid,
  // the old payment form is not handed out again; the page asks for the
  // payment's state instead (the recovery API answers the same).
  if (await loadPendingCheckoutHold(getDb(), order, new Date())) {
    return savedIdentityRefusal("Original payment is being confirmed", PAYMENT_CONFIRMING_CODE);
  }
  if (!checkoutSession || checkoutSession.provider !== transaction.providerName) {
    return NextResponse.json({ error: "Checkout already in progress" }, { status: 425 });
  }
  const formSubmissionId = typeof metadata.formSubmissionId === "string" ? metadata.formSubmissionId : null;
  try {
    const buyerSupportCookie = await issueBuyerSupportGrant(getDb(), {
      request,
      vendorId: transaction.vendorId,
      orderId: order.id,
    });
    return checkoutResponse({
      request,
      transaction,
      product: { priceCents: primaryItem.unitPriceCents, currency: order.currency },
      checkoutSession,
      formSubmissionId,
      buyerSupportCookie,
    });
  } catch {
    return NextResponse.json({ error: "Checkout support access unavailable" }, { status: 503 });
  }
}

/**
 * The same checkout was resent with other details: it says nothing about the
 * order or its payment, only that the identity is in use. An earlier answer may
 * have been lost, or its payment page may still be open (A21-06 p-2).
 */
function detailsDifferResponse() {
  return savedIdentityRefusal("Idempotency key already used for another checkout", CHECKOUT_DETAILS_DIFFER_CODE);
}

/** A refusal after which the browser keeps its checkout identity. */
function savedIdentityRefusal(error: string, code: string) {
  return NextResponse.json({ error, code }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
}

function productChangedResponse() {
  return savedIdentityRefusal("Product changed; reload checkout", CHECKOUT_PRODUCT_CHANGED_CODE);
}

function soldOutResponse() {
  return savedIdentityRefusal("Product is sold out", CHECKOUT_SOLD_OUT_CODE);
}

/** A21-06 review m-2: null when the order this purchase replaces (if any) may still be bought again. */
async function replacedOrderRefusal(db: ReturnType<typeof getDb>, data: CheckoutRequestData) {
  try {
    await assertReplacedOrderMayBeBoughtAgain(db, data, new Date());
    return null;
  } catch (error) {
    if (error instanceof ReplacedOrderChangedError) return replacedOrderChangedResponse();
    throw error;
  }
}

function replacedOrderChangedResponse() {
  return savedIdentityRefusal("Replaced order cannot be bought again", REPLACED_ORDER_CHANGED_CODE);
}

/** Why the order transaction was rolled back. Nothing was written: no payment, order, stock or voucher. */
function reservationErrorResponse(error: unknown) {
  if (error instanceof ReplacedOrderChangedError) return replacedOrderChangedResponse();
  if (error instanceof MerchantAffiliatePolicyConflict || error instanceof MerchantAffiliatePolicyDenied) {
    return savedIdentityRefusal("Affiliate terms changed; reload checkout", CHECKOUT_OFFER_CHANGED_CODE);
  }
  if (error instanceof InventoryUnavailableError) return soldOutResponse();
  if (error instanceof ProductChangedError) return productChangedResponse();
  if (error instanceof VoucherClaimConflictError) return savedIdentityRefusal("Voucher already used or expired", CHECKOUT_OFFER_CHANGED_CODE);
  if (error instanceof DiscountCodeUnavailableError) return discountCodeErrorResponse(error.reason);
  if (error instanceof FlashSaleUnavailableError) {
    return NextResponse.json({ error: "Flash sale changed or unavailable", code: "FLASH_SALE_UNAVAILABLE" }, { status: 409 });
  }
  if (error instanceof PostPurchaseUnavailableError) return NextResponse.json({ error: "Post purchase unavailable", code: "POST_PURCHASE_UNAVAILABLE" },
    { status: 409, headers: { "Cache-Control": "private, no-store" } });
  // The reservation used its whole Serializable retry budget. The rolled-back
  // transaction wrote no payment, order or stock change, so nothing was
  // charged and the same idempotency key can safely be submitted again.
  if (isTransientTransactionConflict(error)) {
    return NextResponse.json({ error: "Checkout is busy; nothing was charged. Please try again.", code: "CHECKOUT_BUSY" }, {
      status: 503,
      headers: { "Retry-After": String(CHECKOUT_BUSY_RETRY_AFTER_SECONDS), "Cache-Control": "private, no-store" },
    });
  }
  return NextResponse.json({ error: "Unable to start checkout" }, { status: 502 });
}

/**
 * A resent checkout whose payment is no longer pending. The caller already
 * proved the key and the buyer details of this order. An order that ended
 * unpaid here may still have been paid (PAY-09), so that is asked first.
 */
async function endedCheckoutResponse(paymentStatus: string, order: { vendorId: string; id: string; status: string }) {
  const decisions = await loadBuyerRepayDecisions(getDb(), [order], new Date());
  if (isRepayConfirming(decisions.get(order.id))) {
    return savedIdentityRefusal("Original payment is being confirmed", PAYMENT_CONFIRMING_CODE);
  }
  const paid = paymentStatus === "paid" || paymentStatus === "partially_refunded";
  return savedIdentityRefusal("Checkout request already finished", paid ? CHECKOUT_PAID_CODE : CHECKOUT_FINISHED_CODE);
}

/** The caller's earlier checkout with the same vendor-scoped idempotency key, if any. */
function findExistingCheckout(db: ReturnType<typeof getDb>, data: { vendorId: string; idempotencyKey: string }) {
  return db.paymentTransaction.findUnique({
    where: {
      vendorId_checkoutIdempotencyKey: {
        vendorId: data.vendorId,
        checkoutIdempotencyKey: data.idempotencyKey,
      },
    },
    include: existingCheckoutInclude,
  });
}

/** PayUni refuses such a trade only when the payment form is built, after stock and vouchers were used. Refuse before that. */
function amountOverLimitResponse(providerId: string, amountCents: number) {
  if (providerId !== "payuni" || amountCents <= PAYUNI_MAX_TRADE_AMOUNT_CENTS) return null;
  return NextResponse.json({ error: "Order total exceeds the payment provider's limit", code: CHECKOUT_AMOUNT_OVER_LIMIT_CODE },
    { status: 422, headers: { "Cache-Control": "private, no-store" } });
}

/** 快閃價、加購折抵、折扣碼與優惠券不疊加；實際金額只使用已簽署且重新驗證的報價或伺服器紀錄。 */
function checkoutDiscountAmountCents({ postPurchaseQuote, saleQuote, discountQuote, voucherClaim }: {
  postPurchaseQuote?: Pick<Awaited<ReturnType<typeof resolvePostPurchaseCreditQuote>>, "creditAmountCents" | "offerDiscountCents">;
  saleQuote: { priceCents: number; salePriceCents: number } | null;
  discountQuote?: { discountAmountCents: number } | null;
  voucherClaim?: { discountAmountCents: number } | null;
}) {
  if (postPurchaseQuote) return postPurchaseQuote.creditAmountCents + postPurchaseQuote.offerDiscountCents;
  if (saleQuote) return saleQuote.priceCents - saleQuote.salePriceCents;
  return discountQuote?.discountAmountCents ?? voucherClaim?.discountAmountCents ?? 0;
}

// The route intentionally keeps the admission, scope, revision and idempotency
// guards in one auditable transaction boundary; the surrounding helpers keep
// provider and persistence details out of this control flow.
// eslint-disable-next-line complexity
export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const limited = await checkRateLimit(request, "checkout", 20, 60_000);
  if (limited) return limited;

  const parsed = CheckoutRequest.safeParse(await readJsonBody(request));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid checkout request" }, { status: 400 });
  }

  const admissionResult = validatedCheckoutAdmission(request, parsed.data);
  if (!admissionResult.ok) return admissionResult.response;
  const { admission } = admissionResult;

  const db = getDb();
  // F-036: a suspended vendor starts no checkout, not even an idempotent replay; answered like an unknown product.
  if (!await isVendorAvailableForPublic(db, parsed.data.vendorId)) return NextResponse.json({ error: "Product not available" }, { status: 404 });
  const existing = await findExistingCheckout(db, parsed.data);
  if (existing) return await existingCheckoutResponse({ request, transaction: existing, data: parsed.data });
  const replacedRefusal = await replacedOrderRefusal(db, parsed.data);
  if (replacedRefusal) return replacedRefusal;
  const buyerCookies = postPurchaseRequestCookies(request);
  let postPurchaseQuote: Awaited<ReturnType<typeof resolvePostPurchaseCreditQuote>> | undefined;
  if (parsed.data.postPurchaseToken) {
    try {
      if (parsed.data.orderBump || parsed.data.funnel) throw new PostPurchaseUnavailableError();
      postPurchaseQuote = await resolvePostPurchaseCreditQuote(db, buyerCookies, { token: parsed.data.postPurchaseToken,
        vendorId: parsed.data.vendorId, productId: parsed.data.productId });
      if (admission.offerHash !== postPurchaseCreditQuoteHash(postPurchaseQuote)) throw new PostPurchaseUnavailableError();
    } catch (error) {
      if (error instanceof PostPurchaseUnavailableError) return NextResponse.json({ error: "Post purchase unavailable", code: "POST_PURCHASE_UNAVAILABLE" },
        { status: 409, headers: { "Cache-Control": "private, no-store" } });
      throw error;
    }
  }
  const funnelResult = await resolveFunnelCheckoutRequest(db, parsed.data, existing);
  if (!funnelResult.ok) return funnelResult.response;
  const funnel = funnelResult.funnel;
  const product = await db.product.findFirst({
    where: {
      id: parsed.data.productId,
      vendorId: parsed.data.vendorId,
      isActive: true,
      fulfillmentTypeConfirmed: true,
      priceCents: { gt: 0 },
    },
    include: {
      vendor: true,
      deliveryConfig: {
        select: { id: true, status: true, fulfillmentType: true },
      },
    },
  });

  if (!product) {
    return NextResponse.json({ error: "Product not available" }, { status: 404 });
  }
  // A course cannot be sold while the courses module is closed (F-001).
  if (!isProductPurchasable(product.vendor, product)) return featureDisabledResponse();
  const unavailableProductResponse = unavailableCheckoutProductResponse(product);
  if (unavailableProductResponse) return unavailableProductResponse;
  // PayUni charges whole TWD units. Never reinterpret another currency's cents
  // as TWD (USD 50.00 would otherwise be charged as NT$50).
  if (!isSupportedCheckoutCurrency(product.currency)) {
    await recordUnsupportedCurrencyRefusal({ vendorId: product.vendorId, targetType: "Product", targetId: product.id,
      currency: product.currency, surface: "checkout_product" });
    return NextResponse.json({ error: "Product currency is not supported", code: "UNSUPPORTED_CURRENCY" }, { status: 422 });
  }
  const orderBumpResult = await resolveCheckoutOrderBump(db, parsed.data, product, funnel?.projectId);
  if (!orderBumpResult.ok) return orderBumpResult.response;
  const { orderBumpProduct } = orderBumpResult;
  if (orderBumpProduct && !isProductPurchasable(product.vendor, orderBumpProduct)) {
    return NextResponse.json({ error: "Order bump not available", code: "FEATURE_DISABLED" }, { status: 409 });
  }

  // Use the database definition, never a definition supplied by the browser.
  const customCheckout = validateCustomCheckoutAnswersForProduct(product.customCheckoutFields, parsed.data.customCheckoutAnswers);
  if (!customCheckout.ok) return customCheckout.response;

  const identity = validateCheckoutIdentity(
    parsed.data,
    parsed.data.vendorId,
    product.fulfillmentType,
    product.id,
    customCheckout.fields,
    customCheckout.answers,
  );
  if (!identity.ok) return identity.response;
  const { pii: checkoutPii, checkoutIdentityHash: baseCheckoutIdentityHash } = identity;
  const invoice = validateCheckoutInvoice(parsed.data, baseCheckoutIdentityHash);
  if (!invoice.ok) return invoice.response;
  const { invoiceSelection, hasExplicitInvoiceSelection } = invoice;

  if (admission.productRevision !== product.revision) {
    return productChangedResponse();
  }
  const funnelSnapshotResponse = funnelProductSnapshotResponse(funnel, product, orderBumpProduct);
  if (funnelSnapshotResponse) return funnelSnapshotResponse;

  const admittedProvider = admittedCheckoutProvider();
  if (!admittedProvider) {
    return NextResponse.json({ error: "Checkout is temporarily unavailable" }, { status: 503 });
  }
  const { provider, readiness: checkoutReadiness } = admittedProvider;

  if (product.inventory <= 0) {
    return soldOutResponse();
  }

  const clickAttribution = await affiliateAttributionFromRequest(request, parsed.data.vendorId);
  const formSubmission = await verifiedLiveRegistrationFromRequest(request, parsed.data.vendorId);
  // Signed registration is still scoped to its server-owned sales project.
  // A same-vendor cookie must not attribute one project's Funnel to another.
  const registrationMatchesProject = !funnel || formSubmission?.live?.projectId === funnel.projectId;
  const attributedRegistration = registrationMatchesProject ? formSubmission : null;
  const coursePolicySnapshot = coursePolicySnapshotFromProduct(product);
  // M1: the paid webhook refuses a course split whose team F differs from the
  // course's F, after the buyer was charged. A registration whose team lead
  // names another F therefore keeps its live attribution (sourceLiveId) but is
  // not carried as the team lead (formSubmissionId) for this course purchase.
  const formSubmissionId = attributedRegistration
    && registrationTeamLeadMatchesCourse(attributedRegistration.teamAttribution, { vendorId: parsed.data.vendorId, coursePolicySnapshot })
    ? attributedRegistration.id : undefined;
  const newerRegistration = await newerRegistrationForCheckout(request, parsed.data.vendorId, attributedRegistration, coursePolicySnapshot, funnel?.projectId);
  const affiliateAttribution = await attributionAfterRegistration(clickAttribution, newerRegistration ?? leadRegistration(formSubmissionId ? attributedRegistration : null, parsed.data.vendorId));
  // Outside a Funnel the registration's project only books the order (F1): it
  // applies when every product in the order is linked to it, and is resolved in
  // the order transaction, never used as a product filter. The registration's
  // live attribution stays either way (a Live may sell products outside its project).
  const registrationProjectId = funnel ? undefined : attributedRegistration?.live?.projectId ?? undefined;
  const saleBearer = flashSaleBearerFromRequest(request);
  const saleQuote = postPurchaseQuote ? null : await resolveFlashSaleQuote(db, saleBearer, parsed.data).then((quote) => {
    assertFlashSaleAdmission(admission.offerHash, quote);
    return quote;
  }).catch((error: unknown) => {
    if (error instanceof FlashSaleUnavailableError) return NextResponse.json({ error: "Flash sale changed or unavailable", code: "FLASH_SALE_UNAVAILABLE" }, { status: 409 });
    throw error;
  });
  if (saleQuote instanceof Response) return saleQuote;
  const sourceLiveId = saleQuote?.liveId ?? attributedRegistration?.liveId ?? undefined;
  // Checkout attribution must come from the server-validated click only. Request
  // data can contain a forged referralCode and must never affect the transaction
  // or payment-provider metadata.
  const referralCode = affiliateAttribution?.referralCode;
  const promotion = await resolveCheckoutPromotion(request, parsed.data, {
    product, orderBumpProduct, exclusiveOffer: Boolean(saleQuote || postPurchaseQuote),
  });
  if (promotion instanceof Response) return promotion;
  const { voucherClaim, discountQuote } = promotion;
  const discountAmountCents = checkoutDiscountAmountCents({ postPurchaseQuote, saleQuote, discountQuote, voucherClaim });
  const checkoutAmountCents = product.priceCents + (orderBumpProduct?.priceCents ?? 0) - discountAmountCents;
  const overLimit = amountOverLimitResponse(provider.id, checkoutAmountCents);
  if (overLimit) return overLimit;
  const transactionMetadata = { ...checkoutTransactionMetadata({
    productId: parsed.data.productId,
    productName: product.name,
    coursePolicySnapshot,
    referralCode,
    affiliateClickId: affiliateAttribution?.affiliateClickId,
    teamConversionClickId: newerRegistration?.clickId,
    formSubmissionId,
    sourceLiveId,
    voucherClaimId: voucherClaim?.id,
    discountCode: discountQuote,
    discountAmountCents,
    checkoutAmountCents,
    ...(orderBumpProduct ? { orderBumpProductId: orderBumpProduct.id, orderBumpPriceCents: orderBumpProduct.priceCents } : {}),
    funnel,
  }), ...(postPurchaseQuote ? { postPurchaseCredit: { ...postPurchaseQuote },
    ...(provider.checkoutSessionPreparation === "local" ? { postPurchaseSessionState: "unissued" } : {}) } : {}) };

  let transaction;
  let commerceOrderId: string | null = null;
  try {
    // F-050: the order number is unique per provider; a collision rolls the
    // whole reservation back and retries once with a fresh number.
    transaction = await withPaymentOrderNumberRetry((order) => createReservedPaymentTransaction({
      vendorId: parsed.data.vendorId,
      productId: product.id,
      expectedProductRevision: product.revision,
      ...(orderBumpProduct ? { additionalProducts: [{ productId: orderBumpProduct.id, expectedProductRevision: orderBumpProduct.revision }] } : {}),
      checkoutIdempotencyKey: parsed.data.idempotencyKey,
      transactionData: {
        vendorId: parsed.data.vendorId,
        // F-038: merchant revenue in the monthly settlement (demo never is).
        purpose: paymentTransactionPurposeFor(provider.id, "buyer_order"),
        checkoutIdempotencyKey: parsed.data.idempotencyKey,
        providerName: provider.id,
        orderNumber: order,
        paymentMode: "platform",
        grossAmountCents: checkoutAmountCents,
        netAmountCents: checkoutAmountCents,
        currency: product.currency,
        status: "pending",
        metadata: transactionMetadata,
      },
      createCommerceOrder: async (tx, createdTransaction, reservedRevisions) => {
        // Again in the order's own Serializable snapshot: the first look may be seconds old.
        await assertReplacedOrderMayBeBoughtAgain(tx, parsed.data, new Date());
        const projectId = funnel?.projectId ?? await registrationProjectForCheckoutProducts(tx, {
          vendorId: parsed.data.vendorId, projectId: registrationProjectId,
          productIds: orderBumpProduct ? [product.id, orderBumpProduct.id] : [product.id],
        });
        const commerceOrder = await createCommerceOrderForCheckout(tx, {
          vendorId: parsed.data.vendorId,
          productId: product.id,
          projectId,
          orderNumber: createdTransaction.orderNumber ?? order,
          checkoutIdempotencyKey: parsed.data.idempotencyKey,
          paymentTransactionId: createdTransaction.id,
          totalAmountCents: checkoutAmountCents,
          discountAmountCents,
          ...(orderBumpProduct ? { orderBumpProductId: orderBumpProduct.id } : {}),
          currency: product.currency,
          buyer: checkoutPii.buyer,
          shipping: checkoutPii.shipping,
          trackingContext: captureTrackingBrowserContext(request.headers, `/checkout/${encodeURIComponent(parsed.data.vendorId)}/${encodeURIComponent(product.id)}`),
          customCheckoutAnswers: customCheckout.answers,
          ...(hasExplicitInvoiceSelection ? { invoiceSelection } : {}),
        });
        // Freeze verified attribution and immutable terms in the same order transaction.
        if (affiliateAttribution?.affiliateId && affiliateAttribution.referralCode) {
          await freezeMerchantAffiliateCheckout(tx, { vendorId: parsed.data.vendorId, transactionId: createdTransaction.id, orderId: commerceOrder.id, affiliateId: affiliateAttribution.affiliateId, referralCode: affiliateAttribution.referralCode });
        }
        await consumeCheckoutVoucherClaim(tx, voucherClaim, {
          vendorId: parsed.data.vendorId,
          orderId: commerceOrder.id,
          now: new Date(),
        });
        if (discountQuote) await reserveDiscountCodeRedemption(tx, { quote: discountQuote, orderId: commerceOrder.id,
          paymentTransactionId: createdTransaction.id, buyerKeyHash: automationCustomerKeyHash(parsed.data.vendorId, checkoutPii.buyer.email), now: new Date() });
        if (saleQuote && saleBearer) await consumeFlashSaleQuote(tx, saleBearer, saleQuote, commerceOrder.id, new Date(), reservedRevisions.find((item) => item.productId === product.id));
        if (postPurchaseQuote && parsed.data.postPurchaseToken) await consumePostPurchaseCredit(tx, buyerCookies, {
          token: parsed.data.postPurchaseToken, quote: postPurchaseQuote, targetOrderId: commerceOrder.id,
          reserved: reservedRevisions.find(item => item.productId === product.id),
        });
        commerceOrderId = commerceOrder.id;
      },
    }));
  } catch (error) {
    if (error instanceof CheckoutIdempotencyConflictError) {
      const winner = await db.paymentTransaction.findUnique({
        where: { id: error.transactionId },
        include: existingCheckoutInclude,
      });
      if (winner) return await existingCheckoutResponse({ request, transaction: winner, data: parsed.data });
    }
    return reservationErrorResponse(error);
  }
  let checkoutSession: CheckoutSessionResult;
  try {
    const appUrl = getCanonicalAppUrl();
    checkoutSession = await createUsableCheckoutSession(provider, checkoutReadiness, {
      transaction,
      product,
      vendor: product.vendor,
      referralCode,
      appUrl,
      returnAppUrl: getPaymentReturnAppUrl(request),
    });
  } catch {
    try {
      await failPendingCheckoutAndReleaseInventory({
        vendorId: parsed.data.vendorId,
        transactionId: transaction.id,
        reason: "provider_checkout_failed",
      });
    } catch {
      // Keep the provider failure response generic when the recovery write also fails.
    }
    return failedCheckoutResponse(request, parsed.data.vendorId, commerceOrderId);
  }

  try {
    await db.paymentTransaction.update({
      where: { id: transaction.id },
      data: {
        metadata: {
          ...transactionMetadata,
          checkoutSession: checkoutSessionMetadata(checkoutSession),
          ...(postPurchaseQuote ? { postPurchaseSessionState: "issued" } : {}),
        } as Prisma.InputJsonObject,
      },
    });
  } catch {
    try {
      await failPendingCheckoutAndReleaseInventory({
        vendorId: parsed.data.vendorId,
        transactionId: transaction.id,
        reason: "checkout_metadata_failed",
      });
    } catch {
      // Keep the metadata persistence failure response generic when the recovery write also fails.
    }
    return failedCheckoutResponse(request, parsed.data.vendorId, commerceOrderId);
  }

  if (!commerceOrderId) {
    return NextResponse.json({ error: "Checkout support access unavailable" }, { status: 503 });
  }
  try {
    const buyerSupportCookie = await issueBuyerSupportGrant(db, {
      request,
      vendorId: parsed.data.vendorId,
      orderId: commerceOrderId,
    });
    return checkoutResponse({
      request,
      transaction: { ...transaction, metadata: transactionMetadata },
      product,
      checkoutSession,
      formSubmissionId: formSubmissionId ?? null,
      buyerSupportCookie,
    });
  } catch {
    return NextResponse.json({ error: "Checkout support access unavailable" }, { status: 503 });
  }
}

async function affiliateAttributionFromRequest(request: Request, vendorId: string) {
  const cookie = attributionCookieFromRequest(request);
  if (!cookie || cookie.visitorId !== visitorIdFromRequest(request)) return null;

  const click = await getDb().affiliateClick.findFirst({
    where: {
      id: cookie.clickId,
      vendorId,
      visitorId: cookie.visitorId,
      createdAt: { gte: new Date(Date.now() - ATTRIBUTION_TTL_SECONDS * 1000) },
      OR: [
        { affiliate: { is: { vendorId, isActive: true } } },
        { teamAttribution: { is: { vendorId } } },
      ],
    },
    select: {
      id: true,
      createdAt: true,
      referralCode: true,
      affiliateId: true,
      affiliate: { select: { code: true, vendorId: true, isActive: true } },
      live: { select: { quotaPolicy: true } },
      teamAttribution: { select: { id: true } },
    },
  });
  const referralCode = normalizeReferralCode(click?.referralCode);
  const legacyAffiliateAllowed = !click?.live || allowsLegacyAffiliateAttribution(click.live.quotaPolicy);
  const hasVerifiedAffiliate = Boolean(
    legacyAffiliateAllowed
    && click?.affiliateId
    && referralCode
    && click.affiliate?.vendorId === vendorId
    && click.affiliate.isActive
    && click.affiliate?.code === referralCode
  );

  if (!click || (!hasVerifiedAffiliate && !click.teamAttribution)) return null;
  return {
    affiliateClickId: click.id,
    clickedAt: click.createdAt,
    ...(hasVerifiedAffiliate && referralCode && click.affiliateId && click.affiliate ? {
      referralCode,
      affiliateId: click.affiliateId,
    } : {}),
  };
}

type CheckoutRegistration = { vendorId: string; teamId: string; promoterMembershipId: string; attributedAt: Date; quotaPolicy: unknown; clickId?: string; affiliateId?: string | null };

function leadRegistration(registration: Awaited<ReturnType<typeof verifiedLiveRegistrationFromRequest>>, vendorId: string): CheckoutRegistration | null {
  const lead = registration?.teamAttribution;
  return lead?.vendorId === vendorId ? { ...lead, quotaPolicy: registration?.live?.quotaPolicy } : null;
}

/**
 * A22-04: a registration made in this browser after the verified one, through
 * another downline. A course of another instructor keeps the verified lead:
 * such a click could not split it (registrationTeamLeadMatchesCourse). In a
 * funnel only a registration of the funnel's own sales project counts, as for
 * the verified one (registrationMatchesProject).
 */
async function newerRegistrationForCheckout(
  request: Request,
  vendorId: string,
  registration: Awaited<ReturnType<typeof verifiedLiveRegistrationFromRequest>>,
  coursePolicySnapshot: ReturnType<typeof coursePolicySnapshotFromProduct>,
  funnelProjectId: string | undefined,
): Promise<(CheckoutRegistration & { clickId: string }) | null> {
  const lead = leadRegistration(registration, vendorId);
  const newer = lead ? await newerRegistrationEntry({ vendorId, cookieHeader: request.headers.get("cookie") }, lead, { projectId: funnelProjectId }) : null;
  if (!newer || !registrationTeamLeadMatchesCourse(newer.record, { vendorId, coursePolicySnapshot })) return null;
  return { ...newer.record, quotaPolicy: newer.quotaPolicy, clickId: newer.clickId, affiliateId: newer.affiliateId };
}

/**
 * A22-04: the page a buyer registered on is a newer entry than any link
 * clicked before it, so the promoter commission goes to the same downline as
 * the team sale, or to nobody. A click made after the registration keeps the
 * commission. Times are the server's own; at the same time the registration
 * wins (as in registrationClick). A click of that very promoter stays on the
 * order, which marks it as converted when it is paid.
 */
async function attributionAfterRegistration(
  click: Awaited<ReturnType<typeof affiliateAttributionFromRequest>>,
  registration: CheckoutRegistration | null,
): Promise<{ affiliateClickId?: string; referralCode?: string; affiliateId?: string } | null> {
  if (!registration || (click && click.clickedAt > registration.attributedAt)) return click;
  const affiliate = await registrationAffiliate(registration, registration.quotaPolicy);
  if (!affiliate) return null;
  const ownClickId = click?.affiliateId === affiliate.id ? click.affiliateClickId : registration.affiliateId === affiliate.id ? registration.clickId : undefined;
  return { referralCode: affiliate.code, affiliateId: affiliate.id, ...(ownClickId ? { affiliateClickId: ownClickId } : {}) };
}

function formSubmissionIdFromRequest(request: Request) {
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;

  const value = cookie.split(";").slice(0, 100).map((item) => item.trim()).find((item) => item.startsWith(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=`))?.slice(FORM_SUBMISSION_CHAT_SESSION_COOKIE.length + 1);
  return value ? verifyFormSubmissionChatSessionToken(value)?.submissionId ?? null : null;
}

async function verifiedLiveRegistrationFromRequest(request: Request, vendorId: string) {
  const submissionId = formSubmissionIdFromRequest(request);
  if (!submissionId) return null;

  // The browser never sends a live ID. Attribution is attached only when its
  // signed, verified registration session resolves to this vendor's verified
  // submission and an actual live relation.
  return getDb().formSubmission.findFirst({
    where: {
      id: submissionId,
      verificationStatus: "VERIFIED",
      form: { vendorId },
      live: { is: { vendorId } },
    },
    select: { id: true, liveId: true, live: { select: { projectId: true, quotaPolicy: true } },
      teamAttribution: { select: { vendorId: true, teamId: true, promoterMembershipId: true, contentOwnerMembershipId: true, attributedAt: true } } },
  });
}
