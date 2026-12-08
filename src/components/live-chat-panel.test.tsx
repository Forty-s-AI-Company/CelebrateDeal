import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ScheduledRuntimeMessage, ViewerRuntimeMessage } from "@/lib/live-chat-contract";
import { applyViewerUpdate, isRetryableChatStatus, LiveChatPanel, mergeViewerMessages, parseChatListPayload, parseViewerRuntimeMessage, postErrorMessage, sortScheduledMessages } from "./live-chat-panel";

const viewer = (id: string, createdAt: string, body = id): ViewerRuntimeMessage => ({
  id,
  source: "viewer",
  createdAt,
  body,
  actor: { name: "已驗證觀眾" },
});

const scheduled = (id: string, triggerSec: number): ScheduledRuntimeMessage => ({
  id,
  source: "scheduled",
  triggerSec,
  body: id,
  actor: { name: "官方助理", avatarUrl: null, label: null, presentationRole: "official" },
});

const audienceScheduled = (id: string, triggerSec: number): ScheduledRuntimeMessage => ({
  id,
  source: "scheduled",
  triggerSec,
  body: id,
  actor: { name: "小安", avatarUrl: null, label: null, presentationRole: "audience" },
});

describe("LiveChatPanel message contracts", () => {
  it("drops rows the merchant hid from the open list and keeps the rest", () => {
    const current = [viewer("a", "2026-01-01T00:00:01.000Z"), viewer("b", "2026-01-01T00:00:02.000Z")];
    const next = applyViewerUpdate(current, { messages: [viewer("c", "2026-01-01T00:00:03.000Z")], reset: false, hiddenIds: ["b"] });
    expect(next.map((message) => message.id)).toEqual(["a", "c"]);
    expect(applyViewerUpdate(current, { messages: [], reset: false, hiddenIds: [] })).toEqual(current);
    expect(applyViewerUpdate(current, { messages: [viewer("z", "2026-01-01T00:00:09.000Z")], reset: true, hiddenIds: ["z"] })).toEqual([]);
  });

  it("treats hiddenIds as removals only: a later empty delta never brings a hidden row back (A8-05)", () => {
    const shown = [viewer("m1", "2026-01-01T00:00:01.000Z"), viewer("m2", "2026-01-01T00:00:02.000Z")];
    const afterHide = applyViewerUpdate(shown, { messages: [], reset: false, hiddenIds: ["m1"] });
    expect(afterHide.map((message) => message.id)).toEqual(["m2"]);
    // The next incremental poll no longer lists m1 (outside the watermark window).
    const nextPoll = applyViewerUpdate(afterHide, { messages: [viewer("m3", "2026-01-01T00:00:03.000Z")], reset: false, hiddenIds: [] });
    expect(nextPoll.map((message) => message.id)).toEqual(["m2", "m3"]);
  });

  it("deduplicates a POST result when a late poll includes the same viewer message", () => {
    const posted = viewer("viewer-2", "2026-08-17T10:00:01.000Z", "剛剛送出");
    const merged = mergeViewerMessages(
      [viewer("viewer-1", "2026-08-17T10:00:00.000Z"), posted],
      [viewer("viewer-1", "2026-08-17T10:00:00.000Z"), posted],
    );

    expect(merged).toHaveLength(2);
    expect(merged.map((message) => message.id)).toEqual(["viewer-1", "viewer-2"]);
  });

  it("keeps viewer ordering stable by timestamp then id", () => {
    const ordered = mergeViewerMessages([], [
      viewer("b", "2026-08-17T10:00:00.000Z"),
      viewer("earlier", "2026-08-17T09:59:59.000Z"),
      viewer("a", "2026-08-17T10:00:00.000Z"),
    ]);

    expect(ordered.map((message) => message.id)).toEqual(["earlier", "a", "b"]);
  });

  it("keeps scheduled messages separate and ordered by trigger second then id", () => {
    expect(sortScheduledMessages([scheduled("b", 20), scheduled("late", 21), scheduled("a", 20)]).map((message) => message.id))
      .toEqual(["a", "b", "late"]);
  });

  it("maps retryable, keyword, and ambiguous post outcomes to actionable text", () => {
    expect(postErrorMessage("keyword")).toContain("修改");
    expect(postErrorMessage("rate_limited")).toContain("太快");
    expect(postErrorMessage("retryable")).toContain("重試");
    expect(postErrorMessage("generic")).toContain("確認");
    expect(isRetryableChatStatus(429)).toBe(true);
    expect(isRetryableChatStatus(503)).toBe(true);
    expect(isRetryableChatStatus(409)).toBe(false);
  });

  it("accepts only server-projected viewer messages and never treats scripts as viewer posts", () => {
    const message = viewer("viewer-1", "2026-08-17T10:00:00.000Z");
    expect(parseViewerRuntimeMessage(message)).toEqual(message);
    expect(parseViewerRuntimeMessage(scheduled("script-1", 0))).toBeNull();
    expect(parseChatListPayload({
      messages: [message],
      viewer: { canPost: true, displayName: "已驗證觀眾", reason: null },
    })).toEqual({
      messages: [message],
      viewer: { canPost: true, displayName: "已驗證觀眾", reason: null },
    });
    expect(parseChatListPayload({
      messages: [scheduled("script-1", 0)],
      viewer: { canPost: true, displayName: "已驗證觀眾", reason: null },
    })).toBeNull();
  });

  it("renders scripted messages as plain chat without official, audience or script badges", () => {
    const html = renderToStaticMarkup(
      <LiveChatPanel
        enabled={false}
        admissionStatus="admitted"
        vendorId="vendor-1"
        liveId="live-1"
        scheduledMessages={[scheduled("script-1", 0), audienceScheduled("audience-1", 1)]}
      />,
    );

    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("官方助理");
    expect(html).toContain("小安");
    expect(html).not.toContain(">官方<");
    expect(html).not.toContain("一般觀眾");
    expect(html).not.toContain("amber-300");
    expect(html).not.toContain("預設腳本");
    expect(html).not.toContain("<textarea");
  });

  it("keeps the composer visibly disabled until admission is ready", () => {
    const html = renderToStaticMarkup(
      <LiveChatPanel
        enabled
        admissionStatus="checking"
        vendorId="vendor-1"
        liveId="live-1"
        scheduledMessages={[]}
      />,
    );

    expect(html).toContain("直播連線尚未就緒");
    expect(html).toContain("<textarea");
    expect(html).toContain("disabled");
    expect(html).toContain("min-h-11");
  });

  it("shows a merchant-written label but never invents one", () => {
    const labelled: ScheduledRuntimeMessage = { ...scheduled("labelled", 0), actor: { name: "小編", avatarUrl: null, label: "品牌顧問", presentationRole: "official" } };
    const html = renderToStaticMarkup(
      <LiveChatPanel enabled={false} admissionStatus="admitted" vendorId="vendor-1" liveId="live-1" scheduledMessages={[labelled]} />,
    );
    expect(html).toContain("品牌顧問");
  });

  it("uses a neutral empty state once the session has started", () => {
    const waiting = renderToStaticMarkup(
      <LiveChatPanel enabled admissionStatus="admitted" vendorId="vendor-1" liveId="live-1" scheduledMessages={[]} />,
    );
    const started = renderToStaticMarkup(
      <LiveChatPanel enabled admissionStatus="admitted" vendorId="vendor-1" liveId="live-1" scheduledMessages={[]} started />,
    );
    expect(waiting).toContain("直播開始後，留言會顯示在這裡。");
    expect(started).not.toContain("直播開始後");
    expect(started).toContain("目前還沒有留言。");
  });
});
