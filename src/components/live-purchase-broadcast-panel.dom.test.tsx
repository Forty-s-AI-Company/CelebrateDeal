// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LivePurchaseBroadcastPanel,
  mergePurchaseToasts,
  PURCHASE_TOAST_DURATION_MS,
  PURCHASE_TOAST_LIMIT,
  purchaseToastDismissKey,
} from "./live-purchase-broadcast-panel";

// Synthetic, already-masked cards in the public DTO shape; ids are 64 hex chars.
const card = (index: number, secondsAgo = index * 60) => ({
  id: index.toString(16).padStart(64, "0"),
  buyerMaskedName: `測*${index}`,
  productName: `合成商品${index}`,
  secondsAgo,
});

let container: HTMLDivElement;
let root: Root;
let responses: Array<{ broadcasts: ReturnType<typeof card>[] }>;
const fetchMock = vi.fn();

async function mount(props: Partial<Parameters<typeof LivePurchaseBroadcastPanel>[0]> = {}) {
  await act(async () => {
    root.render(<LivePurchaseBroadcastPanel vendorId="vendor-1" liveId="live-1" onAdmissionInvalid={vi.fn()} {...props} />);
  });
  // Initial read is scheduled on a zero timeout.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

const toasts = () => [...container.querySelectorAll("li[data-purchase-toast]")];

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.sessionStorage.clear();
  responses = [];
  fetchMock.mockReset().mockImplementation(async () => ({
    ok: true, status: 200, json: async () => responses.shift() ?? { broadcasts: [] },
  }));
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("mergePurchaseToasts", () => {
  it("puts unseen cards on top and keeps at most three", () => {
    const first = mergePurchaseToasts([], [card(1), card(2)], new Set(), "s", 0);
    const next = mergePurchaseToasts(first, [card(3), card(4), card(1)], new Set([card(1).id, card(2).id]), "s", 10);
    expect(next.map((toast) => toast.card.id)).toEqual([card(3).id, card(4).id, card(1).id]);
    expect(next).toHaveLength(PURCHASE_TOAST_LIMIT);
  });

  it("adds nothing when every card was already shown", () => {
    const current = mergePurchaseToasts([], [card(1)], new Set(), "s", 0);
    expect(mergePurchaseToasts(current, [card(1)], new Set([card(1).id]), "s", 5)).toBe(current);
  });
});

describe("LivePurchaseBroadcastPanel notices", () => {
  it("shows at most three real notices, newest first, worded from the API fields only", async () => {
    responses.push({ broadcasts: [card(1, 30), card(2, 180), card(3, 300), card(4, 600)] });
    await mount();

    const items = toasts();
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toBe("測*1 剛買了 合成商品1・剛剛");
    expect(items[1]?.textContent).toBe("測*2 剛買了 合成商品2・3 分鐘前");
    expect(container.textContent).not.toContain("合成商品4");
    const aside = container.querySelector("aside");
    expect(aside?.getAttribute("aria-label")).toBe("本場近期購買");
    expect(aside?.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/live-purchase-broadcasts?vendorId=vendor-1&liveId=live-1", expect.objectContaining({ cache: "no-store" }));
  });

  it("lets each notice fade out after its display time and stacks new purchases on top", async () => {
    responses.push({ broadcasts: [card(1)] });
    await mount();
    expect(toasts()).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(PURCHASE_TOAST_DURATION_MS); });
    expect(toasts()).toHaveLength(0);

    // The next poll (every 15 s) brings a new purchase; the old one is not repeated.
    responses.push({ broadcasts: [card(5, 10), card(1)] });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000 - PURCHASE_TOAST_DURATION_MS + 10); });
    expect(toasts().map((item) => item.textContent)).toEqual(["測*5 剛買了 合成商品5・剛剛"]);
  });

  it("closes for the rest of the visit and stores only a flag", async () => {
    responses.push({ broadcasts: [card(1)] });
    await mount();
    const close = [...container.querySelectorAll("button")].find((button) => button.textContent === "關閉下單通知");
    if (!close) throw new Error("Expected close button");
    await act(async () => { close.click(); });

    expect(container.querySelector("aside")).toBeNull();
    expect(window.sessionStorage.getItem(purchaseToastDismissKey("live-1"))).toBe("1");
    expect(window.sessionStorage.length).toBe(1);

    // Re-mounting in the same visit keeps it closed and does not poll.
    fetchMock.mockClear();
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await mount();
    expect(container.querySelector("aside")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not read or render when disabled", async () => {
    await mount({ enabled: false });
    expect(container.innerHTML).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hides on phone widths when showOnMobile is false", async () => {
    responses.push({ broadcasts: [card(1)] });
    await mount({ showOnMobile: false });
    const aside = container.querySelector("aside");
    expect(aside?.className).toContain("max-sm:hidden");
    expect(aside?.getAttribute("data-show-on-mobile")).toBe("false");

    await act(async () => { root.render(<LivePurchaseBroadcastPanel vendorId="vendor-1" liveId="live-1" onAdmissionInvalid={vi.fn()} />); });
    expect(container.querySelector("aside")?.className).not.toContain("max-sm:hidden");
  });

  it("clears notices and reports when admission is no longer valid", async () => {
    const onAdmissionInvalid = vi.fn();
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 403, json: async () => ({}) }));
    await mount({ onAdmissionInvalid });
    expect(onAdmissionInvalid).toHaveBeenCalledOnce();
    expect(toasts()).toHaveLength(0);
    expect(container.textContent).toContain("暫時無法更新購買紀錄。");
  });
});
