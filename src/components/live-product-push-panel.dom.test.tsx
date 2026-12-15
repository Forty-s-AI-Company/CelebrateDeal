// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveProductPushHostState } from "@/lib/live-product-push-contract";
import { LiveProductPushPanel } from "./live-product-push-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: LiveProductPushHostState = {
  liveId: "live-1", liveStatus: "live", pushAvailable: true, pushedLiveProductId: null, pushedAt: null, cardSize: "small",
  purchaseBroadcast: { enabled: true, showOnMobile: true },
  products: [
    { liveProductId: "lp-a", productId: "p-a", name: "商品 A", imageUrl: null, priceCents: 120_000, compareAtCents: 200_000, currency: "TWD", offerLabel: "直播限定", pushable: true },
    { liveProductId: "lp-b", productId: "p-b", name: "商品 B", imageUrl: null, priceCents: 50_000, compareAtCents: null, currency: "TWD", offerLabel: null, pushable: false },
  ],
};
const ok = (state: LiveProductPushHostState) => new Response(JSON.stringify({ state }), { status: 200, headers: { "content-type": "application/json" } });
const fetchMock = vi.fn<typeof fetch>();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(mode?: "full" | "settings") {
  await act(async () => { root.render(<LiveProductPushPanel liveId="live-1" mode={mode} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}
const buttons = () => [...container.querySelectorAll("button")];
const button = (label: string) => buttons().find(item => item.textContent?.includes(label) || item.getAttribute("aria-label")?.includes(label));
const lastBody = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1]!.body));

describe("LiveProductPushPanel", () => {
  it("lists visible products with checkout price, original price and offer label; unsellable products cannot be pushed", async () => {
    fetchMock.mockResolvedValue(ok(base));
    await mount();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/live-product-push/host?liveId=live-1");
    expect(container.textContent).toContain("NT$1,200");
    expect(container.textContent).toContain("NT$2,000");
    expect(container.textContent).toContain("直播限定");
    expect(container.textContent).toContain("目前無法販售");
    expect(button("推送「商品 B」")?.disabled).toBe(true);
    // Every control is a plain button, never a form submit.
    expect(buttons().every(item => item.type === "button")).toBe(true);
  });

  it("pushes, marks the pushed product and offers retract", async () => {
    fetchMock.mockResolvedValueOnce(ok(base)).mockResolvedValueOnce(ok({ ...base, pushedLiveProductId: "lp-a", pushedAt: "2026-12-16T01:00:00.000Z" }));
    await mount();
    await act(async () => { button("推送「商品 A」")!.click(); });
    expect(fetchMock.mock.calls.at(-1)![0]).toBe("/api/live-product-push/host");
    expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: "POST", headers: { "x-celebratedeal-client": "web" } });
    expect(lastBody()).toEqual({ action: "push", liveProductId: "lp-a", liveId: "live-1" });
    expect(container.textContent).toContain("推送中");
    expect(container.querySelector("[role=status]")?.textContent).toContain("已推送「商品 A」");
    fetchMock.mockResolvedValueOnce(ok(base));
    await act(async () => { button("收回商品卡")!.click(); });
    expect(lastBody()).toEqual({ action: "retract", liveId: "live-1" });
    expect(button("收回商品卡")).toBeUndefined();
  });

  it("switches the card size and the purchase ticker settings", async () => {
    fetchMock.mockResolvedValueOnce(ok(base)).mockResolvedValueOnce(ok({ ...base, cardSize: "large" }));
    await mount("settings");
    expect(container.textContent).not.toContain("商品 A");
    expect(button("小卡")?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { button("大卡")!.click(); });
    expect(lastBody()).toEqual({ action: "settings", cardSize: "large", liveId: "live-1" });
    expect(button("大卡")?.getAttribute("aria-pressed")).toBe("true");
    fetchMock.mockResolvedValueOnce(ok({ ...base, cardSize: "large", purchaseBroadcast: { enabled: false, showOnMobile: true } }));
    const [enabled] = [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    await act(async () => { enabled!.click(); });
    expect(lastBody()).toEqual({ action: "settings", purchaseBroadcastEnabled: false, liveId: "live-1" });
    const mobile = container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1]!;
    expect(mobile.disabled).toBe(true);
  });

  it("shows the server's refusal and keeps the previous state", async () => {
    fetchMock.mockResolvedValueOnce(ok(base)).mockResolvedValueOnce(new Response(JSON.stringify({ error: "這個商品不在本場可見商品中，無法推送。" }), { status: 404 }));
    await mount();
    await act(async () => { button("推送「商品 A」")!.click(); });
    expect(container.querySelector("[role=alert]")?.textContent).toContain("無法推送");
    expect(container.textContent).not.toContain("推送中");
  });

  it("disables pushing on an ended live", async () => {
    fetchMock.mockResolvedValue(ok({ ...base, liveStatus: "ended", pushAvailable: false }));
    await mount();
    expect(container.textContent).toContain("活動已結束，無法推送商品。");
    expect(button("推送「商品 A」")?.disabled).toBe(true);
  });
});
