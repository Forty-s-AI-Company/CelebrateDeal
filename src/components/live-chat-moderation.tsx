"use client";

import { useActionState, useEffect, useState } from "react";
import {
  listLiveChatModerationMessagesAction,
  setLiveChatMessageHiddenAction,
  type LiveChatModerationItem,
  type LiveChatModerationState,
} from "@/app/actions/live-chat-moderation-actions";
import { CSRF_FIELD_NAME } from "@/lib/csrf-constants";

const initialState: LiveChatModerationState = { status: "idle", message: "" };
const REFRESH_MS = 5_000;

export function LiveChatModeration({
  liveId,
  csrfToken,
  initialMessages,
}: {
  liveId: string;
  csrfToken: string;
  initialMessages: LiveChatModerationItem[];
}) {
  const [messages, setMessages] = useState(initialMessages);
  const [state, action, pending] = useActionState(setLiveChatMessageHiddenAction, initialState);

  // Reflect a finished hide/unhide right away; the periodic refresh then confirms it.
  const [appliedState, setAppliedState] = useState(state);
  if (state !== appliedState) {
    setAppliedState(state);
    if (state.status === "success" && state.messageId) {
      const nextStatus = state.hidden ? "hidden" : "visible";
      setMessages((current) => current.map((item) => (item.id === state.messageId ? { ...item, status: nextStatus } : item)));
    }
  }

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const next = await listLiveChatModerationMessagesAction(liveId);
        if (!active) return;
        setMessages(next);
      } catch {
        // Keep the current list; the next tick retries.
      }
    };
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [liveId]);

  const shown = messages;

  return (
    <section className="mb-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" aria-labelledby="live-chat-moderation-title">
      <h2 id="live-chat-moderation-title" className="text-lg font-black text-slate-950">觀眾留言管理</h2>
      <p className="mt-1 text-sm text-slate-600">顯示最新 50 則觀眾留言。隱藏後，觀眾端下次更新時就會看不到；隨時可以取消隱藏。封鎖名單與關鍵字只擋之後的新留言。</p>
      {state.message ? (
        <p role={state.status === "error" ? "alert" : "status"} className={`mt-2 text-sm font-semibold ${state.status === "error" ? "text-red-700" : "text-emerald-700"}`}>{state.message}</p>
      ) : null}
      {shown.length === 0 ? <p className="mt-3 text-sm text-slate-500">目前還沒有觀眾留言。</p> : (
        <ul className="mt-3 grid gap-2">
          {shown.map((message) => {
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
