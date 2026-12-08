// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ hide: vi.fn() }));
vi.mock("@/app/actions/live-chat-moderation-actions", () => ({ setLiveChatMessageHiddenAction: mocks.hide }));

import { fetchLiveChatModeration, LIVE_CHAT_MODERATION_REFRESH_MS, LIVE_CHAT_MODERATION_WAITING_REFRESH_MS, LiveChatModeration } from "./live-chat-moderation";

const initialMessages = [
  { id: "m1", authorName: "小安", body: "你好", status: "visible" as const, createdAt: "2026-12-01T00:00:00.000Z" },
  { id: "m2", authorName: "小明", body: "廣告", status: "hidden" as const, createdAt: "2026-12-01T00:01:00.000Z" },
];

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  mocks.hide.mockReset();
  setVisibility("visible");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const items = () => [...container.querySelectorAll<HTMLElement>('[data-testid="live-chat-moderation-item"]')];
const render = (initialPhase: "waiting" | "open" | "over" = "open") => act(async () => root.render(<LiveChatModeration liveId="live-1" csrfToken="token" initialMessages={initialMessages} initialPhase={initialPhase} />));
const tick = (ms = LIVE_CHAT_MODERATION_REFRESH_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("LiveChatModeration", () => {
  it("offers hide on visible rows and unhide on hidden, greyed-out rows", async () => {
    await render();
    expect(container.textContent).toContain("觀眾留言管理");
    expect(items().map((item) => [item.dataset.status, item.querySelector("button")?.textContent])).toEqual([["visible", "隱藏"], ["hidden", "取消隱藏"]]);
    expect(items()[1].className).toContain("bg-slate-100");
    expect(items()[1].querySelector('input[name="hidden"]')?.getAttribute("value")).toBe("false");
    expect(items()[0].querySelector('input[name="hidden"]')?.getAttribute("value")).toBe("true");
  });

  it("flips the row as soon as the action reports success", async () => {
    mocks.hide.mockResolvedValue({ status: "success", message: "已隱藏。", messageId: "m1", hidden: true });
    await render();
    await act(async () => { items()[0].querySelector("button")!.click(); });
    expect(mocks.hide).toHaveBeenCalledTimes(1);
    expect(items()[0].dataset.status).toBe("hidden");
    expect(items()[0].querySelector("button")?.textContent).toBe("取消隱藏");
    expect(container.textContent).toContain("已隱藏。");
  });

  it("shows the action error and leaves the row alone", async () => {
    mocks.hide.mockResolvedValue({ status: "error", message: "找不到這則留言。" });
    await render();
    await act(async () => { items()[0].querySelector("button")!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("找不到這則留言。");
    expect(items()[0].dataset.status).toBe("visible");
  });

  it("replaces the list with the server's rows on each poll", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "open", messages: [{ ...initialMessages[0], status: "hidden" }] }) });
    await render();
    await tick();
    expect(fetchMock).toHaveBeenCalledWith("/api/live-chat/moderation?liveId=live-1", expect.objectContaining({ cache: "no-store" }));
    expect(items().map((item) => item.dataset.status)).toEqual(["hidden"]);
  });

  it("does not poll while the tab is in the background and polls again when it returns", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "open", messages: [] }) });
    setVisibility("hidden");
    await render();
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    setVisibility("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("slows down to 30 seconds when the room closes and speeds up again once it opens", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "waiting", messages: [] }) });
    await render();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("聊天室尚未開放");
    expect(items()).toHaveLength(2);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(LIVE_CHAT_MODERATION_WAITING_REFRESH_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "open", messages: [initialMessages[0]] }) });
    await tick(LIVE_CHAT_MODERATION_WAITING_REFRESH_MS);
    expect(container.textContent).not.toContain("聊天室尚未開放");
    expect(items()).toHaveLength(1);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("starts in the waiting message and slow polling when the room is not open yet", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "waiting", messages: [] }) });
    await render("waiting");
    expect(container.textContent).toContain("聊天室尚未開放");
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    await tick(LIVE_CHAT_MODERATION_WAITING_REFRESH_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops for good once the Live is over without a replay", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "over", messages: initialMessages }) });
    await render();
    await tick();
    expect(container.textContent).toContain("聊天室已結束");
    await tick(LIVE_CHAT_MODERATION_WAITING_REFRESH_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows a notice instead of navigating when the session has expired", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    await render();
    await tick();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("登入已過期");
    expect(items()).toHaveLength(2);
  });
});

describe("fetchLiveChatModeration", () => {
  it("maps 401, 403, server errors and network failures to notices", async () => {
    for (const status of [401, 403]) {
      expect(await fetchLiveChatModeration("l", (async () => ({ ok: false, status })) as unknown as typeof fetch)).toEqual({ notice: expect.stringContaining("登入已過期") });
    }
    expect(await fetchLiveChatModeration("l", (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch)).toEqual({ notice: expect.stringContaining("讀取失敗") });
    expect(await fetchLiveChatModeration("l", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toEqual({ notice: expect.stringContaining("讀取失敗") });
  });
});
