import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  writeAuditLog: vi.fn(),
  auditSnapshot: vi.fn(),
  buildPaymentWebhookDiagnostics: vi.fn(),
  processPaymentWebhook: vi.fn(),
  demoVerifySignature: vi.fn(),
  demoNormalizePayload: vi.fn(),
  payUniVerifySignature: vi.fn(),
  payUniNormalizePayload: vi.fn(),
  webhookEventFindUnique: vi.fn(),
  webhookEventCreate: vi.fn(),
  webhookEventUpdateMany: vi.fn(),
  paymentTransactionFindFirst: vi.fn(),
  paymentTransactionFindMany: vi.fn(),
  recordManualReconciliation: vi.fn(),
  captureOperationalError: vi.fn(),
  recordSignatureFailure: vi.fn(),
  auditLogFindFirst: vi.fn(),
}));
// The bounded audit of forged callbacks has its own tests, with this route:
// src/lib/payment-signature-failure-audit.db.test.ts.
vi.mock("@/lib/payment-signature-failure-audit", () => ({ recordPaymentSignatureFailure: mocks.recordSignatureFailure }));
vi.mock("@/lib/payment-webhook-manual-reconciliation", () => ({
  recordPaymentWebhookManualReconciliation: mocks.recordManualReconciliation,
}));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: mocks.auditSnapshot,
  writeAuditLog: mocks.writeAuditLog,
}));
vi.mock("@/lib/payment-webhook-diagnostics", () => ({
  buildPaymentWebhookDiagnostics: mocks.buildPaymentWebhookDiagnostics,
}));
vi.mock("@/lib/payment-webhooks", () => ({
  processPaymentWebhook: mocks.processPaymentWebhook,
}));
vi.mock("@/lib/payment-providers/demo", () => ({
  demoPaymentProvider: {
    id: "demo",
    verifySignature: mocks.demoVerifySignature,
    normalizePayload: mocks.demoNormalizePayload,
  },
}));
vi.mock("@/lib/payment-providers/payuni", () => ({
  payUniPaymentProvider: {
    id: "payuni",
    verifySignature: mocks.payUniVerifySignature,
    normalizePayload: mocks.payUniNormalizePayload,
  },
}));
vi.mock("@/lib/payment-providers/ecpay-like", () => ({
  ecpayLikePaymentProvider: { id: "ecpay-like" },
}));

import { HEAD, POST } from "@/app/api/webhooks/payments/route";
import { PaymentWebhookNotActionableError, PaymentWebhookUnreadableCollectionError } from "@/lib/payment-providers/types";
import { MAX_JSON_BODY_BYTES } from "@/lib/api-security";

function webhookRequest(providerQuery = "", headers?: HeadersInit, body = JSON.stringify({ eventId: "event-test" })) {
  return new Request(`https://app.example.test/api/webhooks/payments${providerQuery}`, {
    method: "POST",
    headers,
    body,
  });
}

function observePreview() {
  vi.stubEnv("VERCEL_ENV", "preview");
  return vi.spyOn(console, "info").mockImplementation(() => undefined);
}

function observedRecord(consoleInfo: ReturnType<typeof vi.spyOn>) {
  const first = consoleInfo.mock.calls[0]?.[0];
  expect(typeof first).toBe("string");
  return JSON.parse(first as string) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.webhookEventUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  mocks.paymentTransactionFindFirst.mockReset().mockResolvedValue(null);
  mocks.paymentTransactionFindMany.mockReset().mockResolvedValue([]);
  mocks.auditLogFindFirst.mockReset().mockResolvedValue(null);
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NODE_ENV", "test");
  mocks.getDb.mockReturnValue({
    webhookEvent: {
      findUnique: mocks.webhookEventFindUnique,
      create: mocks.webhookEventCreate,
      updateMany: mocks.webhookEventUpdateMany,
    },
    paymentTransaction: { findFirst: mocks.paymentTransactionFindFirst, findMany: mocks.paymentTransactionFindMany },
    auditLog: { findFirst: mocks.auditLogFindFirst },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("payment webhook provider selection", () => {
  const planTransaction = {
    id: "transaction-plan", vendorId: "vendor-plan", providerName: "payuni", orderNumber: "CD-PLAN", paymentMode: "platform", status: "paid",
    metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "subscription-plan", billingPlanId: "plan-starter" },
  };
  const processedPlanEvent = {
    id: "event-plan", provider: "payuni", vendorId: "vendor-plan", status: "processed", retryCount: 0,
    payload: { normalized: { provider: "payuni", orderNumber: "CD-PLAN" } },
  };

  function verifiedPlanCallback() {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({
      payload: { provider: "payuni", eventId: "provider-plan", eventType: "paid", orderNumber: "CD-PLAN" }, rawPayload: {},
    });
  }

  it("returns a reconciled platform plan payment to authenticated billing without a success query or identifiers", async () => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValue(null);
    mocks.webhookEventCreate.mockResolvedValue({ ...processedPlanEvent, vendorId: null, status: "received" });
    mocks.processPaymentWebhook.mockResolvedValue({ vendor: { id: "vendor-plan" }, transaction: planTransaction });
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.processPaymentWebhook).toHaveBeenCalledOnce();
    expect(mocks.paymentTransactionFindFirst).not.toHaveBeenCalled();
    const visible = `${response.headers.get("location")} ${await response.text()}`;
    for (const value of ["vendor-plan", "transaction-plan", "subscription-plan", "CD-PLAN", "paid", "updated"]) expect(visible).not.toContain(value);
  });

  it("routes a processed duplicate using the stored event tenant, provider and order", async () => {
    verifiedPlanCallback();
    // The already-processed identity controls the lookup, even when the signed
    // duplicate contains unrelated presentation metadata or another order.
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: { provider: "payuni", eventId: "provider-plan", eventType: "paid", orderNumber: "CD-INCOMING", metadata: { billingPurpose: "product_checkout" } }, rawPayload: {} });
    mocks.webhookEventFindUnique.mockResolvedValue(processedPlanEvent);
    mocks.paymentTransactionFindFirst.mockResolvedValue(planTransaction);
    const response = await POST(webhookRequest("?provider=payuni&source=return&vendorId=vendor-other"));
    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
    expect(mocks.paymentTransactionFindFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-plan", providerName: "payuni", orderNumber: "CD-PLAN" },
      select: { vendorId: true, providerName: true, orderNumber: true, paymentMode: true, metadata: true },
    });
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    expect(mocks.webhookEventUpdateMany).not.toHaveBeenCalled();
  });

  it("uses the latest processed event after losing the claim race", async () => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValueOnce({ ...processedPlanEvent, vendorId: null, status: "received" }).mockResolvedValueOnce(processedPlanEvent);
    mocks.webhookEventUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.paymentTransactionFindFirst.mockResolvedValue(planTransaction);
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
    expect(mocks.paymentTransactionFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-plan", providerName: "payuni", orderNumber: "CD-PLAN" } }));
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it("preserves processed-event convergence when the payment reconciler loses a race", async () => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValueOnce({ ...processedPlanEvent, vendorId: null, status: "received" }).mockResolvedValueOnce(processedPlanEvent);
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("付款 webhook 事件處理權已變更。"));
    mocks.paymentTransactionFindFirst.mockResolvedValue(planTransaction);
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledOnce();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    { vendorId: "other-vendor" }, { providerName: "demo" }, { orderNumber: "OTHER-ORDER" }, { paymentMode: "merchant" },
    { metadata: { billingPurpose: "invoice_payment" } }, { metadata: { billingPurpose: "platform_subscription_checkout", billingPlanId: "plan-starter" } },
  ])("keeps a duplicate with mismatched server identity or purpose on the buyer result: %j", async (change) => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValue(processedPlanEvent);
    mocks.paymentTransactionFindFirst.mockResolvedValue({ ...planTransaction, ...change });
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it.each([
    { vendorId: null }, { provider: "demo" }, { payload: { normalized: { provider: "payuni" } } },
    { payload: { normalized: { provider: "demo", orderNumber: "CD-PLAN" } } },
  ])("does not infer plan purpose from an incomplete processed event: %j", async (change) => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValue({ ...processedPlanEvent, ...change });
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(mocks.paymentTransactionFindFirst).not.toHaveBeenCalled();
  });

  it("keeps a presentation lookup failure from reprocessing or failing a processed payment", async () => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValue(processedPlanEvent);
    mocks.paymentTransactionFindFirst.mockRejectedValueOnce(new Error("presentation lookup unavailable"));
    const response = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    expect(mocks.webhookEventUpdateMany).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("ignores forged plan query and provider metadata when the server transaction is a product payment", async () => {
    verifiedPlanCallback();
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: { provider: "payuni", eventId: "provider-plan", eventType: "paid", orderNumber: "CD-PLAN", metadata: planTransaction.metadata }, rawPayload: {} });
    mocks.webhookEventFindUnique.mockResolvedValue(null);
    mocks.webhookEventCreate.mockResolvedValue({ ...processedPlanEvent, vendorId: null, status: "received" });
    mocks.processPaymentWebhook.mockResolvedValue({ vendor: { id: "vendor-plan" }, transaction: { ...planTransaction, metadata: { billingPurpose: "product_checkout" } } });
    const response = await POST(webhookRequest("?provider=payuni&source=return&billingPurpose=platform_subscription_checkout&returnUrl=/billing/plans&payment=paid"));
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
  });

  it("rejects a forged signature before any plan-purpose lookup", async () => {
    verifiedPlanCallback();
    mocks.payUniVerifySignature.mockResolvedValueOnce(false);
    const response = await POST(webhookRequest("?provider=payuni&source=return&billingPurpose=platform_subscription_checkout"));
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=unverified");
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionFindFirst).not.toHaveBeenCalled();
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it("keeps processed platform plan notifications as JSON without presentation lookups", async () => {
    verifiedPlanCallback();
    mocks.webhookEventFindUnique.mockResolvedValue(processedPlanEvent);
    mocks.paymentTransactionFindFirst.mockResolvedValue(planTransaction);
    const response = await POST(webhookRequest("?provider=payuni&source=notify"));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: true, eventId: "event-plan" });
    expect(mocks.paymentTransactionFindFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["return", "return"],
    ["notify", "notify"],
    ["missing", "unknown"],
    ["case variant", "unknown"],
    ["duplicate", "unknown"],
  ])("HEAD classifies %s source with a fixed 405 receipt", async (sourceCase, expectedSource) => {
    const consoleInfo = observePreview();
    const query = sourceCase === "return"
      ? "?provider=payuni&source=return"
      : sourceCase === "notify"
        ? "?provider=payuni&source=notify"
        : sourceCase === "case variant"
          ? "?provider=payuni&source=RETURN"
          : sourceCase === "duplicate"
            ? "?provider=payuni&source=return&source=notify"
            : "?provider=payuni";
    const request = new Request(`https://app.example.test/api/webhooks/payments${query}`, { method: "HEAD" });
    const readBody = vi.spyOn(request, "text");

    const response = await HEAD(request);

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(readBody).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.demoVerifySignature).not.toHaveBeenCalled();
    expect(mocks.payUniVerifySignature).not.toHaveBeenCalled();
    expect(consoleInfo).toHaveBeenCalledTimes(1);
    const record = observedRecord(consoleInfo);
    expect(record).toEqual({
      event: "payment_webhook_request_v1",
      method: "HEAD",
      path: "/api/webhooks/payments",
      source: expectedSource,
      status: 405,
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it("emits one safe POST receipt for explicit success and failure statuses", async () => {
    const consoleInfo = observePreview();

    const unsupported = await POST(webhookRequest("?provider=unknown&source=return"));
    expect(unsupported.status).toBe(400);

    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(false);
    const signatureFailure = await POST(webhookRequest("?provider=payuni&source=notify"));
    expect(signatureFailure.status).toBe(401);

    const oversized = await POST(webhookRequest("?provider=payuni&source=return", {
      "content-length": String(MAX_JSON_BODY_BYTES + 1),
    }));
    expect(oversized.status).toBe(303);
    expect(oversized.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=unverified");

    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({
      payload: { provider: "payuni", eventId: "event-safe", eventType: "paid", orderNumber: "CD-SAFE" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique.mockResolvedValue({ id: "event-safe", status: "processed" });
    const duplicate = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(duplicate.status).toBe(303);
    expect(duplicate.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");

    expect(consoleInfo).toHaveBeenCalledTimes(4);
    const records = consoleInfo.mock.calls.map(([value]) => JSON.parse(value as string));
    expect(records.map((record) => [record.method, record.source, record.status])).toEqual([
      ["POST", "return", 400],
      ["POST", "notify", 401],
      ["POST", "return", 303],
      ["POST", "return", 303],
    ]);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(["event", "method", "path", "source", "status", "timestamp"]);
      expect(JSON.stringify(record)).not.toContain("event-safe");
      expect(JSON.stringify(record)).not.toContain("CD-SAFE");
    }
  });

  it("redirects an exact PayUni payer return to a bounded same-origin result without identifiers", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({
      payload: { provider: "payuni", eventId: "provider-event-private", eventType: "paid", orderNumber: "CD-PRIVATE" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique.mockResolvedValue(null);
    mocks.webhookEventCreate.mockResolvedValue({ id: "webhook-event-private", status: "received" });
    mocks.processPaymentWebhook.mockResolvedValue({ vendor: { id: "vendor-private" }, transaction: { id: "transaction-private" } });

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const serialized = JSON.stringify({ location: response.headers.get("location"), body: await response.text() });
    for (const marker of ["provider-event-private", "CD-PRIVATE", "webhook-event-private", "vendor-private", "transaction-private"]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it("keeps PayUni NotifyURL as a provider JSON acknowledgement", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({
      payload: { provider: "payuni", eventId: "provider-event-notify", eventType: "paid", orderNumber: "CD-NOTIFY" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique.mockResolvedValue({ id: "webhook-event-notify", status: "processed" });

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: true, eventId: "webhook-event-notify" });
  });

  it("sends an unresolved PayUni payer return to a neutral pending result", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({
      payload: { provider: "payuni", eventId: "provider-event-pending", eventType: "paid", orderNumber: "CD-PENDING" },
      rawPayload: {},
    });
    const event = { id: "webhook-event-pending", status: "received" };
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(event);
    mocks.webhookEventCreate.mockResolvedValue(event);
    mocks.processPaymentWebhook.mockRejectedValue(new Error("temporary processing failure"));

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=pending");
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it("does not serialize raw query, body, header, identifier, or secret markers", async () => {
    const consoleInfo = observePreview();
    const bodyMarker = "raw-body-canary-value";
    const headerMarker = "raw-header-canary-value";
    const sourceMarker = "source-canary-value";

    const response = await POST(webhookRequest(`?provider=unknown&source=${sourceMarker}`, {
      "x-webhook-provider": "unknown",
      "x-test-marker": headerMarker,
    }, bodyMarker));

    expect(response.status).toBe(400);
    const serialized = JSON.stringify(observedRecord(consoleInfo));
    expect(serialized).not.toContain("app.example.test");
    expect(serialized).not.toContain("provider=unknown");
    expect(serialized).not.toContain(bodyMarker);
    expect(serialized).not.toContain(headerMarker);
    expect(serialized).not.toContain(sourceMarker);
    expect(serialized).not.toContain("event-test");
  });

  it("does not emit request receipts outside Preview", async () => {
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("VERCEL_ENV", "production");

    const response = await HEAD(new Request("https://app.example.test/api/webhooks/payments?provider=payuni&source=return", { method: "HEAD" }));

    expect(response.status).toBe(405);
    expect(consoleInfo).not.toHaveBeenCalled();
  });

  it("rejects oversized payloads before diagnostics, signature verification, audit, or database work", async () => {
    const response = await POST(webhookRequest("?provider=demo", {
      "content-length": String(MAX_JSON_BODY_BYTES + 1),
    }));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "Webhook payload too large" });
    expect(mocks.buildPaymentWebhookDiagnostics).not.toHaveBeenCalled();
    expect(mocks.demoVerifySignature).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", "?provider=unknown-provider"],
    ["blank", "?provider="],
    ["missing", ""],
  ])("rejects a %s provider before adapter or database work", async (_description, providerQuery) => {
    const response = await POST(webhookRequest(providerQuery));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unsupported payment provider" });
    expect(mocks.demoVerifySignature).not.toHaveBeenCalled();
    expect(mocks.demoNormalizePayload).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ["demo query provider", "?provider=demo", undefined],
    ["ecpay-like query provider", "?provider=ecpay-like", undefined],
    ["ecpay-like header provider", "", { "x-payment-provider": "ecpay-like" }],
  ])("rejects a %s when production is configured for payuni", async (_description, providerQuery, headers) => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    vi.stubEnv("NODE_ENV", "production");
    const request = webhookRequest(providerQuery, headers);
    const readBody = vi.spyOn(request, "text");

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unsupported payment provider" });
    expect(readBody).not.toHaveBeenCalled();
    expect(mocks.payUniVerifySignature).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects demo webhooks in production before reading the body", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const request = webhookRequest("?provider=demo");
    const readBody = vi.spyOn(request, "text");

    const response = await POST(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Demo payment webhooks are not allowed in production" });
    expect(readBody).not.toHaveBeenCalled();
    expect(mocks.demoVerifySignature).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects conflicting provider query and header values", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");

    const response = await POST(webhookRequest("?provider=payuni", { "x-webhook-provider": "demo" }));

    expect(response.status).toBe(400);
    expect(mocks.payUniVerifySignature).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("continues to verify signatures for the configured provider", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(false);

    const response = await POST(webhookRequest("?provider=payuni"));

    expect(response.status).toBe(401);
    expect(mocks.payUniVerifySignature).toHaveBeenCalledTimes(1);
    expect(mocks.recordSignatureFailure).toHaveBeenCalledExactlyOnceWith(expect.any(Request), {
      actorLabel: "webhook:payuni", action: "payment_webhook_signature_failed", providerId: "payuni", bodyBytes: expect.any(Number),
    });
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("allows demo webhooks outside production", async () => {
    mocks.demoVerifySignature.mockResolvedValue(false);

    const response = await POST(webhookRequest("?provider=demo"));

    expect(response.status).toBe(401);
    expect(mocks.demoVerifySignature).toHaveBeenCalledTimes(1);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("records a signed PayUni rejection as a failed WebhookEvent with its bounded provider codes (F-047)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    const failedPayload = {
      provider: "payuni", eventId: "CD-REJECTED:result:UPP02005", eventType: "failed", orderNumber: "CD-REJECTED",
      metadata: { providerResult: { status: "UPP02005", messageCode: "UPP02005" } },
    };
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: failedPayload, rawPayload: { Status: "UPP02005" } });
    mocks.webhookEventFindUnique.mockResolvedValue(null);
    mocks.webhookEventCreate.mockResolvedValue({ id: "webhook-event-rejected", status: "received", retryCount: 0, maxRetries: 5 });
    mocks.processPaymentWebhook.mockResolvedValue({ transaction: { id: "transaction-rejected", vendorId: "vendor-1", status: "failed" } });

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).not.toBe(400);
    expect(mocks.webhookEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: "payuni",
        eventId: "CD-REJECTED:result:UPP02005",
        eventType: "failed",
        payload: expect.objectContaining({
          normalized: expect.objectContaining({ metadata: { providerResult: { status: "UPP02005", messageCode: "UPP02005" } } }),
        }),
      }),
    });
    expect(mocks.processPaymentWebhook).toHaveBeenCalledWith(expect.objectContaining({ eventType: "failed", orderNumber: "CD-REJECTED" }), expect.anything());
  });

  it("does not expose provider parser details when a signed payload is invalid", async () => {
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockRejectedValue(new Error("secret=provider-private-value"));

    const response = await POST(webhookRequest("?provider=demo"));
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload).toEqual({ error: "Invalid payment webhook payload", code: "invalid_payload" });
    expect(JSON.stringify(payload)).not.toContain("provider-private-value");
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls)).not.toContain("provider-private-value");
  });

  it("alerts once a day for one signed collection it cannot read, and still asks PayUni to redeliver (A21-14)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    const send = async (tradeNo: string, source = "notify") => {
      mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookUnreadableCollectionError("order_number_missing", { providerTradeNo: tradeNo }, "Missing PayUni order number."));
      return POST(webhookRequest(`?provider=payuni&source=${source}`));
    };
    const [first, second] = ["10000000000000000001", "10000000000000000002"];

    const response = await send(first);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid payment webhook payload", code: "invalid_payload" });
    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      source: "payment_webhook", operation: "unreadable_collection", provider: "payuni", status: "order_number_missing", callbackSource: "notify",
    }, { level: "error", fingerprint: ["payment-webhook-unreadable-collection", "payuni", "order_number_missing"] });
    expect(mocks.auditSnapshot).toHaveBeenCalledWith({ errorCode: "invalid_payload", reason: "order_number_missing", providerTradeNo: first });
    const lookup = () => (mocks.auditLogFindFirst.mock.lastCall![0] as { where: { targetId: string; action: string } }).where;
    const { targetId } = lookup();
    expect(lookup()).toMatchObject({ action: "payment_webhook_invalid", targetType: "PaymentWebhookResult", createdAt: { gte: expect.any(Date) } });
    expect(mocks.writeAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "payment_webhook_invalid", targetId }));

    mocks.auditLogFindFirst.mockResolvedValue({ id: "audit-1" });
    expect((await send(first)).status).toBe(400);
    expect((await send(first, "return")).status).toBe(303);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);

    mocks.auditLogFindFirst.mockResolvedValue(null);
    expect((await send(second)).status).toBe(400);
    expect(lookup().targetId).not.toBe(targetId);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(2);
  });

  const identifiers = { orderNumber: "CD-SYNTHETIC-001", providerTradeNo: "PAYUNI-SYNTHETIC-001", tradeStatus: "1", paymentType: "2" };

  it("acknowledges a pending trade state on Notify with an audited closed reason and no event", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("trade_pending", { ...identifiers, tradeStatus: "0" }));

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, actionable: false, code: "not_actionable" });
    expect(mocks.recordManualReconciliation).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    expect(mocks.webhookEventCreate).not.toHaveBeenCalled();
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    expect(mocks.auditSnapshot).toHaveBeenCalledWith({ errorCode: "not_actionable", reason: "trade_pending",
      ...identifiers, tradeStatus: "0", manualReconciliation: false });
  });

  it("audits one result of one trade once, answers every resend the same, and records again when the lookup fails (A19-05 review MINOR-2)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    const pending = { ...identifiers, tradeStatus: "0" };
    const send = async (reason: "trade_pending" | "outer_status_mismatch", ids: typeof identifiers) => {
      mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError(reason, ids));
      const response = await POST(webhookRequest(`?provider=payuni&source=${reason === "trade_pending" ? "notify" : "return"}`));
      return response.status === 200 ? await response.json() : response.headers.get("location");
    };
    const answer = { ok: true, actionable: false, code: "not_actionable" };
    const target = () => (mocks.auditLogFindFirst.mock.lastCall![0] as { where: { targetType: string; targetId: string } }).where;

    expect(await send("trade_pending", pending)).toEqual(answer);
    const first = target();
    expect(first).toMatchObject({ action: "payment_webhook_not_actionable", targetType: "PaymentWebhookResult", createdAt: { gte: expect.any(Date) } });
    expect(mocks.writeAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetType: first.targetType, targetId: first.targetId }));

    mocks.auditLogFindFirst.mockResolvedValue({ id: "audit-1" });
    expect(await send("trade_pending", pending)).toEqual(answer);
    expect(target().targetId).toBe(first.targetId);
    expect(mocks.writeAuditLog).toHaveBeenCalledOnce();

    // Another trade, state or reason is another result.
    const keys = new Set([first.targetId]);
    for (const [reason, ids] of [
      ["trade_pending", { ...pending, orderNumber: "CD-SYNTHETIC-002" }],
      ["trade_pending", { ...pending, tradeStatus: "8" }],
      ["outer_status_mismatch", pending],
    ] as const) {
      await send(reason, ids);
      keys.add(target().targetId);
    }
    expect(keys.size).toBe(4);

    mocks.auditLogFindFirst.mockRejectedValue(new Error("lookup down"));
    expect(await send("trade_pending", pending)).toEqual(answer);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(2);
  });

  it("always audits a refused callback that names no trade, because two of them cannot be told apart", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.auditLogFindFirst.mockResolvedValue({ id: "audit-1" });
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("trade_pending", {}));
    for (let index = 0; index < 2; index += 1) expect((await POST(webhookRequest("?provider=payuni&source=notify"))).status).toBe(200);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(2);
  });

  it.each(["payment_type_not_allowed", "provider_status_not_success"] as const)(
    "records a reported collection refused as %s for manual reconciliation, alerts and acknowledges Notify",
    async (reason) => {
      vi.stubEnv("PAYMENT_PROVIDER", "payuni");
      mocks.payUniVerifySignature.mockResolvedValue(true);
      const error = new PaymentWebhookNotActionableError(reason, identifiers);
      mocks.payUniNormalizePayload.mockRejectedValue(error);
      mocks.recordManualReconciliation.mockResolvedValue({ event: { id: "webhook-review-1" }, transaction: { id: "payment-1", vendorId: "vendor-1",
        providerName: "payuni", orderNumber: identifiers.orderNumber, paymentMode: "platform", metadata: { billingPurpose: "buyer_order" } } });

      const response = await POST(webhookRequest("?provider=payuni&source=notify"));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, actionable: false, code: "manual_reconciliation" });
      expect(mocks.recordManualReconciliation).toHaveBeenCalledWith(expect.objectContaining({ provider: "payuni", error }));
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        operation: "manual_reconciliation", status: reason, providerTradeStatus: "1", providerPaymentType: "2", webhookEventId: "webhook-review-1",
      }), expect.objectContaining({ level: "error" }));
      expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "payment_webhook_not_actionable",
        vendorId: "vendor-1", targetId: "webhook-review-1" }));
      expect(mocks.auditSnapshot).toHaveBeenCalledWith({ errorCode: "not_actionable", reason, ...identifiers, manualReconciliation: true });
      expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    },
  );

  it("alerts once for one reconciliation event, and again when it comes back after finance closed it (A21-11)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("payment_type_not_allowed", identifiers));
    const recorded = { event: { id: "webhook-review-1" }, transaction: null, alreadyPaid: false, reopened: false };
    mocks.recordManualReconciliation.mockResolvedValue(recorded);
    const send = async (source: "notify" | "return") => (await POST(webhookRequest(`?provider=payuni&source=${source}`))).status;

    expect(await send("notify")).toBe(200);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.auditLogFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ targetId: "webhook-review-1", after: { path: ["reason"], equals: "payment_type_not_allowed" } }) }));

    // PayUni's Return and every resend of the same event: same answer, no other alert or audit row.
    mocks.auditLogFindFirst.mockResolvedValue({ id: "audit-1" });
    expect(await send("return")).toBe(303);
    expect(await send("notify")).toBe(200);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);

    mocks.recordManualReconciliation.mockResolvedValueOnce({ ...recorded, reopened: true });
    expect(await send("notify")).toBe(200);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(2);

    // When it is not known whether it was reported, it is reported.
    mocks.auditLogFindFirst.mockRejectedValue(new Error("lookup down"));
    expect(await send("notify")).toBe(200);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(3);
  });

  it("alerts once for a named trade that could not be recorded (A21-11)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("payment_type_not_allowed", { orderNumber: "CD-SYNTHETIC-009" }));
    mocks.recordManualReconciliation.mockResolvedValue(null);
    expect((await POST(webhookRequest("?provider=payuni&source=notify"))).status).toBe(400);
    mocks.auditLogFindFirst.mockResolvedValue({ id: "audit-1" });
    expect((await POST(webhookRequest("?provider=payuni&source=notify"))).status).toBe(400);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
  });

  it("acknowledges an unpaid TradeStatus 9 as pending on Notify and Return, never failed (payuni-tradestatus-mapping)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    const unpaid = { ...identifiers, tradeStatus: "9", paymentType: "1" };
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("trade_pending", unpaid));

    const notify = await POST(webhookRequest("?provider=payuni&source=notify"));
    const resent = await POST(webhookRequest("?provider=payuni&source=notify"));
    const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));

    for (const response of [notify, resent]) {
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, actionable: false, code: "not_actionable" });
    }
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=pending");
    expect(mocks.recordManualReconciliation).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    expect(mocks.webhookEventCreate).not.toHaveBeenCalled();
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    expect(mocks.auditSnapshot).toHaveBeenCalledWith({ errorCode: "not_actionable", reason: "trade_pending", ...unpaid, manualReconciliation: false });
  });

  it.each([
    ["an expired TradeStatus 4", "trade_expired", "4", "warning"],
    ["an unmapped TradeStatus 5", "trade_status_unknown", "5", "error"],
  ] as const)("records %s for reconciliation on Notify and Return, never failed or paid", async (_label, reason, tradeStatus, level) => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    const unknown = { ...identifiers, tradeStatus, paymentType: "1" };
    const error = new PaymentWebhookNotActionableError(reason, unknown);
    mocks.payUniNormalizePayload.mockRejectedValue(error);
    mocks.recordManualReconciliation.mockResolvedValue({ event: { id: "webhook-review-4" }, transaction: null, alreadyPaid: false });

    const notify = await POST(webhookRequest("?provider=payuni&source=notify"));
    const resent = await POST(webhookRequest("?provider=payuni&source=notify"));
    const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));

    for (const response of [notify, resent]) {
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, actionable: false, code: "manual_reconciliation" });
    }
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=review");
    // Every delivery goes to the same idempotent reconciliation record; none is processed.
    expect(mocks.recordManualReconciliation).toHaveBeenCalledTimes(3);
    for (const [input] of mocks.recordManualReconciliation.mock.calls) {
      expect(input).toMatchObject({ provider: "payuni", error: expect.objectContaining({ reason, identifiers: unknown }) });
    }
    // An expired trade received no money (RR-03): warning, not error.
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      operation: "manual_reconciliation", status: reason, providerTradeStatus: tradeStatus, webhookEventId: "webhook-review-4",
    }), expect.objectContaining({ level }));
    expect(mocks.auditSnapshot).toHaveBeenCalledWith({ errorCode: "not_actionable", reason, ...unknown, manualReconciliation: true });
    expect(mocks.webhookEventCreate).not.toHaveBeenCalled();
    expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
  });

  it.each(["payment_type_not_allowed", "trade_expired", "trade_status_unknown"] as const)(
    "never acknowledges a %s callback that has no identifiers to record; alerts and lets the provider redeliver",
    async (reason) => {
      vi.stubEnv("PAYMENT_PROVIDER", "payuni");
      mocks.payUniVerifySignature.mockResolvedValue(true);
      // No MerTradeNo: recordPaymentWebhookManualReconciliation cannot key a record.
      mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError(reason, { tradeStatus: "4", paymentType: "1" }));
      mocks.recordManualReconciliation.mockResolvedValue(null);

      const notify = await POST(webhookRequest("?provider=payuni&source=notify"));
      const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));

      expect(notify.status).toBe(400);
      await expect(notify.json()).resolves.toEqual({ error: "Payment webhook could not be recorded", code: "reconciliation_unrecorded" });
      expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=unverified");
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        operation: "manual_reconciliation_unrecorded", status: reason,
      }), expect.objectContaining({ level: "error" }));
      expect(mocks.auditSnapshot).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "reconciliation_unrecorded", reason }));
      expect(mocks.processPaymentWebhook).not.toHaveBeenCalled();
    },
  );

  it("sends the payer of a refused reported collection to the under-review result", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("payment_type_not_allowed", identifiers));
    mocks.recordManualReconciliation.mockResolvedValue({ event: { id: "webhook-review-1" }, transaction: null });

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=review");
  });

  it("returns a refused platform plan collection to authenticated billing", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("payment_type_not_allowed", identifiers));
    mocks.recordManualReconciliation.mockResolvedValue({ event: { id: "webhook-review-1" }, transaction: { id: "payment-1", vendorId: "vendor-1",
      providerName: "payuni", orderNumber: identifiers.orderNumber, paymentMode: "platform",
      metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "sub-1", billingPlanId: "plan-1" } } });

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
  });

  it("lets only Notify decide when the unsigned outer Status of a Return disagrees (RR-01)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("outer_status_mismatch", { ...identifiers, paymentType: "1" }));

    const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=pending");
    expect(mocks.recordManualReconciliation).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();

    mocks.recordManualReconciliation.mockResolvedValue({ event: { id: "webhook-review-2" }, transaction: null, alreadyPaid: false });
    const notify = await POST(webhookRequest("?provider=payuni&source=notify"));
    await expect(notify.json()).resolves.toEqual({ ok: true, actionable: false, code: "manual_reconciliation" });
    expect(mocks.recordManualReconciliation).toHaveBeenCalledOnce();
  });

  it("does not alert or show review for a callback whose trade is already paid (RR-02)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("provider_status_not_success", identifiers));
    mocks.recordManualReconciliation.mockResolvedValue({ event: null, alreadyPaid: true, transaction: { id: "payment-1", vendorId: "vendor-1",
      providerName: "payuni", orderNumber: identifiers.orderNumber, paymentMode: "platform", status: "paid", metadata: { billingPurpose: "buyer_order" } } });

    const notify = await POST(webhookRequest("?provider=payuni&source=notify"));
    await expect(notify.json()).resolves.toEqual({ ok: true, actionable: false, code: "already_processed" });
    const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    expect(mocks.auditSnapshot).toHaveBeenCalledWith(expect.objectContaining({ manualReconciliation: false, alreadyPaid: true }));
  });

  it("returns a pending platform plan payer to authenticated billing (R448-11)", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("trade_pending", { ...identifiers, tradeStatus: "0" }));
    mocks.paymentTransactionFindMany.mockResolvedValue([{ vendorId: "vendor-1", providerName: "payuni", orderNumber: identifiers.orderNumber,
      paymentMode: "platform", metadata: { billingPurpose: "platform_subscription_checkout", platformSubscriptionId: "sub-1", billingPlanId: "plan-1" } }]);

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.headers.get("location")).toBe("https://app.example.test/billing/plans");
    expect(mocks.paymentTransactionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { providerName: "payuni", orderNumber: identifiers.orderNumber }, take: 2 }));
  });

  it("sends the payer of a pending trade state to the neutral pending result", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("trade_pending", identifiers));

    const response = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=pending");
  });

  it("never acknowledges a reported collection that could not be recorded", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockRejectedValue(new PaymentWebhookNotActionableError("payment_type_not_allowed", identifiers));
    mocks.recordManualReconciliation.mockRejectedValue(new Error("synthetic database outage"));

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Payment webhook processing failed", code: "processing_failed" });
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ operation: "manual_reconciliation_record" }), expect.objectContaining({ level: "error" }));
  });

  it("stores and returns only a closed failure code when processing throws an unknown exception", async () => {
    const event = { id: "webhook-event-1", status: "received", retryCount: 0 };
    const normalizedPayload = {
      provider: "demo",
      eventId: "provider-event-1",
      eventType: "paid",
    };
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    mocks.webhookEventFindUnique.mockResolvedValue(null);
    mocks.webhookEventCreate.mockResolvedValue(event);
    mocks.processPaymentWebhook.mockRejectedValue(new Error("postgresql://user:password@private-db.example.test/app")); // secret-scan: allow-test-fixture

    const response = await POST(webhookRequest("?provider=demo"));
    const payload = await response.json();

    expect(response.status).toBe(500);
    expect(payload).toEqual({
      error: "Payment webhook processing failed",
      code: "processing_failed",
      eventId: event.id,
    });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: event.id, status: "retrying", retryCount: event.retryCount },
      data: expect.objectContaining({
        errorMessage: "Payment webhook processing failed (processing_failed).",
      }),
    }));
    expect(JSON.stringify([
      payload,
      mocks.webhookEventUpdateMany.mock.calls,
      mocks.writeAuditLog.mock.calls,
    ])).not.toContain("private-db.example.test");
  });

  it("converges a concurrent callback to duplicate success only after the event is processed", async () => {
    const receivedEvent = { id: "webhook-event-race", status: "received", retryCount: 0 };
    const normalizedPayload = {
      provider: "demo",
      eventId: "provider-event-race",
      eventType: "paid",
    };
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(receivedEvent)
      .mockResolvedValueOnce(receivedEvent)
      .mockResolvedValueOnce({ ...receivedEvent, status: "processed" });
    mocks.webhookEventUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    mocks.processPaymentWebhook.mockResolvedValueOnce({ vendor: { id: "vendor-race" }, transaction: { id: "transaction-race" } });

    const first = await POST(webhookRequest("?provider=demo&source=return"));
    const second = await POST(webhookRequest("?provider=demo&source=notify"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      ok: true,
      duplicate: true,
      eventId: receivedEvent.id,
    });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("converges a first-create ReturnURL and NotifyURL unique-key race", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    const event = { id: "webhook-event-first-race", status: "received", retryCount: 0 };
    const normalizedPayload = {
      provider: "payuni",
      eventId: "provider-event-first-race",
      eventType: "paid",
      orderNumber: "CD-FIRST-RACE",
    };
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    // Both callbacks observe no event before either create completes.
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...event, status: "processed" });
    mocks.webhookEventCreate
      .mockResolvedValueOnce(event)
      .mockRejectedValueOnce(Object.assign(new Error("duplicate event"), { code: "P2002" }));
    mocks.processPaymentWebhook.mockResolvedValue({
      vendor: { id: "vendor-first-race" },
      transaction: { id: "transaction-first-race" },
    });

    const [payerReturn, notification] = await Promise.all([
      POST(webhookRequest("?provider=payuni&source=return")),
      POST(webhookRequest("?provider=payuni&source=notify")),
    ]);

    expect(payerReturn.status).toBe(303);
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=updated");
    expect(notification.status).toBe(200);
    await expect(notification.json()).resolves.toMatchObject({
      ok: true,
      duplicate: true,
      eventId: event.id,
    });
    expect(mocks.webhookEventCreate).toHaveBeenCalledTimes(2);
    expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("leaves an in-flight first callback untouched when the losing payer return sees a received event", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    const event = { id: "webhook-event-in-flight", status: "received", retryCount: 0 };
    const normalizedPayload = {
      provider: "payuni",
      eventId: "provider-event-in-flight",
      eventType: "paid",
      orderNumber: "CD-IN-FLIGHT",
    };
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(event)
      .mockResolvedValueOnce({ ...event, status: "retrying" });
    mocks.webhookEventCreate.mockResolvedValueOnce(event);
    mocks.webhookEventUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    let finishProcessing!: (result: { vendor: { id: string }; transaction: { id: string } }) => void;
    mocks.processPaymentWebhook.mockReturnValue(new Promise((resolve) => { finishProcessing = resolve; }));

    const notification = POST(webhookRequest("?provider=payuni&source=notify"));
    await vi.waitFor(() => expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(1));
    const payerReturn = await POST(webhookRequest("?provider=payuni&source=return"));

    expect(payerReturn.status).toBe(303);
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=pending");
    expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(2);

    finishProcessing({ vendor: { id: "vendor-in-flight" }, transaction: { id: "transaction-in-flight" } });
    const notificationResponse = await notification;
    expect(notificationResponse.status).toBe(200);
    await expect(notificationResponse.json()).resolves.toMatchObject({ ok: true, eventId: event.id });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(2);
  });

  it("lets a signed provider redelivery atomically retry a failed event", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    const event = { id: "webhook-event-redelivery", status: "received", retryCount: 0, maxRetries: 5 };
    const normalizedPayload = {
      provider: "payuni",
      eventId: "provider-event-redelivery",
      eventType: "paid",
      orderNumber: "CD-REDELIVERY",
    };
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...event, status: "retrying" })
      .mockResolvedValueOnce({ ...event, status: "failed", retryCount: 1 });
    mocks.webhookEventCreate.mockResolvedValueOnce(event);
    mocks.processPaymentWebhook
      .mockRejectedValueOnce(new Error("temporary database failure"))
      .mockResolvedValueOnce({ vendor: { id: "vendor-redelivery" }, transaction: { id: "transaction-redelivery" } });

    const first = await POST(webhookRequest("?provider=payuni&source=notify"));
    const second = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(2);
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: event.id, status: "failed", retryCount: 1 },
      data: expect.objectContaining({ status: "retrying", retryCount: { increment: 1 } }),
    }));
  });

  it.each([
    ["is still received", () => ({ id: "webhook-event-unprocessed", status: "received", retryCount: 0 })],
    ["cannot be read", () => { throw new Error("database reread unavailable"); }],
  ])("keeps a processing failure fail-closed when convergence %s", async (_description, reread) => {
    const receivedEvent = { id: "webhook-event-unprocessed", status: "received", retryCount: 0 };
    const normalizedPayload = { provider: "demo", eventId: "provider-event-unprocessed", eventType: "paid" };
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: {} });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(receivedEvent)
      .mockImplementationOnce(reread);
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("付款 webhook 事件處理權已變更。"));

    const response = await POST(webhookRequest("?provider=demo&source=notify"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: "Payment webhook processing failed",
      code: "processing_claim_lost",
    });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: receivedEvent.id, status: "retrying", retryCount: receivedEvent.retryCount },
    }));
  });

  it("does not convert an invalid provider configuration into duplicate success", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "not-a-provider");

    const response = await POST(webhookRequest("?provider=demo&source=notify"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Invalid payment provider configuration" });
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("emits one redacted claim-lost failure record only when convergence is unresolved", async () => {
    const consoleInfo = observePreview();
    const receivedEvent = { id: "webhook-event-failure", status: "received", retryCount: 0 };
    const bodyMarker = "body-marker-not-for-log";
    const headerMarker = "header-marker-not-for-log";
    const queryMarker = "query-marker-not-for-log";
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({
      payload: { provider: "demo", eventId: "provider-event-failure", eventType: "paid" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(receivedEvent)
      .mockResolvedValueOnce(receivedEvent);
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("付款 webhook 事件處理權已變更。"));

    const response = await POST(webhookRequest(`?provider=demo&source=notify&marker=${queryMarker}`, {
      "x-test-marker": headerMarker,
    }, bodyMarker));

    expect(response.status).toBe(500);
    const records = consoleInfo.mock.calls.map(([value]) => JSON.parse(value as string));
    expect(records).toEqual([
      expect.objectContaining({ event: "payment_webhook_failure_v1", method: "POST", path: "/api/webhooks/payments", source: "notify", status: 500, code: "processing_claim_lost" }),
      expect.objectContaining({ event: "payment_webhook_request_v1", method: "POST", path: "/api/webhooks/payments", source: "notify", status: 500 }),
    ]);
    const serialized = JSON.stringify(records);
    for (const marker of [bodyMarker, headerMarker, queryMarker, "provider-event-failure", "webhook-event-failure", "app.example.test"]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it("records unknown failures as processing_failed and isolates a Preview log sink failure", async () => {
    const receivedEvent = { id: "webhook-event-unknown", status: "received", retryCount: 0 };
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({
      payload: { provider: "demo", eventId: "provider-event-unknown", eventType: "paid" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(receivedEvent)
      .mockResolvedValueOnce(receivedEvent);
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("unreviewed failure detail"));
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.spyOn(console, "info").mockImplementation(() => { throw new Error("log sink unavailable"); });

    const response = await POST(webhookRequest("?provider=demo&source=return"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ code: "processing_failed" });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
  });

  it("does not emit failure records outside Preview or after processed convergence", async () => {
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const receivedEvent = { id: "webhook-event-processed", status: "received", retryCount: 0 };
    mocks.demoVerifySignature.mockResolvedValue(true);
    mocks.demoNormalizePayload.mockResolvedValue({
      payload: { provider: "demo", eventId: "provider-event-processed", eventType: "paid" },
      rawPayload: {},
    });
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(receivedEvent)
      .mockResolvedValueOnce({ ...receivedEvent, status: "processed" });
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("付款 webhook 事件處理權已變更。"));

    const response = await POST(webhookRequest("?provider=demo&source=return"));

    expect(response.status).toBe(200);
    expect(consoleInfo).not.toHaveBeenCalled();
  });
});

describe("payment webhook processing failure alert (A8-a)", () => {
  const sensitive = {
    email: "buyer-a8@example.test",
    cardLast4: "4242",
    buyerPhone: "0912000000",
    secretMarker: "A8-PAYLOAD-SECRET-MARKER",
  };
  const normalizedPayload = {
    provider: "payuni",
    eventId: "provider-event-a8",
    eventType: "paid",
    orderNumber: "CD-A8-ORDER",
    metadata: sensitive,
  };

  function failingCallback() {
    vi.stubEnv("PAYMENT_PROVIDER", "payuni");
    mocks.payUniVerifySignature.mockResolvedValue(true);
    mocks.payUniNormalizePayload.mockResolvedValue({ payload: normalizedPayload, rawPayload: { ...sensitive } });
  }

  it("raises one error-level alert with bounded identifiers and no payload when processing throws", async () => {
    failingCallback();
    const event = { id: "webhook-event-a8", status: "received", retryCount: 0, maxRetries: 5 };
    mocks.webhookEventFindUnique.mockResolvedValueOnce(event).mockResolvedValueOnce({ ...event, status: "retrying" });
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error(`database failure ${sensitive.email} ${sensitive.secretMarker}`));

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(500);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    const [error, context, options] = mocks.captureOperationalError.mock.calls[0]!;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Payment webhook processing failed");
    expect(context).toEqual({
      source: "payment_webhook",
      operation: "processing_failed",
      provider: "payuni",
      status: "processing_failed",
      callbackSource: "notify",
      webhookEventId: event.id,
    });
    expect(options).toEqual({ level: "error", fingerprint: ["payment-webhook-processing-failed", "payuni", "processing_failed"] });
    const serialized = JSON.stringify(mocks.captureOperationalError.mock.calls.map(([, ctx, opts]) => [ctx, opts]));
    for (const value of [...Object.values(sensitive), "CD-A8-ORDER", "provider-event-a8", "database failure"]) {
      expect(serialized).not.toContain(value);
    }
  });

  it("alerts only once while the provider keeps redelivering the same failing event", async () => {
    failingCallback();
    const received = { id: "webhook-event-a8-repeat", status: "received", retryCount: 0, maxRetries: 5 };
    mocks.webhookEventFindUnique
      // First delivery: first claim, then the failure re-read.
      .mockResolvedValueOnce(received)
      .mockResolvedValueOnce({ ...received, status: "retrying" })
      // Second delivery: the failed event is reclaimed as a retry.
      .mockResolvedValueOnce({ ...received, status: "failed", retryCount: 1 })
      .mockResolvedValueOnce({ ...received, status: "retrying", retryCount: 2 })
      // Third delivery: same again.
      .mockResolvedValueOnce({ ...received, status: "failed", retryCount: 2 })
      .mockResolvedValueOnce({ ...received, status: "retrying", retryCount: 3 });
    mocks.processPaymentWebhook.mockRejectedValue(new Error("Inventory reservation changed concurrently."));

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      statuses.push((await POST(webhookRequest("?provider=payuni&source=notify"))).status);
    }

    expect(statuses).toEqual([500, 500, 500]);
    expect(mocks.processPaymentWebhook).toHaveBeenCalledTimes(3);
    expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      status: "inventory_conflict", webhookEventId: received.id,
    }), expect.objectContaining({ level: "error" }));
  });

  it("does not alert when the failure converges to an already processed event", async () => {
    failingCallback();
    const event = { id: "webhook-event-a8-converged", status: "received", retryCount: 0, maxRetries: 5 };
    mocks.webhookEventFindUnique
      .mockResolvedValueOnce(event)
      .mockResolvedValueOnce({ ...event, status: "processed", vendorId: null, payload: {} });
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("付款 webhook 事件處理權已變更。"));

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(200);
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("keeps the fail-closed 500 response when the alert sink throws", async () => {
    failingCallback();
    const event = { id: "webhook-event-a8-sink", status: "received", retryCount: 0, maxRetries: 5 };
    mocks.webhookEventFindUnique.mockResolvedValueOnce(event).mockResolvedValueOnce({ ...event, status: "retrying" });
    mocks.processPaymentWebhook.mockRejectedValueOnce(new Error("temporary failure"));
    mocks.captureOperationalError.mockImplementationOnce(() => { throw new Error("alert sink unavailable"); });

    const response = await POST(webhookRequest("?provider=payuni&source=notify"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ code: "processing_failed", eventId: event.id });
    expect(mocks.webhookEventUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: event.id, status: "retrying", retryCount: 0 },
      data: expect.objectContaining({ status: "failed" }),
    }));
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "payment_webhook_failed" }));
  });
});
