import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-04 on real PostgreSQL: one merchant with many failed payment
// notifications must not take the whole retry run, and a slow run stops
// starting new events in time. Only the payment processing itself is replaced;
// scan, claim, lease recovery and the retry schedule are the real code.
const runtime = vi.hoisted(() => ({ process: vi.fn() }));

vi.mock("@/lib/payment-webhooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payment-webhooks")>()),
  processPaymentWebhook: runtime.process,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), isEnabled: () => false, flush: vi.fn() }));

import { getDb } from "@/lib/db";
import { processDueWebhookRetries, WEBHOOK_RETRY_DEADLINE_MS } from "@/lib/webhook-retry";

const db = getDb();
// The job's clock stands in 2001, so only the events below (due in 2000) are
// due: rows other test files left in the shared database are not.
const NOW = new Date("2001-06-01T00:00:00.000Z");
const MINUTE = 60_000;
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE);
const vendorIds: string[] = [];
const eventIds: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  runtime.process.mockReset();
  runtime.process.mockRejectedValue(new Error("synthetic processing failure"));
});

afterEach(async () => {
  vi.useRealTimers();
  await db.auditLog.deleteMany({ where: { targetType: "WebhookEvent", targetId: { in: eventIds } } });
  await db.webhookEvent.deleteMany({ where: { id: { in: eventIds.splice(0) } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

async function vendor(label: string) {
  const suffix = randomUUID();
  const created = await db.vendor.create({ data: { name: `A21-04 ${label}`, slug: `a21-04-${label}-${suffix}`, email: `a21-04-${label}-${suffix}@example.test` } });
  vendorIds.push(created.id);
  return created.id;
}

/**
 * One stored paid notification: `failed` and due, or `retrying` with its lease
 * expired. As in production it names no merchant (`vendorId` is written only
 * when the event is processed); only its order number leads to one.
 */
async function storedEvent(vendorId: string | null, input: { dueMinutesAgo: number; status?: "failed" | "retrying"; retryCount?: number; maxRetries?: number }) {
  const eventId = `a21-04-${randomUUID()}`;
  if (vendorId) await db.paymentTransaction.create({ data: { vendorId, providerName: "demo", orderNumber: `A2104-${eventId}`, status: "pending", grossAmountCents: 10_000, netAmountCents: 10_000 } });
  const at = minutesAgo(input.dueMinutesAgo);
  const created = await db.webhookEvent.create({
    data: {
      provider: "demo", eventId, eventType: "paid",
      status: input.status ?? "failed", retryCount: input.retryCount ?? 1, maxRetries: input.maxRetries ?? 5,
      nextRetryAt: input.status === "retrying" ? null : at,
      payload: { normalized: { provider: "demo", eventId, eventType: "paid", orderNumber: `A2104-${eventId}`, currency: "TWD" } },
      createdAt: at, updatedAt: at,
    },
  });
  eventIds.push(created.id);
  return created.id;
}

async function storedEvents(vendorId: string | null, count: number, oldestMinutesAgo: number, status: "failed" | "retrying" = "failed") {
  const ids = [];
  for (let index = 0; index < count; index += 1) ids.push(await storedEvent(vendorId, { dueMinutesAgo: oldestMinutesAgo - index, status }));
  return ids;
}

const processedIds = (results: Awaited<ReturnType<typeof processDueWebhookRetries>>) => results.map((result) => result.eventId);

describe("processDueWebhookRetries shares each run across merchants (A21-04)", () => {
  it("reaches the other merchants, and events without one, although one merchant has more older failures than a run", async () => {
    const [busy, quiet] = [await vendor("busy"), await vendor("quiet")];
    const flood = await storedEvents(busy, 30, 600);
    const [quietFirst, quietSecond] = await storedEvents(quiet, 2, 30);
    const unknownVendor = await storedEvent(null, { dueMinutesAgo: 20 });

    const results = await processDueWebhookRetries(20);

    // Turn 1: every merchant's oldest; turn 2: every merchant's second; then what is left.
    expect(processedIds(results)).toEqual([flood[0], quietFirst, unknownVendor, flood[1], quietSecond, ...flood.slice(2, 17)]);
    expect(results.every((result) => result.status === "failed")).toBe(true);
    // The retry rules are unchanged: one more attempt, the next in 15 minutes.
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: quietFirst } }))
      .resolves.toMatchObject({ status: "failed", retryCount: 2, nextRetryAt: new Date(NOW.getTime() + 15 * MINUTE) });
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: flood[17] } })).resolves.toMatchObject({ status: "failed", retryCount: 1 });
  });

  it("keeps recovering expired leases first within a merchant without letting them block another one", async () => {
    const [busy, quiet] = [await vendor("lease"), await vendor("quiet")];
    const failed = await storedEvent(busy, { dueMinutesAgo: 900 });
    const leases = await storedEvents(busy, 6, 600, "retrying");
    const fresh = await storedEvent(busy, { dueMinutesAgo: 9, status: "retrying" });
    const quietEvent = await storedEvent(quiet, { dueMinutesAgo: 5 });

    await expect(processDueWebhookRetries(5).then(processedIds)).resolves.toEqual([leases[0], quietEvent, leases[1], leases[2], leases[3]]);

    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: leases[0] } })).resolves.toMatchObject({ status: "failed", retryCount: 2 });
    for (const [id, status] of [[failed, "failed"], [fresh, "retrying"]] as const) {
      await expect(db.webhookEvent.findUniqueOrThrow({ where: { id } })).resolves.toMatchObject({ status, retryCount: 1 });
    }
  });

  it("gives the turn to the merchant of the payment, never to one the payload names, and separates providers", async () => {
    const [busy, quiet] = [await vendor("claimed"), await vendor("quiet")];
    const flood = await storedEvents(busy, 3, 600);
    // Two unknown orders that claim to belong to `quiet`: one shared turn, not quiet's.
    const claims = [];
    for (const [index, provider] of ["demo", "payuni"].entries()) {
      const eventId = `a21-04-claim-${randomUUID()}:1`;
      const created = await db.webhookEvent.create({
        data: { provider, eventId, eventType: "paid", status: "failed", retryCount: 1, nextRetryAt: minutesAgo(500 - index), payload: { normalized: { provider, eventId, eventType: "paid", vendorId: quiet, orderNumber: `A2104-unknown-${index}`, currency: "TWD" } } },
      });
      eventIds.push(created.id);
      claims.push(created.id);
    }
    const quietEvent = await storedEvent(quiet, { dueMinutesAgo: 5 });

    await expect(processDueWebhookRetries(4).then(processedIds)).resolves.toEqual([flood[0], claims[0], quietEvent, flood[1]]);
  });

  it("does not take events that are not due", async () => {
    const quiet = await vendor("not-due");
    await storedEvent(quiet, { dueMinutesAgo: -1 });
    await expect(processDueWebhookRetries(20)).resolves.toEqual([]);
    expect(runtime.process).not.toHaveBeenCalled();
  });

  it("starts no new event once the time is used, and leaves the rest untouched for the next run", async () => {
    expect(WEBHOOK_RETRY_DEADLINE_MS).toBe(240_000);
    const quiet = await vendor("slow");
    const ids = await storedEvents(quiet, 5, 60);
    runtime.process.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 100_000);
      throw new Error("synthetic slow failure");
    });

    // 0 s, 100 s and 200 s are before the deadline; 300 s is not.
    const onDeadline = vi.fn();
    await expect(processDueWebhookRetries(20, { onDeadline }).then(processedIds)).resolves.toEqual(ids.slice(0, 3));
    expect(onDeadline).toHaveBeenCalledExactlyOnceWith(2);
    await expect(db.webhookEvent.findMany({ where: { id: { in: ids.slice(3) } }, select: { status: true, retryCount: true } }))
      .resolves.toEqual([{ status: "failed", retryCount: 1 }, { status: "failed", retryCount: 1 }]);

    // Time an earlier step of the same request already used counts too.
    vi.setSystemTime(NOW);
    await expect(processDueWebhookRetries(20, { deadlineAt: NOW.getTime() })).resolves.toEqual([]);
  });

  it("does not take an event whose claim is still within its lease, even with room left in the run", async () => {
    const quiet = await vendor("fresh-lease");
    const fresh = await storedEvent(quiet, { dueMinutesAgo: 9, status: "retrying" });
    const expired = await storedEvent(quiet, { dueMinutesAgo: 11, status: "retrying" });
    await expect(processDueWebhookRetries(20).then(processedIds)).resolves.toEqual([expired]);
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: fresh } })).resolves.toMatchObject({ status: "retrying", retryCount: 1, updatedAt: minutesAgo(9) });
  });

  it("does not try an event again that an overlapping run tried after this run listed it", async () => {
    const quiet = await vendor("overlap-order");
    const [first, second] = await storedEvents(quiet, 2, 60);
    // While this run works on the first event, another run takes both: the second fails again there.
    runtime.process.mockImplementationOnce(async () => {
      await processDueWebhookRetries(20);
      throw new Error("synthetic processing failure");
    });
    const results = await processDueWebhookRetries(20);
    expect(results.map(({ eventId, status }) => [eventId, status])).toEqual([[first, "failed"], [second, "claimed_elsewhere"]]);
    expect(runtime.process).toHaveBeenCalledTimes(2);
    await expect(db.webhookEvent.findUniqueOrThrow({ where: { id: second } })).resolves.toMatchObject({ status: "failed", retryCount: 2 });
  });

  it("lets two overlapping runs process each event once", async () => {
    const [first, second] = [await vendor("overlap-a"), await vendor("overlap-b")];
    const ids = [...await storedEvents(first, 3, 60), ...await storedEvents(second, 3, 60)];

    await Promise.all([processDueWebhookRetries(20), processDueWebhookRetries(20)]);

    expect(runtime.process).toHaveBeenCalledTimes(ids.length);
    for (const row of await db.webhookEvent.findMany({ where: { id: { in: ids } } })) expect(row).toMatchObject({ status: "failed", retryCount: 2 });
  });
});
