// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommerceCheckoutForm } from "@/components/commerce-checkout-form";
import { CommerceCheckoutEntry } from "@/components/commerce-checkout-entry";
import {
  checkoutIdempotencyStorageKey,
  clearCheckoutRecoveryRecord,
  readCheckoutIdempotencyKey,
  saveCheckoutRecoveryRecord,
} from "@/lib/checkout-idempotency";

const key = "123e4567-e89b-42d3-a456-426614174000";
const admissionToken = `ca1.${"a".repeat(64)}.${"b".repeat(43)}`;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/checkout/vendor-1/product-1?resume=1");
  window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
  saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, {
    vendorId: "vendor-1", productId: "product-1", idempotencyKey: key,
  });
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

describe("pending checkout recovery", () => {
  it.each(["link", "form"])("keeps order access when an unsafe %s destination is rejected", async (kind) => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        ok: true, provider: "demo", orderNumber: "CD-1", transactionId: "transaction-1", amountCents: 1200, currency: "TWD",
        checkoutUrl: kind === "link" ? "https://untrusted.example.test/pay" : null,
        ...(kind === "form" ? { formAction: "https://untrusted.example.test/pay", formMethod: "POST", formPayload: { synthetic: "test" } } : {}),
        nextAction: "demo_checkout_transaction_created", externalRequired: false,
      }) }));
    await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="商品" fulfillmentType="digital" />); });
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("付款服務目的地不安全");
    expect(container.textContent).not.toContain("尚未向你收款");
    expect(container.querySelector('a[href="/support/orders"]')).not.toBeNull();
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
  });

  it("displays the signed offer and waits for a second confirmation before checkout", async () => {
    clearCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z", offer: { priceCents: 1000, currency: "TWD", hash: "a".repeat(64) } }) })
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: "FLASH_SALE_UNAVAILABLE", error: "raw diagnostics" }) });
    // A19-01: the key is still saved, so the page first asks for its order; 404 means there is none.
    const orderLookup = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === "/api/payments/checkout/recovery" ? orderLookup() : fetchMock(url, init));
    await act(async () => { root.render(<CommerceCheckoutEntry summary={{ vendorName: "測試商家" }} current={{ vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital", priceCents: 2000, currency: "TWD", flashSaleRunId: "sale-run" }} />); });
    expect(orderLookup).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ flashSaleRunId: "sale-run" });
    expect(container.textContent).toContain("確認優惠並前往付款");
    expect(container.querySelector("strong.text-xl")?.textContent).toContain("10");
    expect(container.querySelector("section")?.textContent).toContain("商品原價");
    expect(container.querySelector("section")?.textContent).toContain("20");
    expect(container.querySelector("section")?.textContent).not.toContain("訂單摘要");
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/payments/checkout");
    expect(container.textContent).toContain("快閃優惠已變更");
    expect(container.textContent).not.toContain("raw diagnostics");
    expect(container.querySelector("strong.text-xl")?.textContent).toContain("20");
  });

  it("shows the voucher-specific failure and retains checkout identity for a normal checkout", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) })
      .mockResolvedValue({ ok: false, status: 409, json: async () => ({ code: "LIVE_VOUCHER_ALREADY_USED", error: "untrusted raw diagnostic" }) });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="商品" fulfillmentType="digital" />); });
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("優惠券已綁定先前訂單");
    expect(container.textContent).not.toContain("商品可能已售完");
    expect(container.textContent).not.toContain("untrusted raw diagnostic");
    expect(container.querySelector('a[href="/support/orders"]')?.textContent).toContain("付款狀態");
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/payments/checkout/admission")).toHaveLength(1);
  });

  it("keeps the identity when the original payment is being confirmed, so another click cannot open a second order (A20-06)", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) })
      .mockResolvedValue({ ok: false, status: 409, json: async () => ({ code: "PAYMENT_CONFIRMING", error: "untrusted raw diagnostic" }) });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="商品" fulfillmentType="digital" />); });
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
    for (let click = 0; click < 2; click += 1) await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("請先不要重複付款");
    expect(container.textContent).not.toContain("商品可能已售完");
    expect(container.querySelector('a[href="/support/orders"]')?.textContent).toContain("付款狀態");
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).idempotencyKey)).toEqual([key, key, key]);
  });

  it.each([["CHECKOUT_PAID", "已付款"], ["CHECKOUT_FINISHED", "已結束"]])(
    "opens no second order by clicking on after the order ended (%s), and lets the buyer start one after a reload (A20-06 review m-2)", async (code, text) => {
      const admitted = { ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) };
      const refused = (body: unknown) => ({ ok: false, status: 409, json: async () => body });
      const fetchMock = vi.fn().mockResolvedValueOnce(admitted)
        .mockResolvedValueOnce(refused({ code: "PAYMENT_CONFIRMING" })).mockResolvedValue(refused({ code }));
      vi.stubGlobal("fetch", fetchMock);
      const current = { vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital" as const };
      await act(async () => { root.render(<CommerceCheckoutForm {...current} />); });
      const form = container.querySelector("form")!;
      form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
      form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
      for (let click = 0; click < 3; click += 1) await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(container.textContent).toContain(text);
      expect(container.querySelector('a[href="/support/orders"]')).not.toBeNull();
      expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
      expect(new Set(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).idempotencyKey))).toEqual(new Set([key]));

      // Reload: the page asks for the order, and the buyer can still start a new one on purpose.
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refused({ error: "Checkout request already finished" })));
      await act(async () => { root.render(<CommerceCheckoutEntry current={current} />); });
      await act(async () => { Array.from(container.querySelectorAll("button")).find((item) => item.textContent === "確認後開始新訂單")!.click(); });
      expect(container.querySelector('button[type="submit"]')?.textContent).toContain("購買「商品」");
      expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBeNull();
    });

  it("does not call a recovered order sold out when it ended before the admission (A20-06 review n-1)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "Checkout identity already finished or mismatched" }) }));
    await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="原商品" fulfillmentType="digital" recoveryOnly />); });
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("原訂單已結束");
    expect(container.textContent).not.toContain("商品可能已售完");
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
  });

  it("keeps the original key after a mistyped identity and retries the same order", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) })
      .mockResolvedValueOnce({ ok: false, status: 409 })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({
        ok: true, provider: "demo", orderNumber: "CD-1", transactionId: "transaction-1",
        amountCents: 1200, currency: "TWD", checkoutUrl: null,
        nextAction: "demo_checkout_transaction_created", externalRequired: false,
      }) });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => {
      root.render(<CommerceCheckoutForm
        vendorId="vendor-1" productId="product-1" productName="原商品" fulfillmentType="digital" recoveryOnly
      />);
    });
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    const name = form?.querySelector<HTMLInputElement>('[name="buyerName"]');
    const email = form?.querySelector<HTMLInputElement>('[name="buyerEmail"]');
    expect(name).not.toBeNull();
    expect(email).not.toBeNull();
    name!.value = "王小明";
    email!.value = "wrong@example.test";

    await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    expect(container.textContent).toContain("重新");
    // A20-06 R-1: the likely cause is named; it is not a sold out product.
    expect(container.textContent).toContain("可能和原訂單不同");
    expect(container.textContent).not.toContain("商品可能已售完");

    email!.value = "buyer@example.test";
    await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const checkoutBodies = fetchMock.mock.calls
      .filter(([url]) => url === "/api/payments/checkout")
      .map(([, init]) => JSON.parse(init.body as string) as { idempotencyKey: string });
    expect(checkoutBodies).toHaveLength(2);
    expect(checkoutBodies.map((body) => body.idempotencyKey)).toEqual([key, key]);
    expect(container.textContent).toContain("訂單 CD-1 已建立");
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    expect(window.location.search).toContain("resume=1");
  });
});
