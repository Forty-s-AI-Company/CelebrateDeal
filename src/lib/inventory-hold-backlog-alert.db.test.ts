import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A19-05 against PostgreSQL: the real webhook-retry job route over the held
// stock of two vendors. Only Sentry and the two later job steps are synthetic.
const captureMessage = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureMessage, captureException: vi.fn() }));
vi.mock("@/lib/payment-paid-automation-catchup", async (original) => ({
  ...await original<typeof import("@/lib/payment-paid-automation-catchup")>(),
  runPaymentPaidAutomationCatchup: vi.fn(async () => ({ scanned: 0 })),
}));

import { POST } from "@/app/api/jobs/webhook-retry/route";
import { getDb } from "@/lib/db";
import { EXPIRY_CLEANUP_LIMIT } from "@/lib/inventory-reservations";
import { INVENTORY_HOLD_BACKLOG_REPEAT_MS } from "@/lib/webhook-retry";

const JOB_SECRET = "synthetic-backlog-job-secret-1234";
const db = getDb();
const vendorIds: string[] = [];
const marks = () => db.auditLog.findMany({ where: { targetType: "InventoryHoldBacklog" }, orderBy: { createdAt: "asc" } });

beforeEach(async () => {
  vi.stubEnv("JOB_SECRET", JOB_SECRET);
  captureMessage.mockReset();
  await db.auditLog.deleteMany({ where: { targetType: "InventoryHoldBacklog" } });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { targetType: "InventoryHoldBacklog" } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

/** `count` long-expired reservations whose payments wait for manual reconciliation. */
async function heldRows(label: string, count: number) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: label, slug: `backlog-${key}`, email: `backlog-${key}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({ data: { vendorId: vendor.id, name: label, slug: `backlog-product-${key}`, priceCents: 1_000, inventory: 0 } });
  const ids = Array.from({ length: count }, () => randomUUID());
  await db.paymentTransaction.createMany({ data: ids.map((id) => ({
    id, vendorId: vendor.id, providerName: "payuni", orderNumber: `BACKLOG-${id}`, grossAmountCents: 1_000, netAmountCents: 1_000, currency: "TWD",
    status: "pending", metadata: { paymentManualReconciliation: { reason: "synthetic" } },
  })) });
  await db.inventoryReservation.createMany({ data: ids.map((id) => ({
    vendorId: vendor.id, productId: product.id, paymentTransactionId: id, expiresAt: new Date("2001-05-06T00:00:00.000Z"),
    items: [{ productId: product.id, quantity: 1 }],
  })) });
  return { vendorId: vendor.id, name: label };
}

async function runJob() {
  const response = await POST(new Request("https://app.example.test/api/jobs/webhook-retry", { method: "POST", headers: { authorization: `Bearer ${JOB_SECRET}` } }));
  expect(response.status).toBe(200);
  return await response.json() as { inventory: { held: number; holdBacklog: boolean } };
}

describe("held stock of several vendors (A19-05)", () => {
  it("alerts once across job runs, names what it waits for, carries no vendor data, and repeats after the window", async () => {
    const vendors = [
      await heldRows("積壓租戶甲", EXPIRY_CLEANUP_LIMIT / 2),
      await heldRows("積壓租戶乙", EXPIRY_CLEANUP_LIMIT / 2),
    ];

    for (let run = 0; run < 3; run += 1) {
      expect((await runJob()).inventory).toMatchObject({ held: EXPIRY_CLEANUP_LIMIT, holdBacklog: true });
    }

    expect(captureMessage).toHaveBeenCalledOnce();
    expect(captureMessage.mock.calls[0]).toEqual([
      "webhook_retry_requires_attention: inventory held, waiting for manual_reconciliation",
      expect.objectContaining({ tags: { source: "webhook_retry", reason: "inventory_hold_backlog", waiting_for: "manual_reconciliation" } }),
    ]);
    const [mark, ...others] = await marks();
    expect(others).toEqual([]);
    expect(mark).toMatchObject({
      vendorId: null, action: "inventory_hold_backlog_alerted", targetId: "manual_reconciliation:1",
      after: { waitingFor: "manual_reconciliation", held: EXPIRY_CLEANUP_LIMIT, heldForPaidWebhook: 0 },
    });
    const sent = JSON.stringify([captureMessage.mock.calls, mark]);
    for (const vendor of vendors) {
      expect(sent).not.toContain(vendor.vendorId);
      expect(sent).not.toContain(vendor.name);
      expect(await db.inventoryReservation.count({ where: { vendorId: vendor.vendorId, status: "reserved" } })).toBe(EXPIRY_CLEANUP_LIMIT / 2);
    }

    await db.auditLog.update({
      where: { id: mark!.id },
      data: { createdAt: new Date(Date.now() - INVENTORY_HOLD_BACKLOG_REPEAT_MS.manual_reconciliation - 1_000) },
    });
    await runJob();
    expect(captureMessage).toHaveBeenCalledTimes(2);
  });
});
