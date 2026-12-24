import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => {
  const db = {
    webhookEvent: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    auditLog: { findMany: vi.fn() },
  };

  return {
    db,
    processPaymentWebhook: vi.fn(),
    auditSnapshot: vi.fn(() => ({ snapshot: "redacted" })),
    writeAuditLog: vi.fn(),
    captureOperationalError: vi.fn(),
    captureMessage: vi.fn(),
    sentryEnabled: vi.fn(),
    sentryFlush: vi.fn(),
  };
});

vi.mock("@sentry/nextjs", () => ({
  captureMessage: dependencies.captureMessage,
  isEnabled: dependencies.sentryEnabled,
  flush: dependencies.sentryFlush,
}));

vi.mock("@/lib/db", () => ({ getDb: () => dependencies.db }));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: dependencies.auditSnapshot,
  writeAuditLog: dependencies.writeAuditLog,
}));
vi.mock("@/lib/monitoring", () => ({
  captureOperationalError: dependencies.captureOperationalError,
}));
vi.mock("@/lib/payment-webhooks", () => ({
  PaymentWebhookPayload: {
    safeParse: (value: unknown) => {
      if (typeof value === "object" && value !== null && "provider" in value && "eventId" in value) {
        return { success: true, data: value };
      }
      return { success: false, error: new Error("invalid payload") };
    },
  },
  processPaymentWebhook: dependencies.processPaymentWebhook,
}));

import { InventoryUnavailableError } from "@/lib/inventory-reservations";
import { processDueWebhookRetries, recoverStaleWebhookRetryClaim, reportInventoryHoldBacklogAlert, retryWebhookEvent } from "@/lib/webhook-retry";

const now = new Date("2025-01-01T00:00:00.000Z");

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: "event-1",
    vendorId: "vendor-1",
    provider: "demo",
    eventId: "event-reference-1",
    eventType: "paid",
    status: "failed",
    retryCount: 0,
    maxRetries: 3,
    nextRetryAt: new Date("2024-12-31T23:59:00.000Z"),
    updatedAt: new Date("2024-12-31T23:59:00.000Z"),
    errorMessage: "prior failure",
    payload: { normalized: { provider: "demo", eventId: "event-reference-1" } },
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("webhook retry worker", () => {
  it("never replays a legacy PayUni paid decision; it is held for manual reconciliation (R448-02)", async () => {
    const legacy = event({ provider: "payuni", eventId: "PAYUNI-LEGACY-TRADE", payload: { normalized: { provider: "payuni", eventId: "PAYUNI-LEGACY-TRADE", eventType: "paid" } } });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(legacy);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(retryWebhookEvent(legacy.id, "platform_admin")).resolves.toMatchObject({ status: "needs_manual_reconciliation" });
    expect(dependencies.processPaymentWebhook).not.toHaveBeenCalled();
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: legacy.id, status: "failed", retryCount: 0, updatedAt: legacy.updatedAt },
      data: expect.objectContaining({ status: "needs_manual_reconciliation", nextRetryAt: null }),
    });
    expect(dependencies.captureOperationalError).toHaveBeenCalledWith(expect.any(Error),
      expect.objectContaining({ operation: "manual_reconciliation", webhookEventId: legacy.id }), expect.objectContaining({ level: "error" }));
    expect(dependencies.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "webhook_retry_manual_reconciliation", targetId: legacy.id }));
  });

  it("retries a current-format PayUni trade-state event and legacy non-paid events normally", async () => {
    for (const stored of [
      event({ provider: "payuni", eventId: "PAYUNI-TRADE:1", payload: { normalized: { provider: "payuni", eventId: "PAYUNI-TRADE:1", eventType: "paid" } } }),
      event({ provider: "payuni", eventId: "legacy-refund", eventType: "refunded", payload: { normalized: { provider: "payuni", eventId: "legacy-refund", eventType: "refunded" } } }),
    ]) {
      vi.clearAllMocks();
      dependencies.db.webhookEvent.findUnique.mockResolvedValue(stored);
      dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
      dependencies.processPaymentWebhook.mockResolvedValue({ vendor: { id: "vendor-1" }, transaction: { id: "tx-1" } });
      await expect(retryWebhookEvent(stored.id)).resolves.toMatchObject({ status: "processed" });
      expect(dependencies.processPaymentWebhook).toHaveBeenCalledOnce();
    }
  });

  it("allows only one worker to claim a retry attempt", async () => {
    const storedEvent = event();
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 0 });

    await expect(retryWebhookEvent(storedEvent.id)).resolves.toMatchObject({
      status: "claimed_elsewhere",
      event: storedEvent,
    });
    expect(dependencies.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it("returns missing without writing when the event does not exist", async () => {
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(null);

    await expect(retryWebhookEvent("absent-event")).resolves.toEqual({ status: "missing" });
    expect(dependencies.db.webhookEvent.updateMany).not.toHaveBeenCalled();
  });

  it("exhausts an event already at its retry limit and clears its next retry time", async () => {
    const storedEvent = event({ retryCount: 3 });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(retryWebhookEvent(storedEvent.id)).resolves.toMatchObject({ status: "exhausted", event: storedEvent });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenCalledWith({
      where: { id: storedEvent.id, status: "failed", retryCount: 3, updatedAt: storedEvent.updatedAt },
      data: { status: "exhausted", nextRetryAt: null },
    });
  });

  it("increments invalid stored payload retries, scheduling or exhausting at the limit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const retryable = event({ id: "invalid-retryable", retryCount: 1, payload: { normalized: {} } });
    const finalAttempt = event({ id: "invalid-final", retryCount: 2, payload: { normalized: {} } });
    dependencies.db.webhookEvent.findUnique.mockResolvedValueOnce(retryable).mockResolvedValueOnce(finalAttempt);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(retryWebhookEvent(retryable.id)).resolves.toMatchObject({ status: "failed" });
    await expect(retryWebhookEvent(finalAttempt.id)).resolves.toMatchObject({ status: "exhausted" });

    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: retryable.id, status: "failed", retryCount: 1, updatedAt: retryable.updatedAt },
      data: { status: "retrying", retryCount: { increment: 1 }, nextRetryAt: null },
    });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: retryable.id, status: "retrying", retryCount: 2 },
      data: {
        status: "failed",
        errorMessage: "Stored payload is invalid",
        nextRetryAt: new Date("2025-01-01T00:15:00.000Z"),
      },
    });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(4, {
      where: { id: finalAttempt.id, status: "retrying", retryCount: 3 },
      data: {
        status: "exhausted",
        errorMessage: "Stored payload is invalid",
        nextRetryAt: null,
      },
    });
  });

  it("marks successful retries processed, clears prior failure data, and writes an audit entry", async () => {
    const storedEvent = event();
    const result = { vendor: { id: "vendor-1" }, transaction: { id: "transaction-1" } };
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    dependencies.processPaymentWebhook.mockResolvedValue(result);

    await expect(retryWebhookEvent(storedEvent.id, "job:test")).resolves.toMatchObject({
      status: "processed",
      event: { ...storedEvent, status: "retrying", retryCount: 1, nextRetryAt: null },
      result,
    });

    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: storedEvent.id, status: "failed", retryCount: 0, updatedAt: storedEvent.updatedAt },
      data: { status: "retrying", retryCount: { increment: 1 }, nextRetryAt: null },
    });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: storedEvent.id, status: "processed", retryCount: 1 },
      data: { nextRetryAt: null, errorMessage: null },
    });
    expect(dependencies.processPaymentWebhook).toHaveBeenCalledWith(storedEvent.payload.normalized, {
      ...storedEvent,
      status: "retrying",
      retryCount: 1,
      nextRetryAt: null,
    });
    expect(dependencies.writeAuditLog).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      actorLabel: "job:test",
      action: "retry_webhook_event",
      targetType: "WebhookEvent",
      targetId: storedEvent.id,
      before: { snapshot: "redacted" },
      after: { snapshot: "redacted" },
    });
  });

  it("records failed and exhausted processing attempts with safe audit entries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const retryable = event({ id: "processing-failed", retryCount: 1 });
    const finalAttempt = event({ id: "processing-exhausted", retryCount: 2 });
    dependencies.db.webhookEvent.findUnique.mockResolvedValueOnce(retryable).mockResolvedValueOnce(finalAttempt);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    dependencies.processPaymentWebhook.mockRejectedValueOnce(new Error("temporary failure")).mockRejectedValueOnce(new Error("final failure"));

    await expect(retryWebhookEvent(retryable.id)).resolves.toMatchObject({
      status: "failed",
      error: "Payment webhook processing failed (processing_failed).",
      errorCode: "processing_failed",
    });
    await expect(retryWebhookEvent(finalAttempt.id)).resolves.toMatchObject({
      status: "exhausted",
      error: "Payment webhook processing failed (processing_failed).",
      errorCode: "processing_failed",
    });

    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: retryable.id, status: "retrying", retryCount: 2 },
      data: { status: "failed", errorMessage: "Payment webhook processing failed (processing_failed).", nextRetryAt: new Date("2025-01-01T00:15:00.000Z") },
    });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(4, {
      where: { id: finalAttempt.id, status: "retrying", retryCount: 3 },
      data: { status: "exhausted", errorMessage: "Payment webhook processing failed (processing_failed).", nextRetryAt: null },
    });
    expect(dependencies.writeAuditLog).toHaveBeenNthCalledWith(1, expect.objectContaining({ action: "webhook_retry_failed", targetId: retryable.id }));
    expect(dependencies.writeAuditLog).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: "webhook_retry_exhausted", targetId: finalAttempt.id }));
    expect(dependencies.auditSnapshot).toHaveBeenCalledTimes(4);
    expect(dependencies.auditSnapshot).toHaveBeenCalledWith({
      errorCode: "processing_failed", errorClass: "OTHER", errorStage: "UNKNOWN", status: "failed",
    });
    expect(dependencies.auditSnapshot).toHaveBeenCalledWith({
      errorCode: "processing_failed", errorClass: "OTHER", errorStage: "UNKNOWN", status: "exhausted",
    });
    expect(dependencies.captureOperationalError).toHaveBeenCalledTimes(2);
    expect(dependencies.captureOperationalError).toHaveBeenNthCalledWith(1, expect.any(Error), {
      source: "webhook_retry",
      operation: "retry_claim",
      provider: "demo",
      status: "failed",
    });
  });

  it("recovers a stale retrying claim with an updatedAt fence before scheduling its next attempt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const stale = event({ status: "retrying", retryCount: 1, updatedAt: new Date("2024-12-31T23:40:00.000Z") });
    dependencies.db.webhookEvent.updateMany.mockResolvedValueOnce({ count: 1 });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue({ ...stale, status: "failed", updatedAt: now });
    dependencies.db.webhookEvent.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(recoverStaleWebhookRetryClaim(stale, now)).resolves.toMatchObject({ status: "claimed_elsewhere" });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: stale.id, status: "retrying", retryCount: 1, updatedAt: stale.updatedAt },
      data: { status: "failed", nextRetryAt: now, errorMessage: "Webhook retry lease expired" },
    });
  });

  it("exhausts a stale maxed claim without calling the processor", async () => {
    const stale = event({ status: "retrying", retryCount: 3, updatedAt: new Date("2024-12-31T23:40:00.000Z") });
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(recoverStaleWebhookRetryClaim(stale, now)).resolves.toMatchObject({ status: "exhausted" });
    expect(dependencies.db.webhookEvent.updateMany).toHaveBeenCalledWith({
      where: { id: stale.id, status: "retrying", retryCount: 3, updatedAt: stale.updatedAt },
      data: { status: "exhausted", nextRetryAt: null, errorMessage: "Webhook retry lease expired after maximum retries" },
    });
    expect(dependencies.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it("refuses to recover a fresh retrying claim", async () => {
    const fresh = event({ status: "retrying" });

    await expect(recoverStaleWebhookRetryClaim(fresh, now)).resolves.toMatchObject({ status: "not_stale" });
    expect(dependencies.db.webhookEvent.updateMany).not.toHaveBeenCalled();
    expect(dependencies.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it("fetches only due failed events in next-retry order, obeys the limit, and returns that order", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const first = event({ id: "oldest", retryCount: 3, nextRetryAt: new Date("2024-12-31T23:58:00.000Z") });
    const second = event({ id: "newer", retryCount: 3, nextRetryAt: new Date("2024-12-31T23:59:00.000Z") });
    dependencies.db.webhookEvent.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([first, second]);
    dependencies.db.webhookEvent.findUnique.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(processDueWebhookRetries(2)).resolves.toEqual([
      { eventId: first.id, status: "exhausted", inventoryUnavailable: false },
      { eventId: second.id, status: "exhausted", inventoryUnavailable: false },
    ]);
    expect(dependencies.captureMessage).toHaveBeenCalledTimes(2);
    expect(dependencies.db.webhookEvent.findMany).toHaveBeenNthCalledWith(1, {
      where: { status: "retrying", updatedAt: { lte: new Date("2024-12-31T23:50:00.000Z") } },
      orderBy: { updatedAt: "asc" },
      take: 2,
    });
    expect(dependencies.db.webhookEvent.findMany).toHaveBeenNthCalledWith(2, {
      where: { status: "failed", nextRetryAt: { lte: now } },
      orderBy: { nextRetryAt: "asc" },
      take: 2,
    });
  });

  // Guard only: since A7 (#767) the paid path no longer throws
  // InventoryUnavailableError (a sold-out late payment is booked and opens a
  // refund work item instead), so this branch is unreachable today. The test is
  // kept so the alert stays correct if a future path throws it again.
  it("sends an error-level alert with only the event id and order number when a retry hits sold-out inventory (B03-07; guard, unreachable since #767)", async () => {
    const storedEvent = event({
      retryCount: 0,
      payload: { normalized: { provider: "demo", eventId: "event-reference-1", orderNumber: "CD-ORDER-1001", buyerEmail: "buyer@example.test" } },
    });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    dependencies.processPaymentWebhook.mockRejectedValueOnce(new InventoryUnavailableError());

    const result = await retryWebhookEvent(storedEvent.id);

    expect(result).toMatchObject({ status: "failed", inventoryUnavailable: true });
    expect(dependencies.captureMessage).toHaveBeenCalledOnce();
    const [message, context] = dependencies.captureMessage.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(message).toBe("webhook_retry_requires_attention");
    expect(context).toMatchObject({
      level: "error",
      tags: { source: "webhook_retry", reason: "inventory_unavailable", provider: "demo" },
      extra: { eventId: "event-1", orderNumber: "CD-ORDER-1001" },
    });
    expect(JSON.stringify(context)).not.toContain("buyer@example.test");
  });

  it("alerts once when the final processing attempt exhausts the event", async () => {
    const storedEvent = event({ retryCount: 2, maxRetries: 3, payload: { normalized: { provider: "demo", eventId: "e", orderNumber: "CD-ORDER-2002" } } });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    dependencies.processPaymentWebhook.mockRejectedValueOnce(new Error("processor failed"));

    await expect(retryWebhookEvent(storedEvent.id)).resolves.toMatchObject({ status: "exhausted", inventoryUnavailable: false });
    expect(dependencies.captureMessage).toHaveBeenCalledOnce();
    expect(dependencies.captureMessage.mock.calls[0]?.[1]).toMatchObject({
      tags: { reason: "exhausted" },
      extra: { eventId: "event-1", orderNumber: "CD-ORDER-2002" },
    });
  });

  it("does not alert on an ordinary retryable failure", async () => {
    const storedEvent = event({ retryCount: 0, maxRetries: 3 });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    dependencies.processPaymentWebhook.mockRejectedValueOnce(new Error("processor failed"));

    await expect(retryWebhookEvent(storedEvent.id)).resolves.toMatchObject({ status: "failed", inventoryUnavailable: false });
    expect(dependencies.captureMessage).not.toHaveBeenCalled();
  });

  it("replaces an unsafe order number with a fixed placeholder", async () => {
    const storedEvent = event({ retryCount: 3, payload: { normalized: { provider: "demo", eventId: "e", orderNumber: "<script>alert(1)</script> buyer@example.test" } } });
    dependencies.db.webhookEvent.findUnique.mockResolvedValue(storedEvent);
    dependencies.db.webhookEvent.updateMany.mockResolvedValue({ count: 1 });

    await expect(retryWebhookEvent(storedEvent.id)).resolves.toMatchObject({ status: "exhausted" });
    expect(dependencies.captureMessage.mock.calls[0]?.[1]).toMatchObject({ extra: { orderNumber: "unavailable" } });
  });
});

describe("reportInventoryHoldBacklogAlert (A17 review MINOR-2, A19-05)", () => {
  const at = new Date("2026-12-24T00:00:00.000Z");
  const counts = (held: number, heldForPaidWebhook: number) => ({ examined: 500, released: 30, held, heldForPaidWebhook, deferred: 0 });
  /** The AuditLog marks, answered the way the lookup's `where` asks. */
  let marks: Array<{ targetType: string; targetId: string; createdAt: Date }> = [];
  let clock = at;

  beforeEach(() => {
    marks = [];
    clock = at;
    dependencies.captureMessage.mockReset();
    dependencies.writeAuditLog.mockReset().mockImplementation(async (row: { targetType: string; targetId: string }) => {
      marks.push({ targetType: row.targetType, targetId: row.targetId, createdAt: clock });
    });
    dependencies.sentryEnabled.mockReset().mockReturnValue(true);
    dependencies.sentryFlush.mockReset().mockResolvedValue(true);
    // Newest first, as the lookup orders them.
    dependencies.db.auditLog.findMany.mockReset().mockImplementation(async ({ where }: { where: { targetType: string; createdAt: { gt: Date } } }) => (
      marks.filter((mark) => mark.targetType === where.targetType && mark.createdAt > where.createdAt.gt).reverse()
    ));
  });

  /** One job run, `minutes` after the first. */
  async function run(minutes: number, held: number, heldForPaidWebhook: number) {
    clock = new Date(at.getTime() + minutes * 60_000);
    dependencies.captureMessage.mockClear();
    await reportInventoryHoldBacklogAlert(counts(held, heldForPaidWebhook), clock);
    return dependencies.captureMessage.mock.calls.map(([, options]) => (options as { tags: { waiting_for: string } }).tags.waiting_for);
  }

  it.each([
    [0, 100, "paid_notification"],
    [100, 0, "manual_reconciliation"],
    [40, 60, "mixed"],
  ])("says what the stock waits for (held %i, paid notifications %i): %s", async (held, heldForPaidWebhook, kind) => {
    await reportInventoryHoldBacklogAlert(counts(held, heldForPaidWebhook), at);

    expect(dependencies.captureMessage).toHaveBeenCalledExactlyOnceWith(`webhook_retry_requires_attention: inventory held, waiting for ${kind}`, {
      level: "error",
      fingerprint: ["webhook-retry-requires-attention", "inventory_hold_backlog", kind],
      tags: { source: "webhook_retry", reason: "inventory_hold_backlog", waiting_for: kind },
      extra: { examined: 500, released: 30, held, heldForPaidWebhook, deferred: 0 },
    });
  });

  it.each([[400, 100], [500, 0], [250, 250]])("alerts scan_limit on its own when the kept rows fill the whole scan (held %i, paid notifications %i)", async (held, paid) => {
    expect(await run(0, held, paid)).toContain("scan_limit");
    expect(dependencies.captureMessage).toHaveBeenCalledWith("webhook_retry_requires_attention: inventory held, waiting for scan_limit", {
      level: "error",
      fingerprint: ["webhook-retry-requires-attention", "inventory_hold_backlog", "scan_limit"],
      tags: { source: "webhook_retry", reason: "inventory_hold_backlog", waiting_for: "scan_limit" },
      extra: { examined: 500, released: 30, held, heldForPaidWebhook: paid, deferred: 0 },
    });
  });

  it("alerts at the scan limit although every other kind was already alerted, and not one row earlier (review MINOR-1)", async () => {
    expect(await run(0, 400, 0)).toEqual(["manual_reconciliation"]);
    // 499 kept rows: one row behind them is still read.
    expect(await run(5, 450, 49)).toEqual([]);
    // 500: nothing behind them is released any more.
    expect(await run(10, 450, 50)).toEqual(["scan_limit"]);
    for (let minutes = 15; minutes < 370; minutes += 5) expect(await run(minutes, 450, 50)).toEqual([]);
    expect(await run(370, 450, 50)).toEqual(["scan_limit"]);
  });

  it("alerts a new backlog at once after the last one was cleared, and notes the clearing once (review MINOR-1)", async () => {
    const cleared = () => marks.filter((mark) => mark.targetId.endsWith(":cleared")).map((mark) => mark.targetId);
    expect(await run(0, 0, 120)).toEqual(["paid_notification"]);
    // Exactly the limit is still the same backlog; one row less is not.
    expect(await run(5, 0, 100)).toEqual([]);
    expect(cleared()).toEqual([]);
    for (const minutes of [10, 15, 20, 25]) expect(await run(minutes, 0, minutes === 10 ? 99 : 0)).toEqual([]);
    expect(cleared()).toEqual(["paid_notification:cleared"]);
    expect(await run(30, 0, 120)).toEqual(["paid_notification"]);
    expect(await run(35, 0, 120)).toEqual([]);
    // The next clearing is noted again, once.
    await run(40, 0, 0);
    await run(45, 0, 0);
    expect(cleared()).toHaveLength(2);
  });

  it("clears each kind on its own, and mixed only when the total is below the limit", async () => {
    expect(await run(0, 150, 120)).toEqual(["paid_notification", "manual_reconciliation"]);
    // Paid notifications recovered; the finance list did not and stays quiet.
    expect(await run(5, 150, 0)).toEqual([]);
    expect(await run(10, 150, 120)).toEqual(["paid_notification"]);

    marks = [];
    expect(await run(1_000, 60, 60)).toEqual(["mixed"]);
    expect(await run(1_005, 100, 60)).toEqual(["manual_reconciliation"]);
    // The total never fell below the limit, so mixed is not a new backlog.
    expect(await run(1_010, 60, 60)).toEqual([]);
  });

  it("writes nothing while there is no backlog and none was alerted", async () => {
    for (const minutes of [0, 5, 10]) expect(await run(minutes, 50, 49)).toEqual([]);
    expect(dependencies.writeAuditLog).not.toHaveBeenCalled();
    expect(dependencies.sentryFlush).not.toHaveBeenCalled();
  });

  it("does not note an alert as sent when Sentry is off or its queue did not drain (review NIT-2)", async () => {
    dependencies.sentryEnabled.mockReturnValueOnce(false);
    await run(0, 130, 0);
    dependencies.sentryFlush.mockResolvedValueOnce(false);
    await run(5, 130, 0);
    dependencies.sentryFlush.mockRejectedValueOnce(new Error("flush down"));
    await run(10, 130, 0);
    expect(dependencies.writeAuditLog).not.toHaveBeenCalled();

    expect(await run(15, 130, 0)).toEqual(["manual_reconciliation"]);
    expect(marks).toHaveLength(1);
    expect(await run(20, 130, 0)).toEqual([]);
  });

  it("alerts for both kinds when each fills a pass on its own", async () => {
    expect(await run(0, 100, 100)).toEqual(["paid_notification", "manual_reconciliation"]);
  });

  it("does not repeat an unchanged backlog on every five-minute run, but repeats it after the window", async () => {
    expect(await run(0, 0, 120)).toEqual(["paid_notification"]);
    for (let minutes = 5; minutes < 360; minutes += 5) expect(await run(minutes, 0, 120)).toEqual([]);
    expect(await run(360, 0, 120)).toEqual(["paid_notification"]);

    expect(await run(1_000, 130, 0)).toEqual(["manual_reconciliation"]);
    expect(await run(1_000 + 1_435, 130, 0)).toEqual([]);
    expect(await run(1_000 + 1_440, 130, 0)).toEqual(["manual_reconciliation"]);
  });

  it("alerts at once when the backlog grows by another pass or the other kind fills up", async () => {
    expect(await run(0, 130, 0)).toEqual(["manual_reconciliation"]);
    expect(await run(5, 199, 0)).toEqual([]);
    expect(await run(10, 200, 0)).toEqual(["manual_reconciliation"]);
    // Falling back below the higher level is not news.
    expect(await run(15, 150, 0)).toEqual([]);
    // A long-standing finance list never hides stuck paid notifications.
    expect(await run(20, 150, 100)).toEqual(["paid_notification"]);
  });

  it("marks with counts only, and alerts again when the mark cannot be read or written", async () => {
    await run(0, 130, 0);
    expect(dependencies.writeAuditLog).toHaveBeenCalledExactlyOnceWith({
      actorLabel: "job:webhook-retry",
      action: "inventory_hold_backlog_alerted",
      targetType: "InventoryHoldBacklog",
      targetId: "manual_reconciliation:1",
      after: { snapshot: "redacted" },
    });
    expect(dependencies.auditSnapshot).toHaveBeenLastCalledWith({ waitingFor: "manual_reconciliation", held: 130, heldForPaidWebhook: 0 });

    dependencies.db.auditLog.findMany.mockRejectedValueOnce(new Error("lookup down"));
    expect(await run(5, 130, 0)).toEqual(["manual_reconciliation"]);

    marks = [];
    dependencies.writeAuditLog.mockRejectedValueOnce(new Error("write down"));
    expect(await run(10, 130, 0)).toEqual(["manual_reconciliation"]);
    expect(await run(15, 130, 0)).toEqual(["manual_reconciliation"]);
    expect(await run(20, 130, 0)).toEqual([]);
  });

  it("drops anything that is not a count and never throws or marks when monitoring fails", async () => {
    await reportInventoryHoldBacklogAlert({ examined: -1, released: 1.5, held: 100, heldForPaidWebhook: "buyer@example.test" as unknown as number, deferred: Number.NaN }, at);
    expect(dependencies.captureMessage.mock.calls[0]?.[1]).toMatchObject({
      extra: { examined: 0, released: 0, held: 100, heldForPaidWebhook: 0, deferred: 0 },
    });
    expect(JSON.stringify(dependencies.captureMessage.mock.calls[0])).not.toContain("buyer@example.test");

    marks = [];
    dependencies.writeAuditLog.mockClear();
    dependencies.captureMessage.mockImplementationOnce(() => { throw new Error("sentry down"); });
    await expect(reportInventoryHoldBacklogAlert(counts(100, 0), at)).resolves.toBeUndefined();
    expect(dependencies.writeAuditLog).not.toHaveBeenCalled();
    expect(await run(5, 100, 0)).toEqual(["manual_reconciliation"]);
  });
});
