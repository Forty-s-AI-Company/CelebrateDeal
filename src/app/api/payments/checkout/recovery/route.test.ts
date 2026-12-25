import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const vendorFindFirst = vi.fn();
const credit = vi.hoisted(() => ({ replay: vi.fn() }));
const recovery = vi.hoisted(() => ({ resume: vi.fn() }));
const repay = vi.hoisted(() => ({ decisions: vi.fn(), hold: vi.fn() }));
vi.mock("@/lib/buyer-repay-guard", async (original) => ({
  ...await original<typeof import("@/lib/buyer-repay-guard")>(), loadBuyerRepayDecisions: repay.decisions, loadPendingCheckoutHold: repay.hold,
}));
vi.mock("@/lib/post-purchase-checkout-recovery", () => ({ resumePostPurchaseCheckout: recovery.resume }));
vi.mock("@/lib/post-purchase-credit", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/post-purchase-credit")>();
  return { ...original, assertPostPurchaseCreditReplay: credit.replay };
});
vi.mock("@/lib/db", () => ({ getDb: () => ({ paymentTransaction: { findUnique }, vendor: { findFirst: vendorFindFirst } }) }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

import { POST } from "@/app/api/payments/checkout/recovery/route";
import { PostPurchaseUnavailableError } from "@/lib/post-purchase-credit";
import { repurchaseIdempotencyKey } from "@/lib/checkout-repurchase-key";

const key = "123e4567-e89b-42d3-a456-426614174000";

function request(productId = "product-1") {
  return new Request("https://app.example.test/api/payments/checkout/recovery", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      referer: "https://app.example.test/checkout/vendor-1/product-1?resume=1",
      "x-celebratedeal-client": "web",
    },
    body: JSON.stringify({ vendorId: "vendor-1", productId, idempotencyKey: key }),
  });
}

function pendingTransaction() {
  return {
    status: "pending",
    metadata: {
      productId: "product-1",
      checkoutSession: { provider: "payuni", formPayload: { TradeInfo: "must-not-leak" } },
    },
    primaryCommerceOrder: {
      id: "order-1",
      vendorId: "vendor-1",
      checkoutIdempotencyKey: key,
      totalAmountCents: 1200,
      currency: "TWD",
      buyerEncryptedEnvelope: "must-not-leak-buyer",
      items: [{
        productId: "product-1",
        productName: "原商品",
        productSlug: "original-product",
        fulfillmentType: "physical",
        unitPriceCents: 1200,
        lineIndex: 0,
        nonSensitiveSnapshot: {
          customCheckoutFields: [{ key: "engraving", label: "原刻字", type: "text", required: true }],
        },
      }],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vendorFindFirst.mockReset().mockResolvedValue({ id: "vendor-1" });
  credit.replay.mockResolvedValue({ checkoutAmountCents: 400 });
  repay.decisions.mockResolvedValue(new Map());
  repay.hold.mockResolvedValue(null);
  findUnique.mockResolvedValue(pendingTransaction());
});

describe("checkout recovery snapshot", () => {
  it("resumes nothing for a suspended vendor, answered like an unknown checkout (F-036)", async () => {
    vendorFindFirst.mockResolvedValue(null);
    const response = await POST(request());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Checkout recovery not found" });
    expect(findUnique).not.toHaveBeenCalled();
    expect(recovery.resume).not.toHaveBeenCalled();
  });

  function failedPreparation() {
    return { ...pendingTransaction(), status: "failed", metadata: {
      productId: "product-1", postPurchaseCredit: { sourceOrderId: "original" }, postPurchaseSessionState: "unissued",
    } };
  }
  const productHref = "/checkout/vendor-1/product-1";
  it.each([
    ["allows a repurchase without evidence of a payment", undefined, "confirming_window", productHref, true],
    ["allows none with evidence of a payment", undefined, "confirming_evidence", null, false],
    ["allows none for a credited order", { sourceOrderId: "original" }, "confirming_window", null, false],
    ["allows none for a credited payment even if the order relation is missing", { sourceOrderId: "original" }, "confirming_window", productHref, false],
  ])("says the payment is being confirmed, %s, and resumes nothing (PAY-09)", async (_label, postPurchaseCredit, decision, repurchaseHref, repurchaseAllowed) => {
    findUnique.mockResolvedValue({ ...pendingTransaction(), status: "expired", metadata: { productId: "product-1", ...(postPurchaseCredit ? { postPurchaseCredit } : {}) } });
    repay.decisions.mockResolvedValue(new Map([["order-1", { decision, repurchaseHref }]]));
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING", repurchaseAllowed,
      ...(repurchaseAllowed ? { repurchaseKey: repurchaseIdempotencyKey({ vendorId: "vendor-1", productId: "product-1", idempotencyKey: key }) } : {}) });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(recovery.resume).not.toHaveBeenCalled();
    expect(repay.decisions).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ id: "order-1", vendorId: "vendor-1" })], expect.any(Date));
  });
  it.each([
    ["past its deadline", undefined, productHref, "confirming_window", true],
    ["with evidence of a payment", undefined, null, "confirming_evidence", false],
    ["past its deadline, paid with a credit", { sourceOrderId: "original" }, productHref, "confirming_window", false],
  ])("does not resume a pending payment %s, and says whether the buyer may buy again (A20-06)", async (_label, postPurchaseCredit, repurchaseHref, decision, repurchaseAllowed) => {
    findUnique.mockResolvedValue({ ...pendingTransaction(), metadata: { productId: "product-1", ...(postPurchaseCredit ? { postPurchaseCredit } : {}) } });
    repay.hold.mockResolvedValue({ decision, repurchaseHref });
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING", repurchaseAllowed,
      ...(repurchaseAllowed ? { repurchaseKey: repurchaseIdempotencyKey({ vendorId: "vendor-1", productId: "product-1", idempotencyKey: key }) } : {}) });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(repay.hold).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "order-1", vendorId: "vendor-1" }), expect.any(Date));
    expect(recovery.resume).not.toHaveBeenCalled();
  });
  it("keeps the plain finished answer once another payment may be offered, and never asks for a pending payment", async () => {
    findUnique.mockResolvedValue({ ...pendingTransaction(), status: "expired" });
    repay.decisions.mockResolvedValue(new Map([["order-1", { decision: "retry", repurchaseHref: null }]]));
    const finished = await POST(request());
    expect(finished.status).toBe(409);
    expect(await finished.json()).toEqual({ error: "Checkout request already finished" });
    repay.decisions.mockClear();
    findUnique.mockResolvedValue(pendingTransaction());
    expect((await POST(request())).status).toBe(200);
    expect(repay.decisions).not.toHaveBeenCalled();
  });
  it("re-reads original pending terms after authorized unissued preparation recovery", async () => {
    findUnique.mockResolvedValueOnce(failedPreparation()).mockResolvedValueOnce(pendingTransaction());
    recovery.resume.mockResolvedValueOnce(true);
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(recovery.resume).toHaveBeenCalledWith(expect.any(Request), { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
    const body = await response.json();
    expect(body.priceCents).toBe(1200);
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
    expect(credit.replay).toHaveBeenCalled();
  });
  it("does not expose failed preparation terms when recovery rejects current buyer rights", async () => {
    findUnique.mockResolvedValueOnce(failedPreparation());
    recovery.resume.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Checkout recovery unavailable" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
  it("does not restore an issued failed transaction without a successful provider recovery decision", async () => {
    const failed = failedPreparation(); failed.metadata.postPurchaseSessionState = "issued";
    findUnique.mockResolvedValueOnce(failed);
    recovery.resume.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(recovery.resume).toHaveBeenCalled();
  });
  it("rechecks current buyer upgrade rights before returning immutable pending terms", async () => {
    const transaction = pendingTransaction();
    findUnique.mockResolvedValue({ ...transaction, metadata: { ...transaction.metadata, postPurchaseCredit: { sourceOrderId: "original" } },
      primaryCommerceOrder: { ...transaction.primaryCommerceOrder, totalAmountCents: 400 } });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ priceCents: 400 });
    expect(credit.replay).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      vendorId: "vendor-1", productId: "product-1", targetOrderId: "order-1",
    });
  });
  it("does not return upgrade terms after grant revocation or source refund", async () => {
    const transaction = pendingTransaction();
    findUnique.mockResolvedValue({ ...transaction, metadata: { ...transaction.metadata, postPurchaseCredit: { sourceOrderId: "original" } } });
    credit.replay.mockRejectedValueOnce(new PostPurchaseUnavailableError());
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Checkout recovery unavailable" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
  it("returns original non-sensitive order terms after catalog edits", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      productName: "原商品",
      priceCents: 1200,
      customCheckoutFields: [{ key: "engraving", label: "原刻字" }],
    });
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId_checkoutIdempotencyKey: { vendorId: "vendor-1", checkoutIdempotencyKey: key } },
    }));
  });

  it("says until when the order holds the buyer to its details, except for a credited one (A20-06)", async () => {
    const inventoryReservation = { expiresAt: new Date("2026-12-24T07:05:30.000Z") };
    findUnique.mockResolvedValue({ ...pendingTransaction(), inventoryReservation });
    expect(await (await POST(request())).json()).toMatchObject({ repurchaseAvailableAt: "2026-12-24T07:05:30.000Z" });
    // A credited order never falls back to a full-price purchase.
    findUnique.mockResolvedValue({ ...pendingTransaction(), inventoryReservation, metadata: { productId: "product-1", postPurchaseCredit: { sourceOrderId: "original" } } });
    const credited = await POST(request());
    expect(credited.status).toBe(200);
    expect(await credited.json()).not.toHaveProperty("repurchaseAvailableAt");
    findUnique.mockResolvedValue(pendingTransaction());
    expect(await (await POST(request())).json()).not.toHaveProperty("repurchaseAvailableAt");
  });

  it("does not expose a snapshot for another product or a finished transaction", async () => {
    const mismatch = await POST(request("product-2"));
    expect(mismatch.status).toBe(404);
    findUnique.mockResolvedValueOnce({ ...pendingTransaction(), status: "paid" });
    const finished = await POST(request());
    expect(finished.status).toBe(409);
  });

  it("fails closed when the saved field definition is unavailable", async () => {
    const transaction = pendingTransaction();
    transaction.primaryCommerceOrder.items[0].nonSensitiveSnapshot = { customCheckoutFields: "malformed" } as never;
    findUnique.mockResolvedValueOnce(transaction);
    const response = await POST(request());
    expect(response.status).toBe(503);
  });
});
