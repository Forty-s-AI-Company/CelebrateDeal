// @vitest-environment happy-dom
import { act, type ComponentProps, type ReactElement } from "react";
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

  describe("after the admission expired on a page left open (A20-06 review m-4)", () => {
    const admitted = (body: Record<string, unknown> = {}) => ({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z", ...body }) });
    const refused = (code: string) => ({ ok: false, status: 409, json: async () => ({ error: "raw diagnostics", code }) });
    async function open(fetchMock: ReturnType<typeof vi.fn>, props: Partial<ComponentProps<typeof CommerceCheckoutForm>> = {}) {
      vi.stubGlobal("fetch", fetchMock);
      await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="商品" fulfillmentType="digital" priceCents={2000} {...props} />); });
      const form = container.querySelector("form")!;
      form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
      form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
      return () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    }
    const calls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url, init]) => [String(url).endsWith("/admission") ? "admission" : "checkout", JSON.parse(init.body).idempotencyKey]);

    it.each([["PAYMENT_CONFIRMING", "請先不要重複付款", false], ["CHECKOUT_FINISHED", "原訂單已結束", true]])(
      "asks for a new admission with the same identity and shows the order's state (%s)", async (code, text, atAdmission) => {
        const fetchMock = vi.fn().mockResolvedValueOnce(admitted()).mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce(refused("CHECKOUT_ADMISSION_EXPIRED"));
        if (!atAdmission) fetchMock.mockResolvedValueOnce(admitted());
        fetchMock.mockResolvedValue(refused(code));
        const click = await open(fetchMock);
        await click();
        await click();
        expect(container.textContent).toContain("再按一次");
        expect(container.textContent).not.toContain("商品可能已售完");
        await click();
        expect(container.textContent).toContain(text);
        await click();
        expect(new Set(calls(fetchMock).map(([, used]) => used))).toEqual(new Set([key]));
        expect(calls(fetchMock)[3]).toEqual(["admission", key]);
        expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
      });

    it("shows and confirms a newly signed offer again instead of sending the old one", async () => {
      const offer = (priceCents: number) => ({ offer: { priceCents, currency: "TWD", hash: "a".repeat(64) } });
      const fetchMock = vi.fn().mockResolvedValueOnce(admitted(offer(1000))).mockResolvedValueOnce(refused("CHECKOUT_ADMISSION_EXPIRED"))
        .mockResolvedValueOnce(admitted(offer(1500))).mockResolvedValue(refused("PAYMENT_CONFIRMING"));
      const click = await open(fetchMock, { flashSaleRunId: "sale-run" });
      const total = () => container.querySelector("strong.text-xl")?.textContent;
      await click();
      expect(total()).toContain("10");
      await click();
      expect(total()).toContain("20");
      await click();
      expect(total()).toContain("15");
      expect(calls(fetchMock).map(([api]) => api)).toEqual(["admission", "checkout", "admission"]);
      await click();
      expect(calls(fetchMock)).toHaveLength(4);
    });

    it("stops asking for another click when the new admission is refused too", async () => {
      const fetchMock = vi.fn(async (url: string) => url.endsWith("/admission") ? admitted() : refused("CHECKOUT_ADMISSION_EXPIRED"));
      const click = await open(fetchMock);
      await click();
      expect(container.textContent).toContain("再按一次");
      await click();
      expect(container.textContent).toContain("允許 Cookie");
      expect(container.textContent).not.toContain("再按一次");
      expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    });

    it("says the page waited too long again when the second admission was left to expire as well (A21-06 n-8)", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T00:00:00.000Z") });
      try {
        const answers = [admitted(), refused("CHECKOUT_ADMISSION_EXPIRED"), admitted(), { ok: false, status: 503, json: async () => ({}) }, refused("CHECKOUT_ADMISSION_EXPIRED"),
          admitted(), refused("CHECKOUT_ADMISSION_EXPIRED")];
        const click = await open(vi.fn(async () => answers.shift()));
        await click();
        await click();
        vi.setSystemTime(Date.now() + 31 * 60_000);
        await click();
        expect(container.textContent).toContain("再按一次");
        expect(container.textContent).not.toContain("允許 Cookie");
        // An admission refused right after it was given is the browser's doing.
        await click();
        expect(container.textContent).toContain("允許 Cookie");
      } finally { vi.useRealTimers(); }
    });

    it("keeps the identity in memory when the browser gives no storage", async () => {
      const used: string[] = [];
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        const { idempotencyKey } = JSON.parse(String(init.body)) as { idempotencyKey: string };
        used.push(idempotencyKey);
        return url.endsWith("/admission") ? admitted({ idempotencyKey }) : refused(used.length < 3 ? "CHECKOUT_ADMISSION_EXPIRED" : "PAYMENT_CONFIRMING");
      });
      const storage = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => { throw new Error("blocked"); });
      try {
        const click = await open(fetchMock);
        await click();
        await click();
      } finally { storage.mockRestore(); }
      expect(used).toHaveLength(4);
      expect(new Set(used).size).toBe(1);
      expect(used[0]).not.toBe(key);
    });
  });

  describe("when the product's price is no longer the one shown (A21-06 p-1)", () => {
    const admitted = (body: Record<string, unknown> = {}) => ({ ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z", ...body }) });
    const current = (priceCents: number) => ({ currentPrice: { priceCents, currency: "TWD" } });
    const created = { ok: true, status: 200, json: async () => ({ ok: true, provider: "demo", orderNumber: "CD-1", transactionId: "transaction-1", amountCents: 150_000, currency: "TWD",
      checkoutUrl: null, nextAction: "demo_checkout_transaction_created", externalRequired: false }) };
    const product = { vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital" as const, priceCents: 100_000, currency: "TWD" };
    const total = () => container.querySelector("strong.text-xl")?.textContent;
    const sent = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url, init]) => [String(url), JSON.parse(init.body)] as const);
    async function submitter(fetchMock: ReturnType<typeof vi.fn>, page: ReactElement) {
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === "/api/payments/checkout/recovery"
        ? Promise.resolve({ ok: false, status: 404, json: async () => ({}) }) : fetchMock(url, init));
      await act(async () => { root.render(page); });
      const form = container.querySelector("form")!;
      form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
      form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!.value = "buyer@example.test";
      return () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    }

    it.each([["higher", 150_000, "1,500"], ["lower", 80_000, "800"]])("shows a %s price first and sends the order only after another confirmation", async (_label, priceCents, shown) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(admitted(current(priceCents))).mockResolvedValue(created);
      const click = await submitter(fetchMock, <CommerceCheckoutEntry summary={{ vendorName: "測試商家" }} current={product} />);
      await click();
      expect(sent(fetchMock).map(([url]) => url)).toEqual(["/api/payments/checkout/admission"]);
      expect(sent(fetchMock)[0]![1].displayedPrice).toEqual({ priceCents: 100_000, currency: "TWD" });
      expect(container.querySelector('[role="status"], [aria-live="polite"]')).not.toBeNull();
      expect(container.textContent).toContain("商品價格已從 ");
      expect(container.textContent).toContain("還沒有建立訂單");
      expect(total()).toContain(shown);
      // The summary beside the form follows.
      const summary = container.querySelector('[aria-labelledby="checkout-product-title"]')!.textContent!;
      expect(summary).toContain(shown);
      expect(summary).not.toContain("1,000");
      expect(container.querySelector('button[type="submit"]')?.textContent).toBe("確認新價格並前往付款");

      await click();
      expect(sent(fetchMock).map(([url]) => url)).toEqual(["/api/payments/checkout/admission", "/api/payments/checkout"]);
      // The amount is never the browser's to send.
      expect(JSON.stringify(sent(fetchMock)[1]![1])).not.toMatch(/priceCents|displayedPrice|amountCents/u);
      expect(container.textContent).toContain("訂單 CD-1 已建立");
    });

    it.each([["the price is the same", current(100_000)], ["the server does not name one", {}]])("sends the order at once when %s", async (_label, body) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(admitted(body)).mockResolvedValue(created);
      const click = await submitter(fetchMock, <CommerceCheckoutForm {...product} />);
      await click();
      expect(sent(fetchMock)).toHaveLength(2);
      expect(container.textContent).toContain("訂單 CD-1 已建立");
    });

    it("asks once more when the price changes again after an expired admission", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(admitted(current(150_000)))
        .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "x", code: "CHECKOUT_ADMISSION_EXPIRED" }) })
        .mockResolvedValueOnce(admitted(current(170_000))).mockResolvedValue(created);
      const click = await submitter(fetchMock, <CommerceCheckoutForm {...product} />);
      for (let index = 0; index < 3; index += 1) await click();
      expect(sent(fetchMock)[2]![1].displayedPrice).toEqual({ priceCents: 150_000, currency: "TWD" });
      expect(total()).toContain("1,700");
      expect(container.textContent).not.toContain("已建立");
      await click();
      expect(container.textContent).toContain("訂單 CD-1 已建立");
    });

    it("sends no price for a recovered order or a sales page, which keep their own terms", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
      const click = await submitter(fetchMock, <CommerceCheckoutForm {...product} recoveryOnly />);
      await click();
      expect(sent(fetchMock)[0]![1]).not.toHaveProperty("displayedPrice");
    });
  });

  it("keeps the identity when the first answer was lost and the buyer corrects the Email, so no second order can be opened (A21-06 p-2)", async () => {
    const admitted = { ok: true, status: 200, json: async () => ({ admissionToken, idempotencyKey: key, expiresAt: "2027-01-01T00:00:00.000Z" }) };
    const fetchMock = vi.fn().mockResolvedValueOnce(admitted).mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "raw diagnostics", code: "CHECKOUT_DETAILS_DIFFER" }) });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<CommerceCheckoutForm vendorId="vendor-1" productId="product-1" productName="商品" fulfillmentType="digital" />); });
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="buyerName"]')!.value = "測試買家";
    const email = form.querySelector<HTMLInputElement>('[name="buyerEmail"]')!;
    email.value = "wrong@example.test";
    const click = () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await click();
    email.value = "buyer@example.test";
    await click();
    await click();
    expect(container.textContent).toContain("和那筆訂單不同，所以沒有再建立新訂單");
    expect(container.textContent).toContain("請不要重複付款");
    expect(container.textContent).not.toContain("商品可能已售完");
    expect(readCheckoutIdempotencyKey(window.sessionStorage, "vendor-1", "product-1")).toBe(key);
    expect(new Set(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).idempotencyKey))).toEqual(new Set([key]));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/admission"))).toHaveLength(1);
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
