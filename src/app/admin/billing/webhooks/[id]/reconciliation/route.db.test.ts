import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db";
import { reconcileWebhookEvent } from "@/lib/reconciliation";

vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "synthetic-finance" } })) }));

import { GET } from "./route";

const db = getDb();
const vendorIds: string[] = [];

afterEach(async () => {
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

/** A processed paid event whose promoter was edited after it, so the result depends on every field the checks read. */
async function paidEvent() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic shop", slug: `a20-export-${key}`, email: `a20-export-${key}@example.test` } });
  vendorIds.push(vendor.id);
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: "Synthetic promoter", code: `A20X-${key}`.toUpperCase(), commissionRateBps: 1000 } });
  const orderNumber = `A20X-${key}`;
  await db.paymentTransaction.create({
    data: { vendorId: vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber, currency: "TWD", status: "paid", grossAmountCents: 10_000, netAmountCents: 10_000, metadata: { referralCode: affiliate.code } },
  });
  return db.webhookEvent.create({
    data: {
      vendorId: vendor.id, provider: "demo", eventId: `a20x-${key}`, eventType: "paid", status: "processed", processedAt: new Date(Date.now() - 60_000),
      payload: { normalized: { provider: "demo", eventId: `a20x-${key}`, eventType: "paid", vendorId: vendor.id, orderNumber, grossAmountCents: 10_000, currency: "TWD" } },
    },
  });
}

describe("the reconciliation export reads what the detail page reads (A20-04)", () => {
  it("exports the same checks as the page, bound to the event's merchant, and no provider payload", async () => {
    const event = await paidEvent();
    // The detail page queries the full row.
    const pageChecks = await reconcileWebhookEvent(await db.webhookEvent.findUniqueOrThrow({ where: { id: event.id }, include: { vendor: true } }));

    const response = await GET(new Request("https://app.example.test"), { params: Promise.resolve({ id: event.id }) });
    const body = await response.json();

    expect(body.checks).toEqual(JSON.parse(JSON.stringify(pageChecks)));
    expect(body.checks).toContainEqual(expect.objectContaining({ key: "transaction_exists", status: "pass" }));
    expect(body.checks).toContainEqual(expect.objectContaining({ key: "affiliate_commission", status: "warning" }));
    expect(body.summary).toEqual({ pass: 3, warning: 1, fail: 0 });
    expect(body.event).toEqual({ id: event.id, provider: "demo", eventId: event.eventId, status: "processed" });
    expect(JSON.stringify(body)).not.toContain("payload");
  });
});
