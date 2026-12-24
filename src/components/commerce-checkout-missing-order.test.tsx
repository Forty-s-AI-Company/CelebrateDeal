// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommerceCheckoutEntry } from "@/components/commerce-checkout-entry";
import {
  checkoutIdempotencyStorageKey,
  readCheckoutIdempotencyKey,
  readCheckoutRecoveryRecord,
  saveCheckoutRecoveryRecord,
} from "@/lib/checkout-idempotency";

// A20-06 r-3: the browser still holds a key while the server knows no order of
// it (404), e.g. because the first submit never reached the server. The entry
// is tested together with the real form. Synthetic data only.
const key = "123e4567-e89b-42d3-a456-426614174000";
const otherKey = "223e4567-e89b-42d3-a456-426614174000";
const admissionToken = `ca1.${"a".repeat(64)}.${"b".repeat(43)}`;
const current = { vendorId: "vendor-1", productId: "product-1", productName: "合成商品", fulfillmentType: "digital" as const };
const storedKey = () => readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1");
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/checkout/vendor-1/product-1");
  window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
  // Another product's unfinished checkout in the same tab.
  window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-2"), otherKey);
  saveCheckoutRecoveryRecord(window.sessionStorage, "/checkout/vendor-1/product-2", { vendorId: "vendor-1", productId: "product-2", idempotencyKey: otherKey });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

it.each([
  ["with this page's own record", true],
  ["with a key from another page only", false],
])("shows the normal form for a saved key without an order and submits it under that key, %s", async (_label, hasRecord) => {
  const record = { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key };
  if (hasRecord) saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, record);
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "/api/payments/checkout/recovery") return { ok: false, status: 404, json: async () => ({ error: "Checkout recovery not found" }) };
    if (url === "/api/payments/checkout/admission") {
      return { ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) };
    }
    return { ok: true, status: 200, json: async () => ({
      ok: true, provider: "demo", orderNumber: "CD-1", transactionId: "transaction-1", amountCents: 1200, currency: "TWD",
      checkoutUrl: null, nextAction: "demo_checkout_transaction_created", externalRequired: false,
    }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { root.render(<CommerceCheckoutEntry current={current} />); });

  // The ordinary form: no recovery wording, no finished or waiting state, nothing cleared by the lookup.
  const form = container.querySelector("form")!;
  expect(form).not.toBeNull();
  expect(container.querySelector('button[type="submit"]')?.textContent).toContain("購買「合成商品」");
  for (const hidden of ["已找到原本的待付款訂單", "原結帳請求已結束", "正在確認付款結果", "暫時無法確認原訂單"]) expect(container.textContent).not.toContain(hidden);
  expect(storedKey()).toBe(key);
  expect(readCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname)).toEqual(hasRecord ? record : null);

  form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
  form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

  // The same key is reused, so a first request that did reach the server is never doubled.
  const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
  expect(calls.map(([url]) => url)).toEqual(["/api/payments/checkout/recovery", "/api/payments/checkout/admission", "/api/payments/checkout"]);
  expect(calls.map(([, init]) => JSON.parse(init.body as string).idempotencyKey)).toEqual([key, key, key]);
  expect(container.textContent).toContain("訂單 CD-1 已建立");
  expect(storedKey()).toBe(key);
  expect(readCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname)).toEqual(record);
  expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-2")).toBe(otherKey);
  expect(readCheckoutRecoveryRecord(window.sessionStorage, "/checkout/vendor-1/product-2")).toMatchObject({ idempotencyKey: otherKey });
});
