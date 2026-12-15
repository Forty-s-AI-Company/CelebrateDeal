// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_PRODUCT_PUSH_POLL_MS, LIVE_PRODUCT_PUSH_REQUEST_TIMEOUT_MS, useLiveProductPush, type LiveProductPushView } from "./use-live-product-push";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pushed = { liveProductId: "lp-1", productId: "product-1", name: "直播商品", imageUrl: null, priceCents: 1200, compareAtCents: 2000, currency: "TWD", offerLabel: "限時", pushedAt: "2026-12-16T01:00:00.000Z" };
const payload = { pushed, cardSize: "large", purchaseBroadcast: { enabled: true, showOnMobile: false } };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;
let latest: LiveProductPushView | null = null;
let visibility: DocumentVisibilityState = "visible";
const fetchMock = vi.fn<typeof fetch>();

type ProbeProps = { vendorId?: string; liveId?: string; enabled?: boolean; onAdmissionInvalid?: () => void };
const record = (view: LiveProductPushView) => { latest = view; };
function Probe(props: ProbeProps & { onView: (view: LiveProductPushView) => void }) {
  const view = useLiveProductPush({ vendorId: props.vendorId ?? "vendor-1", liveId: props.liveId ?? "live-1", enabled: props.enabled, onAdmissionInvalid: props.onAdmissionInvalid });
  const { onView } = props;
  useEffect(() => { onView(view); }, [onView, view]);
  return null;
}
async function render(props: ProbeProps = {}) { await act(async () => root.render(<Probe {...props} onView={record} />)); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  latest = null;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useLiveProductPush", () => {
  it("polls the viewer API with the client header and exposes the parsed state", async () => {
    fetchMock.mockResolvedValue(ok(payload));
    await render();
    expect(latest?.status).toBe("loading");
    expect(latest?.cardSize).toBe("small");
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/live-product-push?vendorId=vendor-1&liveId=live-1");
    expect(init).toMatchObject({ headers: { "X-CelebrateDeal-Client": "web" }, credentials: "same-origin", cache: "no-store" });
    expect(latest).toEqual({ status: "ready", ...payload });
    // A retract arrives on the next poll.
    fetchMock.mockResolvedValue(ok({ ...payload, pushed: null }));
    await advance(LIVE_PRODUCT_PUSH_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latest?.pushed).toBeNull();
  });

  it("does nothing until enabled", async () => {
    fetchMock.mockResolvedValue(ok(payload));
    await render({ enabled: false });
    await advance(LIVE_PRODUCT_PUSH_POLL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(latest).toMatchObject({ status: "idle", pushed: null, purchaseBroadcast: { enabled: true, showOnMobile: true } });
    await render({ enabled: true });
    await advance(0);
    expect(latest?.status).toBe("ready");
  });

  it("clears the card and reports lost admission on 401/403", async () => {
    const onAdmissionInvalid = vi.fn();
    fetchMock.mockResolvedValueOnce(ok(payload)).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await render({ onAdmissionInvalid });
    await advance(0);
    expect(latest?.pushed).not.toBeNull();
    await advance(LIVE_PRODUCT_PUSH_POLL_MS);
    expect(onAdmissionInvalid).toHaveBeenCalledTimes(1);
    expect(latest).toMatchObject({ status: "unavailable", pushed: null, cardSize: "small" });
  });

  it("stops polling after 401/403 and resumes only when enabled goes false then true", async () => {
    const onAdmissionInvalid = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await render({ onAdmissionInvalid });
    await advance(0);
    expect(onAdmissionInvalid).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(LIVE_PRODUCT_PUSH_POLL_MS * 3);
    visibility = "hidden";
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAdmissionInvalid).toHaveBeenCalledTimes(1);
    expect(latest?.status).toBe("unavailable");
    await render({ enabled: false, onAdmissionInvalid });
    expect(latest?.status).toBe("idle");
    fetchMock.mockResolvedValue(ok(payload));
    await render({ enabled: true, onAdmissionInvalid });
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latest?.status).toBe("ready");
  });

  it("keeps the last card through a short outage, then clears it; a malformed answer counts as a failure", async () => {
    fetchMock.mockResolvedValueOnce(ok(payload))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(ok({ ...payload, extra: true }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    await render();
    await advance(0);
    await advance(LIVE_PRODUCT_PUSH_POLL_MS);
    expect(latest).toMatchObject({ status: "stale", pushed: { liveProductId: "lp-1" } });
    await advance(LIVE_PRODUCT_PUSH_POLL_MS);
    expect(latest).toMatchObject({ status: "stale", pushed: { liveProductId: "lp-1" } });
    await advance(LIVE_PRODUCT_PUSH_POLL_MS);
    expect(latest).toMatchObject({ status: "unavailable", pushed: null });
  });

  it("aborts a request that hangs and never overlaps requests", async () => {
    let aborted = false;
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); });
    }));
    await render();
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(LIVE_PRODUCT_PUSH_REQUEST_TIMEOUT_MS);
    expect(aborted).toBe(true);
    expect(latest?.status).toBe("unavailable");
  });

  it("pauses while the page is hidden and refreshes when it becomes visible", async () => {
    fetchMock.mockResolvedValue(ok(payload));
    await render();
    await advance(0);
    visibility = "hidden";
    await advance(LIVE_PRODUCT_PUSH_POLL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not show another live's answer after the scope changes and aborts on unmount", async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(async (_url, init) => { signals.push(init!.signal!); return ok(payload); });
    await render();
    await advance(0);
    expect(latest?.status).toBe("ready");
    fetchMock.mockImplementation((_url, init) => { signals.push(init!.signal!); return new Promise(() => {}); });
    await render({ liveId: "live-2" });
    expect(latest).toMatchObject({ status: "loading", pushed: null });
    await advance(0);
    expect(fetchMock.mock.calls.at(-1)![0]).toBe("/api/live-product-push?vendorId=vendor-1&liveId=live-2");
    await act(async () => root.unmount());
    expect(signals.at(-1)!.aborted).toBe(true);
    root = createRoot(container);
  });
});
