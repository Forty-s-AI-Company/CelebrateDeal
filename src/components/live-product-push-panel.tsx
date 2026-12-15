"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Card } from "@/components/ui";
import { formatCurrency } from "@/lib/format";
import type { LiveProductCardSize, LiveProductPushHostProduct, LiveProductPushHostState, LiveProductPushUnavailableReason } from "@/lib/live-product-push-contract";

const headers = { "Content-Type": "application/json", "x-celebratedeal-client": "web" };
/** Other hosts may push from another tab; refresh the list now and then while visible. */
export const LIVE_PRODUCT_PUSH_HOST_REFRESH_MS = 15_000;

type Command =
  | { action: "push"; liveProductId: string }
  | { action: "retract"; expectedLiveProductId: string }
  | { action: "settings"; cardSize?: LiveProductCardSize; purchaseBroadcastEnabled?: boolean; purchaseBroadcastShowOnMobile?: boolean };

const buttonBase = "inline-flex min-h-10 items-center justify-center rounded-lg px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50";
const primaryButton = `${buttonBase} bg-orange-600 text-white hover:bg-orange-700`;
const secondaryButton = `${buttonBase} border border-slate-300 bg-white text-slate-900 hover:bg-slate-50`;

const UNAVAILABLE_TEXT: Record<LiveProductPushUnavailableReason, string> = {
  ended: "活動已結束，無法推送商品。",
  evergreen: "常青場次每位觀眾的進度不同，無法即時推送商品。",
  fixed_sessions: "指定場次每場觀眾的進度不同，無法即時推送商品。",
};

/** A 409 from the server carries the latest state (for example another host changed the push). */
function conflictState(status: number, body: unknown): LiveProductPushHostState | null {
  if (status !== 409 || typeof body !== "object" || !body || !("state" in body)) return null;
  const { state } = body as { state: unknown };
  return typeof state === "object" && state !== null && Array.isArray((state as { products?: unknown }).products) ? state as LiveProductPushHostState : null;
}

function errorMessage(status: number, body: unknown) {
  const text = typeof body === "object" && body && "error" in body && typeof (body as { error: unknown }).error === "string" ? (body as { error: string }).error : null;
  if (status === 401 || status === 403) return text && status === 403 ? text : "登入已過期或沒有權限，請重新整理頁面並重新登入。";
  return text ?? "操作失敗，請稍後再試。";
}

/**
 * Host controls: push one product card to every viewer (a new push replaces
 * the old one), retract it, pick the card size, and switch the "recent
 * purchases" ticker. `mode="settings"` shows only the room settings (used on
 * the Live edit page); the full panel is on the host console
 * (/lives/[id]/chat) and the presenter page.
 */
export function LiveProductPushPanel({ liveId, mode = "full" }: { liveId: string; mode?: "full" | "settings" }) {
  const [state, setState] = useState<LiveProductPushHostState | null>(null);
  const [notice, setNotice] = useState<{ tone: "status" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const active = useRef(true);
  const busyRef = useRef(false);
  // Every request takes a number; a response that is no longer the latest
  // (a refresh sent before a command finished) is dropped.
  const requestSeq = useRef(0);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const seq = ++requestSeq.current;
    try {
      const response = await fetch(`/api/live-product-push/host?liveId=${encodeURIComponent(liveId)}`, { headers, cache: "no-store", credentials: "same-origin", signal });
      const body: unknown = await response.json().catch(() => null);
      if (!active.current || busyRef.current || seq !== requestSeq.current) return;
      if (!response.ok) { setNotice({ tone: "error", text: errorMessage(response.status, body) }); return; }
      setState((body as { state: LiveProductPushHostState }).state);
    } catch (error) {
      if (active.current && seq === requestSeq.current && !(error instanceof DOMException && error.name === "AbortError")) setNotice({ tone: "error", text: "商品清單讀取失敗，稍後會自動重試。" });
    }
  }, [liveId]);

  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    const initial = window.setTimeout(() => void refresh(controller.signal), 0);
    const interval = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(controller.signal); }, LIVE_PRODUCT_PUSH_HOST_REFRESH_MS);
    return () => { active.current = false; controller.abort(); window.clearTimeout(initial); window.clearInterval(interval); };
  }, [refresh]);

  async function send(key: string, command: Command, success: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(key); setNotice(null);
    ++requestSeq.current;
    try {
      const response = await fetch("/api/live-product-push/host", { method: "POST", headers, credentials: "same-origin", body: JSON.stringify({ ...command, liveId }) });
      const body: unknown = await response.json().catch(() => null);
      if (!active.current) return;
      if (!response.ok) {
        const latest = conflictState(response.status, body);
        if (latest) setState(latest);
        setNotice({ tone: "error", text: errorMessage(response.status, body) });
        return;
      }
      setState((body as { state: LiveProductPushHostState }).state);
      setNotice({ tone: "status", text: success });
    } catch {
      if (active.current) setNotice({ tone: "error", text: "連線失敗，請確認網路後再試一次。" });
    } finally {
      busyRef.current = false;
      if (active.current) setBusy(null);
    }
  }

  const pushed = state?.products.find(product => product.liveProductId === state.pushedLiveProductId) ?? null;
  // The push the host can retract: the one viewers see, or a stored one they cannot see right now.
  const retractTarget = pushed?.liveProductId ?? state?.pushedUnavailable?.liveProductId ?? null;
  return <Card className="mt-6 space-y-6">
    <div>
      <h2 className="text-lg font-semibold text-slate-900">{mode === "full" ? "推送商品與下單通知" : "直播間商品卡與下單通知"}</h2>
      <p className="mt-1 text-sm text-slate-600">
        {mode === "full"
          ? "按「推送」把商品卡推給所有觀眾，一次只顯示一張，推新的會取代舊的。觀眾約 10 秒內會看到。"
          : "商品卡大小與「本場近期購買」通知的設定。直播中推送商品請到「直播控制台」。"}
      </p>
    </div>
    <p role="status" aria-live="polite" className={notice?.tone === "status" ? "rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900" : "sr-only"}>
      {notice?.tone === "status" ? notice.text : ""}
    </p>
    {notice?.tone === "error" ? <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">{notice.text}</p> : null}
    {!state ? <p className="text-sm text-slate-600">正在讀取商品與設定…</p> : <>
      {mode === "full" ? <section aria-labelledby={`push-products-${liveId}`} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`push-products-${liveId}`} className="text-base font-semibold text-slate-900">本場商品</h3>
          {retractTarget ? <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => void send("retract", { action: "retract", expectedLiveProductId: retractTarget }, "已收回商品卡。觀眾約 10 秒內會看到變化。")}>
            {busy === "retract" ? "收回中…" : "收回商品卡"}
          </button> : null}
        </div>
        {!state.pushAvailable ? <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          {UNAVAILABLE_TEXT[state.pushUnavailableReason ?? (state.liveStatus === "ended" ? "ended" : "evergreen")]}
        </p> : null}
        {state.pushedUnavailable ? <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          推送中的商品{state.pushedUnavailable.name ? `「${state.pushedUnavailable.name}」` : ""}目前不可販售，觀眾看不到商品卡。商品恢復販售後會再次出現；不想再推送請按「收回商品卡」。
        </p> : null}
        {state.products.length === 0 ? <p className="text-sm text-slate-600">本場還沒有顯示中的商品。請先在活動編輯的「商品」步驟加入商品。</p>
          : <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
            {state.products.map(product => <ProductRow key={product.liveProductId} product={product}
              isPushed={product.liveProductId === state.pushedLiveProductId} disabled={busy !== null || !state.pushAvailable}
              busy={busy === `push:${product.liveProductId}`}
              onPush={() => void send(`push:${product.liveProductId}`, { action: "push", liveProductId: product.liveProductId }, `已推送「${product.name}」。觀眾約 10 秒內會看到。`)} />)}
          </ul>}
      </section> : null}

      <section aria-labelledby={`card-size-${liveId}`} className="space-y-2">
        <h3 id={`card-size-${liveId}`} className="text-base font-semibold text-slate-900">商品卡大小</h3>
        <div role="group" aria-labelledby={`card-size-${liveId}`} className="flex flex-wrap gap-2">
          {([["small", "小卡", "不擋畫面"], ["large", "大卡", "提醒效果強"]] as const).map(([value, label, hint]) => (
            <button key={value} type="button" aria-pressed={state.cardSize === value} disabled={busy !== null}
              className={state.cardSize === value ? `${buttonBase} border border-blue-600 bg-blue-50 text-blue-800` : secondaryButton}
              onClick={() => { if (state.cardSize !== value) void send(`size:${value}`, { action: "settings", cardSize: value }, `商品卡已改成${label}。`); }}>
              {label}<span className="ml-1 font-normal text-slate-600">（{hint}）</span>
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby={`purchase-broadcast-${liveId}`} className="space-y-2">
        <h3 id={`purchase-broadcast-${liveId}`} className="text-base font-semibold text-slate-900">下單通知</h3>
        <p className="text-sm text-slate-600">在觀眾畫面顯示「本場近期購買」，只列出本場最近 30 分鐘真實付款的訂單，姓名會遮蔽。</p>
        <label className="flex min-h-10 items-center gap-3 text-sm text-slate-900">
          <input type="checkbox" className="h-5 w-5" checked={state.purchaseBroadcast.enabled} disabled={busy !== null}
            onChange={event => void send("broadcast", { action: "settings", purchaseBroadcastEnabled: event.target.checked }, event.target.checked ? "已開啟下單通知。" : "已關閉下單通知，觀眾不會再收到購買紀錄。")} />
          顯示下單通知
        </label>
        <label className="flex min-h-10 items-center gap-3 text-sm text-slate-900">
          <input type="checkbox" className="h-5 w-5" checked={state.purchaseBroadcast.showOnMobile} disabled={busy !== null || !state.purchaseBroadcast.enabled}
            onChange={event => void send("mobile", { action: "settings", purchaseBroadcastShowOnMobile: event.target.checked }, event.target.checked ? "手機版也會顯示下單通知。" : "手機版不顯示下單通知。")} />
          手機版也顯示
        </label>
      </section>
    </>}
  </Card>;
}

function ProductRow({ product, isPushed, disabled, busy, onPush }: {
  product: LiveProductPushHostProduct; isPushed: boolean; disabled: boolean; busy: boolean; onPush: () => void;
}) {
  return <li className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center">
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {product.imageUrl
        ? <Image src={product.imageUrl} alt="" width={56} height={56} unoptimized className="h-14 w-14 flex-none rounded-md border border-slate-200 object-cover" />
        : <div aria-hidden="true" className="h-14 w-14 flex-none rounded-md border border-dashed border-slate-300 bg-slate-50" />}
      <div className="min-w-0">
        <p className="break-words font-medium text-slate-900">{product.name}</p>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold text-slate-900">{formatCurrency(product.priceCents, product.currency)}</span>
          {product.compareAtCents !== null ? <span className="text-slate-500 line-through"><span className="sr-only">原價</span>{formatCurrency(product.compareAtCents, product.currency)}</span> : null}
          {product.offerLabel ? <Badge tone="orange">{product.offerLabel}</Badge> : null}
          {isPushed ? <Badge tone="green">推送中</Badge> : null}
          {!product.pushable ? <Badge tone="gray">目前無法販售</Badge> : null}
          {product.pushable && product.soldOut ? <Badge tone="gray">已售完</Badge> : null}
        </p>
      </div>
    </div>
    <button type="button" className={isPushed ? secondaryButton : primaryButton} disabled={disabled || !product.pushable} onClick={onPush}
      aria-label={`${isPushed ? "重新推送" : "推送"}「${product.name}」`}>
      {busy ? "推送中…" : isPushed ? "重新推送" : "推送"}
    </button>
  </li>;
}
