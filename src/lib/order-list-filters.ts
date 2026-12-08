import type { Prisma, PrismaClient } from "@prisma/client";
import { COMMERCE_ORDER_STATUSES, type CommerceOrderStatus } from "@/lib/commerce-order-domain";
import { COMMERCE_ORDER_OVERSOLD_EVENT_TYPE } from "@/lib/oversold-payment-state";
import { vendorOversoldPaymentIdsClosedAtProvider } from "@/lib/oversold-order-read";

/**
 * The merchant order list filters (`/orders`), shared by the list page and its
 * CSV export (WO-D1) so the download always matches what the list shows.
 */

export const ORDER_STATUS_LABELS: Record<CommerceOrderStatus, string> = {
  draft: "草稿", pending_payment: "待付款", paid: "已付款", payment_failed: "付款失敗",
  expired: "付款逾期", cancelled: "已取消", partially_refunded: "部分退款", refunded: "已退款",
};

/** A7: a fixed filter value for paid-but-sold-out orders still waiting for the platform refund. */
export const OVERSOLD_PENDING_FILTER = "oversold";

export const ORDER_NUMBER_SEARCH_MAX_LENGTH = 128;

export type OrderListStatusFilter = CommerceOrderStatus | typeof OVERSOLD_PENDING_FILTER;

export type OrderListFilters = {
  status: OrderListStatusFilter | null;
  /** Order-number search, trimmed and capped. */
  search: string;
  /** Opaque product id; malformed values are dropped. Ownership is checked by callers that need a 404. */
  productId: string;
};

function first(value: string | string[] | null | undefined) {
  return Array.isArray(value) ? value[0] : value ?? undefined;
}

export function selectedOrderStatus(value: string | string[] | null | undefined): OrderListStatusFilter | null {
  const candidate = first(value);
  if (candidate === OVERSOLD_PENDING_FILTER) return OVERSOLD_PENDING_FILTER;
  return COMMERCE_ORDER_STATUSES.includes(candidate as CommerceOrderStatus) ? candidate as CommerceOrderStatus : null;
}

export function parseOrderListFilters(input: {
  status?: string | string[] | null;
  q?: string | string[] | null;
  productId?: string | string[] | null;
}): OrderListFilters {
  const search = first(input.q)?.trim().slice(0, ORDER_NUMBER_SEARCH_MAX_LENGTH) ?? "";
  const rawProductId = first(input.productId);
  const productId = rawProductId && /^[A-Za-z0-9_-]{1,160}$/u.test(rawProductId) ? rawProductId : "";
  return { status: selectedOrderStatus(input.status), search, productId };
}

/**
 * The same rule as `oversoldPaymentState(...) === "pending_refund"`, as a query.
 * Every relation filter carries the current vendor. `closedAtProvider` are the
 * vendor's payments whose work item finance closed as refunded at the
 * provider (review M-2): those orders are refunded, not pending.
 */
export function oversoldPendingWhere(vendorId: string, closedAtProvider: string[]): Prisma.CommerceOrderWhereInput {
  return {
    // A8-04: a cancelled order paid afterwards is the same refund work.
    status: { in: ["expired", "payment_failed", "cancelled"] },
    events: { some: { vendorId, eventType: COMMERCE_ORDER_OVERSOLD_EVENT_TYPE } },
    primaryPaymentTransaction: {
      is: {
        vendorId,
        status: { in: ["paid", "partially_refunded"] },
        ...(closedAtProvider.length > 0 ? { id: { notIn: closedAtProvider } } : {}),
      },
    },
  };
}

/** The tenant-bound `where` of the order list for the given filters. */
export async function buildOrderListWhere(
  db: Pick<PrismaClient, "webhookEvent">,
  vendorId: string,
  filters: OrderListFilters,
): Promise<Prisma.CommerceOrderWhereInput> {
  const { status, search, productId } = filters;
  const excluded = status === OVERSOLD_PENDING_FILTER ? await vendorOversoldPaymentIdsClosedAtProvider(db, vendorId) : [];
  return {
    vendorId,
    ...(status === OVERSOLD_PENDING_FILTER ? oversoldPendingWhere(vendorId, excluded) : status ? { status } : {}),
    ...(search ? { orderNumber: { contains: search, mode: "insensitive" } } : {}),
    ...(productId ? { items: { some: { productId } } } : {}),
  };
}
