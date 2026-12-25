import { describe, expect, it } from "vitest";
import {
  checkoutErrorMessage,
  checkoutRequiresPhone,
  checkoutRequiresShipping,
  CommerceCheckoutRequestSchema,
  CommerceCheckoutResponseSchema,
  CommerceOrderBumpSelectionSchema,
  isAllowedCheckoutDestination,
  readCheckoutErrorCode,
  recoveryErrorMessage,
  shouldDiscardCheckoutAdmission,
  shouldDiscardCheckoutIdentity,
} from "@/lib/commerce-checkout";

describe("commerce checkout contract", () => {
  it("keeps Funnel snapshot revisions as bounded untrusted values for server comparison", () => {
    expect(CommerceCheckoutRequestSchema.safeParse({
      vendorId: "vendor-1", productId: "product-1", idempotencyKey: "123e4567-e89b-12d3-a456-426614174000",
      admissionToken: `ca1.${"a".repeat(64)}.${"b".repeat(43)}`,
      buyer: { name: "Synthetic Buyer" },
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 7, expectedProductRevision: 4, expectedOrderBumpRevision: 2 },
    }).success).toBe(true);
    expect(CommerceCheckoutRequestSchema.safeParse({
      vendorId: "vendor-1", productId: "product-1", idempotencyKey: "123e4567-e89b-12d3-a456-426614174000",
      admissionToken: `ca1.${"a".repeat(64)}.${"b".repeat(43)}`,
      buyer: { name: "Synthetic Buyer" },
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 0, expectedProductRevision: -1 },
    }).success).toBe(false);
  });
  it("accepts a bounded order bump selector and rejects an empty or forged selector", () => {
    expect(CommerceOrderBumpSelectionSchema.safeParse({ productId: "bump-1" }).success).toBe(true);
    expect(CommerceOrderBumpSelectionSchema.safeParse({ sku: "bump-sku" }).success).toBe(true);
    expect(CommerceOrderBumpSelectionSchema.safeParse({}).success).toBe(false);
    expect(CommerceOrderBumpSelectionSchema.safeParse({ productId: "bump-1", priceCents: 1 }).success).toBe(false);
  });

  it("accepts only a bounded server-validatable request envelope", () => {
    expect(CommerceCheckoutRequestSchema.safeParse({
      vendorId: "vendor-1",
      productId: "product-1",
      idempotencyKey: "123e4567-e89b-12d3-a456-426614174000",
      admissionToken: `ca1.${"a".repeat(64)}.${"b".repeat(43)}`,
      buyer: { name: "王小明" },
      shipping: null,
    }).success).toBe(true);
    expect(CommerceCheckoutRequestSchema.safeParse({
      vendorId: "vendor-1",
      productId: "product-1",
      idempotencyKey: "predictable-key",
      admissionToken: "client-created",
      buyer: {},
      forgedProvider: "production",
    }).success).toBe(false);
    expect(CommerceCheckoutRequestSchema.safeParse({
      vendorId: "vendor-1",
      productId: "product-1",
      idempotencyKey: "123e4567-e89b-12d3-a456-426614174000",
      admissionToken: `ca1.${"a".repeat(64)}.${"b".repeat(43)}`,
      buyer: { name: "王小明" },
      shipping: null,
      funnel: { slug: "offer", stepId: "order_form", expectedVersion: 2, expectedProductRevision: 4 },
      agreementAccepted: true,
    }).success).toBe(true);
  });

  it("validates provider actions before the browser consumes them", () => {
    expect(CommerceCheckoutResponseSchema.safeParse({
      ok: true,
      provider: "payuni",
      orderNumber: "CD-001",
      transactionId: "tx-1",
      amountCents: 1_200,
      currency: "TWD",
      formAction: "https://sandbox-api.payuni.com.tw/api/upp",
      formMethod: "POST",
      formPayload: { EncryptInfo: "opaque", HashInfo: "opaque-hash" },
      nextAction: "submit_payuni_upp_form",
      externalRequired: false,
    }).success).toBe(true);
    expect(CommerceCheckoutResponseSchema.safeParse({
      ok: true,
      provider: "payuni",
      orderNumber: "CD-001",
      transactionId: "tx-1",
      amountCents: -1,
      currency: "twd",
      nextAction: "submit",
      externalRequired: false,
    }).success).toBe(false);
  });

  it("shows shipping only for physical goods and requires phone for physical or service orders", () => {
    expect(checkoutRequiresShipping("physical")).toBe(true);
    expect(checkoutRequiresShipping("digital")).toBe(false);
    expect(checkoutRequiresPhone("physical")).toBe(true);
    expect(checkoutRequiresPhone("service")).toBe(true);
    expect(checkoutRequiresPhone("course")).toBe(false);
  });

  it("permits only exact PayUni UPP or same-origin destinations", () => {
    expect(isAllowedCheckoutDestination(
      "https://sandbox-api.payuni.com.tw/api/upp",
      "http://127.0.0.1:31023",
      "payuni",
    )).toBe(true);
    expect(isAllowedCheckoutDestination(
      "https://api.payuni.com.tw/api/upp",
      "https://app.example.test",
      "payuni",
    )).toBe(true);
    expect(isAllowedCheckoutDestination("/checkout/continue", "http://127.0.0.1:31023", "demo")).toBe(true);
    expect(isAllowedCheckoutDestination("https://evil.example/pay", "https://app.example.test", "payuni")).toBe(false);
    expect(isAllowedCheckoutDestination(
      "https://sandbox-api.payuni.com.tw/api/upp?next=evil",
      "https://app.example.test",
      "payuni",
    )).toBe(false);
    expect(isAllowedCheckoutDestination("javascript:alert(1)", "https://app.example.test", "demo")).toBe(false);
  });

  it("keeps errors useful without exposing provider internals", () => {
    expect(checkoutErrorMessage(409)).toContain("重新整理");
    expect(checkoutErrorMessage(425)).toContain("沿用同一筆訂單");
    for (const status of [502, 503]) {
      expect(checkoutErrorMessage(status)).toContain("查看訂單狀態");
      expect(checkoutErrorMessage(status)).not.toContain("尚未向你收款");
    }
  });

  it("tells a buyer queued behind a hot product that nothing was charged and to press again (B-2)", async () => {
    const busy = new Response(JSON.stringify({ error: "Checkout is busy; nothing was charged. Please try again.", code: "CHECKOUT_BUSY" }), { status: 503 });
    const code = await readCheckoutErrorCode(busy);
    expect(code).toBe("CHECKOUT_BUSY");
    expect(checkoutErrorMessage(503, code)).toContain("沒有扣款");
    expect(checkoutErrorMessage(503, code)).toContain("再按一次付款");
    // The same admission and idempotency key are reused for the retry.
    expect(shouldDiscardCheckoutAdmission(503, code)).toBe(false);
    expect(checkoutErrorMessage(502, code)).not.toContain("沒有扣款");
  });

  it("keeps the checkout identity and asks the buyer not to pay again while the original payment is confirmed (A20-06)", async () => {
    const refusal = new Response(JSON.stringify({ error: "Original payment is being confirmed", code: "PAYMENT_CONFIRMING" }), { status: 409 });
    const code = await readCheckoutErrorCode(refusal);
    expect(checkoutErrorMessage(409, code)).toContain("請先不要重複付款");
    expect(checkoutErrorMessage(409, code)).toContain("重新整理");
    expect(shouldDiscardCheckoutAdmission(409, code)).toBe(false);
  });

  it.each([
    ["CHECKOUT_PAID", "已付款"],
    ["CHECKOUT_FINISHED", "已結束"],
  ])("keeps the identity of an ended order (%s) and says to reload for another purchase (A20-06 review m-2)", async (code, text) => {
    expect(await readCheckoutErrorCode(new Response(JSON.stringify({ error: "x", code })))).toBe(code);
    expect(checkoutErrorMessage(409, code)).toContain(text);
    expect(checkoutErrorMessage(409, code)).toContain("重新整理");
    expect(checkoutErrorMessage(409, code)).not.toContain("售完");
    expect(shouldDiscardCheckoutAdmission(409, code)).toBe(false);
  });

  it("keeps the identity when only the admission expired and asks for one more click (A20-06 review m-4)", async () => {
    const code = "CHECKOUT_ADMISSION_EXPIRED";
    expect(await readCheckoutErrorCode(new Response(JSON.stringify({ error: "x", code })))).toBe(code);
    expect(shouldDiscardCheckoutAdmission(409, code)).toBe(false);
    for (const text of ["停留太久", "再按一次", "沿用同一筆結帳資料"]) expect(checkoutErrorMessage(409, code)).toContain(text);
    expect(checkoutErrorMessage(409, code)).not.toContain("售完");
  });

  it.each(["CHECKOUT_PRODUCT_CHANGED", "CHECKOUT_OFFER_CHANGED", "CHECKOUT_SOLD_OUT", "CHECKOUT_NOT_SELLABLE", "FLASH_SALE_UNAVAILABLE", "FEATURE_DISABLED", "REPLACED_ORDER_CHANGED"])(
    "gives up only the admission for %s and never the identity (A21-06 review m-1)", async (code) => {
      expect(await readCheckoutErrorCode(new Response(JSON.stringify({ error: "x", code })))).toBe(code);
      expect(shouldDiscardCheckoutAdmission(409, code)).toBe(true);
      expect(shouldDiscardCheckoutIdentity(409, code)).toBe(false);
      expect(checkoutErrorMessage(409, code)).not.toBe(checkoutErrorMessage(409));
    });

  it("gives up the identity only for a 409 without a known code", () => {
    expect(shouldDiscardCheckoutIdentity(409)).toBe(true);
    for (const code of ["CHECKOUT_DETAILS_DIFFER", "PAYMENT_CONFIRMING", "CHECKOUT_PAID", "CHECKOUT_ADMISSION_EXPIRED"]) expect(shouldDiscardCheckoutIdentity(409, code)).toBe(false);
    expect(shouldDiscardCheckoutIdentity(503)).toBe(false);
  });

  it("names the likely cause on a recovered order's form when its details differ (A21-06 review m-4)", () => {
    expect(recoveryErrorMessage(409, "CHECKOUT_DETAILS_DIFFER")).toBe(recoveryErrorMessage(409));
    expect(recoveryErrorMessage(409, "CHECKOUT_DETAILS_DIFFER")).toContain("和當時填的完全相同");
    expect(recoveryErrorMessage(409, "CHECKOUT_PAID")).toBe(checkoutErrorMessage(409, "CHECKOUT_PAID"));
  });

  it("retains one checkout identity across ambiguous server failures", () => {
    expect(shouldDiscardCheckoutAdmission(500)).toBe(false);
    expect(shouldDiscardCheckoutAdmission(502)).toBe(false);
    expect(shouldDiscardCheckoutAdmission(503)).toBe(false);
    expect(shouldDiscardCheckoutAdmission(425)).toBe(false);
    expect(shouldDiscardCheckoutAdmission(400)).toBe(false);
    expect(shouldDiscardCheckoutAdmission(409)).toBe(true);
  });
});
