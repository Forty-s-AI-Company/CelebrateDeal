import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { CommerceCheckoutRecoveryResponseSchema } from "@/lib/commerce-checkout";
import { safeParseCustomCheckoutFields } from "@/lib/commerce-custom-checkout";
import { PAYMENT_CONFIRMING_CODE } from "@/lib/buyer-repay-copy";
import { type BuyerRepay, isRepayConfirming, loadBuyerRepayDecisions, loadPendingCheckoutHold } from "@/lib/buyer-repay-guard";
import { repurchaseIdempotencyKey } from "@/lib/checkout-repurchase-key";
import { getDb } from "@/lib/db";
import { isVendorAvailableForPublic } from "@/lib/vendor-suspension-state";
import { FunnelCheckoutReferenceSchema } from "@/lib/funnel-commerce";
import { checkRateLimit } from "@/lib/rate-limit";
import { assertPostPurchaseCreditReplay, postPurchaseRequestCookies, PostPurchaseUnavailableError } from "@/lib/post-purchase-credit";
import { resumePostPurchaseCheckout } from "@/lib/post-purchase-checkout-recovery";

const RecoveryRequest = z.object({
  vendorId: z.string().trim().min(1).max(128),
  productId: z.string().trim().min(1).max(128),
  idempotencyKey: z.string().uuid(),
}).strict();

const recoveryOrderSelect = {
  id: true,
  vendorId: true,
  status: true,
  checkoutIdempotencyKey: true,
  totalAmountCents: true,
  currency: true,
  items: {
    select: {
      productId: true,
      productName: true,
      productSlug: true,
      fulfillmentType: true,
      unitPriceCents: true,
      lineIndex: true,
      nonSensitiveSnapshot: true,
    },
    orderBy: { lineIndex: "asc" },
  },
} as const satisfies Prisma.CommerceOrderSelect;
const recoveryPaymentSelect = {
  status: true,
  metadata: true,
  inventoryReservation: { select: { expiresAt: true } },
  primaryCommerceOrder: { select: recoveryOrderSelect },
} as const satisfies Prisma.PaymentTransactionSelect;
type RecoveryOrder = Prisma.CommerceOrderGetPayload<{ select: typeof recoveryOrderSelect }>;

function metadataObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The deadline loadPendingCheckoutHold uses: from then on this lookup answers PAYMENT_CONFIRMING. Never for a credited order. */
function repurchaseTime(metadata: Record<string, unknown>, checkoutClosesAt: Date | undefined) {
  return checkoutClosesAt && !metadata.postPurchaseCredit ? { repurchaseAvailableAt: checkoutClosesAt.toISOString() } : {};
}

function recoverySnapshotResponse(
  order: RecoveryOrder | null,
  metadata: Record<string, unknown>,
  input: z.infer<typeof RecoveryRequest>,
  checkoutClosesAt: Date | undefined,
) {
  const { vendorId, productId, idempotencyKey } = input;
  const primaryItem = order?.items.find((item) => item.lineIndex === 0);
  const bumpItem = order?.items.find((item) => item.lineIndex === 1);
  const bumpId = typeof metadata.orderBumpProductId === "string" ? metadata.orderBumpProductId : null;
  if (
    !order || order.vendorId !== vendorId || order.checkoutIdempotencyKey !== idempotencyKey
    || !primaryItem || primaryItem.productId !== productId
    || order.items.length !== (bumpId ? 2 : 1)
    || (bumpId !== null && bumpItem?.productId !== bumpId)
  ) {
    return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: 503 });
  }

  const snapshot = metadataObject(primaryItem.nonSensitiveSnapshot);
  if (!Array.isArray(snapshot.customCheckoutFields)) {
    return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: 503 });
  }
  const customCheckoutFields = safeParseCustomCheckoutFields(snapshot.customCheckoutFields);
  if (!customCheckoutFields.success) {
    return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: 503 });
  }
  const savedFunnel = metadata.funnel ? metadataObject(metadata.funnel) : null;
  const funnel = savedFunnel ? FunnelCheckoutReferenceSchema.safeParse({
    slug: savedFunnel.slug,
    stepId: savedFunnel.stepId,
    expectedVersion: savedFunnel.version,
    expectedProductRevision: savedFunnel.productRevision,
    ...(bumpId ? { expectedOrderBumpRevision: savedFunnel.orderBumpRevision } : {}),
  }) : null;
  if (funnel && !funnel.success) {
    return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: 503 });
  }

  // Only immutable, non-sensitive terms leave this endpoint. No buyer details,
  // custom answers, invoice request or provider form payload are returned.
  const response = CommerceCheckoutRecoveryResponseSchema.safeParse({
    vendorId,
    productId,
    productName: primaryItem.productName,
    fulfillmentType: primaryItem.fulfillmentType,
    customCheckoutFields: customCheckoutFields.data,
    priceCents: order.totalAmountCents - (bumpItem?.unitPriceCents ?? 0),
    currency: order.currency,
    ...(bumpItem && bumpId ? { orderBump: {
      productId: bumpId,
      sku: bumpItem.productSlug,
      title: bumpItem.productName,
      description: "原訂單已包含此加購商品",
      priceCents: bumpItem.unitPriceCents,
    } } : {}),
    ...(funnel?.success ? { funnel: funnel.data } : {}),
    ...(savedFunnel && typeof savedFunnel.agreementLabel === "string" ? { agreementLabel: savedFunnel.agreementLabel } : {}),
    initialOrderBumpSelected: Boolean(bumpId),
    ...repurchaseTime(metadata, checkoutClosesAt),
  });
  if (!response.success) {
    return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: 503 });
  }
  return NextResponse.json(response.data, { headers: { "Cache-Control": "private, no-store" } });
}

/** PAY-09: the order ended unpaid here while the buyer may have paid; null once that is settled. */
async function paymentBeingConfirmed(order: RecoveryOrder | null) {
  if (!order) return null;
  const repay = (await loadBuyerRepayDecisions(getDb(), [order], new Date())).get(order.id);
  return repay && isRepayConfirming(repay) ? repay : null;
}

/**
 * Only the server decides whether a buyer who says they have not paid may buy again; never for a credited order.
 * The new purchase gets one identity per replaced order, so two tabs cannot open two (A21-06).
 */
function confirmingResponse(confirming: BuyerRepay, metadata: Record<string, unknown>, input: z.infer<typeof RecoveryRequest>) {
  const repurchaseAllowed = confirming.repurchaseHref !== null && !metadata.postPurchaseCredit;
  return NextResponse.json({ error: "Original payment is being confirmed", code: PAYMENT_CONFIRMING_CODE, repurchaseAllowed,
    ...(repurchaseAllowed ? { repurchaseKey: repurchaseIdempotencyKey(input) } : {}) },
    { status: 409, headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;
  const limited = await checkRateLimit(request, "checkout-recovery", 20, 60_000);
  if (limited) return limited;

  const parsed = RecoveryRequest.safeParse(await readJsonBody(request));
  if (!parsed.success) return NextResponse.json({ error: "Invalid checkout recovery request" }, { status: 400 });
  const { vendorId, productId, idempotencyKey } = parsed.data;
  // F-036: a suspended vendor resumes no checkout; answered like an unknown one.
  if (!await isVendorAvailableForPublic(getDb(), vendorId)) return NextResponse.json({ error: "Checkout recovery not found" }, { status: 404 });
  let transaction = await getDb().paymentTransaction.findUnique({
    where: { vendorId_checkoutIdempotencyKey: { vendorId, checkoutIdempotencyKey: idempotencyKey } },
    select: recoveryPaymentSelect,
  });
  const metadata = metadataObject(transaction?.metadata);
  if (!transaction || metadata.productId !== productId) {
    return NextResponse.json({ error: "Checkout recovery not found" }, { status: 404 });
  }
  if (transaction.status !== "pending") {
    const confirming = await paymentBeingConfirmed(transaction.primaryCommerceOrder);
    if (confirming) return confirmingResponse(confirming, metadata, parsed.data);
    if (!["failed", "expired"].includes(transaction.status) || !metadata.postPurchaseCredit) {
      return NextResponse.json({ error: "Checkout request already finished" }, { status: 409 });
    }
    try {
      await resumePostPurchaseCheckout(request, parsed.data);
      transaction = await getDb().paymentTransaction.findUnique({
        where: { vendorId_checkoutIdempotencyKey: { vendorId, checkoutIdempotencyKey: idempotencyKey } },
        select: recoveryPaymentSelect,
      });
      if (!transaction || transaction.status !== "pending") throw new PostPurchaseUnavailableError();
    } catch (error) {
      return NextResponse.json({ error: "Checkout recovery unavailable" }, { status: error instanceof PostPurchaseUnavailableError ? 409 : 503,
        headers: { "Cache-Control": "private, no-store" } });
    }
  } else if (transaction.primaryCommerceOrder) {
    // A20-06: still pending here, but its payment form is not handed out again.
    const hold = await loadPendingCheckoutHold(getDb(), transaction.primaryCommerceOrder, new Date());
    if (hold) return confirmingResponse(hold, metadata, parsed.data);
  }
  if (metadata.postPurchaseCredit) {
    try {
      if (!transaction.primaryCommerceOrder) throw new PostPurchaseUnavailableError();
      await assertPostPurchaseCreditReplay(getDb(), postPurchaseRequestCookies(request), {
        vendorId, productId, targetOrderId: transaction.primaryCommerceOrder.id,
      });
    } catch (error) {
      return NextResponse.json({ error: "Checkout recovery unavailable" }, {
        status: error instanceof PostPurchaseUnavailableError ? 409 : 503, headers: { "Cache-Control": "private, no-store" },
      });
    }
  }
  return recoverySnapshotResponse(transaction.primaryCommerceOrder, metadata, parsed.data, transaction.inventoryReservation?.expiresAt);
}
