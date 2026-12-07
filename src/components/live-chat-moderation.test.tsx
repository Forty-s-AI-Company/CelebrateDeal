import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/actions/live-chat-moderation-actions", () => ({
  listLiveChatModerationMessagesAction: vi.fn(),
  setLiveChatMessageHiddenAction: vi.fn(),
}));

import { LiveChatModeration } from "./live-chat-moderation";

describe("LiveChatModeration", () => {
  it("offers hide on visible rows and unhide on hidden rows, which are greyed out", () => {
    const html = renderToStaticMarkup(
      <LiveChatModeration
        liveId="live-1"
        csrfToken="token"
        initialMessages={[
          { id: "m1", authorName: "小安", body: "你好", status: "visible", createdAt: "2026-12-01T00:00:00.000Z" },
          { id: "m2", authorName: "小明", body: "廣告", status: "hidden", createdAt: "2026-12-01T00:01:00.000Z" },
        ]}
      />,
    );
    expect(html).toContain("觀眾留言管理");
    expect(html).toMatch(/data-status="visible"[\s\S]*?你好[\s\S]*?>隱藏</);
    expect(html).toMatch(/data-status="hidden"[\s\S]*?bg-slate-100[\s\S]*?廣告[\s\S]*?>取消隱藏</);
    expect(html).toContain('name="hidden" value="true"');
    expect(html).toContain('name="hidden" value="false"');
  });

  it("shows an empty state", () => {
    expect(renderToStaticMarkup(<LiveChatModeration liveId="live-1" csrfToken="t" initialMessages={[]} />)).toContain("目前還沒有觀眾留言");
  });
});
