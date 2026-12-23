import { afterEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => {
  const db = {
    webhookEvent: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
  };

  return {
    db,
    processPaymentWebhook: vi.fn(),
    auditSnapshot: vi.fn(() => ({ snapshot: "redacted" })),
    writeAuditLog: vi.fn(),
    captureOperationalError: vi.fn(),
    captureMessage: vi.fn(),
  };
});

vi.mock("@sentry/nextjs", () => ({ captureMessage: dependencies.captureMessage }));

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

describe("reportInventoryHoldBacklogAlert (A17 review MINOR-2)", () => {
  it("sends one error-level alert in the webhook-retry-requires-attention family with counts only", () => {
    dependencies.captureMessage.mockClear();
    reportInventoryHoldBacklogAlert({ examined: 130, released: 30, held: 40, heldForPaidWebhook: 60, deferred: 0 });

    expect(dependencies.captureMessage).toHaveBeenCalledOnce();
    expect(dependencies.captureMessage).toHaveBeenCalledWith("webhook_retry_requires_attention", {
      level: "error",
      fingerprint: ["webhook-retry-requires-attention", "inventory_hold_backlog"],
      tags: { source: "webhook_retry", reason: "inventory_hold_backlog" },
      extra: { examined: 130, released: 30, held: 40, heldForPaidWebhook: 60, deferred: 0 },
    });
  });

  it("drops anything that is not a count and never throws when monitoring fails", () => {
    dependencies.captureMessage.mockClear();
    reportInventoryHoldBacklogAlert({ examined: -1, released: 1.5, held: Number.NaN, heldForPaidWebhook: "buyer@example.test" as unknown as number, deferred: 2 });
    expect(dependencies.captureMessage.mock.calls[0]?.[1]).toMatchObject({
      extra: { examined: 0, released: 0, held: 0, heldForPaidWebhook: 0, deferred: 2 },
    });
    expect(JSON.stringify(dependencies.captureMessage.mock.calls[0])).not.toContain("buyer@example.test");

    dependencies.captureMessage.mockImplementationOnce(() => { throw new Error("sentry down"); });
    expect(() => reportInventoryHoldBacklogAlert({ examined: 100, released: 0, held: 100, heldForPaidWebhook: 0, deferred: 0 })).not.toThrow();
  });
});
