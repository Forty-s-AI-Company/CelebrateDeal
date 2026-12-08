"use client";

import { useActionState, useEffect, useState } from "react";
import { setLiveChatMessageHiddenAction, type LiveChatModerationState } from "@/app/actions/live-chat-moderation-actions";
import { CSRF_FIELD_NAME } from "@/lib/csrf-constants";
import type { LiveChatModerationItem, LiveChatModerationSnapshot, LiveChatPhase } from "@/lib/live-chat-moderation";

const initialState: LiveChatModerationState = { status: "idle", message: "" };
export const LIVE_CHAT_MODERATION_REFRESH_MS = 5_000;
/** While the room is not open yet (or again) the panel only checks now and then. */
export const LIVE_CHAT_MODERATION_WAITING_REFRESH_MS = 30_000;

/** Reads one snapshot; the string is a notice for the merchant, never a redirect. */
export async function fetchLiveChatModeration(
  liveId: string,
  fetcher: typeof fetch = fetch,
): Promise<{ snapshot: LiveChatModerationSnapshot } | { notice: string }> {
  try {
    const response = await fetcher(`/api/live-chat/moderation?liveId=${encodeURIComponent(liveId)}`, {
      cache: "no-store",
      headers: { "x-celebratedeal-client": "web" },
    });
    if (response.status === 401 || response.status === 403) return { notice: "登入已過期或沒有權限，請重新整理頁面並重新登入後再管理留言。" };
    if (!response.ok) return { notice: "留言清單讀取失敗，稍後會自動重試。" };
    return { snapshot: await response.json() as LiveChatModerationSnapshot };
  } catch {
    return { notice: "留言清單讀取失敗，稍後會自動重試。" };
  }
}

export function LiveChatModeration({
  liveId,
  csrfToken,
  initialMessages,
  initialPhase = "open",
}: {
  liveId: string;
  csrfToken: string;
  initialMessages: LiveChatModerationItem[];
  initialPhase?: LiveChatPhase;
}) {
  const [messages, setMessages] = useState(initialMessages);
  const [phase, setPhase] = useState<LiveChatPhase>(initialPhase);
  const [notice, setNotice] = useState<string | null>(null);
  const [state, action, pending] = useActionState(setLiveChatMessageHiddenAction, initialState);

  // Reflect a finished hide/unhide right away; the periodic read then confirms it.
  const [appliedState, setAppliedState] = useState(state);
  if (state !== appliedState) {
    setAppliedState(state);
    if (state.status === "success" && state.messageId) {
      const nextStatus = state.hidden ? "hidden" : "visible";
      setMessages((current) => current.map((item) => (item.id === state.messageId ? { ...item, status: nextStatus } : item)));
    }
  }

  useEffect(() => {
    if (phase === "over") return;
    let active = true;
    const refresh = async () => {
      if (document.visibilityState === "hidden") return;
      const result = await fetchLiveChatModeration(liveId);
      if (!active) return;
      if ("notice" in result) {
        setNotice(result.notice);
        return;
      }
      setNotice(null);
      setPhase(result.snapshot.phase);
      if (result.snapshot.phase === "open" || result.snapshot.phase === "over") setMessages(result.snapshot.messages);
    };
    const timer = window.setInterval(
      () => void refresh(),
      phase === "open" ? LIVE_CHAT_MODERATION_REFRESH_MS : LIVE_CHAT_MODERATION_WAITING_REFRESH_MS,
    );
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [liveId, phase]);

  return (
    <section className="mb-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="live-chat-moderation-title">
      <h2 id="live-chat-moderation-title" className="text-lg font-black text-slate-950">觀眾留言管理</h2>
      <p className="mt-1 text-sm text-slate-600">顯示最新 50 則觀眾留言。隱藏後，觀眾端會在稍後的更新中移除這則留言；隨時可以取消隱藏。封鎖名單與關鍵字只擋之後的新留言。</p>
      {phase === "waiting" || phase === "draft" ? <p role="status" className="mt-2 text-sm font-semibold text-slate-700">聊天室尚未開放，開放後這裡會自動出現留言。</p> : null}
      {phase === "over" ? <p role="status" className="mt-2 text-sm font-semibold text-slate-700">聊天室已結束，清單不再自動更新。</p> : null}
      {notice ? <p role="alert" className="mt-2 text-sm font-semibold text-red-700">{notice}</p> : null}
      {state.message ? (
        <p role={state.status === "error" ? "alert" : "status"} className={`mt-2 text-sm font-semibold ${state.status === "error" ? "text-red-700" : "text-emerald-700"}`}>{state.message}</p>
      ) : null}
      {messages.length === 0 ? <p className="mt-3 text-sm text-slate-500">目前還沒有觀眾留言。</p> : (
        <ul className="mt-3 grid gap-2">
          {messages.map((message) => {
            const hidden = message.status === "hidden";
            return (
              <li key={message.id} data-testid="live-chat-moderation-item" data-status={message.status} className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border p-3 text-sm ${hidden ? "border-slate-200 bg-slate-100 text-slate-500" : "border-slate-200 bg-white text-slate-900"}`}>
                <div className="min-w-0 flex-1">
                  <p className={`break-words font-semibold ${hidden ? "line-through" : ""}`}>{message.body}</p>
                  <p className="mt-1 text-xs text-slate-500">{message.authorName} · {new Date(message.createdAt).toLocaleString("zh-TW")}{hidden ? " · 已隱藏" : ""}</p>
                </div>
                <form action={action}>
                  <input type="hidden" name={CSRF_FIELD_NAME} value={csrfToken} />
                  <input type="hidden" name="liveId" value={liveId} />
                  <input type="hidden" name="messageId" value={message.id} />
                  <input type="hidden" name="hidden" value={hidden ? "false" : "true"} />
                  <button type="submit" disabled={pending} className="inline-flex min-h-11 items-center rounded-xl border border-slate-300 bg-white px-4 font-bold text-slate-800 disabled:opacity-50">
                    {hidden ? "取消隱藏" : "隱藏"}
                  </button>
                </form>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
