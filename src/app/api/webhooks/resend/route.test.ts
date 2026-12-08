import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// WO-D4: an in-memory stand-in for the three tables the webhook touches, so
// the route runs end to end (signature -> parse -> state machine) without a
// database or the real e-mail provider. The DB-backed behaviour is covered by
// src/lib/email-delivery.db.test.ts.
type DeliveryRow = {
  id: string;
  vendorId: string;
  status: string;
  lastErrorCode: string | null;
  providerMessageId: string | null;
  claimedAt?: Date | null;
  recipientHash: string;
  recipientMaskedEmail: string;
};
type SuppressionRow = {
  id: string;
  vendorId: string;
  recipientHash: string;
  recipientMaskedEmail: string;
  reason: string;
  source: string;
  suppressedAt: Date;
  resubscribedAt: Date | null;
};

const state = vi.hoisted(() => ({
  deliveries: [] as DeliveryRow[],
  suppressions: [] as SuppressionRow[],
  audits: [] as Array<Record<string, unknown>>,
  getDb: vi.fn(),
  capture: vi.fn(),
  failNextTransaction: false,
}));

vi.mock("@/lib/db", () => ({ getDb: state.getDb }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: state.capture }));

import { POST } from "@/app/api/webhooks/resend/route";
import { signResendWebhookPayload } from "@/lib/resend-webhook-signature";

const ENDPOINT = "https://app.example.test/api/webhooks/resend";
const SECRET_KEY = Buffer.alloc(24, 5);
const SECRET = `${["wh", "sec"].join("")}_${SECRET_KEY.toString("base64")}`;
const RECIPIENT = "synthetic-recipient@example.test";

function fakeDatabase() {
  const tx = {
    emailDelivery: {
      findMany: vi.fn(async ({ where, take }: { where: { providerMessageId: string }; take: number }) =>
        state.deliveries.filter((row) => row.providerMessageId === where.providerMessageId).slice(0, take).map((row) => ({ ...row }))),
      count: vi.fn(async ({ where }: { where: { status: string; providerMessageId: null; claimedAt: { gte: Date } } }) =>
        state.deliveries.filter((row) => row.status === where.status && row.providerMessageId === where.providerMessageId
          && row.claimedAt != null && row.claimedAt >= where.claimedAt.gte).length),
      updateMany: vi.fn(async ({ where, data }: { where: Partial<DeliveryRow>; data: Partial<DeliveryRow> }) => {
        const row = state.deliveries.find((candidate) => candidate.id === where.id && candidate.vendorId === where.vendorId
          && candidate.status === where.status && candidate.lastErrorCode === where.lastErrorCode);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    emailSuppression: {
      findUnique: vi.fn(async ({ where }: { where: { vendorId_recipientHash: { vendorId: string; recipientHash: string } } }) => {
        const key = where.vendorId_recipientHash;
        const row = state.suppressions.find((candidate) => candidate.vendorId === key.vendorId && candidate.recipientHash === key.recipientHash);
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }: { data: Omit<SuppressionRow, "id" | "resubscribedAt"> }) => {
        const row = { id: `suppression-${state.suppressions.length + 1}`, resubscribedAt: null, ...data };
        state.suppressions.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Partial<SuppressionRow>; data: Partial<SuppressionRow> }) => {
        const row = state.suppressions.find((candidate) => candidate.id === where.id && candidate.vendorId === where.vendorId
          && (where.reason === undefined || candidate.reason === where.reason)
          && (where.resubscribedAt === undefined || candidate.resubscribedAt?.getTime() === where.resubscribedAt?.getTime()));
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.audits.push(data);
        return data;
      }),
    },
  };
  return {
    ...tx,
    $transaction: vi.fn(async (operation: (client: typeof tx) => Promise<unknown>) => {
      if (state.failNextTransaction) {
        state.failNextTransaction = false;
        throw new Error("synthetic database outage");
      }
      return operation(tx);
    }),
  };
}

function eventBody(type: string, emailId: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type,
    created_at: "2026-12-06T02:00:00.000Z",
    // A forged tenant hint and the address are in the event; neither may be used.
    vendorId: "vendor-attacker",
    data: { email_id: emailId, to: [RECIPIENT], from: "shop@example.test", subject: "Synthetic", ...extra },
  });
}

function signedRequest(body: string, options: { secretKey?: Buffer; timestamp?: number; signature?: string; id?: string } = {}) {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const id = options.id ?? "msg_synthetic_1";
  const signature = options.signature
    ?? `v1,${signResendWebhookPayload(options.secretKey ?? SECRET_KEY, id, timestamp, body)}`;
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature },
    body,
  });
}

function sentDelivery(overrides: Partial<DeliveryRow> = {}): DeliveryRow {
  return {
    id: "delivery-own",
    vendorId: "vendor-own",
    status: "sent",
    lastErrorCode: null,
    providerMessageId: "re_message_own",
    recipientHash: "hash-recipient",
    recipientMaskedEmail: "s***@example.test",
    ...overrides,
  };
}

let infoSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.deliveries = [sentDelivery()];
  state.suppressions = [];
  state.audits = [];
  state.failNextTransaction = false;
  state.capture.mockReset();
  state.getDb.mockReset();
  state.getDb.mockReturnValue(fakeDatabase());
  vi.stubEnv("RESEND_WEBHOOK_SECRET", SECRET);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  infoSpy.mockRestore();
});

function loggedText() {
  return infoSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
}

describe("POST /api/webhooks/resend: refusal", () => {
  it.each([
    ["missing", ""],
    ["not a signing key", "plain-text-value"],
  ])("refuses every request while the secret is %s, before reading the body", async (_label, value) => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", value);
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(response.status).toBe(503);
    expect(state.getDb).not.toHaveBeenCalled();
    expect(state.deliveries[0]!.status).toBe("sent");
    expect(loggedText()).not.toContain(SECRET);
  });

  it("rejects a body signed with another secret with 401 and changes nothing", async () => {
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } }), { secretKey: Buffer.alloc(24, 6) }));
    expect(response.status).toBe(401);
    expect(state.getDb).not.toHaveBeenCalled();
    expect(state.suppressions).toEqual([]);
  });

  it("rejects a tampered body with 401", async () => {
    const original = eventBody("email.delivered", "re_message_own");
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `v1,${signResendWebhookPayload(SECRET_KEY, "msg_synthetic_1", String(timestamp), original)}`;
    const tampered = eventBody("email.complained", "re_message_own");
    const response = await POST(signedRequest(tampered, { timestamp, signature }));
    expect(response.status).toBe(401);
    expect(state.deliveries[0]!.status).toBe("sent");
  });

  it.each([
    ["six minutes old", -6 * 60],
    ["six minutes in the future", 6 * 60],
  ])("rejects a timestamp %s with 401", async (_label, offset) => {
    const response = await POST(signedRequest(eventBody("email.delivered", "re_message_own"), { timestamp: Math.floor(Date.now() / 1000) + offset }));
    expect(response.status).toBe(401);
    expect(state.getDb).not.toHaveBeenCalled();
  });

  it("accepts a timestamp within five minutes", async () => {
    const response = await POST(signedRequest(eventBody("email.delivered", "re_message_own"), { timestamp: Math.floor(Date.now() / 1000) - 4 * 60 }));
    expect(response.status).toBe(200);
    expect(state.deliveries[0]!.status).toBe("delivered");
  });

  it("rejects missing signature headers and non-v1 signatures with 401", async () => {
    const body = eventBody("email.delivered", "re_message_own");
    const unsigned = await POST(new Request(ENDPOINT, { method: "POST", body }));
    expect(unsigned.status).toBe(401);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const wrongVersion = await POST(signedRequest(body, { signature: `v2,${signResendWebhookPayload(SECRET_KEY, "msg_synthetic_1", timestamp, body)}` }));
    expect(wrongVersion.status).toBe(401);
    expect(state.deliveries[0]!.status).toBe("sent");
  });

  it("accepts any matching v1 entry while the secret is being rotated", async () => {
    const body = eventBody("email.delivered", "re_message_own");
    const timestamp = Math.floor(Date.now() / 1000);
    const valid = signResendWebhookPayload(SECRET_KEY, "msg_synthetic_1", String(timestamp), body);
    const response = await POST(signedRequest(body, { timestamp, signature: `v1,${Buffer.alloc(32, 1).toString("base64")} v1,${valid}` }));
    expect(response.status).toBe(200);
  });

  it("acknowledges a verified body it cannot read with 200 and one log line without personal data (review m5)", async () => {
    const unreadable = [
      "not json",
      JSON.stringify({ type: "email.bounced", data: {} }),
      // e.g. a future provider id format, with the recipient still in the body
      JSON.stringify({ type: "email.complained", data: { email_id: `id with spaces ${"x".repeat(200)}`, to: [RECIPIENT] } }),
    ];
    for (const body of unreadable) {
      const response = await POST(signedRequest(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, handled: false });
    }
    expect(state.deliveries[0]!.status).toBe("sent");
    expect(state.suppressions).toEqual([]);
    const lines = infoSpy.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(lines).toEqual([
      { event: "resend_webhook_v1", path: "/api/webhooks/resend", outcome: "unreadable_event", status: 200 },
      { event: "resend_webhook_v1", path: "/api/webhooks/resend", outcome: "unreadable_event", type: "email.bounced", status: 200 },
      { event: "resend_webhook_v1", path: "/api/webhooks/resend", outcome: "unreadable_event", type: "email.complained", status: 200 },
    ]);
    expect(loggedText()).not.toContain(RECIPIENT);
    expect(loggedText()).not.toContain("id with spaces");
  });
});

describe("POST /api/webhooks/resend: events", () => {
  it("marks a hard bounce and suppresses the address for the delivery's own vendor only", async () => {
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent", subType: "General" } })));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "applied" });
    expect(state.deliveries[0]).toMatchObject({ status: "bounced", lastErrorCode: "provider_bounced_permanent" });
    expect(state.suppressions).toEqual([expect.objectContaining({
      vendorId: "vendor-own",
      recipientHash: "hash-recipient",
      recipientMaskedEmail: "s***@example.test",
      reason: "bounce",
      source: "provider_webhook",
    })]);
    expect(JSON.stringify(state.suppressions)).not.toContain(RECIPIENT);
    expect(JSON.stringify(state.audits)).not.toContain(RECIPIENT);
    expect(state.audits).toEqual([expect.objectContaining({
      vendorId: "vendor-own",
      actorLabel: "webhook:resend",
      action: "email_delivery_provider_event",
      targetId: "delivery-own",
    })]);
  });

  it("is idempotent: the same event twice leaves the same state and one audit entry", async () => {
    const body = eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } });
    await POST(signedRequest(body));
    const snapshot = JSON.stringify({ deliveries: state.deliveries, suppressions: state.suppressions });
    const replay = await POST(signedRequest(body, { id: "msg_synthetic_retry" }));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, handled: true, result: "unchanged" });
    expect(JSON.stringify({ deliveries: state.deliveries, suppressions: state.suppressions })).toBe(snapshot);
    expect(state.audits).toHaveLength(1);
  });

  it("never lets a late delivered event overwrite a bounce", async () => {
    await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    const late = await POST(signedRequest(eventBody("email.delivered", "re_message_own")));
    expect(late.status).toBe(200);
    expect(state.deliveries[0]).toMatchObject({ status: "bounced", lastErrorCode: "provider_bounced_permanent" });
  });

  it("records a soft bounce without suppressing the address", async () => {
    await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Transient", subType: "MailboxFull" } })));
    expect(state.deliveries[0]).toMatchObject({ status: "bounced", lastErrorCode: "provider_bounced_temporary" });
    expect(state.suppressions).toEqual([]);
    // A later hard bounce of the same message still applies.
    await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(state.deliveries[0]).toMatchObject({ status: "bounced", lastErrorCode: "provider_bounced_permanent" });
    expect(state.suppressions).toHaveLength(1);
  });

  it("treats a bounce without a type as soft", async () => {
    await POST(signedRequest(eventBody("email.bounced", "re_message_own")));
    expect(state.deliveries[0]).toMatchObject({ status: "bounced", lastErrorCode: "provider_bounced_temporary" });
    expect(state.suppressions).toEqual([]);
  });

  it("records a complaint and suppresses the address, strengthening an earlier unsubscribe", async () => {
    state.suppressions.push({
      id: "suppression-existing",
      vendorId: "vendor-own",
      recipientHash: "hash-recipient",
      recipientMaskedEmail: "s***@example.test",
      reason: "recipient_request",
      source: "unsubscribe_link",
      suppressedAt: new Date("2026-12-01T00:00:00.000Z"),
      resubscribedAt: null,
    });
    await POST(signedRequest(eventBody("email.complained", "re_message_own")));
    expect(state.deliveries[0]).toMatchObject({ status: "complained", lastErrorCode: "provider_complained" });
    expect(state.suppressions).toEqual([expect.objectContaining({ id: "suppression-existing", reason: "complaint", source: "provider_webhook" })]);
    // A bounce reported later neither moves the status back nor weakens the reason.
    await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(state.deliveries[0]!.status).toBe("complained");
    expect(state.suppressions[0]!.reason).toBe("complaint");
  });

  it("moves delayed to delivered, but not delivered back to delayed", async () => {
    await POST(signedRequest(eventBody("email.delivery_delayed", "re_message_own")));
    expect(state.deliveries[0]).toMatchObject({ status: "delivery_delayed", lastErrorCode: "provider_delivery_delayed" });
    await POST(signedRequest(eventBody("email.delivered", "re_message_own")));
    expect(state.deliveries[0]).toMatchObject({ status: "delivered", lastErrorCode: null });
    await POST(signedRequest(eventBody("email.delivery_delayed", "re_message_own")));
    expect(state.deliveries[0]).toMatchObject({ status: "delivered", lastErrorCode: null });
    expect(state.suppressions).toEqual([]);
  });

  it("acknowledges an unknown message with 200, writes nothing and logs no address", async () => {
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_unknown", { bounce: { type: "Permanent" } })));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "unknown_delivery" });
    expect(state.deliveries[0]!.status).toBe("sent");
    expect(state.suppressions).toEqual([]);
    expect(state.audits).toEqual([]);
    expect(loggedText()).toContain("unknown_delivery");
    expect(loggedText()).not.toContain(RECIPIENT);
    expect(loggedText()).not.toContain("re_message_unknown");
  });

  it("writes nothing when one provider id matches rows of two vendors", async () => {
    state.deliveries.push(sentDelivery({ id: "delivery-other", vendorId: "vendor-other" }));
    const response = await POST(signedRequest(eventBody("email.complained", "re_message_own")));
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "ambiguous_delivery" });
    expect(state.deliveries.map((row) => row.status)).toEqual(["sent", "sent"]);
    expect(state.suppressions).toEqual([]);
  });

  it("never touches a row the provider has not accepted", async () => {
    state.deliveries[0]!.status = "failed";
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "not_provider_accepted" });
    expect(state.deliveries[0]!.status).toBe("failed");
    expect(state.suppressions).toEqual([]);
  });

  it("records a provider failure as a status and a plain reason, without suppressing the address", async () => {
    const response = await POST(signedRequest(eventBody("email.failed", "re_message_own", { failed: { reason: "synthetic reason" } })));
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "applied" });
    expect(state.deliveries[0]).toMatchObject({ status: "provider_failed", lastErrorCode: "provider_failed" });
    expect(state.suppressions).toEqual([]);
    expect(state.audits).toHaveLength(1);
    expect(JSON.stringify(state.audits)).not.toContain("synthetic reason");
  });

  it("records a provider-side suppression without copying it into the vendor's stop list", async () => {
    const response = await POST(signedRequest(eventBody("email.suppressed", "re_message_own", { suppressed: { type: "OnAccountSuppressionList" } })));
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "applied" });
    expect(state.deliveries[0]).toMatchObject({ status: "provider_suppressed", lastErrorCode: "provider_suppressed" });
    expect(state.suppressions).toEqual([]);
  });

  it("is idempotent and ordered for failed and suppressed events", async () => {
    await POST(signedRequest(eventBody("email.suppressed", "re_message_own")));
    await POST(signedRequest(eventBody("email.suppressed", "re_message_own")));
    expect(state.audits).toHaveLength(1);
    // A late delivered or delayed never overwrites it; a failure moves on from it.
    await POST(signedRequest(eventBody("email.delivered", "re_message_own")));
    await POST(signedRequest(eventBody("email.delivery_delayed", "re_message_own")));
    expect(state.deliveries[0]!.status).toBe("provider_suppressed");
    await POST(signedRequest(eventBody("email.failed", "re_message_own")));
    expect(state.deliveries[0]!.status).toBe("provider_failed");
    await POST(signedRequest(eventBody("email.suppressed", "re_message_own")));
    expect(state.deliveries[0]!.status).toBe("provider_failed");
    // A bounce on the same message still outranks both.
    await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(state.deliveries[0]!.status).toBe("bounced");
    expect(state.suppressions).toHaveLength(1);
  });

  it("handles a failed event that arrives out of order after delayed", async () => {
    await POST(signedRequest(eventBody("email.failed", "re_message_own")));
    await POST(signedRequest(eventBody("email.delivery_delayed", "re_message_own")));
    expect(state.deliveries[0]!.status).toBe("provider_failed");
  });

  it("asks for a redelivery (503) while a send is still waiting for its message id, then applies it", async () => {
    state.deliveries = [sentDelivery({ id: "delivery-inflight", status: "sending", providerMessageId: null, claimedAt: new Date() })];
    const early = await POST(signedRequest(eventBody("email.delivered", "re_message_early")));
    expect(early.status).toBe(503);
    expect(loggedText()).toContain("awaiting_send_record");
    expect(loggedText()).not.toContain("re_message_early");
    expect(state.deliveries[0]).toMatchObject({ status: "sending", providerMessageId: null });
    expect(state.audits).toEqual([]);
    // The dispatcher writes the id back; the provider redelivers the same event.
    Object.assign(state.deliveries[0]!, { status: "sent", providerMessageId: "re_message_early", claimedAt: null });
    const retry = await POST(signedRequest(eventBody("email.delivered", "re_message_early")));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, handled: true, result: "applied" });
    expect(state.deliveries[0]!.status).toBe("delivered");
  });

  it("stops asking for redelivery once the claim is older than its lease", async () => {
    state.deliveries = [sentDelivery({ status: "sending", providerMessageId: null, claimedAt: new Date(Date.now() - 11 * 60_000) })];
    const response = await POST(signedRequest(eventBody("email.delivered", "re_message_unrelated")));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, handled: true, result: "unknown_delivery" });
  });

  it("still rejects a bad signature with 401 while a send is in flight", async () => {
    state.deliveries = [sentDelivery({ status: "sending", providerMessageId: null, claimedAt: new Date() })];
    const response = await POST(signedRequest(eventBody("email.delivered", "re_message_early"), { secretKey: Buffer.alloc(24, 9) }));
    expect(response.status).toBe(401);
    expect(state.getDb).not.toHaveBeenCalled();
  });

  it("acknowledges event types it does not handle without touching the database", async () => {
    const response = await POST(signedRequest(eventBody("email.opened", "re_message_own")));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, handled: false });
    expect(state.getDb).not.toHaveBeenCalled();
  });

  it("answers 500 and alerts without event details when processing fails, so the provider retries", async () => {
    state.failNextTransaction = true;
    const response = await POST(signedRequest(eventBody("email.bounced", "re_message_own", { bounce: { type: "Permanent" } })));
    expect(response.status).toBe(500);
    expect(state.capture).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ source: "resend_webhook", status: "bounced" }), expect.anything());
    expect(JSON.stringify(state.capture.mock.calls)).not.toContain(RECIPIENT);
    expect(state.deliveries[0]!.status).toBe("sent");
  });
});
