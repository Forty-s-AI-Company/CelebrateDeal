import { describe, expect, it, vi } from "vitest";
import {
  applyEmailProviderOutcome,
  outcomeForEvent,
  ProviderEventConflictError,
  parseResendEmailEvent,
  providerOutcomeRank,
} from "@/lib/email-provider-events";

describe("parseResendEmailEvent (WO-D4)", () => {
  it("reads only the type, time and provider message id", () => {
    expect(parseResendEmailEvent({
      type: "email.bounced",
      created_at: "2026-12-06T01:02:03.000Z",
      data: { email_id: "re_abc-123", to: ["someone@example.test"], bounce: { type: "Permanent" } },
    })).toEqual({
      kind: "outcome",
      type: "email.bounced",
      providerMessageId: "re_abc-123",
      occurredAt: new Date("2026-12-06T01:02:03.000Z"),
      outcome: { status: "bounced", lastErrorCode: "provider_bounced_permanent", suppressionReason: "bounce" },
    });
  });

  it("ignores other event types and rejects malformed events", () => {
    expect(parseResendEmailEvent({ type: "email.clicked", data: {} })).toEqual({ kind: "ignored", type: "email.clicked" });
    expect(parseResendEmailEvent({ type: "contact.created" })).toEqual({ kind: "ignored", type: "contact.created" });
    for (const payload of [null, [], "text", {}, { type: 7 }, { type: "x".repeat(65) }]) {
      expect(parseResendEmailEvent(payload), JSON.stringify(payload)).toEqual({ kind: "invalid", type: null });
    }
    // A handled event type with fields this code cannot read keeps the type
    // (a fixed event name) for the log line, and nothing else.
    for (const payload of [{ type: "email.delivered" }, { type: "email.delivered", data: { email_id: "" } },
      { type: "email.delivered", data: { email_id: "id with space" } }, { type: "email.bounced", data: { email_id: "x".repeat(201) } }]) {
      expect(parseResendEmailEvent(payload), JSON.stringify(payload)).toEqual({ kind: "invalid", type: payload.type });
    }
  });

  it("keeps an unreadable event time as unknown", () => {
    const parsed = parseResendEmailEvent({ type: "email.delivered", created_at: "yesterday", data: { email_id: "re_1" } });
    expect(parsed).toMatchObject({ kind: "outcome", occurredAt: null });
  });

  it("maps each event to a status, and only hard bounces and complaints to a suppression", () => {
    expect(outcomeForEvent("email.delivered", {})).toEqual({ status: "delivered", lastErrorCode: null, suppressionReason: null });
    expect(outcomeForEvent("email.delivery_delayed", {})).toMatchObject({ status: "delivery_delayed", suppressionReason: null });
    expect(outcomeForEvent("email.bounced", { bounce: { type: " permanent " } })).toMatchObject({ suppressionReason: "bounce" });
    expect(outcomeForEvent("email.bounced", { bounce: { type: "Undetermined" } })).toMatchObject({ lastErrorCode: "provider_bounced_temporary", suppressionReason: null });
    expect(outcomeForEvent("email.complained", {})).toMatchObject({ status: "complained", suppressionReason: "complaint" });
    expect(outcomeForEvent("email.failed", { failed: { reason: "x" } })).toEqual({ status: "provider_failed", lastErrorCode: "provider_failed", suppressionReason: null });
    expect(outcomeForEvent("email.suppressed", {})).toEqual({ status: "provider_suppressed", lastErrorCode: "provider_suppressed", suppressionReason: null });
    expect(outcomeForEvent("email.sent", {})).toBeNull();
  });

  it("ranks only provider-accepted rows, forward only", () => {
    for (const status of ["queued", "sending", "failed", "exhausted", "suppressed", "superseded"]) {
      expect(providerOutcomeRank(status, null)).toBeNull();
    }
    const order = [
      providerOutcomeRank("sent", null),
      providerOutcomeRank("delivery_delayed", "provider_delivery_delayed"),
      providerOutcomeRank("delivered", null),
      providerOutcomeRank("provider_suppressed", "provider_suppressed"),
      providerOutcomeRank("provider_failed", "provider_failed"),
      providerOutcomeRank("bounced", "provider_bounced_temporary"),
      providerOutcomeRank("bounced", "provider_bounced_permanent"),
      providerOutcomeRank("complained", "provider_complained"),
    ] as number[];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(new Set(order).size).toBe(order.length);
  });
});

describe("applyEmailProviderOutcome suppression of a resubscribed address (WO-D4)", () => {
  function database(resubscribedAt: Date) {
    const suppression = { id: "s-1", vendorId: "v-1", reason: "recipient_request", resubscribedAt };
    const updateSuppression = vi.fn(async () => ({ count: 1 }));
    const tx = {
      emailDelivery: {
        findMany: vi.fn(async () => [{ id: "d-1", vendorId: "v-1", status: "sent", lastErrorCode: null, recipientHash: "h", recipientMaskedEmail: "m" }]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      emailSuppression: { findUnique: vi.fn(async () => suppression), create: vi.fn(), updateMany: updateSuppression },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    return { db: { ...tx, $transaction: vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx)) }, updateSuppression };
  }
  const outcome = { status: "complained" as const, lastErrorCode: "provider_complained", suppressionReason: "complaint" as const };

  it("suppresses again only for a complaint made after the resubscription", async () => {
    const resubscribedAt = new Date("2026-12-05T00:00:00.000Z");
    const earlier = database(resubscribedAt);
    const before = await applyEmailProviderOutcome({
      providerMessageId: "re_1", outcome, occurredAt: new Date("2026-12-04T00:00:00.000Z"),
      database: earlier.db as never,
    });
    expect(before).toMatchObject({ status: "applied", suppression: "unchanged", vendorId: "v-1" });
    expect(earlier.updateSuppression).not.toHaveBeenCalled();

    const later = database(resubscribedAt);
    const after = await applyEmailProviderOutcome({
      providerMessageId: "re_1", outcome, occurredAt: new Date("2026-12-06T00:00:00.000Z"),
      database: later.db as never,
    });
    expect(after).toMatchObject({ status: "applied", suppression: "reactivated" });
    expect(later.updateSuppression).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "s-1", vendorId: "v-1", resubscribedAt }),
      data: expect.objectContaining({ reason: "complaint", source: "provider_webhook", resubscribedAt: null }),
    }));
  });

  it("never reactivates a resubscribed address from an event without a time (review N3)", async () => {
    const resubscribedAt = new Date("2026-12-05T00:00:00.000Z");
    const timeless = database(resubscribedAt);
    const result = await applyEmailProviderOutcome({
      providerMessageId: "re_1", outcome, occurredAt: null, now: new Date("2026-12-06T00:00:00.000Z"),
      database: timeless.db as never,
    });
    expect(result).toMatchObject({ suppression: "unchanged" });
    expect(timeless.updateSuppression).not.toHaveBeenCalled();
  });
});

describe("applyEmailProviderOutcome suppression compare-and-set (WO-D4, review m4/N4)", () => {
  // Each attempt reads the delivery and the suppression again; `counts` is the
  // result of each suppression compare-and-set in turn.
  function database(counts: number[]) {
    const updateSuppression = vi.fn(async () => ({ count: counts.shift() ?? 1 }));
    const tx = {
      emailDelivery: {
        findMany: vi.fn(async () => [{ id: "d-1", vendorId: "v-1", status: "sent", lastErrorCode: null, recipientHash: "h", recipientMaskedEmail: "m" }]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      emailSuppression: {
        findUnique: vi.fn(async () => ({ id: "s-1", vendorId: "v-1", reason: "recipient_request", resubscribedAt: null })),
        create: vi.fn(),
        updateMany: updateSuppression,
      },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    const $transaction = vi.fn(async (operation: (client: typeof tx) => unknown) => operation(tx));
    return { db: { ...tx, $transaction }, updateSuppression, $transaction };
  }
  const outcome = { status: "complained" as const, lastErrorCode: "provider_complained", suppressionReason: "complaint" as const };

  it("strengthens an unsubscribe row without moving its original suppression time", async () => {
    const fake = database([1]);
    const result = await applyEmailProviderOutcome({ providerMessageId: "re_1", outcome, database: fake.db as never });
    expect(result).toMatchObject({ status: "applied", suppression: "strengthened" });
    expect(fake.updateSuppression).toHaveBeenCalledWith({
      where: { id: "s-1", vendorId: "v-1", reason: "recipient_request", resubscribedAt: null },
      data: { reason: "complaint", source: "provider_webhook" },
    });
  });

  it("re-reads and retries when another writer changed the row first", async () => {
    const fake = database([0, 1]);
    const result = await applyEmailProviderOutcome({ providerMessageId: "re_1", outcome, database: fake.db as never });
    expect(result).toMatchObject({ status: "applied", suppression: "strengthened" });
    expect(fake.$transaction).toHaveBeenCalledTimes(2);
  });

  it("gives up after a bounded number of attempts instead of reporting unchanged", async () => {
    const fake = database([0, 0, 0, 0, 0, 0]);
    await expect(applyEmailProviderOutcome({ providerMessageId: "re_1", outcome, database: fake.db as never }))
      .rejects.toBeInstanceOf(ProviderEventConflictError);
    expect(fake.$transaction).toHaveBeenCalledTimes(4);
  });
});
