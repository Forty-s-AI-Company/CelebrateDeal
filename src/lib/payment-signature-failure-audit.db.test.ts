import { createCipheriv, createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A19-05 against PostgreSQL: forged callbacks through the real payment route
// and the real PayUni signature check. Only the request-scope hooks (headers,
// immediate e-mail) are synthetic, and so is all data.
const runtime = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => runtime.headers }));
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: vi.fn(),
}));

import { POST as paymentWebhookRoute } from "@/app/api/webhooks/payments/route";
import { getDb } from "@/lib/db";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import {
  recordPaymentSignatureFailure,
  resetPaymentSignatureFailureAuditForTests,
  SIGNATURE_FAILURE_AUDIT_LIMITS,
} from "@/lib/payment-signature-failure-audit";

const hashKey = "12345678901234567890123456789012";
const hashIv = "1234567890123456";
const ACTION = "payment_webhook_signature_failed";
const SUMMARY = "payment_webhook_signature_failures_suppressed";
const SETUP_ACTION = "payment_method_setup_signature_failed";
const SETUP_SUMMARY = "payment_method_setup_signature_failures_suppressed";
const FORGED_TEXT = "forged-private-buyer@example.test";
const db = getDb();
const vendorIds: string[] = [];

async function clearRows() {
  await db.auditLog.deleteMany({ where: { action: { in: [ACTION, SUMMARY, SETUP_ACTION, SETUP_SUMMARY] } } });
}

beforeEach(async () => {
  // Frozen, so a run cannot cross into the next fixed window. It stays the real
  // time because the database client stamps `createdAt` with its own clock.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
  vi.stubEnv("PAYMENT_PROVIDER", "payuni");
  vi.stubEnv("PAYUNI_SANDBOX_HASH_KEY", hashKey);
  vi.stubEnv("PAYUNI_SANDBOX_HASH_IV", hashIv);
  vi.stubEnv("PAYUNI_SANDBOX_MERCHANT_ID", "TESTMER");
  vi.stubEnv("PAYUNI_ENV", "sandbox");
  vi.stubEnv("CSRF_SECRET", "signature-failure-audit-test-secret-longer-than-32-bytes");
  resetPaymentSignatureFailureAuditForTests();
  await clearRows();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await clearRows();
  await db.webhookEvent.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

function callback(body: string, ip: string, source = "notify") {
  const headers = new Headers({ "x-real-ip": ip, "user-agent": FORGED_TEXT, "content-type": "application/x-www-form-urlencoded" });
  runtime.headers = headers;
  return new Request(`https://app.example.test/api/webhooks/payments?provider=payuni&source=${source}`, { method: "POST", headers, body });
}

function forged(ip: string, source?: string) {
  return paymentWebhookRoute(callback(`MerID=TESTMER&Version=2.0&Status=SUCCESS&EncryptInfo=${encodeURIComponent(FORGED_TEXT)}&HashInfo=00`, ip, source));
}

function signedFailure(orderNumber: string) {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(hashKey), Buffer.from(hashIv), { authTagLength: 16 });
  const fields = new URLSearchParams({ MerID: "TESTMER", Status: "UPP02005", Message: "UPP02005", MerTradeNo: orderNumber, TradeAmt: "1990" });
  const encrypted = Buffer.concat([cipher.update(fields.toString(), "utf8"), cipher.final()]).toString("base64");
  const encryptInfo = Buffer.from(`${encrypted}:::${cipher.getAuthTag().toString("base64")}`).toString("hex");
  return new URLSearchParams({
    MerID: "TESTMER", Version: "2.0", Status: "UPP02005", EncryptInfo: encryptInfo,
    HashInfo: createHash("sha256").update(`${hashKey}${encryptInfo}${hashIv}`).digest("hex").toUpperCase(),
  }).toString();
}

async function pendingCheckout(label: string) {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: label, slug: `signature-${id}`, email: `${id}@example.test` } });
  vendorIds.push(vendor.id);
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: label, slug: `signature-product-${id}`, priceCents: 199_000, inventory: 1 },
  });
  const orderNumber = `CD-SIG-${id.replaceAll("-", "").slice(0, 12)}`;
  const transaction = await createReservedPaymentTransaction({
    vendorId: vendor.id,
    productId: product.id,
    transactionData: {
      vendorId: vendor.id, purpose: "buyer_order", providerName: "payuni", orderNumber, paymentMode: "platform",
      grossAmountCents: 199_000, netAmountCents: 199_000, currency: "TWD", status: "pending", metadata: { productId: product.id },
    },
  });
  return { vendor, product, orderNumber, transactionId: transaction.id };
}

const windowStart = () => new Date(Math.floor(Date.now() / SIGNATURE_FAILURE_AUDIT_LIMITS.windowMs) * SIGNATURE_FAILURE_AUDIT_LIMITS.windowMs);
const details = () => db.auditLog.findMany({ where: { action: ACTION }, orderBy: { createdAt: "asc" } });
const summaries = () => db.auditLog.findMany({ where: { action: SUMMARY }, orderBy: { targetId: "asc" } });

describe("forged payment callbacks (A19-05)", () => {
  it("keeps a few rows and one summary per step for one noisy source, always answering 401", async () => {
    for (let index = 0; index < SIGNATURE_FAILURE_AUDIT_LIMITS.detailsPerIp + 12; index += 1) {
      const response = await forged("203.0.113.7");
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: "Invalid signature" });
    }

    const rows = await details();
    expect(rows).toHaveLength(SIGNATURE_FAILURE_AUDIT_LIMITS.detailsPerIp);
    expect(rows[0]).toMatchObject({
      vendorId: null, actorLabel: "webhook:payuni", targetType: "WebhookEvent", ipAddress: "203.0.113.7", userAgent: null,
      before: { providerId: "payuni", bodyBytes: expect.any(Number) },
    });
    const summary = await summaries();
    expect(summary.map((row) => (row.after as { suppressedAtLeast: number }).suppressedAtLeast)).toEqual([1, 10]);
    expect(summary[0]).toMatchObject({
      vendorId: null, ipAddress: null, userAgent: null,
      after: { providerId: "payuni", windowStart: windowStart().toISOString(), windowMinutes: 10 },
    });
    // Neither the body nor the sender's free-text header is stored anywhere.
    expect(JSON.stringify([...rows, ...summary])).not.toContain(FORGED_TEXT);
  });

  it("bounds a flood from many addresses, and the payer's return page is unchanged", async () => {
    const statuses = new Set<number>();
    for (let index = 0; index < 60; index += 1) statuses.add((await forged(`198.51.100.${index}`)).status);
    expect([...statuses]).toEqual([401]);
    expect(await details()).toHaveLength(SIGNATURE_FAILURE_AUDIT_LIMITS.details);
    expect(await summaries()).toHaveLength(2);

    const payerReturn = await forged("198.51.100.200", "return");
    expect(payerReturn.status).toBe(303);
    expect(payerReturn.headers.get("location")).toBe("https://app.example.test/checkout/result?payment=unverified");
  });

  it("does not let one noisy source hide a second one", async () => {
    for (let index = 0; index < 30; index += 1) await forged("203.0.113.7");
    await forged("192.0.2.10");
    expect((await details()).filter((row) => row.ipAddress === "192.0.2.10")).toHaveLength(1);
  });

  it("shares the stored limit between instances, and starts again in the next window", async () => {
    for (let index = 0; index < 60; index += 1) await forged(`198.51.100.${index}`);
    // A second instance starts with empty memory and sees the stored rows.
    resetPaymentSignatureFailureAuditForTests();
    for (let index = 0; index < 60; index += 1) await forged(`198.51.100.${index}`);
    expect(await details()).toHaveLength(SIGNATURE_FAILURE_AUDIT_LIMITS.details);
    expect(await summaries()).toHaveLength(2);

    vi.setSystemTime(new Date(windowStart().getTime() + SIGNATURE_FAILURE_AUDIT_LIMITS.windowMs));
    await forged("198.51.100.1");
    expect(await details()).toHaveLength(SIGNATURE_FAILURE_AUDIT_LIMITS.details + 1);
  });

  it("stops asking the database once an instance used its attempts", async () => {
    for (let index = 0; index < 60; index += 1) await forged(`198.51.100.${index}`);
    const reads = [vi.spyOn(db.auditLog, "findMany"), vi.spyOn(db.auditLog, "findFirst"), vi.spyOn(db.auditLog, "create")];
    // Suppressed failures 41 to 90: no new step, so no query at all.
    for (let index = 0; index < 50; index += 1) await forged(`198.51.100.${index}`);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("processes verified callbacks of two vendors during a flood", async () => {
    const first = await pendingCheckout("租戶甲");
    const second = await pendingCheckout("租戶乙");
    for (let index = 0; index < 60; index += 1) await forged(`198.51.100.${index}`);

    // Same address as a source that is already over its limit.
    expect((await paymentWebhookRoute(callback(signedFailure(first.orderNumber), "198.51.100.1"))).status).toBe(200);
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: first.transactionId } })).status).toBe("failed");
    expect((await db.product.findUniqueOrThrow({ where: { id: first.product.id } })).inventory).toBe(1);
    // Only the first vendor's payment moved.
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: second.transactionId } })).status).toBe("pending");
    expect((await db.product.findUniqueOrThrow({ where: { id: second.product.id } })).inventory).toBe(0);

    expect((await paymentWebhookRoute(callback(signedFailure(second.orderNumber), "198.51.100.1"))).status).toBe(200);
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: second.transactionId } })).status).toBe("failed");
  });

  it("answers 401 when the audit table cannot be read or written, and verified callbacks never need it", async () => {
    const paid = await pendingCheckout("租戶丙");
    const down = new Error("audit storage down");
    vi.spyOn(db.auditLog, "findMany").mockRejectedValue(down);
    vi.spyOn(db.auditLog, "findFirst").mockRejectedValue(down);
    const create = vi.spyOn(db.auditLog, "create").mockRejectedValue(down);
    for (let index = 0; index < 60; index += 1) expect((await forged(`198.51.100.${index}`)).status).toBe(401);
    // The instance gate still bounds the attempts: 20 details and steps 1, 10.
    expect(create).toHaveBeenCalledTimes(SIGNATURE_FAILURE_AUDIT_LIMITS.details + 2);

    expect((await paymentWebhookRoute(callback(signedFailure(paid.orderNumber), "198.51.100.1"))).status).toBe(200);
  });

  it("counts the card-setup callback and other providers apart from payment callbacks", async () => {
    for (let index = 0; index < 60; index += 1) await forged(`198.51.100.${index}`);
    await recordPaymentSignatureFailure(callback("x", "198.51.100.1"), {
      action: SETUP_ACTION, actorLabel: "payment-method-webhook:payuni", providerId: "payuni", bodyBytes: 1,
    });
    expect(await db.auditLog.count({ where: { action: SETUP_ACTION } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: SETUP_SUMMARY } })).toBe(0);
  });
});
