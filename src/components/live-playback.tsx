"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import Image from "next/image";
import { ArrowLeft, Maximize2, Megaphone, MessageCircle, Minimize2, Package, Pause, Play, Send, ShoppingBag, Sparkles, Volume2, VolumeX, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { LeadForm } from "@/components/lead-form";
import { LiveMediaReceiver } from "@/components/live-media-receiver";
import { canUseLiveAdvancedInteractions, LiveAdvancedInteractions } from "@/components/live-advanced-interactions";
import { useLiveWindowPlayback } from "@/components/live-window-playback";
import { LiveChatPanel, type LiveChatPanelProps } from "@/components/live-chat-panel";
import { LiveViewerProfileLayer, useLiveViewerProfileGate } from "@/components/live-viewer-profile";
import {
  EvergreenEndedNotice,
  EvergreenPreparingNotice,
  evergreenCountdownLabel,
  evergreenSessionTimeLabel,
  useEvergreenPlayback,
  type LiveEvergreenData,
} from "@/components/live-evergreen";
import { EVERGREEN_CONSULTATION_EVENT_TYPE } from "@/lib/evergreen-offer-timeline";
import { LivePurchaseBroadcastPanel } from "@/components/live-purchase-broadcast-panel";
import { LiveViewerPrivateChat } from "@/components/live-viewer-private-chat";
import { LiveWaitingBackdrop } from "@/components/live-waiting-backdrop";
import { trackClientAnalytics } from "@/lib/client-analytics";
import { formatCurrency } from "@/lib/format";
import { formatCountdownClock } from "@/lib/live-countdown";
import { parseSafeExternalHttpUrl } from "@/lib/external-url";
import { postStreamUsageHeartbeat, type StreamUsageHeartbeat } from "@/lib/stream-usage-client";
import {
  LIVE_ADMISSION_RENEWAL_INTERVAL_MS,
  LIVE_ADMISSION_REQUEST_TIMEOUT_MS,
  liveAdmissionRetryDelay,
  liveAdmissionValidUntil,
  readLiveAdmissionOutcome,
  type LiveAdmissionOutcome,
} from "@/lib/live-admission-client";
import { consumeSourceSwapPlay } from "@/lib/signed-playback-renewal";
import { attachHlsPlayback } from "@/lib/hls-playback-attachment";
import { getOrCreateVisitorId } from "@/lib/visitor-id";
import type { ScheduledRuntimeMessage } from "@/lib/live-chat-contract";
import type { LiveRuntimeState } from "@/lib/live-runtime-state";
import { useDialogBehavior } from "@/lib/use-dialog-behavior";

const clientHeaders = {
  "Content-Type": "application/json",
  "X-CelebrateDeal-Client": "web",
};

export const DIRECT_ENTRY_ATTRIBUTION_ENDPOINT = "/api/affiliate-attribution/direct-entry";

const playbackPanels = [
  { key: "chat", label: "聊天", Icon: MessageCircle },
  { key: "products", label: "商品", Icon: Package },
  { key: "form", label: "報名", Icon: Send },
] as const;

export function isHlsPlaybackUrl(url: string | null) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.pathname.endsWith("/manifest/video.m3u8");
  } catch {
    return false;
  }
}

/** Keeps partner-page lineage in the shared playback click endpoint URL. */
export function affiliateClickEndpoint(sourcePageSlug: string | null) {
  const params = new URLSearchParams();
  if (sourcePageSlug) params.set("sourcePage", sourcePageSlug);
  const query = params.toString();
  return query ? `/api/affiliate-clicks?${query}` : "/api/affiliate-clicks";
}

export function shouldResetAffiliateAttribution(search: string) {
  const params = new URLSearchParams(search);
  return !params.get("ref")?.trim() && !params.get("sourcePage")?.trim();
}

/** Removes the bearer share token from the browser URL before external navigation or Referer generation. */
export function stripLiveShareFromUrl(value: string) {
  try {
    const url = new URL(value, "https://app.example.test");
    url.searchParams.delete("share");
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value;
  }
}

function useLiveQueryParam(name: string) {
  return useMemo(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get(name);
  }, [name]);
}

export type LivePageData = {
  id: string;
  title: string;
  slug: string;
  status: string;
  runtimeState?: LiveRuntimeState;
  scheduledAt?: string | null;
  serverNow?: string | null;
  /** Present only for an evergreen Live: the visitor's own server-computed session. */
  evergreen?: LiveEvergreenData;
  description: string | null;
  accentCopy: string | null;
  heroImageUrl: string | null;
  /**
   * The waiting room has a background video. A flag only: its source comes from
   * /api/live-waiting-source, which serves this Live's own bound video while
   * the viewer's session is still waiting.
   */
  hasWaitingVideo?: true;
  /** Only used by direct component fixtures; public pages resolve this after admission. */
  videoUrl?: string | null;
  vendorId: string;
  admissionRequired?: boolean;
  /** Real viewer chat stays opt-in so isolated fixtures never start polling. */
  chatEnabled?: boolean;
  brand: {
    name: string;
    logoUrl: string | null;
    primaryColor: string;
    ctaColor: string;
  };
  form: null | {
    id: string;
    headline: string;
    description: string | null;
    fields: Array<{ key: string; label: string; type?: string; required?: boolean }>;
    submitLabel: string;
    successMessage: string;
  };
  formConfigurationUnavailable?: boolean;
  interactionEvents: Array<{
    metadata?: import("@/lib/interaction-event").AdvancedInteractionMetadata;
    id: string;
    eventType: string;
    triggerSec: number;
    title: string;
    message: string | null;
    productId: string | null;
    ctaLabel: string | null;
    ctaUrl: string | null;
    role: null | {
      name: string;
      avatarUrl: string | null;
      label: string;
    };
  }>;
  scheduledMessages?: ScheduledRuntimeMessage[];
  products: Array<{
    id: string;
    name: string;
    description: string | null;
    priceCents: number;
    compareAtCents: number | null;
    currency: string;
    imageUrl: string | null;
    checkoutUrl: string | null;
    offerLabel: string | null;
  }>;
};

type CheckoutResponse = {
  checkoutUrl?: string | null;
  formAction?: string;
  formMethod?: "POST";
  formPayload?: Record<string, string>;
};

type LiveAdmissionStatus = "checking" | "admitted" | "blocked";

export type LivePlaybackSource = {
  playbackUrl: string;
  playbackStartSeconds: number;
  protocol?: "whep";
  /** F-093: signed Stream URL lifetime; the player renews before it lapses. */
  expiresInSeconds?: number;
};

function normalizeExpiresInSeconds(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

export function normalizePlaybackStartSeconds(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isLiveRuntimeState(value: unknown): value is LiveRuntimeState {
  return value === "waiting" || value === "playing" || value === "replay" || value === "unavailable";
}

function getClientRuntimeState(live: Pick<LivePageData, "runtimeState" | "status">): LiveRuntimeState {
  if (isLiveRuntimeState(live.runtimeState)) return live.runtimeState;
  if (live.status === "ended") return "replay";
  if (live.status === "scheduled") return "waiting";
  return "playing";
}

function isPlayableRuntimeState(state: LiveRuntimeState): state is "playing" | "replay" {
  return state === "playing" || state === "replay";
}

function timestampMs(value: string | null | undefined) {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function waitingCountdownMilliseconds(scheduledAt: string | null | undefined, serverNow: string | null | undefined) {
  const scheduledAtMs = timestampMs(scheduledAt);
  const serverNowMs = timestampMs(serverNow);
  if (scheduledAtMs === null || serverNowMs === null) return null;
  return Math.max(0, scheduledAtMs - serverNowMs);
}

export function getWaitingCountdownSeconds(scheduledAt: string | null | undefined, serverNow: string | null | undefined) {
  const remainingMs = waitingCountdownMilliseconds(scheduledAt, serverNow);
  return remainingMs === null ? null : Math.ceil(remainingMs / 1_000);
}

function createDirectPlaybackSource(videoUrl: string | null | undefined): LivePlaybackSource | null {
  const playbackUrl = parseSafeExternalHttpUrl(videoUrl);
  return playbackUrl ? { playbackUrl, playbackStartSeconds: 0 } : null;
}

function projectPlaybackSource(payload: unknown, runtimeState: LiveRuntimeState): LivePlaybackSource | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const rawPlaybackUrl = (payload as { playbackUrl?: unknown }).playbackUrl;
  if ((payload as { protocol?: unknown }).protocol === "whep") {
    if (typeof rawPlaybackUrl !== "string" || !rawPlaybackUrl.startsWith("/api/live-media?")) return null;
    return { playbackUrl: rawPlaybackUrl, playbackStartSeconds: 0, protocol: "whep" };
  }
  const playbackUrl = typeof rawPlaybackUrl === "string" ? parseSafeExternalHttpUrl(rawPlaybackUrl) : null;
  if (!playbackUrl) return null;
  const expiresInSeconds = normalizeExpiresInSeconds((payload as { expiresInSeconds?: unknown }).expiresInSeconds);
  return {
    playbackUrl,
    playbackStartSeconds: runtimeState === "replay"
      ? 0
      : normalizePlaybackStartSeconds((payload as { playbackStartSeconds?: unknown }).playbackStartSeconds),
    ...(expiresInSeconds === null ? {} : { expiresInSeconds }),
  };
}

function secondsLabel(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainSeconds = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainSeconds).padStart(2, "0")}`;
}

function waitingCountdownLabel(seconds: number | null) {
  if (seconds === null) return "直播時間待確認";
  if (seconds <= 0) return "即將開始，正在更新直播狀態…";
  return `距離開播 ${formatCountdownClock(seconds * 1_000)}`;
}

const WAITING_ROOM_REFRESH_RETRY_MS = 2_000;

function useWaitingRoomCountdown({
  liveId,
  runtimeState,
  scheduledAt,
  serverNow,
  onRefresh,
}: {
  liveId: string;
  runtimeState: LiveRuntimeState;
  scheduledAt: string | null | undefined;
  serverNow: string | null | undefined;
  onRefresh: () => void;
}) {
  const waitingIdentity = `${liveId}:${scheduledAt ?? ""}`;
  const initialSeconds = getWaitingCountdownSeconds(scheduledAt, serverNow);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(() => initialSeconds);
  const countdownRef = useRef<{ identity: string; deadlineMs: number | null }>({ identity: "", deadlineMs: null });
  const refreshRef = useRef<{ identity: string; lastTriggeredAtMs: number | null }>({
    identity: "",
    lastTriggeredAtMs: null,
  });

  useEffect(() => {
    if (runtimeState !== "waiting") return;

    const remainingMs = waitingCountdownMilliseconds(scheduledAt, serverNow);
    if (countdownRef.current.identity !== waitingIdentity) {
      countdownRef.current = {
        identity: waitingIdentity,
        deadlineMs: remainingMs === null ? null : Date.now() + remainingMs,
      };
      refreshRef.current = { identity: waitingIdentity, lastTriggeredAtMs: null };
      setRemainingSeconds(remainingMs === null ? null : Math.ceil(remainingMs / 1_000));
    } else if (countdownRef.current.deadlineMs === null && remainingMs !== null) {
      countdownRef.current.deadlineMs = Date.now() + remainingMs;
      setRemainingSeconds(Math.ceil(remainingMs / 1_000));
    }

    const deadlineMs = countdownRef.current.deadlineMs;
    if (deadlineMs === null) return;
    let disposed = false;
    const update = () => {
      if (disposed) return;
      const nextSeconds = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1_000));
      setRemainingSeconds((current) => current === null ? nextSeconds : Math.min(current, nextSeconds));
      const nowMs = Date.now();
      const lastTriggeredAtMs = refreshRef.current.lastTriggeredAtMs;
      if (
        nextSeconds <= 0
        && (lastTriggeredAtMs === null || nowMs - lastTriggeredAtMs >= WAITING_ROOM_REFRESH_RETRY_MS)
      ) {
        refreshRef.current.lastTriggeredAtMs = nowMs;
        onRefresh();
      }
    };

    update();
    const timer = window.setInterval(update, 250);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [onRefresh, runtimeState, scheduledAt, serverNow, waitingIdentity]);

  return remainingSeconds;
}

function LiveWaitingRoom({ live, countdownSeconds }: { live: LivePageData; countdownSeconds: number | null }) {
  const evergreen = live.evergreen;
  const sessionLabel = evergreen ? evergreenSessionTimeLabel(evergreen) : null;
  return (
    <div data-testid="live-waiting-room" role="status" className="relative z-10 mx-4 mb-24 rounded-3xl border border-white/15 bg-black/45 p-6 text-center shadow-2xl backdrop-blur-md">
      <div className="mx-auto grid max-w-xs gap-3">
        {live.brand.logoUrl ? <Image src={live.brand.logoUrl} alt="" width={64} height={64} unoptimized className="mx-auto h-16 w-16 rounded-2xl object-cover" /> : null}
        <p className="text-xs font-black uppercase tracking-[0.24em] text-white/60">即將開播</p>
        <h2 className="text-2xl font-black">{live.brand.name}</h2>
        <p className="text-sm leading-6 text-white/75">{live.title} 即將開始，請先留在這裡。</p>
        {sessionLabel ? <p className="text-sm font-bold text-white/85">你的場次：{sessionLabel}</p> : null}
        <p className="rounded-2xl bg-white/10 px-4 py-3 text-lg font-black" aria-live="polite">
          {evergreen ? evergreenCountdownLabel(countdownSeconds) : waitingCountdownLabel(countdownSeconds)}
        </p>
      </div>
    </div>
  );
}

/** The non-playing lifecycle: waiting room, evergreen session states, or unavailable. */
function LiveIdleState({
  live,
  runtimeState,
  countdownSeconds,
  evergreenPlayback,
}: {
  live: LivePageData;
  runtimeState: LiveRuntimeState;
  countdownSeconds: number | null;
  evergreenPlayback: ReturnType<typeof useEvergreenPlayback>;
}) {
  if (live.evergreen && !live.evergreen.assigned) return <EvergreenPreparingNotice status={evergreenPlayback.claimStatus} />;
  if (runtimeState === "waiting") return <LiveWaitingRoom live={live} countdownSeconds={countdownSeconds} />;
  if (live.evergreen?.roomState === "ended") {
    return <EvergreenEndedNotice title={live.title} evergreen={live.evergreen} rejoinStatus={evergreenPlayback.rejoin.status}
      onRejoin={() => void evergreenPlayback.rejoin.rejoin()} />;
  }
  return <LiveUnavailableNotice live={live} />;
}

function LiveUnavailableNotice({ live }: { live: LivePageData }) {
  return (
    <div data-testid="live-unavailable" role="status" className="relative z-10 mx-4 mb-24 rounded-3xl border border-white/15 bg-black/45 p-6 text-center shadow-2xl backdrop-blur-md">
      <div className="mx-auto grid max-w-xs gap-3">
        <p className="text-xs font-black uppercase tracking-[0.24em] text-white/60">活動狀態</p>
        <h2 className="text-2xl font-black">此活動目前無法觀看</h2>
        <p className="text-sm leading-6 text-white/75">「{live.title}」目前沒有可用的直播或回放，可能尚未開放或回放期限已到。</p>
      </div>
    </div>
  );
}

export function useLiveAdmission({
  vendorId,
  liveId,
  admissionRequired,
  refreshKey,
}: {
  vendorId: string;
  liveId: string;
  admissionRequired: boolean;
  refreshKey: number;
}): LiveAdmissionStatus {
  // `admissionRequired` is part of the scope: a room that mounted in the waiting
  // room (not required, initially "admitted") must not carry that claim into
  // playing, where no admission request has been made yet.
  const scope = JSON.stringify([vendorId, liveId, refreshKey, admissionRequired]);
  const [admission, setAdmission] = useState<{ scope: string; status: LiveAdmissionStatus }>(() => ({
    scope, status: admissionRequired ? "checking" : "admitted",
  }));

  useEffect(() => {
    if (!admissionRequired) return;

    let disposed = false;
    let requestInFlight = false;
    let activeController: AbortController | null = null;
    let status: LiveAdmissionStatus = "checking";
    // A12-05: client-clock end of the admission the server last granted (0: none).
    let validUntil = 0;
    let consecutiveFailures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimeout: ReturnType<typeof setTimeout> | undefined;
    const publish = (next: LiveAdmissionStatus) => {
      status = next;
      setAdmission({ scope, status: next });
    };
    const clearRetry = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    // Even if every renewal hangs or fails, playback stops when the granted admission ends.
    const armExpiry = () => {
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      expiryTimer = validUntil > 0
        ? setTimeout(() => {
          expiryTimer = undefined;
          if (disposed) return;
          // Fired early (a timer ahead of the wall clock, or the clock set back): wait again.
          if (Date.now() < validUntil) {
            armExpiry();
            return;
          }
          validUntil = 0;
          publish("blocked");
        }, Math.max(0, validUntil - Date.now()))
        : undefined;
    };
    const applyOutcome = (outcome: LiveAdmissionOutcome, sentAt: number) => {
      if (outcome.kind === "admitted") {
        consecutiveFailures = 0;
        validUntil = liveAdmissionValidUntil(sentAt, outcome);
        armExpiry();
        publish("admitted");
        return;
      }
      if (outcome.kind === "refused") {
        // A refusal (Live gone, viewer cap, quota, entitlement) stops playback at once;
        // the regular renewal keeps asking in case a seat frees up.
        consecutiveFailures = 0;
        validUntil = 0;
        armExpiry();
        publish("blocked");
        return;
      }
      consecutiveFailures += 1;
      // A passing failure keeps a still-valid admission playing (chat keeps polling
      // with the pass the server did not clear) and retries with backoff.
      if (Date.now() >= validUntil && status !== "blocked") {
        validUntil = 0;
        publish("blocked");
      }
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void requestAdmission(false);
      }, liveAdmissionRetryDelay(consecutiveFailures, outcome.retryAfterMs));
    };
    const requestAdmission = async (showChecking: boolean) => {
      if (requestInFlight) return;
      clearRetry();
      requestInFlight = true;
      if (showChecking) publish("checking");
      const controller = new AbortController();
      activeController = controller;
      requestTimeout = setTimeout(() => controller.abort(), LIVE_ADMISSION_REQUEST_TIMEOUT_MS);
      const sentAt = Date.now();
      let outcome: LiveAdmissionOutcome;
      try {
        const response = await fetch("/api/live-admission", {
          method: "POST",
          headers: clientHeaders,
          body: JSON.stringify({ vendorId, liveId }),
          signal: controller.signal,
        });
        outcome = await readLiveAdmissionOutcome(response);
      } catch {
        // Network error, or the request timed out.
        outcome = { kind: "transient", retryAfterMs: null };
      } finally {
        clearTimeout(requestTimeout);
        if (activeController === controller) activeController = null;
        requestInFlight = false;
      }
      if (!disposed) applyOutcome(outcome, sentAt);
    };

    void requestAdmission(true);
    const interval = window.setInterval(() => void requestAdmission(false), LIVE_ADMISSION_RENEWAL_INTERVAL_MS);
    return () => {
      disposed = true;
      activeController?.abort();
      window.clearInterval(interval);
      clearRetry();
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      clearTimeout(requestTimeout);
    };
  }, [admissionRequired, liveId, refreshKey, scope, vendorId]);

  useEffect(() => {
    if (!admissionRequired) return;
    return () => {
      void fetch("/api/live-admission", {
        method: "DELETE",
        headers: clientHeaders,
        body: JSON.stringify({ vendorId, liveId }),
        keepalive: true,
      }).catch(() => undefined);
    };
  }, [admissionRequired, liveId, vendorId]);

  // Do not publish an old admission during a scope change or explicit renewal,
  // even for the render before the effect cleans up the previous request.
  return !admissionRequired ? "admitted" : admission.scope === scope ? admission.status : "checking";
}

async function fetchLivePlaybackSource(vendorId: string, liveId: string, runtimeState: LiveRuntimeState) {
  const query = new URLSearchParams({ vendorId, liveId });
  const response = await fetch(`/api/live-playback-source?${query.toString()}`, { headers: clientHeaders });
  if (!response.ok) return null;

  return projectPlaybackSource(await response.json(), runtimeState);
}

type LivePlaybackSourceState = {
  scopeIdentity: string;
  source: LivePlaybackSource | null;
  authorized: boolean;
  provenance: "direct" | "endpoint" | null;
};

function emptyPlaybackSourceState(scopeIdentity: string): LivePlaybackSourceState {
  return { scopeIdentity, source: null, authorized: false, provenance: null };
}

export function useLivePlaybackSource(
  live: LivePageData,
  admissionStatus: LiveAdmissionStatus,
  refreshKey = 0,
) {
  const runtimeState = getClientRuntimeState(live);
  const isPlayable = isPlayableRuntimeState(runtimeState);
  const directSource = useMemo(() => createDirectPlaybackSource(live.videoUrl), [live.videoUrl]);
  const scopeIdentity = `${live.vendorId}:${live.id}:${live.videoUrl ?? ""}`;
  const [sourceState, setSourceState] = useState<LivePlaybackSourceState>(() => (
    directSource && live.admissionRequired !== true
      ? { scopeIdentity, source: directSource, authorized: true, provenance: "direct" }
      : emptyPlaybackSourceState(scopeIdentity)
  ));

  useEffect(() => {
    let disposed = false;
    const updateSourceState = (resolve: (current: LivePlaybackSourceState) => LivePlaybackSourceState) => {
      queueMicrotask(() => {
        if (!disposed) setSourceState(resolve);
      });
    };
    if (!isPlayable || admissionStatus === "blocked") {
      updateSourceState(() => emptyPlaybackSourceState(scopeIdentity));
      return () => { disposed = true; };
    }

    if (directSource) {
      if (live.admissionRequired === true && admissionStatus !== "admitted") {
        updateSourceState((current) => (
          current.scopeIdentity === scopeIdentity ? current : emptyPlaybackSourceState(scopeIdentity)
        ));
        return () => { disposed = true; };
      }
      updateSourceState(() => ({ scopeIdentity, source: directSource, authorized: true, provenance: "direct" }));
      return () => { disposed = true; };
    }

    if (live.admissionRequired !== true || admissionStatus !== "admitted") {
      updateSourceState((current) => (
        current.scopeIdentity === scopeIdentity ? current : emptyPlaybackSourceState(scopeIdentity)
      ));
      return () => { disposed = true; };
    }

    void fetchLivePlaybackSource(live.vendorId, live.id, runtimeState)
      .then((source) => {
        if (!disposed) {
          setSourceState(source
            ? { scopeIdentity, source, authorized: true, provenance: "endpoint" }
            : emptyPlaybackSourceState(scopeIdentity));
        }
      })
      .catch(() => {
        if (!disposed) setSourceState(emptyPlaybackSourceState(scopeIdentity));
      });

    return () => {
      disposed = true;
    };
  }, [admissionStatus, directSource, isPlayable, live.admissionRequired, live.id, live.vendorId, live.videoUrl, refreshKey, runtimeState, scopeIdentity]);

  if (!isPlayable || admissionStatus === "blocked") return null;
  if (sourceState.scopeIdentity !== scopeIdentity || !sourceState.authorized) return null;
  return sourceState.source;
}

function LiveBrandHeader({ live, runtimeState }: { live: LivePageData; runtimeState: LiveRuntimeState }) {
  const statusLabel = runtimeState === "unavailable"
    ? live.evergreen?.roomState === "ended" ? "場次已結束" : "目前不可觀看"
    : runtimeState === "waiting"
      ? "即將直播"
      : runtimeState === "replay"
        ? "精彩回放"
        // D-47: viewers see no pre-recorded / scripted wording, so an evergreen
        // session reads the same as a live one. Follow the derived runtime
        // state: a scheduled VOD keeps `live.status === "scheduled"` after it
        // starts playing.
        : "直播中";
  return (
    <header className="relative z-10 flex items-center justify-between gap-3 p-4">
      <div className="flex min-w-0 items-center gap-3 rounded-full bg-black/35 px-3 py-2 backdrop-blur-md">
        {live.brand.logoUrl ? <Image src={live.brand.logoUrl} alt="" width={34} height={34} unoptimized className="h-8 w-8 rounded-full object-cover" /> : null}
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-white/75">{live.brand.name}</p>
          <h1 className="truncate text-sm font-bold">{live.title}</h1>
        </div>
      </div>
      <div className="rounded-full bg-red-700 px-3 py-1 text-xs font-black tracking-wide shadow-lg shadow-red-950/40">
        {statusLabel}
      </div>
    </header>
  );
}

function LiveAdmissionOverlay({ status }: { status: LiveAdmissionStatus }) {
  if (status === "admitted") return null;
  return (
    <div role="status" className="absolute inset-0 z-50 grid place-items-center bg-slate-950/85 p-6 text-center">
      <div className="max-w-xs rounded-2xl border border-white/15 bg-black/45 p-5 backdrop-blur-md">
        <p className="text-base font-black">{status === "checking" ? "正在進入直播間…" : "直播暫時無法播放"}</p>
        <p className="mt-2 text-sm text-white/75">{status === "checking" ? "請稍候，馬上就好。" : "請稍後再回來，或重新整理頁面。"}</p>
      </div>
    </div>
  );
}

function StreamQuotaAlert() {
  return (
    <div
      id="stream-quota-alert"
      role="alert"
      aria-live="assertive"
      className="pointer-events-none absolute left-4 right-4 top-20 z-40 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-slate-950 shadow-2xl"
    >
      <p className="font-black">直播已暫停播放</p>
      <p className="mt-1 text-sm leading-6 text-slate-700">請聯絡主辦單位，或稍後重新整理頁面。</p>
    </div>
  );
}

export const STREAM_USAGE_RETRY_DELAYS_MS = [500, 1_000, 2_000] as const;

export function getStreamUsageRetryDelayMs(eventId: string, attemptIndex: number) {
  const baseDelay = STREAM_USAGE_RETRY_DELAYS_MS[attemptIndex];
  if (baseDelay === undefined) return null;

  // Event IDs are random per viewer, so this deterministic 0-25% jitter spreads
  // retries without changing the idempotency key across attempts.
  let hash = 2_166_136_261;
  for (const character of `${eventId}:${attemptIndex}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  const jitterWindow = Math.floor(baseDelay * 0.25);
  return baseDelay + ((hash >>> 0) % (jitterWindow + 1));
}

export function getLiveStatusLabel(status: string) {
  if (status === "live") return "直播中";
  if (status === "scheduled") return "即將直播";
  if (status === "ended") return "精彩回放";
  return "直播";
}

function useStreamUsageTracker({
  vendorId,
  liveId,
  sourcePageSlug,
  liveShareCode,
  onQuotaExhausted,
}: {
  vendorId: string;
  liveId: string;
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  onQuotaExhausted: () => void;
}) {
  const lastPlaybackPositionRef = useRef<number | null>(null);
  const usageAccumulatorRef = useRef(0);
  const usageFlushInFlightRef = useRef(false);
  const quotaExhaustedRef = useRef(false);
  const pendingHeartbeatRef = useRef<StreamUsageHeartbeat | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const retrySuspendedRef = useRef(false);
  const disposedRef = useRef(false);
  const heartbeatAbortControllerRef = useRef<AbortController | null>(null);

  function clearRetryTimer() {
    if (retryTimerRef.current === null) return;
    clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
  }

  function scheduleRetry() {
    if (disposedRef.current || quotaExhaustedRef.current || retryTimerRef.current !== null) return;
    const eventId = pendingHeartbeatRef.current?.eventId;
    const delay = eventId ? getStreamUsageRetryDelayMs(eventId, retryAttemptRef.current) : null;
    if (delay === null) {
      retrySuspendedRef.current = true;
      return;
    }
    retryAttemptRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void flushStreamUsage(true);
    }, delay);
  }

  const flushStreamUsageRef = useRef(flushStreamUsage);
  useEffect(() => {
    flushStreamUsageRef.current = flushStreamUsage;
  });

  useEffect(() => {
    // Usage heartbeats are NOT gated on page visibility (R461-01): a
    // background tab still plays, consumes Stream minutes and must keep
    // hitting the quota check. Only on pagehide is the sub-minute remainder
    // sent once with a keepalive request so closing the tab does not drop it.
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onPageHide = () => void flushStreamUsageRef.current(true, true);
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      clearRetryTimer();
      heartbeatAbortControllerRef.current?.abort(new Error("Stream usage tracker disposed"));
      heartbeatAbortControllerRef.current = null;
    };
  }, []);

  async function flushStreamUsage(force = false, keepalive = false) {
    if (
      disposedRef.current
      || quotaExhaustedRef.current
      || usageFlushInFlightRef.current
      || retryTimerRef.current !== null
      || retrySuspendedRef.current
    ) return;

    let pendingHeartbeat = pendingHeartbeatRef.current;
    if (!pendingHeartbeat) {
      const accumulatedSeconds = Math.floor(usageAccumulatorRef.current);
      if (accumulatedSeconds <= 0 || (!force && accumulatedSeconds < 60)) return;
      const watchSeconds = Math.min(60, accumulatedSeconds);
      usageAccumulatorRef.current -= watchSeconds;
      pendingHeartbeat = {
        vendorId,
        liveId,
        ...(sourcePageSlug ? { sourcePageSlug } : {}),
        ...(liveShareCode ? { liveShareCode } : {}),
        eventId: crypto.randomUUID(),
        watchSeconds,
      };
      pendingHeartbeatRef.current = pendingHeartbeat;
    }

    usageFlushInFlightRef.current = true;
    const requestController = new AbortController();
    heartbeatAbortControllerRef.current = requestController;
    const outcome = await postStreamUsageHeartbeat(pendingHeartbeat, fetch, {
      signal: requestController.signal,
      ...(keepalive ? { keepalive: true } : {}),
    });
    if (heartbeatAbortControllerRef.current === requestController) {
      heartbeatAbortControllerRef.current = null;
    }
    usageFlushInFlightRef.current = false;
    if (disposedRef.current) return;

    if (outcome === "quota_exhausted") {
      clearRetryTimer();
      quotaExhaustedRef.current = true;
      usageAccumulatorRef.current = 0;
      pendingHeartbeatRef.current = null;
      lastPlaybackPositionRef.current = null;
      onQuotaExhausted();
      return;
    }

    if (outcome === "retryable_failure") {
      scheduleRetry();
      return;
    }

    pendingHeartbeatRef.current = null;
    retryAttemptRef.current = 0;
    retrySuspendedRef.current = false;
    if (usageAccumulatorRef.current >= 60) {
      void flushStreamUsage();
    }
  }

  function trackStreamUsage(currentTime: number) {
    if (quotaExhaustedRef.current) return;
    const previousTime = lastPlaybackPositionRef.current;
    lastPlaybackPositionRef.current = currentTime;
    if (previousTime == null) return;

    const elapsedSeconds = currentTime - previousTime;
    // A seek, HLS discontinuity, or tab resume must not inflate billable usage.
    if (elapsedSeconds <= 0 || elapsedSeconds > 5) return;
    usageAccumulatorRef.current += elapsedSeconds;
    void flushStreamUsage();
  }

  return {
    start: (currentTime: number) => {
      if (quotaExhaustedRef.current) return;
      if (retrySuspendedRef.current) {
        retrySuspendedRef.current = false;
        retryAttemptRef.current = 0;
        void flushStreamUsage(true);
      }
      lastPlaybackPositionRef.current = currentTime;
    },
    stop: () => {
      lastPlaybackPositionRef.current = null;
      if (quotaExhaustedRef.current) return;
      if (retrySuspendedRef.current) {
        retrySuspendedRef.current = false;
        retryAttemptRef.current = 0;
      }
      void flushStreamUsage(true);
    },
    track: trackStreamUsage,
  };
}

export function PlaybackNavigation({
  panel,
  onPanelChange,
  productsAvailable = true,
}: {
  panel: "chat" | "products" | "form";
  onPanelChange: (panel: "chat" | "products" | "form") => void;
  /** Product discovery is script-gated: never reveal a default catalog early. */
  productsAvailable?: boolean;
}) {
  const visiblePanels = productsAvailable
    ? playbackPanels
    : playbackPanels.filter((item) => item.key !== "products");
  return (
    <nav aria-label="直播功能" className="absolute bottom-0 left-0 right-0 z-20 border-t border-white/10 bg-black/55 px-3 py-3 backdrop-blur-xl">
      <div className={`grid gap-2 ${productsAvailable ? "grid-cols-3" : "grid-cols-2"}`}>
        {visiblePanels.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => onPanelChange(key)}
            aria-controls={key !== "chat" && panel === key ? "live-playback-panel" : undefined}
            aria-current={panel === key ? "page" : undefined}
            className={`flex h-11 items-center justify-center gap-2 rounded-xl text-sm font-black transition ${
              panel === key ? "bg-white text-slate-950 shadow-lg" : "bg-white/10 text-white"
            }`}
          >
            <Icon size={16} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
    </nav>
  );
}

export function submitCheckout(checkout: CheckoutResponse) {
  if (checkout.formAction && checkout.formMethod && checkout.formPayload) {
    const formAction = parseSafeExternalHttpUrl(checkout.formAction);
    if (!formAction) return false;

    const form = document.createElement("form");
    form.method = checkout.formMethod;
    form.action = formAction;
    form.style.display = "none";

    for (const [name, value] of Object.entries(checkout.formPayload)) {
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }

    document.body.appendChild(form);
    form.submit();
    return true;
  }

  const checkoutUrl = parseSafeExternalHttpUrl(checkout.checkoutUrl);
  if (checkoutUrl) {
    window.location.href = checkoutUrl;
    return true;
  }

  return false;
}

export function openExternalUrl(value: string | null | undefined) {
  const externalUrl = parseSafeExternalHttpUrl(value);
  if (!externalUrl) return false;
  window.open(externalUrl, "_blank", "noopener,noreferrer");
  return true;
}

export function checkoutPagePath(vendorId: string, productId: string) {
  const normalizedVendorId = vendorId.trim();
  const normalizedProductId = productId.trim();
  if (!normalizedVendorId || !normalizedProductId) return null;
  return `/checkout/${encodeURIComponent(normalizedVendorId)}/${encodeURIComponent(normalizedProductId)}`;
}

export function isInternalCheckoutPath(pathname: string | null) {
  return Boolean(pathname && /^\/checkout\/[^/]+\/[^/]+\/?$/u.test(pathname));
}

export const CHECKOUT_NAVIGATION_LOCK_TIMEOUT_MS = 10_000;

export async function requestCheckout({
  vendorId,
  productId,
  checkoutUrl,
  navigateInternal,
}: {
  vendorId: string;
  productId: string;
  checkoutUrl?: string | null;
  navigateInternal?: (path: string) => void;
}) {
  const externalCheckoutUrl = checkoutUrl ? parseSafeExternalHttpUrl(checkoutUrl) : null;
  if (checkoutUrl && !externalCheckoutUrl) return false;
  if (externalCheckoutUrl) {
    if (typeof window === "undefined") return false;
    window.location.href = externalCheckoutUrl;
    return true;
  }
  const path = checkoutPagePath(vendorId, productId);
  if (!path) return false;
  if (navigateInternal) {
    navigateInternal(path);
    return true;
  }
  if (typeof window === "undefined") return false;
  window.location.href = path;
  return true;
}

function DirectEntryAttributionReset({ enabled }: { enabled: boolean }) {
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || !shouldResetAffiliateAttribution(window.location.search)) return;
    void fetch(DIRECT_ENTRY_ATTRIBUTION_ENDPOINT, {
      method: "POST",
      headers: clientHeaders,
    }).catch(() => undefined);
  }, [enabled]);

  return null;
}

function LiveShareUrlCleanup({ liveShareCode }: { liveShareCode: string | null }) {
  useEffect(() => {
    if (!liveShareCode || typeof window === "undefined") return;
    window.history.replaceState(window.history.state, "", stripLiveShareFromUrl(window.location.href));
  }, [liveShareCode]);

  return null;
}

function prioritizeProduct<T extends { id: string }>(products: T[], spotlightProduct: T | undefined) {
  return spotlightProduct
    ? [...products].sort((a, b) => (a.id === spotlightProduct.id ? -1 : b.id === spotlightProduct.id ? 1 : 0))
    : products;
}

type LiveInteractionEvent = LivePageData["interactionEvents"][number];
type LiveProduct = LivePageData["products"][number];
type SpotlightCardState = "expanded" | "minimized" | "dismissed";
type ExternalNavigationIntent =
  | { kind: "product"; productId: string; label: string; url: string }
  | { kind: "cta"; label: string; url: string };

function resolveProductSpotlight(products: LiveProduct[], triggeredEvents: LiveInteractionEvent[]) {
  const latestProductEvent = [...triggeredEvents].reverse().find((event) => (
    event.eventType === "product_spotlight"
    && Boolean(event.productId && products.some((product) => product.id === event.productId))
  ));
  const spotlightCardProduct = latestProductEvent
    ? products.find((product) => product.id === latestProductEvent.productId)
    : undefined;
  // Products are not a permanently visible catalog. A merchant must publish a
  // valid timed spotlight before the audience can discover any offer.
  const spotlightProduct = spotlightCardProduct;
  return {
    latestProductEvent,
    spotlightCardProduct,
    spotlightProduct,
    sortedProducts: spotlightProduct ? prioritizeProduct(products, spotlightProduct) : [],
  };
}

function ExternalNavigationConfirmDialog({
  intent,
  isConfirming,
  onCancel,
  onConfirm,
  resumesOnCancel = false,
}: {
  intent: ExternalNavigationIntent | null;
  isConfirming: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  /** A live-window broadcast picks up again at the live position when the viewer stays. */
  resumesOnCancel?: boolean;
}) {
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  useDialogBehavior(Boolean(intent));
  useEffect(() => {
    if (!intent || typeof document === "undefined") return;
    cancelButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isConfirming) {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== "Tab") return;
      const first = cancelButtonRef.current;
      const last = confirmButtonRef.current;
      if (!first || !last) return;
      const focusIsOutsideDialog = document.activeElement !== first && document.activeElement !== last;
      if (event.shiftKey && (document.activeElement === first || focusIsOutsideDialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || focusIsOutsideDialog)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [intent, isConfirming, onCancel]);
  if (!intent) return null;
  const title = intent.kind === "product" ? "前往外部商品頁？" : "開啟外部連結？";
  return (
    <div className="fixed inset-0 z-[90] grid place-items-center bg-black/70 p-4" role="dialog" aria-modal="true"
      onClick={(event) => { if (event.target === event.currentTarget && !isConfirming) onCancel(); }}
      aria-labelledby="external-navigation-title" aria-describedby="external-navigation-description">
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 text-slate-950 shadow-2xl">
        <h2 id="external-navigation-title" className="text-lg font-black">{title}</h2>
        <p id="external-navigation-description" className="mt-2 text-sm leading-6 text-slate-600">
          你即將離開直播前往「{intent.label}」。直播已暫停，離開後直播聲音會中斷；{resumesOnCancel ? "回來後會自動接續直播目前的進度。" : "取消後請自行按播放繼續觀看。"}
        </p>
        <div className="mt-5 grid grid-cols-2 gap-3">
          <button ref={cancelButtonRef} type="button" onClick={onCancel} disabled={isConfirming} className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-black disabled:opacity-60">
            留在直播
          </button>
          <button ref={confirmButtonRef} type="button" onClick={() => void onConfirm()} disabled={isConfirming} aria-busy={isConfirming}
            className="min-h-11 rounded-xl bg-orange-700 px-4 text-sm font-black text-white disabled:opacity-60">
            {isConfirming ? "正在前往…" : "確認前往"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ProductSpotlightCard({
  event,
  product,
  state,
  isSubmittingCheckout,
  onStateChange,
  trackProduct,
}: {
  event: LiveInteractionEvent;
  product: LiveProduct;
  state: SpotlightCardState;
  isSubmittingCheckout: boolean;
  onStateChange: (state: SpotlightCardState) => void;
  trackProduct: (productId: string) => Promise<void>;
}) {
  if (state === "dismissed") return null;
  const positionClass = "fixed inset-x-3 bottom-20 z-40 sm:inset-x-auto sm:bottom-6 sm:right-6 sm:w-[22rem]";
  if (state === "minimized") {
    return (
      <button
        type="button"
        onClick={() => onStateChange("expanded")}
        aria-label={`展開推薦商品：${product.name}`}
        aria-expanded="false"
        data-spotlight-state="minimized"
        className={`${positionClass} flex min-h-12 items-center justify-between gap-3 rounded-2xl border border-orange-200 bg-white px-4 py-3 text-left text-slate-950 shadow-2xl`}
      >
        <span className="min-w-0 flex-1 truncate text-sm font-black">推薦商品 · {product.name}</span>
        <Maximize2 size={18} aria-hidden="true" />
      </button>
    );
  }

  return (
    <aside
      aria-label={`推薦商品：${product.name}`}
      data-spotlight-state="expanded"
      className={`${positionClass} animate-[fadeInUp_260ms_ease-out] rounded-2xl border border-white/20 bg-white/95 p-3 text-slate-950 shadow-2xl`}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-orange-200 bg-orange-50 px-2 py-0.5 text-xs font-black text-slate-950">推薦商品</span>
          <span className="text-xs text-slate-600">{secondsLabel(event.triggerSec)}</span>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => onStateChange("minimized")} aria-label="縮小推薦商品浮卡" className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-600 hover:bg-slate-100">
            <Minimize2 size={18} aria-hidden="true" />
          </button>
          <button type="button" onClick={() => onStateChange("dismissed")} aria-label="關閉推薦商品浮卡" className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-600 hover:bg-slate-100">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="flex gap-3">
        {product.imageUrl ? <Image src={product.imageUrl} alt={product.name} width={92} height={92} unoptimized className="h-20 w-20 rounded-xl object-cover" /> : null}
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-1 font-bold">{product.name}</h2>
          <p className="mt-1 text-sm font-black text-orange-700">{formatCurrency(product.priceCents, product.currency)}</p>
          <button
            type="button"
            onClick={() => trackProduct(product.id)}
            disabled={isSubmittingCheckout}
            aria-busy={isSubmittingCheckout}
            className="mt-2 min-h-11 w-full rounded-lg bg-orange-700 text-sm font-black text-white shadow-lg shadow-orange-200 hover:bg-orange-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSubmittingCheckout ? "結帳送出中…" : "立即搶購"}
          </button>
        </div>
      </div>
    </aside>
  );
}

export function ScriptedInteractionOverlay({
  latestCtaEvent,
  latestProductEvent,
  spotlightProduct,
  isSubmittingCheckout,
  spotlightCardState = "expanded",
  onSpotlightStateChange = () => undefined,
  trackCta,
  trackProduct,
}: {
  latestCtaEvent: LiveInteractionEvent | undefined;
  latestProductEvent: LiveInteractionEvent | undefined;
  spotlightProduct: LiveProduct | undefined;
  isSubmittingCheckout: boolean;
  spotlightCardState?: SpotlightCardState;
  onSpotlightStateChange?: (state: SpotlightCardState) => void;
  trackCta: () => Promise<void>;
  trackProduct: (productId: string) => Promise<void>;
}) {
  return (
    <>
      {latestCtaEvent ? (
        <button
          type="button"
          onClick={trackCta}
          aria-label={latestCtaEvent.ctaLabel ?? undefined}
          className="mb-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-orange-700 px-4 py-3 text-sm font-black text-white shadow-2xl shadow-orange-950/40 hover:bg-orange-800"
        >
          <Megaphone size={17} aria-hidden="true" />
          <span>{latestCtaEvent.ctaLabel}</span>
        </button>
      ) : null}

      {latestProductEvent && spotlightProduct ? (
        <ProductSpotlightCard event={latestProductEvent} product={spotlightProduct} state={spotlightCardState}
          isSubmittingCheckout={isSubmittingCheckout} onStateChange={onSpotlightStateChange} trackProduct={trackProduct} />
      ) : null}

    </>
  );
}

export function persistentPlayerShellClass(isCheckoutOverlay: boolean, isExpanded: boolean) {
  if (!isCheckoutOverlay) return "absolute inset-0";
  return isExpanded
    ? "pointer-events-none fixed inset-3 z-[70] overflow-hidden rounded-2xl border border-white/20 bg-black shadow-2xl"
    : "pointer-events-none fixed bottom-4 right-4 z-[70] h-48 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-white/20 bg-black shadow-2xl";
}

function playbackPageClass(isCheckoutOverlay: boolean) {
  return isCheckoutOverlay ? "pointer-events-none fixed inset-0 z-[60]" : "min-h-screen bg-slate-950";
}

function playbackVideoClass(isCheckoutOverlay: boolean) {
  return `${isCheckoutOverlay ? "pointer-events-none " : ""}h-full w-full object-cover`;
}

/**
 * The element's declarative `src`. An HLS manifest is never rendered as `src`: attachHlsPlayback
 * (useHlsPlayback) owns it, preferring hls.js and setting the native `src` itself only on the
 * Safari/iOS fallback. A declarative m3u8 `src` made Chromium request the manifest as media
 * (it cannot play it) and then hls.js fetched it again, and React would re-apply every renewed
 * token URL to the attribute. The value depends only on props, so server and client markup agree.
 * Trade-off: with JavaScript disabled an HLS video has no source (the live page needs JS for
 * admission, chat and checkout anyway); plain files (mp4) keep their `src`.
 */
export function playbackMediaProps(source: LivePlaybackSource | null, url: string | null, isCheckoutOverlay: boolean) {
  const browser = source?.protocol === "whep";
  return {
    className: `${playbackVideoClass(isCheckoutOverlay)} ${browser ? "object-contain" : ""}`,
    src: browser || shouldUseHls(source, url) ? undefined : url ?? undefined,
  };
}

function shouldUseHls(source: LivePlaybackSource | null, url: string | null) {
  return Boolean(url) && source?.protocol !== "whep" && isHlsPlaybackUrl(url!);
}

function BrowserMediaReceiver({ source, videoRef, liveId, vendorId }: { source: LivePlaybackSource | null; videoRef: RefObject<HTMLVideoElement | null>; liveId: string; vendorId: string }) {
  if (source?.protocol !== "whep") return null;
  return <LiveMediaReceiver videoRef={videoRef} liveId={liveId} vendorId={vendorId} />;
}

function playbackSectionClass(isCheckoutOverlay: boolean) {
  return isCheckoutOverlay
    ? "contents"
    : "relative mx-auto min-h-screen max-w-[430px] overflow-hidden bg-slate-950 text-white shadow-2xl";
}

function playbackSourceStatus({
  streamQuotaExhausted,
  isPlayableRuntime,
  admissionStatus,
  hasPlayableSource,
}: {
  streamQuotaExhausted: boolean;
  isPlayableRuntime: boolean;
  admissionStatus: LiveAdmissionStatus;
  hasPlayableSource: boolean;
}) {
  if (streamQuotaExhausted) return "quota-exhausted";
  if (!isPlayableRuntime) return "not-playable";
  if (admissionStatus !== "admitted") return "waiting-for-admission";
  return hasPlayableSource ? "ready" : "unavailable";
}

function canControlOverlayPlayback(hasVideo: boolean, admissionStatus: LiveAdmissionStatus, inLiveWindow = false) {
  return hasVideo && admissionStatus === "admitted" && !inLiveWindow;
}

/** The native seek bar is offered only to an admitted viewer who is not blocked by quota, an evergreen lock or the live window. */
function nativeControlsAllowed(admissionStatus: LiveAdmissionStatus, blockers: boolean[]) {
  return admissionStatus === "admitted" && !blockers.some(Boolean);
}

function isBrowserStreamSource(source: LivePlaybackSource | null) {
  return source?.protocol === "whep";
}

function HideDuringCheckout({ active, children }: { active: boolean; children: ReactNode }) {
  return active ? null : children;
}

function toggleVideoPlayback(videoRef: RefObject<HTMLVideoElement | null>) {
  const video = videoRef.current;
  if (!video) return;
  if (video.paused) void video.play()?.catch(() => undefined);
  else video.pause();
}

// The scripted overlay, chat and tab bar stack above the <video>, so its native
// controls are unreachable. This button lives inside the overlay itself.
export function PlaybackToggleButton({ videoRef, isPaused }: { videoRef: RefObject<HTMLVideoElement | null>; isPaused: boolean }) {
  return (
    <button
      type="button"
      onClick={() => toggleVideoPlayback(videoRef)}
      aria-label={isPaused ? "播放影片" : "暫停影片"}
      data-testid="live-playback-toggle"
      className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white px-4 text-sm font-black text-slate-950 shadow-lg shadow-black/30 hover:bg-white/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
    >
      {isPaused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
      {isPaused ? "播放" : "暫停"}
    </button>
  );
}

export function PersistentMiniPlayerControls({
  title,
  videoRef,
  isPaused,
  isMuted,
  isExpanded,
  onBack,
  onMutedChange,
  onToggleExpanded,
}: {
  title: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  isPaused: boolean;
  isMuted: boolean;
  isExpanded: boolean;
  onBack: () => void;
  onMutedChange: (muted: boolean) => void;
  onToggleExpanded: () => void;
}) {
  const togglePlayback = () => toggleVideoPlayback(videoRef);
  const toggleMuted = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    onMutedChange(video.muted);
  };

  return (
    <div className="pointer-events-auto absolute inset-x-2 bottom-2 z-10 flex items-center gap-2 rounded-xl bg-black/75 p-2 text-white backdrop-blur-md">
      <button type="button" onClick={onBack} aria-label="返回直播" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-white/15 hover:bg-white/25">
        <ArrowLeft size={18} aria-hidden="true" />
      </button>
      <button type="button" onClick={togglePlayback} aria-label={isPaused ? "播放直播" : "暫停直播"} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-white/15 hover:bg-white/25">
        {isPaused ? <Play size={18} aria-hidden="true" /> : <Pause size={18} aria-hidden="true" />}
      </button>
      <button type="button" onClick={toggleMuted} aria-label={isMuted ? "開啟直播聲音" : "將直播靜音"} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-white/15 hover:bg-white/25">
        {isMuted ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
      </button>
      <p className="min-w-0 flex-1 truncate px-1 text-xs font-bold">{title}</p>
      <button type="button" onClick={onToggleExpanded} aria-label={isExpanded ? "縮小直播小窗" : "展開直播小窗"} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-white/15 hover:bg-white/25">
        {isExpanded ? <Minimize2 size={18} aria-hidden="true" /> : <Maximize2 size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}

function useMiniPlayerState() {
  const [isExpanded, setIsExpanded] = useState(false);
  const [isPaused, setIsPaused] = useState(true);
  const [isMuted, setIsMuted] = useState(false);
  return { isExpanded, setIsExpanded, isPaused, setIsPaused, isMuted, setIsMuted };
}

function useLiveAttributionParams() {
  return {
    referralCode: useLiveQueryParam("ref"),
    sourcePageSlug: useLiveQueryParam("sourcePage"),
    liveShareCode: useLiveQueryParam("share"),
  };
}

function useCheckoutNavigationLock(isCheckoutOverlay: boolean) {
  const [isLocked, setIsLocked] = useState(false);
  const lockRef = useRef(false);
  const unlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const release = () => {
    lockRef.current = false;
    setIsLocked(false);
    if (unlockTimerRef.current) clearTimeout(unlockTimerRef.current);
    unlockTimerRef.current = null;
  };

  useEffect(() => {
    if (!isCheckoutOverlay || !lockRef.current) return;
    lockRef.current = false;
    setIsLocked(false);
    if (unlockTimerRef.current) clearTimeout(unlockTimerRef.current);
    unlockTimerRef.current = null;
  }, [isCheckoutOverlay]);
  useEffect(() => () => {
    if (unlockTimerRef.current) clearTimeout(unlockTimerRef.current);
  }, []);

  return {
    isLocked,
    begin: () => {
      if (lockRef.current) return false;
      lockRef.current = true;
      setIsLocked(true);
      return true;
    },
    release,
    retainUntilTimeout: (onTimeout: () => void) => {
      unlockTimerRef.current = setTimeout(() => {
        release();
        onTimeout();
      }, CHECKOUT_NAVIGATION_LOCK_TIMEOUT_MS);
    },
  };
}

type PlaybackPanel = "chat" | "products" | "form";

function LivePlaybackPanel({
  live,
  panel,
  sortedProducts,
  spotlightProduct,
  spotlightCardProduct,
  spotlightCardState,
  onReopenSpotlight,
  checkoutNavigation,
  trackProduct,
}: {
  live: LivePageData;
  panel: PlaybackPanel;
  sortedProducts: LiveProduct[];
  spotlightProduct: LiveProduct | undefined;
  spotlightCardProduct: LiveProduct | undefined;
  spotlightCardState: SpotlightCardState;
  onReopenSpotlight: () => void;
  checkoutNavigation: { isLocked: boolean };
  trackProduct: (productId: string) => Promise<void>;
}) {
  if (panel === "chat") return null;
  return (
    <aside id="live-playback-panel" aria-label={panel === "products" ? "直播商品" : "直播報名"} className="absolute bottom-20 left-3 right-3 z-30 max-h-[58vh] overflow-auto rounded-2xl border border-white/15 bg-white p-4 text-slate-950 shadow-2xl">
      {panel === "products" ? (
        <div className="grid gap-3">
          <div className="flex items-center justify-between">
            <h2 className="font-black">直播商品</h2>
            <span className="rounded-full border border-orange-200 bg-orange-50 px-2 py-1 text-xs font-black text-slate-950">{live.products.length} 件</span>
          </div>
          {sortedProducts.map((product) => (
            <article key={product.id} className={`rounded-xl border p-3 ${product.id === spotlightProduct?.id ? "border-orange-300 bg-orange-50" : "border-slate-200"}`}>
              <div className="flex gap-3">
                {product.imageUrl ? <Image src={product.imageUrl} alt={product.name} width={84} height={84} unoptimized className="h-20 w-20 rounded-lg object-cover" /> : null}
                <div className="min-w-0 flex-1">
                  <h3 className="line-clamp-1 font-bold">{product.name}</h3>
                  <p className="mt-1 line-clamp-2 text-xs text-slate-500">{product.description}</p>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <p className="font-black text-orange-700">{formatCurrency(product.priceCents, product.currency)}</p>
                    <button
                      type="button"
                      onClick={() => trackProduct(product.id)}
                      disabled={checkoutNavigation.isLocked}
                      aria-busy={checkoutNavigation.isLocked}
                      className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-orange-700 px-3 text-xs font-black text-white hover:bg-orange-800 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <ShoppingBag size={14} aria-hidden="true" />
                      {checkoutNavigation.isLocked ? "送出中…" : "購買"}
                    </button>
                  </div>
                  {spotlightCardState === "dismissed" && product.id === spotlightCardProduct?.id ? (
                    <button type="button" onClick={onReopenSpotlight} aria-label={`重新開啟推薦商品浮卡：${product.name}`} className="mt-2 min-h-11 w-full rounded-lg border border-orange-300 bg-white px-3 text-xs font-black text-orange-800 hover:bg-orange-50">
                      重新開啟推薦浮卡
                    </button>
                  ) : null}
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : null}

      {panel === "form" ? (
        live.form ? (
          <div>
            <div className="mb-4 flex items-start gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-blue-50 text-blue-700">
                <Sparkles size={18} />
              </span>
              <div>
                <h2 className="font-black">{live.form.headline}</h2>
                {live.form.description ? <p className="mt-1 text-sm text-slate-500">{live.form.description}</p> : null}
              </div>
            </div>
            <LeadForm formId={live.form.id} liveId={live.id} fields={live.form.fields} submitLabel={live.form.submitLabel} successMessage={live.form.successMessage} />
          </div>
        ) : live.formConfigurationUnavailable ? (
          <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">報名表欄位需要商家重新確認，目前暫停接收資料。</p>
        ) : (
          <p className="rounded-lg bg-slate-50 p-4 text-sm text-slate-600">這場直播尚未綁定報名表。</p>
        )
      ) : null}
    </aside>
  );
}

function LivePlaybackExperience({
  live,
  currentSeconds,
  referralCode,
  latestCtaEvent,
  latestProductEvent,
  spotlightProduct,
  spotlightCardProduct,
  spotlightCardState,
  sortedProducts,
  checkoutNavigation,
  trackCta,
  trackProduct,
  panel,
  onPanelChange,
  onSpotlightStateChange,
  checkoutError,
  admissionStatus,
  scheduledMessages,
  onAdmissionInvalid,
  playbackVideoRef,
  isPlaybackPaused,
  canControlPlayback,
  liveControls,
  viewerProfile,
}: {
  live: LivePageData;
  currentSeconds: number;
  referralCode: string | null;
  latestCtaEvent: LiveInteractionEvent | undefined;
  latestProductEvent: LiveInteractionEvent | undefined;
  spotlightProduct: LiveProduct | undefined;
  spotlightCardProduct: LiveProduct | undefined;
  spotlightCardState: SpotlightCardState;
  sortedProducts: LiveProduct[];
  checkoutNavigation: { isLocked: boolean };
  trackCta: () => Promise<void>;
  trackProduct: (productId: string) => Promise<void>;
  panel: PlaybackPanel;
  onPanelChange: (panel: PlaybackPanel) => void;
  onSpotlightStateChange: (state: SpotlightCardState) => void;
  checkoutError: string | null;
  admissionStatus: LiveAdmissionStatus;
  scheduledMessages: ScheduledRuntimeMessage[];
  onAdmissionInvalid: () => void;
  playbackVideoRef: RefObject<HTMLVideoElement | null>;
  isPlaybackPaused: boolean;
  canControlPlayback: boolean;
  /** Replaces the play/pause toggle while the broadcast is inside its live window. */
  liveControls?: ReactNode;
  viewerProfile?: LiveChatPanelProps["viewerProfile"];
}) {
  const productsAvailable = Boolean(latestProductEvent && spotlightCardProduct);
  // A seek or a refreshed timeline can move before the timed offer. Keep the
  // visible panel truthful even if an old client-side selection still says
  // "products"; the catalog must not leak before the trigger second.
  const visiblePanel = !productsAvailable && panel === "products" ? "chat" : panel;
  // The evergreen consultation CTA (諮詢 CTA) opens the live's own registration form.
  const consultationEvent = live.form
    ? [...live.interactionEvents].reverse().find((event) => event.eventType === EVERGREEN_CONSULTATION_EVENT_TYPE && event.triggerSec <= currentSeconds)
    : undefined;

  return (
    <>
      <div className="relative z-10 flex min-h-[calc(100vh-72px)] flex-col justify-end p-4 pb-24">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {liveControls ?? (canControlPlayback ? <PlaybackToggleButton videoRef={playbackVideoRef} isPaused={isPlaybackPaused} /> : null)}
          <span className="rounded-full bg-white/15 px-3 py-1 text-xs font-bold backdrop-blur-md">{secondsLabel(currentSeconds)}</span>
          {live.accentCopy ? <span className="rounded-full bg-orange-700/95 px-3 py-1 text-xs font-bold shadow-lg shadow-orange-950/30">{live.accentCopy}</span> : null}
          {referralCode ? <span className="rounded-full bg-blue-500/90 px-3 py-1 text-xs font-bold">推薦碼 {referralCode}</span> : null}
        </div>
        {consultationEvent ? (
          <button type="button" onClick={() => onPanelChange("form")} aria-controls={visiblePanel === "form" ? "live-playback-panel" : undefined}
            className="mb-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl bg-blue-700 px-4 py-3 text-sm font-black text-white shadow-2xl hover:bg-blue-800">
            <Send size={16} aria-hidden="true" />
            {consultationEvent.ctaLabel ?? "預約諮詢"}
          </button>
        ) : null}

        <ScriptedInteractionOverlay
          latestCtaEvent={latestCtaEvent}
          latestProductEvent={latestProductEvent}
          spotlightProduct={spotlightCardProduct}
          isSubmittingCheckout={checkoutNavigation.isLocked}
          spotlightCardState={spotlightCardState}
          onSpotlightStateChange={onSpotlightStateChange}
          trackCta={trackCta}
          trackProduct={trackProduct}
        />
        <div className="max-h-[46vh] min-h-0 overflow-y-auto rounded-2xl border border-white/10 bg-black/30 backdrop-blur-md">
          {canUseLiveAdvancedInteractions(true, admissionStatus, live.admissionRequired)
            ? <LiveViewerPrivateChat key={`${live.vendorId}:${live.id}:${admissionStatus}`} vendorId={live.vendorId} liveId={live.id} /> : null}
          <LiveChatPanel
            enabled={live.chatEnabled === true}
            admissionStatus={admissionStatus}
            vendorId={live.vendorId}
            liveId={live.id}
            scheduledMessages={scheduledMessages}
            onAdmissionInvalid={onAdmissionInvalid}
            viewerProfile={viewerProfile}
            started={getClientRuntimeState(live) !== "waiting"}
          />
        </div>
        {/* Evergreen sessions reveal offers per visitor; the server returns no ticker for them. */}
        {productsAvailable && !live.evergreen && canUseLiveAdvancedInteractions(true, admissionStatus, live.admissionRequired)
          ? <LivePurchaseBroadcastPanel key={`${live.vendorId}:${live.id}:${admissionStatus}`}
            vendorId={live.vendorId} liveId={live.id} onAdmissionInvalid={onAdmissionInvalid} /> : null}
      </div>

      <PlaybackNavigation panel={visiblePanel} onPanelChange={onPanelChange} productsAvailable={productsAvailable} />

      {checkoutError ? (
        <p role="alert" className="absolute bottom-24 left-3 right-3 z-40 rounded-xl bg-red-700 px-4 py-3 text-sm font-bold text-white shadow-xl">
          {checkoutError}
        </p>
      ) : null}

      <LivePlaybackPanel
        live={live}
        panel={visiblePanel}
        sortedProducts={sortedProducts}
        spotlightProduct={spotlightProduct}
        spotlightCardProduct={spotlightCardProduct}
        spotlightCardState={spotlightCardState}
        onReopenSpotlight={() => onSpotlightStateChange("expanded")}
        checkoutNavigation={checkoutNavigation}
        trackProduct={trackProduct}
      />
    </>
  );
}

function useExternalNavigationIntent({
  live,
  latestCtaEvent,
  admissionStatus,
  referralCode,
  videoRef,
  checkoutNavigation,
  streamUsage,
  router,
  setCheckoutError,
  setIsPlaybackPaused,
  resumeLivePlayback,
}: {
  live: LivePageData;
  latestCtaEvent: LiveInteractionEvent | undefined;
  admissionStatus: LiveAdmissionStatus;
  referralCode: string | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  checkoutNavigation: ReturnType<typeof useCheckoutNavigationLock>;
  streamUsage: ReturnType<typeof useStreamUsageTracker>;
  router: ReturnType<typeof useRouter>;
  setCheckoutError: (message: string | null) => void;
  setIsPlaybackPaused: (paused: boolean) => void;
  /** Present only inside the live window: staying on the page continues the broadcast. */
  resumeLivePlayback?: () => void;
}) {
  const [intent, setIntent] = useState<ExternalNavigationIntent | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const confirmLockRef = useRef(false);
  const triggerElementRef = useRef<HTMLElement | null>(null);
  const resumeOnCancelRef = useRef(false);

  async function completeProductCheckout(product: LiveProduct, checkoutUrl?: string, flashSaleRunId?: string) {
    if (!checkoutNavigation.begin()) return;
    setCheckoutError(null);
    void trackClientAnalytics({
      liveId: live.id,
      vendorId: live.vendorId,
      eventType: "product_click",
      payload: { productId: product.id, ref: referralCode },
    });
    let keepNavigationLocked = false;
    try {
      const started = await requestCheckout({ vendorId: live.vendorId, productId: product.id, checkoutUrl, navigateInternal: (path) => router.push(flashSaleRunId ? `${path}?flashSale=${encodeURIComponent(flashSaleRunId)}` : path) });
      if (!started) setCheckoutError("目前無法完成結帳，請稍後再試。");
      else if (!checkoutUrl) {
        keepNavigationLocked = true;
        checkoutNavigation.retainUntilTimeout(() => setCheckoutError("結帳頁載入逾時，請再試一次。"));
      }
    } finally {
      if (!keepNavigationLocked) checkoutNavigation.release();
    }
  }

  function openIntent(nextIntent: ExternalNavigationIntent) {
    triggerElementRef.current = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    resumeOnCancelRef.current = Boolean(resumeLivePlayback && videoRef.current && !videoRef.current.paused);
    videoRef.current?.pause();
    setIsPlaybackPaused(true);
    streamUsage.stop();
    setCheckoutError(null);
    setIntent(nextIntent);
  }

  async function trackProduct(productId: string, flashSaleRunId?: string) {
    if (admissionStatus !== "admitted") return setCheckoutError("直播目前無法提供購買，請稍後再試。");
    const product = live.products.find((item) => item.id === productId);
    if (!product) return setCheckoutError("目前無法完成結帳，請稍後再試。");
    // 快閃優惠只走原生結帳；不沿用舊播放器快照中的外部付款網址。
    if (flashSaleRunId) return completeProductCheckout(product, undefined, flashSaleRunId);
    if (!product.checkoutUrl) return completeProductCheckout(product, undefined, flashSaleRunId);
    const checkoutUrl = parseSafeExternalHttpUrl(product.checkoutUrl);
    if (!checkoutUrl) return setCheckoutError("目前無法完成結帳，請稍後再試。");
    openIntent({ kind: "product", productId: product.id, label: product.name, url: checkoutUrl });
  }

  async function trackCta() {
    if (!latestCtaEvent?.ctaLabel) return;
    if (admissionStatus !== "admitted") return setCheckoutError("直播目前無法提供導購，請稍後再試。");
    const ctaUrl = parseSafeExternalHttpUrl(latestCtaEvent.ctaUrl);
    if (!ctaUrl) return setCheckoutError("目前無法開啟這個連結，請稍後再試。");
    openIntent({ kind: "cta", label: latestCtaEvent.ctaLabel, url: ctaUrl });
  }

  async function confirm() {
    if (!intent || confirmLockRef.current) return;
    confirmLockRef.current = true;
    setIsConfirming(true);
    try {
      if (intent.kind === "product") {
        const product = live.products.find((item) => item.id === intent.productId);
        if (!product || admissionStatus !== "admitted") return setCheckoutError("目前無法完成結帳，請稍後再試。");
        await completeProductCheckout(product, intent.url);
      } else {
        void trackClientAnalytics({ liveId: live.id, vendorId: live.vendorId, eventType: "cta_click", payload: { label: intent.label, ref: referralCode } });
        if (!openExternalUrl(intent.url)) setCheckoutError("目前無法開啟這個連結，請稍後再試。");
        await Promise.resolve();
      }
    } finally {
      setIntent(null);
      setIsConfirming(false);
      confirmLockRef.current = false;
      triggerElementRef.current = null;
    }
  }

  return {
    intent,
    isConfirming,
    isPending: intent !== null,
    trackProduct,
    trackCta,
    confirm,
    cancel: () => {
      if (confirmLockRef.current) return;
      const trigger = triggerElementRef.current;
      setIntent(null);
      triggerElementRef.current = null;
      if (resumeOnCancelRef.current) resumeLivePlayback?.();
      resumeOnCancelRef.current = false;
      if (trigger && typeof requestAnimationFrame === "function") requestAnimationFrame(() => trigger.focus());
      else trigger?.focus();
    },
  };
}

function interactionControlsObscured(panel: PlaybackPanel, isCheckoutOverlay: boolean, navigationPending: boolean) {
  return panel !== "chat" || isCheckoutOverlay || navigationPending;
}

/** Page view and affiliate click, each sent once per admitted playback scope. */
function useAdmittedPlaybackAnalytics({ live, admitted, visitorId, referralCode, sourcePageSlug, liveShareCode }: {
  live: LivePageData;
  admitted: boolean;
  visitorId: string;
  referralCode: string | null;
  sourcePageSlug: string | null;
  liveShareCode: string | null;
}) {
  useEffect(() => {
    if (!admitted) return;
    void trackClientAnalytics({
      liveId: live.id,
      vendorId: live.vendorId,
      eventType: "page_view",
      payload: { slug: live.slug },
    });
  }, [admitted, live.id, live.slug, live.vendorId]);
  useEffect(() => {
    if (!admitted || (!referralCode && !sourcePageSlug && !liveShareCode) || typeof window === "undefined") return;
    void fetch(affiliateClickEndpoint(sourcePageSlug), {
      method: "POST",
      headers: clientHeaders,
      body: JSON.stringify({
        liveId: live.id,
        vendorId: live.vendorId,
        visitorId,
        ...(referralCode ? { referralCode } : {}),
        ...(liveShareCode ? { shareCode: liveShareCode } : {}),
        landingPath: `${window.location.pathname}${window.location.search}`,
      }),
    });
  }, [admitted, live.id, live.vendorId, liveShareCode, referralCode, sourcePageSlug, visitorId]);
}

/**
 * Attaches an HLS source to the player (hls.js first, native HLS only when
 * hls.js is unsupported). F-093: a signed Stream URL is renewed through the
 * admission-checked playback-source endpoint before its token lapses and
 * whenever playback hits an expired token (Cloudflare 401／403); on hls.js the
 * renewed token also re-signs the VOD segment URIs without reloading the player.
 */
export function useHlsPlayback({
  videoRef,
  playableSource,
  playableUrl,
  vendorId,
  liveId,
  runtimeState,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  playableSource: LivePlaybackSource | null;
  playableUrl: string | null;
  vendorId: string;
  liveId: string;
  runtimeState: LiveRuntimeState;
}) {
  // Renewal reads the latest scope without re-attaching the player when only
  // the runtime label changes; a new source re-runs the attach effect anyway.
  const renewalScopeRef = useRef({ vendorId, liveId, runtimeState });
  useEffect(() => {
    renewalScopeRef.current = { vendorId, liveId, runtimeState };
  }, [liveId, runtimeState, vendorId]);
  useEffect(() => {
    const video = videoRef.current;
    const hlsUrl = shouldUseHls(playableSource, playableUrl) ? playableUrl : null;
    if (!video || !hlsUrl) return;
    return attachHlsPlayback({
      video,
      url: hlsUrl,
      expiresInSeconds: playableSource?.expiresInSeconds,
      fetchSource: () => {
        const scope = renewalScopeRef.current;
        return fetchLivePlaybackSource(scope.vendorId, scope.liveId, scope.runtimeState);
      },
    });
  }, [playableSource, playableUrl, videoRef]);
}

/** The same condition LiveIdleState uses to show the waiting room card (never inside the checkout mini player). */
function isWaitingRoomView(live: LivePageData, runtimeState: LiveRuntimeState, isCheckoutOverlay: boolean) {
  if (runtimeState !== "waiting" || isCheckoutOverlay) return false;
  return !(live.evergreen && !live.evergreen.assigned);
}

/**
 * The player area while no video is mounted. In the waiting room the poster
 * (and the optional waiting video) fill it with their own darker shade;
 * otherwise the poster stays a plain cover background.
 */
function LivePlayerIdleBackdrop({ live, isWaitingRoom }: { live: LivePageData; isWaitingRoom: boolean }) {
  if (isWaitingRoom) {
    return (
      <LiveWaitingBackdrop vendorId={live.vendorId} liveId={live.id} heroImageUrl={live.heroImageUrl}
        hasWaitingVideo={live.hasWaitingVideo === true} scheduledAt={live.scheduledAt} serverNow={live.serverNow} />
    );
  }
  return <div className="h-full bg-cover bg-center" style={{ backgroundImage: live.heroImageUrl ? `url(${live.heroImageUrl})` : undefined }} />;
}

/** The player's top and bottom shade; the waiting backdrop brings its own. */
function LivePlayerShade({ hidden }: { hidden: boolean }) {
  if (hidden) return null;
  return <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/55 via-black/10 to-black/85" />;
}

export function LivePlayback({ live }: { live: LivePageData }) {
  const router = useRouter(); const pathname = usePathname();
  const isCheckoutOverlay = isInternalCheckoutPath(pathname);
  const runtimeState = getClientRuntimeState(live);
  const isPlayableRuntime = isPlayableRuntimeState(runtimeState);
  const isWaitingRoom = isWaitingRoomView(live, runtimeState, isCheckoutOverlay);
  const [panel, setPanel] = useState<"chat" | "products" | "form">("chat");
  const [currentSeconds, setCurrentSeconds] = useState(0);
  const [reportedProgress, setReportedProgress] = useState<Set<number>>(() => new Set());
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [streamQuotaExhausted, setStreamQuotaExhausted] = useState(false);
  const [admissionRefreshKey, setAdmissionRefreshKey] = useState(0);
  const [spotlightCardState, setSpotlightCardState] = useState<SpotlightCardState>("expanded");
  const { isExpanded: isMiniPlayerExpanded, setIsExpanded: setIsMiniPlayerExpanded, isPaused: isPlaybackPaused, setIsPaused: setIsPlaybackPaused, isMuted: isPlaybackMuted, setIsMuted: setIsPlaybackMuted } = useMiniPlayerState();
  const checkoutNavigation = useCheckoutNavigationLock(isCheckoutOverlay);
  const refreshAdmission = useMemo(() => () => setAdmissionRefreshKey((current) => current + 1), []);
  const refreshWaitingRoom = useMemo(() => () => router.refresh(), [router]);
  const evergreenPlayback = useEvergreenPlayback({ live, runtimeState, refresh: refreshWaitingRoom, onTick: setCurrentSeconds });
  const waitingCountdownSeconds = useWaitingRoomCountdown({
    liveId: live.id,
    runtimeState,
    scheduledAt: live.scheduledAt,
    serverNow: live.serverNow,
    onRefresh: refreshWaitingRoom,
  });
  // Public pages opt into admission-required SSR; direct component fixtures can
  // keep the admitted default while testing the rest of the playback contract.
  const admissionStatus = useLiveAdmission({
    vendorId: live.vendorId,
    liveId: live.id,
    admissionRequired: isPlayableRuntime && live.admissionRequired === true,
    refreshKey: admissionRefreshKey,
  });
  const visibleAdmissionStatus: LiveAdmissionStatus = isPlayableRuntime ? admissionStatus : "admitted";
  // Owner 2026-11-26: an admitted viewer of a room with chat sets a nickname
  // and avatar before the live video loads; replay only asks when posting.
  // While that gate is open the player treats the viewer as not yet
  // admitted: no playback source request, no autoplay and no controls.
  const profileGate = useLiveViewerProfileGate({
    vendorId: live.vendorId,
    liveId: live.id,
    runtimeState,
    admissionRequired: live.admissionRequired === true,
    chatEnabled: live.chatEnabled === true,
    admissionStatus,
  });
  const playbackAdmissionStatus = profileGate.playbackAdmissionStatus;
  const visiblePlaybackAdmissionStatus: LiveAdmissionStatus = isPlayableRuntime ? playbackAdmissionStatus : "admitted";
  const visiblePlaybackSource = useLivePlaybackSource({
    ...live,
    admissionRequired: isPlayableRuntime && live.admissionRequired === true,
  }, playbackAdmissionStatus);
  const playableSource = !isPlayableRuntime || streamQuotaExhausted ? null : visiblePlaybackSource;
  const playableUrl = playableSource?.playbackUrl ?? null;
  const playbackMedia = playbackMediaProps(playableSource, playableUrl, isCheckoutOverlay);
  const playbackSourceState = playbackSourceStatus({
    streamQuotaExhausted,
    isPlayableRuntime,
    admissionStatus: playbackAdmissionStatus,
    hasPlayableSource: Boolean(playableSource),
  });
  const videoRef = useRef<HTMLVideoElement>(null);
  const seekSourceIdentityRef = useRef<string | null>(null);
  const seekAppliedRef = useRef(false);
  const previousPlaybackUrlRef = useRef<string | null>(null);
  const previousPlaybackSeekIdentityRef = useRef<string | null>(null);
  const endedRefreshIdentityRef = useRef<string | null>(null);
  const playbackStartSeconds = playableSource && runtimeState !== "replay"
    ? normalizePlaybackStartSeconds(playableSource.playbackStartSeconds)
    : 0;
  const playbackSeekIdentity = playableSource
    ? `${live.id}:${runtimeState}:${playableSource.playbackUrl}:${playbackStartSeconds}`
    : null;
  const hasPlaybackVideo = !streamQuotaExhausted && isPlayableRuntime && Boolean(playableSource || live.videoUrl);
  // Inside its live window a scheduled broadcast starts by itself and offers no
  // pause or seek UI; replay keeps the regular player.
  const liveWindow = useLiveWindowPlayback({
    runtimeState,
    isPlayableRuntime,
    admitted: visiblePlaybackAdmissionStatus === "admitted",
    streamQuotaExhausted,
    evergreenLocked: evergreenPlayback.locked,
    isBrowserStream: isBrowserStreamSource(playableSource),
    hasVideo: hasPlaybackVideo,
    videoRef,
    isPaused: isPlaybackPaused,
    isMuted: isPlaybackMuted,
    setIsMuted: setIsPlaybackMuted,
  });
  const { begin: beginLiveWindow } = liveWindow;
  const applyPlaybackStart = useMemo(() => (video: HTMLVideoElement) => {
    if (!playbackSeekIdentity) return;
    if (seekSourceIdentityRef.current !== playbackSeekIdentity) {
      seekSourceIdentityRef.current = playbackSeekIdentity;
      seekAppliedRef.current = false;
    }
    if (seekAppliedRef.current) return;
    video.currentTime = playbackStartSeconds;
    seekAppliedRef.current = true;
    previousPlaybackUrlRef.current = playableUrl;
    previousPlaybackSeekIdentityRef.current = playbackSeekIdentity;
    beginLiveWindow(video, playbackStartSeconds);
  }, [beginLiveWindow, playableUrl, playbackSeekIdentity, playbackStartSeconds]);
  useEffect(() => {
    if (seekSourceIdentityRef.current === playbackSeekIdentity) return;
    const previousPlaybackUrl = previousPlaybackUrlRef.current;
    const previousPlaybackSeekIdentity = previousPlaybackSeekIdentityRef.current;
    seekSourceIdentityRef.current = playbackSeekIdentity;
    seekAppliedRef.current = false;
    if (!playableUrl) return;
    previousPlaybackUrlRef.current = playableUrl;
    previousPlaybackSeekIdentityRef.current = playbackSeekIdentity;
    const video = videoRef.current;
    const canApplyToExistingMetadata = previousPlaybackUrl === playableUrl
      && previousPlaybackSeekIdentity !== null
      && previousPlaybackSeekIdentity !== playbackSeekIdentity;
    if (canApplyToExistingMetadata && video && video.readyState >= 1) applyPlaybackStart(video);
  }, [applyPlaybackStart, playableUrl, playbackSeekIdentity, playbackStartSeconds]);
  const visitorId = useMemo(
    () => (typeof window === "undefined"
      ? "server"
      : getOrCreateVisitorId(live.vendorId, () => crypto.randomUUID(), () => window.localStorage)),
    [live.vendorId],
  );
  const { referralCode, sourcePageSlug, liveShareCode } = useLiveAttributionParams();
  const streamUsage = useStreamUsageTracker({
    vendorId: live.vendorId,
    liveId: live.id,
    sourcePageSlug,
    liveShareCode,
    onQuotaExhausted: () => {
      const video = videoRef.current;
      video?.pause();
      video?.removeAttribute("src");
      video?.load();
      setStreamQuotaExhausted(true);
    },
  });
  const triggeredEvents = live.interactionEvents.filter((event) => event.triggerSec <= currentSeconds);
  const scheduledMessages = (live.scheduledMessages ?? []).filter((message) => message.triggerSec <= currentSeconds);
  const latestCtaEvent = [...triggeredEvents].reverse().find((event) => event.eventType === "cta_switch" && event.ctaLabel);
  const { latestProductEvent, spotlightCardProduct, spotlightProduct, sortedProducts } = resolveProductSpotlight(live.products, triggeredEvents);
  const externalNavigation = useExternalNavigationIntent({ live, latestCtaEvent, admissionStatus, referralCode, videoRef,
    checkoutNavigation, streamUsage, router, setCheckoutError, setIsPlaybackPaused,
    resumeLivePlayback: liveWindow.resumeWhenLive });
  useAdmittedPlaybackAnalytics({ live, admitted: isPlayableRuntime && admissionStatus === "admitted", visitorId, referralCode, sourcePageSlug, liveShareCode });
  useHlsPlayback({ videoRef, playableSource, playableUrl, vendorId: live.vendorId, liveId: live.id, runtimeState });


  function trackProgress(seconds: number) {
    const checkpoints = [30, 60, 120, 300, 600] as const;
    const checkpoint = checkpoints.find((value) => seconds >= value && !reportedProgress.has(value));
    if (!checkpoint) return;
    const nextReported = new Set(reportedProgress);
    nextReported.add(checkpoint);
    setReportedProgress(nextReported);
    void trackClientAnalytics({
      liveId: live.id,
      vendorId: live.vendorId,
      eventType: "play_progress",
      payload: { seconds: checkpoint, ref: referralCode },
    });
  }

  function handlePlaybackEnded() {
    setIsPlaybackPaused(true);
    liveWindow.markEnded();
    streamUsage.stop();
    if (!isPlayableRuntime || !live.admissionRequired || !playableSource) return;
    const refreshIdentity = `${live.id}:${playableSource.playbackUrl}`;
    if (endedRefreshIdentityRef.current === refreshIdentity) return;
    endedRefreshIdentityRef.current = refreshIdentity;
    router.refresh();
    refreshAdmission();
  }

  return (
    <main
      className={playbackPageClass(isCheckoutOverlay)}
      data-checkout-overlay-active={isCheckoutOverlay ? "true" : "false"}
    >
      <LiveAdvancedInteractions
        vendorId={live.vendorId}
        liveId={live.id}
        currentSeconds={currentSeconds}
        events={live.interactionEvents}
        onCheckout={externalNavigation.trackProduct}
        obscured={interactionControlsObscured(panel, isCheckoutOverlay, externalNavigation.isPending)}
        enabled={canUseLiveAdvancedInteractions(isPlayableRuntime, admissionStatus, live.admissionRequired)}
      />
      <DirectEntryAttributionReset enabled={isPlayableRuntime} />
      <LiveShareUrlCleanup liveShareCode={liveShareCode} />
      <section className={playbackSectionClass(isCheckoutOverlay)}>
        <div
          data-testid="persistent-live-player"
          data-live-player-mode={isCheckoutOverlay ? "checkout" : "page"}
          data-playback-source-state={playbackSourceState}
          className={persistentPlayerShellClass(isCheckoutOverlay, isMiniPlayerExpanded)}
        >
          {hasPlaybackVideo ? (
            <video
              ref={videoRef}
              className={playbackMedia.className}
              src={playbackMedia.src}
              // A locked evergreen session has no seek bar; the guard below
              // also pulls back keyboard or script seeks and rate changes.
              controls={nativeControlsAllowed(visiblePlaybackAdmissionStatus, [streamQuotaExhausted, evergreenPlayback.locked, liveWindow.active])}
              aria-describedby={streamQuotaExhausted ? "stream-quota-alert" : undefined}
              playsInline
              poster={live.heroImageUrl ?? undefined}
              onLoadedMetadata={(event) => applyPlaybackStart(event.currentTarget)}
              onSeeking={(event) => evergreenPlayback.guard(event.currentTarget)}
              onRateChange={(event) => evergreenPlayback.guard(event.currentTarget)}
              onTimeUpdate={(event) => {
                if (streamQuotaExhausted) return;
                const seconds = Math.floor(evergreenPlayback.position(event.currentTarget));
                streamUsage.track(event.currentTarget.currentTime);
                setCurrentSeconds(seconds);
                trackProgress(seconds);
              }}
              onPlay={(event) => {
                if (streamQuotaExhausted) {
                  event.currentTarget.pause();
                  return;
                }
                evergreenPlayback.guard(event.currentTarget, true);
                // Resuming after a pause (e.g. OS media keys) rejoins the live position.
                liveWindow.seekToLivePosition(event.currentTarget);
                setIsPlaybackPaused(false);
                streamUsage.start(event.currentTarget.currentTime);
                // A signed-URL source swap resumes playback; it is not a viewer play.
                if (!consumeSourceSwapPlay(event.currentTarget)) void trackClientAnalytics({
                  liveId: live.id,
                  vendorId: live.vendorId,
                  eventType: "video_play",
                  payload: { slug: live.slug, ref: referralCode },
                });
              }}
              onPause={() => { setIsPlaybackPaused(true); streamUsage.stop(); }}
              onEnded={handlePlaybackEnded}
              onVolumeChange={(event) => setIsPlaybackMuted(event.currentTarget.muted)}
            />
          ) : (
            <LivePlayerIdleBackdrop live={live} isWaitingRoom={isWaitingRoom} />
          )}
          <BrowserMediaReceiver source={playableSource} videoRef={videoRef} liveId={live.id} vendorId={live.vendorId} />
          <LivePlayerShade hidden={isWaitingRoom} />
          {isCheckoutOverlay && isPlayableRuntime ? (
            <PersistentMiniPlayerControls title={live.title} videoRef={videoRef} isPaused={isPlaybackPaused} isMuted={isPlaybackMuted}
              isExpanded={isMiniPlayerExpanded} onBack={() => router.back()} onMutedChange={setIsPlaybackMuted}
              onToggleExpanded={() => setIsMiniPlayerExpanded((current) => !current)} />
          ) : null}
        </div>

        <HideDuringCheckout active={isCheckoutOverlay}>
          <LiveBrandHeader live={live} runtimeState={runtimeState} />
          {isPlayableRuntime && streamQuotaExhausted ? <StreamQuotaAlert /> : null}

          {isPlayableRuntime ? (
            <LivePlaybackExperience
              live={live}
              currentSeconds={currentSeconds}
              referralCode={referralCode}
              latestCtaEvent={latestCtaEvent}
              latestProductEvent={latestProductEvent}
              spotlightProduct={spotlightProduct}
              spotlightCardProduct={spotlightCardProduct}
              spotlightCardState={spotlightCardState}
              sortedProducts={sortedProducts}
              checkoutNavigation={{ isLocked: checkoutNavigation.isLocked || externalNavigation.isPending }}
              trackCta={externalNavigation.trackCta}
              trackProduct={externalNavigation.trackProduct}
              panel={panel}
              onPanelChange={setPanel}
              onSpotlightStateChange={setSpotlightCardState}
              checkoutError={checkoutError}
              admissionStatus={visibleAdmissionStatus}
              scheduledMessages={scheduledMessages}
              onAdmissionInvalid={refreshAdmission}
              playbackVideoRef={videoRef}
              isPlaybackPaused={isPlaybackPaused}
              canControlPlayback={canControlOverlayPlayback(hasPlaybackVideo, visiblePlaybackAdmissionStatus, liveWindow.active)}
              liveControls={liveWindow.controls}
              viewerProfile={profileGate.chat}
            />
          ) : (
            <LiveIdleState live={live} runtimeState={runtimeState} countdownSeconds={waitingCountdownSeconds} evergreenPlayback={evergreenPlayback} />
          )}
          <ExternalNavigationConfirmDialog
            intent={externalNavigation.intent}
            isConfirming={externalNavigation.isConfirming}
            onCancel={externalNavigation.cancel}
            onConfirm={externalNavigation.confirm}
            resumesOnCancel={liveWindow.active}
          />
          <LiveAdmissionOverlay status={visibleAdmissionStatus} />
          <LiveViewerProfileLayer dialog={profileGate.dialog} />
        </HideDuringCheckout>
      </section>
    </main>
  );
}
