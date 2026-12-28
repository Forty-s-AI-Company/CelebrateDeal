// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkoutIdempotencyStorageKey,
  readCheckoutRecoveryRecord,
  REPURCHASE_CONFIRMATION_TTL_MS,
  saveCheckoutRecoveryRecord,
  saveRepurchaseConfirmation,
} from "@/lib/checkout-idempotency";

vi.mock("@/components/commerce-checkout-form", () => ({
  CommerceCheckoutForm: ({ productName, customCheckoutFields, recoveryOnly, flashSaleRunId }: {
    flashSaleRunId?: string;
    productName: string;
    customCheckoutFields: Array<{ label: string }>;
    recoveryOnly?: boolean;
  }) => <div data-recovery={String(Boolean(recoveryOnly))} data-sale={flashSaleRunId}>{productName}:{customCheckoutFields?.[0]?.label}</div>,
}));

import { CommerceCheckoutEntry } from "@/components/commerce-checkout-entry";

const key = "123e4567-e89b-42d3-a456-426614174000";
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/checkout/vendor-1/product-1?resume=1");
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

describe("CommerceCheckoutEntry", () => {
  it("clears prior sale intent only after explicit confirmation to start a new purchase", async () => {
    window.history.replaceState({}, "", "/checkout/vendor-1/product-1?resume=1&flashSale=old-sale");
    window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
    saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "Checkout request already finished" }) }));
    await act(async () => { root.render(<CommerceCheckoutEntry current={{ vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital", flashSaleRunId: "old-sale" }} />); });
    expect(window.location.search).toContain("flashSale=old-sale");
    expect(container.querySelector('a[href="/support/orders"]')?.textContent).toContain("原訂單");
    const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === "確認後開始新訂單")!;
    expect(button).toBeTruthy();
    await act(async () => { button.click(); });
    expect(window.location.search).not.toContain("flashSale");
    expect(container.querySelector("[data-recovery]")?.hasAttribute("data-sale")).toBe(false);
  });

  const confirming = (repurchaseAllowed?: unknown) => ({ ok: false, status: 409, json: async () => ({ error: "x", code: "PAYMENT_CONFIRMING", repurchaseAllowed }) });
  const product = { vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital" as const };
  async function openWithSavedOrder(...responses: unknown[]) {
    window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
    saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
    const fetchMock = vi.fn();
    for (const response of responses) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<CommerceCheckoutEntry current={{ vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital" }} />); });
    return fetchMock;
  }
  const buttonNamed = (name: string) => Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent === name);
  const savedKey = () => window.sessionStorage.getItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"));

  it("lets a buyer who left without paying buy again in the same browser, only after confirming (PAY-09)", async () => {
    const fetchMock = await openWithSavedOrder(confirming(true), confirming(true));
    expect(container.textContent).toContain("正在確認付款結果，若已完成付款請不要重複付款");
    expect(container.querySelector("[data-recovery]")).toBeNull();
    await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("重新購買會重複付款");
    expect(dialog.textContent).toContain("請先聯絡客服");
    // Opening or cancelling the question starts nothing.
    await act(async () => { buttonNamed("先不要")!.click(); });
    expect(container.querySelector("[data-recovery]")).toBeNull();
    expect(savedKey()).toBe(key);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
    await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
    expect(container.querySelector('[data-recovery="false"]')).not.toBeNull();
    expect(savedKey()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const finished = { ok: false, status: 409, json: async () => ({ error: "Checkout request already finished" }) };
  it.each([
    ["the order was paid meanwhile", finished, "訂單可能已付款完成"],
    ["the refusal cannot be read", { ok: false, status: 409, json: async () => { throw new SyntaxError("synthetic"); } }, "暫時無法確認原訂單"],
    ["the lookup failed", new TypeError("synthetic network failure"), "暫時無法確認原訂單"],
    ["the order is no longer found", { ok: false, status: 404, json: async () => ({}) }, ""],
  ])("keeps the saved order and starts no new one when %s (review M-1)", async (_label, second, text) => {
    const fetchMock = await openWithSavedOrder(confirming(true));
    if (second instanceof Error) fetchMock.mockRejectedValueOnce(second);
    else fetchMock.mockResolvedValueOnce(second);
    await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
    await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
    // The key stays, so the server still recognises the original order.
    expect(savedKey()).toBe(key);
    expect(container.textContent).toContain(text);
    if (text) expect(container.querySelector("[data-recovery]")).toBeNull();
    // Nothing to protect: the normal form, still under the same key (A20-06 r-3).
    else expect(container.querySelector('[data-recovery="false"]')).not.toBeNull();
    if (text.includes("已付款")) expect(container.querySelector('a[href="/support/orders"]')).toBeTruthy();
  });

  it.each([
    ["is not JSON", async () => { throw new SyntaxError("synthetic"); }],
    ["is empty", async () => null],
    ["has no reason", async () => ({})],
    ["is not an answer of this API", async () => "Conflict"],
  ])("only offers to check again when the body of a 409 %s, because the order may be paid (A20-06 r-1)", async (_label, json) => {
    const fetchMock = await openWithSavedOrder({ ok: false, status: 409, json }, finished);
    expect(container.textContent).toContain("暫時無法確認原訂單");
    expect(container.textContent).toContain("如果已經付款，請不要重複付款");
    expect(container.querySelector('a[href="/support/orders"]')).toBeTruthy();
    expect(buttonNamed("確認後開始新訂單")).toBeUndefined();
    expect(buttonNamed("我確定還沒付款，重新購買")).toBeUndefined();
    expect(container.querySelector("[data-recovery]")).toBeNull();
    expect(savedKey()).toBe(key);

    // Checking again asks about the same order; a readable answer then decides.
    await act(async () => { buttonNamed("重新檢查付款狀態")!.click(); });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).idempotencyKey)).toEqual([key, key]);
    expect(container.textContent).toContain("訂單可能已付款完成");
    expect(savedKey()).toBe(key);
  });

  describe("while the product has no stock, perhaps held by this very order (review m-1)", () => {
    const terms = { vendorId: "vendor-1", productId: "product-1", productName: "原商品", fulfillmentType: "digital", customCheckoutFields: [],
      priceCents: 1200, currency: "TWD", initialOrderBumpSelected: false, repurchaseAvailableAt: "2026-12-24T07:05:30.000Z" };
    async function open(response: unknown, recoveryOnly: boolean) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await act(async () => { root.render(<CommerceCheckoutEntry key={String(recoveryOnly)} current={{ ...product, recoveryOnly }} />); });
    }

    it.each([
      ["confirming", confirming(true), "我確定還沒付款，重新購買"],
      ["finished", finished, "確認後開始新訂單"],
    ])("offers no purchase for a %s order and keeps its record; a reload after the stock returned does", async (_label, response, action) => {
      window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
      saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
      await open(response, true);
      expect(container.textContent).toContain("目前沒有庫存");
      expect(container.textContent).toContain("稍後再重新整理此頁");
      expect(container.textContent).not.toContain("重新購買");
      expect(buttonNamed(action)).toBeUndefined();
      expect(savedKey()).toBe(key);
      expect(readCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname)).toMatchObject({ idempotencyKey: key });

      await open(response, false);
      await act(async () => { buttonNamed(action)!.click(); });
      if (action.includes("重新購買")) await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
      expect(container.querySelector('[data-recovery="false"]')).not.toBeNull();
      expect(savedKey()).toBeNull();
    });

    it("names no time to buy again on the recovered order", async () => {
      window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
      await open({ ok: true, status: 200, json: async () => terms }, true);
      expect(container.querySelector('[data-recovery="true"]')).not.toBeNull();
      expect(container.textContent).toContain("稍後再重新整理此頁");
      for (const hidden of ["重新購買", "下午3:06"]) expect(container.textContent).not.toContain(hidden);
      expect(savedKey()).toBe(key);
    });
  });

  describe("a recovered order the buyer entered wrong details for (A20-06 R-1)", () => {
    const terms = { vendorId: "vendor-1", productId: "product-1", productName: "原商品", fulfillmentType: "digital", customCheckoutFields: [],
      priceCents: 1200, currency: "TWD", initialOrderBumpSelected: false };
    const answer = (extra: Record<string, unknown> = {}) => ({ ok: true, status: 200, json: async () => ({ ...terms, ...extra }) });

    it("says what to do: when a new purchase is possible, how to go on, and whom to ask, without revealing the saved details", async () => {
      await openWithSavedOrder(answer({ repurchaseAvailableAt: "2026-12-24T07:05:30.000Z" }));
      expect(container.querySelector('[data-recovery="true"]')).not.toBeNull();
      expect(container.textContent).toContain("先不要付款");
      // Rounded up to the next minute: reloading at the shown time is never too early.
      expect(container.textContent).toMatch(/2026年12月24日 下午3:06/u);
      expect(container.textContent).toContain("用當時填的 Email");
      expect(container.querySelector('a[href="/support/requests"]')).toBeTruthy();
      // Only information: the order cannot be abandoned from here, and the key stays.
      expect(buttonNamed("確認後開始新訂單")).toBeUndefined();
      expect(savedKey()).toBe(key);
    });

    it("names no time for a product that is no longer sold (review n-2)", async () => {
      window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
      saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer({ repurchaseAvailableAt: "2026-12-24T07:05:30.000Z" })));
      await act(async () => { root.render(<CommerceCheckoutEntry />); });
      expect(container.querySelector('[data-recovery="true"]')).not.toBeNull();
      expect(container.textContent).toContain("用當時填的 Email");
      for (const hidden of ["重新購買", "下午3:06", "稍後再重新整理"]) expect(container.textContent).not.toContain(hidden);
    });

    it("promises no new purchase when the server names no time for it", async () => {
      await openWithSavedOrder(answer());
      expect(container.textContent).toContain("用當時填的 Email");
      expect(container.textContent).not.toContain("重新購買");
    });
  });

  describe("a saved order of the same product opened from another page (review m-2)", () => {
    async function openElsewhere(...responses: unknown[]) {
      // Ordered on a funnel page: only the product's key is shared with this path.
      window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
      saveCheckoutRecoveryRecord(window.sessionStorage, "/lp/shop/pay/checkout", { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
      const fetchMock = vi.fn();
      for (const response of responses) fetchMock.mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetchMock);
      await act(async () => { root.render(<CommerceCheckoutEntry current={{ vendorId: "vendor-1", productId: "product-1", productName: "商品", fulfillmentType: "digital" }} />); });
      return fetchMock;
    }

    it("asks about that order first and replaces its key only after the buyer confirms", async () => {
      const fetchMock = await openElsewhere(confirming(true), confirming(true));
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ vendorId: "vendor-1", productId: "product-1", idempotencyKey: key });
      expect(container.querySelector("[data-recovery]")).toBeNull();
      await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
      await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
      expect(savedKey()).toBeNull();
      expect(container.querySelector('[data-recovery="false"]')).not.toBeNull();
    });

    it("keeps blocking while that order has evidence of a payment", async () => {
      await openElsewhere(confirming(false));
      expect(container.textContent).toContain("正在確認付款結果，請先不要重複付款");
      expect(container.querySelector("button")).toBeNull();
      expect(savedKey()).toBe(key);
    });

    it("opens the normal form when that key never became an order", async () => {
      await openElsewhere({ ok: false, status: 404, json: async () => ({}) });
      expect(container.querySelector('[data-recovery="false"]')).not.toBeNull();
    });
  });

  describe("after confirming the repurchase on the result page or the order list (A21-06 M7)", () => {
    const nextKey = "223e4567-e89b-82d3-a456-426614174000";
    const otherKey = "323e4567-e89b-42d3-a456-426614174000";
    const order = { vendorId: "vendor-1", productId: "product-1", idempotencyKey: key };
    const allowed = { ok: false, status: 409, json: async () => ({ error: "x", code: "PAYMENT_CONFIRMING", repurchaseAllowed: true, repurchaseKey: nextKey }) };
    const notFound = { ok: false, status: 404, json: async () => ({}) };
    const asked = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).idempotencyKey);
    const markers = () => Object.keys(window.sessionStorage).filter((name) => name.startsWith("celebratedeal:checkout-repurchase:"));
    async function open({ saved = key as string | null, responses, strict = false, props = {} }: { saved?: string | null; responses: unknown[]; strict?: boolean; props?: { recoveryOnly?: boolean } }) {
      if (saved) window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), saved);
      const fetchMock = vi.fn();
      for (const response of responses) fetchMock.mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetchMock);
      const current = { ...product, ...props };
      const page = <CommerceCheckoutEntry current={current} />;
      await act(async () => { root.render(strict ? <StrictMode>{page}</StrictMode> : page); });
      return fetchMock;
    }
    const form = () => container.querySelector('[data-recovery="false"]');

    it.each([["the tab that made the order", key], ["a tab that never saw it", null]])("opens the form without asking the same question again in %s", async (_label, saved) => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      const fetchMock = await open({ saved, responses: [allowed, notFound] });
      expect(form()).not.toBeNull();
      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
      // The server was asked about the old order now, then whether another tab already replaced it.
      expect(asked(fetchMock)).toEqual([key, nextKey]);
      expect(savedKey()).toBe(nextKey);
      expect(markers()).toEqual([]);
    });

    it("works when React mounts the page twice", async () => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      await open({ responses: [allowed, allowed, notFound], strict: true });
      expect(form()).not.toBeNull();
      expect(savedKey()).toBe(nextKey);
    });

    it.each([
      ["the order was just paid", finished, "可能已付款完成", "確認後開始新訂單"],
      ["a payment is on its way", confirming(false), "請先不要重複付款", undefined],
    ])("shows the order instead of a form when %s", async (_label, response, text, action) => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      await open({ responses: [response] });
      expect(form()).toBeNull();
      expect(container.textContent).toContain(text);
      if (action) expect(buttonNamed(action)).toBeTruthy();
      else expect(container.querySelector("button")).toBeNull();
      expect(savedKey()).toBe(key);
      expect(markers()).toEqual([]);
    });

    it("counts once: a reload asks again", async () => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      await open({ responses: [allowed, { ok: false, status: 503, json: async () => ({}) }] });
      // The second question got no answer: nothing was started and the old order is kept.
      expect(container.textContent).toContain("暫時無法確認原訂單");
      expect(savedKey()).toBe(key);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(allowed));
      await act(async () => { buttonNamed("重新檢查付款狀態")!.click(); });
      expect(form()).toBeNull();
      expect(buttonNamed("我確定還沒付款，重新購買")).toBeTruthy();
    });

    it("survives a first lookup without an answer", async () => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      await open({ saved: null, responses: [{ ok: false, status: 503, json: async () => ({}) }, allowed, notFound] });
      expect(container.textContent).toContain("暫時無法確認原訂單");
      await act(async () => { buttonNamed("重新檢查付款狀態")!.click(); });
      expect(form()).not.toBeNull();
      expect(savedKey()).toBe(nextKey);
    });

    it.each([
      ["another order", { ...order, idempotencyKey: otherKey }, 0],
      ["this order, long ago", order, REPURCHASE_CONFIRMATION_TTL_MS],
      ["this order, in the future", order, -60_000],
    ])("asks as usual after confirming %s", async (_label, confirmed, age) => {
      saveRepurchaseConfirmation(window.sessionStorage, confirmed, Date.now() - age);
      const fetchMock = await open({ responses: [allowed] });
      expect(form()).toBeNull();
      expect(buttonNamed("我確定還沒付款，重新購買")).toBeTruthy();
      expect(asked(fetchMock)).toEqual([key]);
      expect(markers()).toEqual([]);
    });

    it("lets no address skip the question", async () => {
      window.history.replaceState({}, "", `/checkout/vendor-1/product-1?resume=1&repurchase=1&confirmed=1&repurchaseKey=${nextKey}`);
      await open({ responses: [allowed] });
      expect(form()).toBeNull();
      expect(buttonNamed("我確定還沒付款，重新購買")).toBeTruthy();
    });

    it("starts nothing without stock and keeps the order", async () => {
      saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
      await open({ responses: [allowed], props: { recoveryOnly: true } });
      expect(container.querySelector("[data-recovery]")).toBeNull();
      expect(container.textContent).toContain("目前沒有庫存");
      expect(savedKey()).toBe(key);
    });

    it.each([["is still payable", { ok: true, status: 200, json: async () => ({ vendorId: "vendor-1", productId: "product-1", productName: "原商品", fulfillmentType: "digital", customCheckoutFields: [],
      priceCents: 1200, currency: "TWD", initialOrderBumpSelected: false }) }, "已找到原本的待付款訂單"], ["is over", finished, "可能已付款完成"]])(
      "shows the replacement another tab already made when it %s, from the button on this page too", async (_label, replacement, text) => {
        const fetchMock = await open({ responses: [allowed, allowed, replacement] });
        await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
        await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
        expect(asked(fetchMock)).toEqual([key, key, nextKey]);
        expect(form()).toBeNull();
        expect(container.textContent).toContain(text);
        expect(savedKey()).toBe(nextKey);
        expect(readCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname)).toMatchObject({ idempotencyKey: nextKey });
      });
  });

  it("gives up a lookup that never answers and starts no new order (review n-4)", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = await openWithSavedOrder(confirming(true));
      fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
      await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
      expect(container.textContent).toContain("正在檢查");
      // The confirmed button is gone; focus waits on the checkout content.
      expect(container.contains(document.activeElement)).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(container.textContent).toContain("暫時無法確認原訂單");
      expect(savedKey()).toBe(key);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts nothing when a payment showed up between opening the page and confirming (PAY-09)", async () => {
    await openWithSavedOrder(confirming(true), confirming(false));
    await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
    await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
    expect(container.textContent).toContain("正在確認付款結果，請先不要重複付款");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[data-recovery]")).toBeNull();
    expect(savedKey()).toBe(key);
  });

  it("starts nothing when the state cannot be read again after confirming (PAY-09)", async () => {
    await openWithSavedOrder(confirming(true), { ok: false, status: 503, json: async () => ({}) });
    await act(async () => { buttonNamed("我確定還沒付款，重新購買")!.click(); });
    await act(async () => { buttonNamed("還沒付款，重新購買")!.click(); });
    expect(container.textContent).toContain("暫時無法確認原訂單");
    expect(container.querySelector("[data-recovery]")).toBeNull();
    expect(savedKey()).toBe(key);
  });

  it.each([false, undefined, "true"])("offers no new order unless the server allows it (repurchaseAllowed %s, PAY-09)", async (repurchaseAllowed) => {
    await openWithSavedOrder(confirming(repurchaseAllowed));
    expect(container.textContent).toContain("正在確認付款結果，請先不要重複付款");
    expect(container.querySelector('a[href="/support/requests"]')).toBeTruthy();
    expect(container.querySelector('a[href="/support/orders"]')).toBeTruthy();
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[data-recovery]")).toBeNull();
  });

  it("loads the original fields for a pending recovery instead of the edited catalog fields", async () => {
    window.sessionStorage.setItem(checkoutIdempotencyStorageKey("vendor-1", "product-1"), key);
    saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, {
      vendorId: "vendor-1", productId: "product-1", idempotencyKey: key,
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        vendorId: "vendor-1", productId: "product-1", productName: "原商品",
        fulfillmentType: "physical", customCheckoutFields: [{ key: "engraving", label: "原刻字", type: "text", required: true }],
        priceCents: 1200, currency: "TWD", initialOrderBumpSelected: false,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(<CommerceCheckoutEntry current={{
        vendorId: "vendor-1", productId: "product-1", productName: "新商品", fulfillmentType: "physical",
        priceCents: 2400, currency: "TWD",
        customCheckoutFields: [{ key: "message", label: "新欄位", type: "text", required: true }],
      }} summary={{ vendorName: "新商家", description: "新的商品敘述" }} />);
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/payments/checkout/recovery", expect.objectContaining({ method: "POST" }));
    expect(container.textContent).toContain("原商品:原刻字");
    expect(container.textContent).not.toContain("新商品:新欄位");
    expect(container.textContent).toContain("$12");
    expect(container.textContent).not.toContain("$24");
    expect(container.textContent).not.toContain("新的商品敘述");
    expect(container.querySelector('[data-recovery="true"]')).not.toBeNull();
  });

  it("never shows a new checkout form for a stopped product without a saved key", async () => {
    await act(async () => { root.render(<CommerceCheckoutEntry />); });
    expect(container.textContent).toContain("無法建立新訂單");
    expect(container.querySelector("[data-recovery]")).toBeNull();
  });
});
