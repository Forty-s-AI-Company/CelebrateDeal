"use client";

import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_LIVE_PRODUCT_CARD_SIZE,
  DEFAULT_LIVE_PURCHASE_BROADCAST_SETTINGS,
  LiveProductPushPayload,
  type LiveProductCardSize,
  type LivePurchaseBroadcastSettings,
  type LivePushedProduct,
} from "@/lib/live-product-push-contract";

/** Poll cadence: a host push reaches viewers within about this long. */
export const LIVE_PRODUCT_PUSH_POLL_MS = 10_000;
/** A single request that does not answer within this long is aborted and counts as a failure. */
export const LIVE_PRODUCT_PUSH_REQUEST_TIMEOUT_MS = 8_000;
/** Keep showing the last good card through this many failed polls in a row, then clear it. */
export const LIVE_PRODUCT_PUSH_MAX_STALE_FAILURES = 2;

export type LiveProductPushStatus =
  /** Not enabled yet (for example before admission); nothing was requested. */
  | "idle"
  /** Enabled, first answer pending. */
  | "loading"
  /** The last poll succeeded. */
  | "ready"
  /** Recent polls failed; still showing the last good answer. */
  | "stale"
  /** No usable answer (admission lost, or too many failures): defaults, nothing pushed. */
  | "unavailable";

export type LiveProductPushView = {
  status: LiveProductPushStatus;
  pushed: LivePushedProduct | null;
  cardSize: LiveProductCardSize;
  purchaseBroadcast: LivePurchaseBroadcastSettings;
};

const DEFAULT_VIEW: Omit<LiveProductPushView, "status"> = {
  pushed: null,
  cardSize: DEFAULT_LIVE_PRODUCT_CARD_SIZE,
  purchaseBroadcast: DEFAULT_LIVE_PURCHASE_BROADCAST_SETTINGS,
};

type Snapshot = LiveProductPushView & { scope: string };

/**
 * Polls GET /api/live-product-push for the host-pushed product card and the
 * room's display settings. Mount it only after viewer admission (or pass
 * `enabled: false` until then). One request at a time; paused while the page
 * is hidden and refreshed when it becomes visible again; aborted on unmount or
 * when the scope changes. 401/403 calls `onAdmissionInvalid` once, clears the
 * card and stops polling until `enabled` turns false and true again. Nothing is cached in storage.
 */
export function useLiveProductPush({
  vendorId,
  liveId,
  enabled = true,
  onAdmissionInvalid,
  pollMs = LIVE_PRODUCT_PUSH_POLL_MS,
}: {
  vendorId: string;
  liveId: string;
  enabled?: boolean;
  onAdmissionInvalid?: () => void;
  pollMs?: number;
}): LiveProductPushView {
  const scope = JSON.stringify([vendorId, liveId]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const admissionInvalid = useRef(onAdmissionInvalid);
  useEffect(() => { admissionInvalid.current = onAdmissionInvalid; }, [onAdmissionInvalid]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false, loading = false, halted = false, failures = 0;
    let current: AbortController | null = null;
    let last: Snapshot | null = null;
    const publish = (next: Snapshot) => { last = next; if (!disposed) setSnapshot(next); };
    const load = async () => {
      if (disposed || halted || loading || document.visibilityState === "hidden") return;
      loading = true;
      const controller = new AbortController(); current = controller;
      const timeout = window.setTimeout(() => controller.abort(), LIVE_PRODUCT_PUSH_REQUEST_TIMEOUT_MS);
      try {
        const query = new URLSearchParams({ vendorId, liveId });
        const response = await fetch(`/api/live-product-push?${query}`, {
          headers: { "X-CelebrateDeal-Client": "web" }, credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (disposed) return;
        if (response.status === 401 || response.status === 403) {
          failures = 0;
          // Admission is gone: stop polling until `enabled` goes false then true again.
          halted = true;
          window.clearInterval(interval);
          publish({ scope, status: "unavailable", ...DEFAULT_VIEW });
          admissionInvalid.current?.();
          return;
        }
        if (!response.ok) throw new Error("product-push-unavailable");
        const parsed = LiveProductPushPayload.safeParse(await response.json());
        if (!parsed.success) throw new Error("product-push-invalid");
        failures = 0;
        publish({ scope, status: "ready", ...parsed.data });
      } catch {
        if (disposed) return;
        failures += 1;
        // Ride out a short outage with the last good card, but never present
        // a possibly retracted offer for long.
        if (last && last.status !== "unavailable" && failures <= LIVE_PRODUCT_PUSH_MAX_STALE_FAILURES) publish({ ...last, status: "stale" });
        else publish({ scope, status: "unavailable", ...DEFAULT_VIEW });
      } finally {
        window.clearTimeout(timeout);
        if (current === controller) current = null;
        loading = false;
      }
    };
    const initial = window.setTimeout(() => void load(), 0);
    const interval = window.setInterval(() => void load(), Math.max(1_000, pollMs));
    const onVisibility = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      current?.abort();
      window.clearTimeout(initial);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, liveId, pollMs, scope, vendorId]);

  if (!enabled) return { status: "idle", ...DEFAULT_VIEW };
  if (!snapshot || snapshot.scope !== scope) return { status: "loading", ...DEFAULT_VIEW };
  return { status: snapshot.status, pushed: snapshot.pushed, cardSize: snapshot.cardSize, purchaseBroadcast: snapshot.purchaseBroadcast };
}
