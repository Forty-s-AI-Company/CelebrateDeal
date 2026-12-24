"use server";

import { paymentTransactionPurposeFor } from "@/lib/payment-transaction-purpose";
import { Prisma, type Invoice, type PaymentTransaction } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { requireVendorFinance } from "@/lib/auth";
import { getCanonicalAppUrl, isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { getPaymentProvider } from "@/lib/payment-providers";
import {
  checkoutReadinessAllowsNewTransaction,
  checkoutSessionHasUsableDestination,
  type CheckoutSessionResult,
} from "@/lib/payment-providers/types";
import { wp4SourceBoundTransactionMetadata } from "@/lib/wp4-source-bound-transaction";
import { withPaymentOrderNumberRetry } from "@/lib/payment-order-number";
import { requireFeature } from "@/lib/feature-gates";
import { platformCheckoutReusable, platformPaymentRetryAdapter, resolveStalePlatformPayment } from "@/lib/platform-payment-retry";
import { openInvoicePaymentWorkItem } from "@/lib/platform-payment-work-items";

const INVOICE_PAYMENT_PURPOSE = "invoice_payment";
const INVOICE_PAYMENT_MAX_ATTEMPTS = 3;
const INVOICE_PAYMENT_PATH = "/billing/invoices";

function formText(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function metadataObject(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function invoiceIdFromMetadata(value: unknown) {
  const invoiceId = metadataObject(value).invoiceId;
  return typeof invoiceId === "string" && invoiceId.trim() ? invoiceId.trim() : null;
}

function billingPurposeFromMetadata(value: unknown) {
  const purpose = metadataObject(value).billingPurpose;
  return typeof purpose === "string" && purpose.trim() ? purpose.trim() : null;
}

function hasStoredCheckoutSession(value: unknown) {
  const checkout = metadataObject(metadataObject(value).checkoutSession);
  return typeof checkout.provider === "string"
    && typeof checkout.mode === "string"
    && typeof checkout.nextAction === "string";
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

function invoicePaymentIdempotencyKey(vendorId: string, invoiceId: string) {
  return `invoice-payment:v1:${vendorId}:${invoiceId}`;
}

function isSerializationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2034";
}

function redirectError(code: string): never {
  redirect(`${INVOICE_PAYMENT_PATH}?error=${encodeURIComponent(code)}`);
}

async function failInvoicePaymentCheckout(transactionId: string) {
  await getDb().paymentTransaction.updateMany({
    where: { id: transactionId, status: "pending" },
    data: { status: "failed", checkoutIdempotencyKey: null },
  });
}

/**
 * What an existing payment under this invoice's checkout key means, or null
 * when it no longer owns the key (its attempt ended) and a new one may start.
 */
async function existingInvoiceCheckout(tx: Prisma.TransactionClient, input: { vendorId: string; checkoutIdempotencyKey: string; invoice: Invoice }) {
  const { invoice } = input;
  const existing = await tx.paymentTransaction.findUnique({
    where: { vendorId_checkoutIdempotencyKey: { vendorId: input.vendorId, checkoutIdempotencyKey: input.checkoutIdempotencyKey } },
  });
  if (!existing) return null;
  const existingMetadata = metadataObject(existing.metadata);
  if (billingPurposeFromMetadata(existingMetadata) !== INVOICE_PAYMENT_PURPOSE
    || invoiceIdFromMetadata(existingMetadata) !== invoice.id
    || existing.status === "paid") return { outcome: "conflict" as const, invoice };
  if (existing.status !== "pending") {
    // A failed or otherwise terminal attempt no longer owns the retry key.
    await tx.paymentTransaction.update({
      where: { id: existing.id },
      data: { checkoutIdempotencyKey: null },
    });
    return null;
  }
  const amountMatches = existing.grossAmountCents === invoice.totalCents;
  // A21-02 F-2: PayUni is asked about a checkout older than 15 minutes, or
  // for another amount than the invoice has now.
  if ((!amountMatches || !platformCheckoutReusable(existing)) && platformPaymentRetryAdapter(existing)) {
    return { outcome: "stale" as const, invoice, transaction: existing };
  }
  if (!amountMatches) return { outcome: "conflict" as const, invoice };
  // Another request may still be creating the provider checkout
  // snapshot. Never call the provider a second time while the
  // server-owned transaction is pending without a stored session.
  // The first request will either persist the snapshot or fail the
  // transaction; a later retry can then safely replay or recreate it.
  if (!hasStoredCheckoutSession(existingMetadata)) return { outcome: "in_progress" as const, invoice };
  return { outcome: "reuse" as const, invoice, transaction: existing, hasCheckoutSession: true };
}

const STALE_PAYMENT_QUERY = {
  paid: "status=paid",
  confirming: "error=confirming",
  manual_review: "error=manual_review",
  query_failed: "error=query_failed",
} as const;

/** Asks PayUni about the old checkout, outside any transaction; null means it is closed and a new one may start. */
async function stalePaymentQuery(transaction: PaymentTransaction, actor: { id: string; label: string }) {
  const adapter = platformPaymentRetryAdapter(transaction);
  if (!adapter) return "error=conflict";
  const outcome = await resolveStalePlatformPayment({ vendorId: transaction.vendorId, transactionId: transaction.id, adapter, actor });
  return outcome === "retry" ? null : STALE_PAYMENT_QUERY[outcome];
}

export async function payInvoiceAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { vendor, member } = await requireVendorFinance(INVOICE_PAYMENT_PATH);
  requireFeature(vendor, "billing");
  const invoiceId = formText(formData, "invoiceId");
  if (!invoiceId || invoiceId.length > 64) redirectError("invalid_invoice");

  const checkoutIdempotencyKey = invoicePaymentIdempotencyKey(vendor.id, invoiceId);
  let provider: ReturnType<typeof getPaymentProvider> | null = null;
  let resolvedProviderId: string | null = null;
  const ensureProvider = () => {
    if (provider) return provider;
    try {
      provider = getPaymentProvider(process.env.PAYMENT_PROVIDER ?? "demo");
      resolvedProviderId = provider.id;
      return provider;
    } catch {
      redirectError("provider_not_configured");
    }
  };

  let result;
  for (let attempt = 1; attempt <= INVOICE_PAYMENT_MAX_ATTEMPTS; attempt += 1) {
    try {
      // F-050: an order-number collision re-runs the transaction once.
      result = await withPaymentOrderNumberRetry((order) => getDb().$transaction(async (tx) => {
        const invoice = await tx.invoice.findFirst({ where: { id: invoiceId, vendorId: vendor.id } });
        if (!invoice) return { outcome: "missing" as const };
        if (invoice.status === "paid") return { outcome: "already_paid" as const, invoice };
        if (!["issued", "overdue"].includes(invoice.status) || invoice.totalCents <= 0) {
          return { outcome: "not_payable" as const, invoice };
        }

        // Money for this invoice that platform finance still has to settle:
        // paying again could charge the merchant twice.
        if (await openInvoicePaymentWorkItem(tx, { vendorId: vendor.id, invoiceId: invoice.id })) {
          return { outcome: "needs_platform" as const, invoice };
        }
        const existing = await existingInvoiceCheckout(tx, { vendorId: vendor.id, checkoutIdempotencyKey, invoice });
        if (existing) return existing;

        const currentProvider = ensureProvider();
        try {
          if (!checkoutReadinessAllowsNewTransaction(
            currentProvider.checkoutReadiness(),
            process.env.NODE_ENV,
            isExplicitLocalE2eRuntime(),
          )) {
            return { outcome: "provider_unavailable" as const, invoice };
          }
        } catch {
          return { outcome: "provider_unavailable" as const, invoice };
        }
        const transaction = await tx.paymentTransaction.create({
          data: {
            vendorId: vendor.id,
            // F-038: the merchant pays the platform; never merchant revenue.
            purpose: paymentTransactionPurposeFor(currentProvider.id, "invoice_payment"),
            providerName: currentProvider.id,
            orderNumber: order,
            paymentMode: "platform",
            grossAmountCents: invoice.totalCents,
            netAmountCents: invoice.totalCents,
            currency: "TWD",
            status: "pending",
            checkoutIdempotencyKey,
            metadata: {
              billingPurpose: INVOICE_PAYMENT_PURPOSE,
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              invoiceTotalCents: invoice.totalCents,
              ...(wp4SourceBoundTransactionMetadata("invoice_payment", { invoiceId: invoice.id }) ?? {}),
            } as Prisma.InputJsonObject,
          },
        });
        return { outcome: "created" as const, invoice, transaction, hasCheckoutSession: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    } catch (error) {
      if (!isSerializationConflict(error)) throw error;
      if (attempt === INVOICE_PAYMENT_MAX_ATTEMPTS) {
        redirect(`${INVOICE_PAYMENT_PATH}/${encodeURIComponent(invoiceId)}?error=conflict`);
      }
      continue;
    }
    if (result.outcome !== "stale") break;
    const staleQuery = await stalePaymentQuery(result.transaction, { id: member.id, label: member.role });
    if (staleQuery) redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?${staleQuery}`);
  }

  if (!result || result.outcome === "missing") redirectError("invalid_invoice");
  if (result.outcome === "already_paid") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?status=paid`);
  if (result.outcome === "not_payable") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=not_payable`);
  if (result.outcome === "needs_platform") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=manual_review`);
  // "stale" here: every attempt found an old payment again.
  if (result.outcome === "conflict" || result.outcome === "stale") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=conflict`);
  if (result.outcome === "in_progress") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=checkout_in_progress`);
  if (result.outcome === "provider_unavailable") redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=checkout`);

  let checkoutSession: CheckoutSessionResult | null = null;
  if (!result.hasCheckoutSession) {
    const currentProvider = ensureProvider();
    try {
      checkoutSession = currentProvider.createCheckoutSession
        ? await currentProvider.createCheckoutSession({
            transaction: result.transaction,
            vendor,
            description: `CelebrateDeal 帳單 ${result.invoice.invoiceNumber}`,
            appUrl: getCanonicalAppUrl(),
          })
        : {
            provider: currentProvider.id,
            mode: "manual" as const,
            checkoutUrl: null,
            nextAction: "provider_checkout_adapter_pending",
            externalRequired: true,
          };
      if (!checkoutSessionHasUsableDestination(checkoutSession, currentProvider.checkoutReadiness())) {
        throw new Error("Payment provider returned no usable checkout destination.");
      }
    } catch {
      await getDb().paymentTransaction.updateMany({
        where: { id: result.transaction.id, status: "pending" },
        data: { status: "failed", checkoutIdempotencyKey: null },
      });
      redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=checkout`);
    }

    try {
      await getDb().paymentTransaction.update({
        where: { id: result.transaction.id },
        data: {
          metadata: {
            billingPurpose: INVOICE_PAYMENT_PURPOSE,
            invoiceId: result.invoice.id,
            invoiceNumber: result.invoice.invoiceNumber,
            invoiceTotalCents: result.invoice.totalCents,
            ...(wp4SourceBoundTransactionMetadata("invoice_payment", { invoiceId: result.invoice.id }) ?? {}),
            checkoutSession: checkoutSessionMetadata(checkoutSession),
          } as Prisma.InputJsonObject,
        },
      });
    } catch {
      // Never leave a provider checkout transaction pending without its
      // server-owned snapshot; otherwise a retry could create a second
      // external checkout for the same invoice.
      await failInvoicePaymentCheckout(result.transaction.id);
      redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?error=checkout`);
    }
  }

  await writeAuditLog({
    vendorId: vendor.id,
    actorId: member.id,
    actorLabel: member.role,
    action: "start_invoice_payment_checkout",
    targetType: "Invoice",
    targetId: result.invoice.id,
    before: auditSnapshot({ status: result.invoice.status, totalCents: result.invoice.totalCents }),
    after: auditSnapshot({
      status: "pending",
      transactionId: result.transaction.id,
      provider: resolvedProviderId ?? result.transaction.providerName,
      reused: result.outcome === "reuse",
    }),
  });

  revalidatePath(INVOICE_PAYMENT_PATH);
  revalidatePath(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}`);
  redirect(`${INVOICE_PAYMENT_PATH}/${result.invoice.id}?status=checkout&transactionId=${encodeURIComponent(result.transaction.id)}`);
}
