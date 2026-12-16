"use client";

import { useEffect, useState } from "react";
import { ShoppingBag, X } from "lucide-react";
import { LivePurchaseBroadcastPayload, purchaseBroadcastAge, type LivePurchaseBroadcastCard } from "@/lib/live-purchase-broadcast-contract";

type Snapshot = { scope: string; status: "loaded" | "unavailable"; cards: LivePurchaseBroadcastCard[] };
type Toast = { scope: string; card: LivePurchaseBroadcastCard; expiresAt: number };

/** 一次最多疊幾張下單通知（新的在上）。 */
export const PURCHASE_TOAST_LIMIT = 3;
/** 每張下單通知停留多久後淡出。 */
export const PURCHASE_TOAST_DURATION_MS = 7_000;

/** 只存「觀眾關掉了這場的下單通知」這個布林，不存任何訂單資料；關掉分頁就失效。 */
export function purchaseToastDismissKey(liveId: string) {
  return `celebratedeal:live-purchase-toasts-dismissed:${liveId}`;
}

function readDismissed(liveId: string) {
  try {
    return typeof window !== "undefined" && window.sessionStorage.getItem(purchaseToastDismissKey(liveId)) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(liveId: string) {
  try {
    window.sessionStorage.setItem(purchaseToastDismissKey(liveId), "1");
  } catch {
    // Storage may be blocked; the notices still close for this page view.
  }
}

/**
 * Merges a fresh API read into the visible notices: cards the viewer has not
 * seen yet go on top, at most `PURCHASE_TOAST_LIMIT` stay. Cards only ever
 * come from the server payload; nothing is synthesised here.
 */
export function mergePurchaseToasts(current: Toast[], cards: LivePurchaseBroadcastCard[], seen: ReadonlySet<string>, scope: string, now: number) {
  const fresh = cards.filter((card) => !seen.has(card.id)).slice(0, PURCHASE_TOAST_LIMIT)
    .map((card) => ({ scope, card, expiresAt: now + PURCHASE_TOAST_DURATION_MS }));
  if (fresh.length === 0) return current;
  return [...fresh, ...current.filter((toast) => toast.scope === scope)].slice(0, PURCHASE_TOAST_LIMIT);
}

/** The playback parent mounts this only after admission and product reveal.
 * Unmount/re-scope aborts outstanding reads; only the dismissed flag is stored. */
export function LivePurchaseBroadcastPanel({ vendorId, liveId, onAdmissionInvalid, enabled = true, showOnMobile = true }: {
  vendorId: string; liveId: string; onAdmissionInvalid: () => void;
  /** 商家關閉下單通知時不讀取、不顯示（主持人設定接上後由外層傳入）。 */
  enabled?: boolean;
  /** false：手機寬度（<640px）不顯示。 */
  showOnMobile?: boolean;
}) {
  const scope = JSON.stringify([vendorId, liveId]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dismissed, setDismissed] = useState<{ liveId: string; value: boolean }>(() => ({ liveId, value: readDismissed(liveId) }));
  const isDismissed = dismissed.liveId === liveId ? dismissed.value : readDismissed(liveId);
  const active = enabled && !isDismissed;

  useEffect(() => {
    if (!active) return;
    let disposed = false, loading = false;
    let current: AbortController | null = null;
    const seen = new Set<string>();
    const load = async () => {
      if (disposed || loading || document.visibilityState === "hidden") return;
      loading = true;
      const controller = new AbortController(); current = controller;
      const timeout = window.setTimeout(() => controller.abort(), 8_000);
      try {
        const query = new URLSearchParams({ vendorId, liveId });
        const response = await fetch(`/api/live-purchase-broadcasts?${query}`, {
          headers: { "X-CelebrateDeal-Client": "web" }, credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (disposed) return;
        if (response.status === 401 || response.status === 403) {
          setSnapshot({ scope, status: "unavailable", cards: [] });
          setToasts([]);
          onAdmissionInvalid(); return;
        }
        if (!response.ok) throw new Error("broadcast-unavailable");
        const parsed = LivePurchaseBroadcastPayload.safeParse(await response.json());
        if (!parsed.success) throw new Error("broadcast-invalid");
        if (disposed) return;
        const cards = parsed.data.broadcasts;
        const now = Date.now();
        // A card that dropped out of the server window (refund, age) leaves at once.
        const live = new Set(cards.map((card) => card.id));
        // Snapshot what was seen before this read: the state updater runs later.
        const seenBefore = new Set(seen);
        setToasts((visible) => mergePurchaseToasts(visible.filter((toast) => live.has(toast.card.id)), cards, seenBefore, scope, now));
        for (const card of cards) seen.add(card.id);
        setSnapshot({ scope, status: "loaded", cards });
      } catch {
        // Clear old cards on errors, rather than presenting stale purchases.
        if (!disposed) { setSnapshot({ scope, status: "unavailable", cards: [] }); setToasts([]); }
      } finally { window.clearTimeout(timeout); loading = false; }
    };
    const initial = window.setTimeout(() => void load(), 0);
    const interval = window.setInterval(() => void load(), 15_000);
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { disposed = true; current?.abort(); window.clearTimeout(initial); window.clearInterval(interval); document.removeEventListener("visibilitychange", visible); };
  }, [active, liveId, onAdmissionInvalid, scope, vendorId]);

  useEffect(() => {
    if (toasts.length === 0) return;
    const next = Math.min(...toasts.map((toast) => toast.expiresAt));
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setToasts((visible) => visible.filter((toast) => toast.expiresAt > now));
    }, Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [toasts]);

  if (!active) return null;
  const state = snapshot?.scope === scope ? snapshot : null;
  const visibleToasts = toasts.filter((toast) => toast.scope === scope);
  const statusText = !state ? "正在確認購買紀錄…" : state.status === "unavailable" ? "暫時無法更新購買紀錄。"
    : state.cards.length === 0 ? "目前沒有近期購買紀錄。" : "";

  return <aside aria-label="本場近期購買" data-show-on-mobile={showOnMobile ? "true" : "false"}
    className={`pointer-events-none w-full ${showOnMobile ? "" : "max-sm:hidden"}`}>
    <p className="sr-only"><span>最近 30 分鐘的本場購買紀錄，姓名已遮罩。</span>{statusText ? <span>{statusText}</span> : null}</p>
    <div aria-live="polite">
      {/* minmax(0,1fr): a long product name truncates inside the corner's width
          instead of widening the notice under the 最新消息／提問 buttons. */}
      {visibleToasts.length > 0 ? <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        {visibleToasts.map((toast, index) => <li key={toast.card.id} data-purchase-toast=""
          className={`live-purchase-toast flex min-h-10 min-w-0 items-center gap-2 rounded-xl bg-white/95 py-1.5 pl-2 pr-3 text-xs text-slate-900 shadow-lg ring-1 ring-black/5 ${index >= 2 ? "max-sm:hidden" : ""}`}>
          <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-lg bg-cta-soft text-cta">
            <ShoppingBag size={14} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            <span className="font-bold">{toast.card.buyerMaskedName}</span>
            {" "}剛買了{" "}
            <span className="font-bold">{toast.card.productName}</span>
            <span className="text-slate-600">・{purchaseBroadcastAge(toast.card.secondsAgo)}</span>
          </span>
        </li>)}
      </ul> : null}
    </div>
    {visibleToasts.length > 0 ? <button type="button"
      onClick={() => { writeDismissed(liveId); setDismissed({ liveId, value: true }); setToasts([]); }}
      className="pointer-events-auto mt-1.5 inline-flex min-h-11 items-center gap-1 rounded-full bg-black/55 px-3 text-xs font-bold text-white backdrop-blur-md hover:bg-black/70">
      <X size={14} aria-hidden="true" />
      關閉下單通知
    </button> : null}
  </aside>;
}
