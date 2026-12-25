import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookState = vi.hoisted(() => ({
  cursor: 0,
  refCursor: 0,
  effectCursor: 0,
  effectsEnabled: false,
  values: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ dependencies?: readonly unknown[]; cleanup?: () => void }>,
  pendingEffects: [] as Array<{
    index: number;
    effect: () => void | (() => void);
    dependencies?: readonly unknown[];
  }>,
}));
const navigation = vi.hoisted(() => ({
  pathname: "/live/test-fixture-live",
  push: vi.fn(),
  back: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ push: navigation.push, back: navigation.back, refresh: navigation.refresh }),
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();

  return {
    ...react,
    useEffect: (effect: () => void | (() => void), dependencies?: readonly unknown[]) => {
      if (!hookState.effectsEnabled) return;
      const index = hookState.effectCursor++;
      const previous = hookState.effects[index];
      const unchanged = previous
        && dependencies !== undefined
        && previous.dependencies !== undefined
        && dependencies.length === previous.dependencies.length
        && dependencies.every((dependency, dependencyIndex) => Object.is(dependency, previous.dependencies?.[dependencyIndex]));
      if (!unchanged) hookState.pendingEffects.push({ index, effect, dependencies });
    },
    useMemo: <Value,>(factory: () => Value) => factory(),
    useRef: <Value,>(initialValue: Value) => {
      const index = hookState.refCursor++;
      if (!hookState.refs[index]) hookState.refs[index] = { current: initialValue };
      return hookState.refs[index] as { current: Value };
    },
    useState: <Value,>(initialValue: Value | (() => Value)) => {
      const index = hookState.cursor++;
      if (hookState.values.length === index) {
        hookState.values.push(typeof initialValue === "function" ? (initialValue as () => Value)() : initialValue);
      }

      const setValue = (nextValue: Value | ((currentValue: Value) => Value)) => {
        const currentValue = hookState.values[index] as Value;
        hookState.values[index] = typeof nextValue === "function"
          ? (nextValue as (currentValue: Value) => Value)(currentValue)
          : nextValue;
      };

      return [hookState.values[index] as Value, setValue] as const;
    },
  };
});

vi.mock("@/lib/hls-playback-attachment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/hls-playback-attachment")>();
  return { ...actual, attachHlsPlayback: vi.fn(actual.attachHlsPlayback) };
});
vi.mock("@/lib/client-analytics", () => ({ trackClientAnalytics: vi.fn() }));
const productPush = vi.hoisted(() => {
  const idle = () => ({ status: "idle", pushed: null, cardSize: "small", purchaseBroadcast: { enabled: true, showOnMobile: true } });
  return { idle, view: idle() as Record<string, unknown>, calls: [] as Array<Record<string, unknown>> };
});
vi.mock("./use-live-product-push", () => ({
  useLiveProductPush: (options: Record<string, unknown>) => { productPush.calls.push(options); return productPush.view; },
}));
vi.mock("@/lib/stream-usage-client", () => ({ postStreamUsageHeartbeat: vi.fn() }));
vi.mock("@/lib/visitor-id", () => ({ getOrCreateVisitorId: () => "test-fixture-visitor-id" }));

import { postStreamUsageHeartbeat } from "@/lib/stream-usage-client";
import { trackClientAnalytics } from "@/lib/client-analytics";
import { swapNativePlaybackSource } from "@/lib/signed-playback-renewal";
import { attachHlsPlayback } from "@/lib/hls-playback-attachment";
import type { ScheduledRuntimeMessage } from "@/lib/live-chat-contract";
import { EmptyState } from "./ds/empty-state";
import { LiveBadge } from "./ds/live-badge";
import { LiveChatPanel } from "./live-chat-panel";
import { LivePurchaseBroadcastPanel } from "./live-purchase-broadcast-panel";
import { LiveViewerPrivateChat } from "./live-viewer-private-chat";
import { isResumedLivePartnerEntry, readLivePartnerEntry, recordLiveEntryClick, rememberLivePartnerEntry, type LivePartnerRecords } from "@/lib/live-partner-destination-client";
import { affiliateClickEndpoint, CHECKOUT_NAVIGATION_LOCK_TIMEOUT_MS, checkoutPagePath, getLiveStatusLabel, getStreamUsageRetryDelayMs, getWaitingCountdownSeconds, isHlsPlaybackUrl, isInternalCheckoutPath, LivePlayback, normalizePlaybackStartSeconds, openExternalUrl, PersistentMiniPlayerControls, PlaybackNavigation, PlaybackToggleButton, playbackMediaProps, ProductSpotlightCard, requestCheckout, ScriptedInteractionOverlay, shouldResetAffiliateAttribution, STREAM_USAGE_RETRY_DELAYS_MS, stripLiveShareFromUrl, submitCheckout, useHlsPlayback, useLiveAdmission, useLivePlaybackSource } from "./live-playback";

/** Hook-free components the shallow harness renders inline. */
const RENDERED_COMPONENT_NAMES = [
  "LiveWaitingRoom",
  "LivePlayerIdleBackdrop",
  "LivePlayerShade",
  "LiveUnavailableNotice",
  "LiveIdleState",
  "EvergreenPreparingNotice",
  "EvergreenEndedNotice",
  "LivePlaybackExperience",
  "LiveAutoplayControls",
  "LivePlaybackPanel",
  "ProductSpotlightCard",
  "LiveStageCorner",
  "ExternalNavigationConfirmDialog",
];

type ElementNode = {
  type: unknown;
  props: Record<string, unknown>;
};

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === "object" && value !== null && "props" in value && "type" in value;
}

function findElements(value: unknown, predicate: (element: ElementNode) => boolean): ElementNode[] {
  if (Array.isArray(value)) return value.flatMap((child) => findElements(child, predicate));
  if (!isElementNode(value)) return [];

  const renderedChildren = value.type === ScriptedInteractionOverlay
    ? ScriptedInteractionOverlay(value.props as Parameters<typeof ScriptedInteractionOverlay>[0])
    : value.type === PersistentMiniPlayerControls
      ? PersistentMiniPlayerControls(value.props as Parameters<typeof PersistentMiniPlayerControls>[0])
      : typeof value.type === "function" && RENDERED_COMPONENT_NAMES.includes(value.type.name)
        ? (value.type as (props: Record<string, unknown>) => unknown)(value.props)
    : value.props.children;

  return [
    ...(predicate(value) ? [value] : []),
    ...findElements(renderedChildren, predicate),
  ];
}

function textContent(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textContent).join("");
  if (!isElementNode(value)) return "";
  return value.type === ScriptedInteractionOverlay
    ? textContent(ScriptedInteractionOverlay(value.props as Parameters<typeof ScriptedInteractionOverlay>[0]))
    : value.type === PersistentMiniPlayerControls
      ? textContent(PersistentMiniPlayerControls(value.props as Parameters<typeof PersistentMiniPlayerControls>[0]))
      : typeof value.type === "function" && RENDERED_COMPONENT_NAMES.includes(value.type.name)
        ? textContent((value.type as (props: Record<string, unknown>) => unknown)(value.props))
      : textContent(value.props.children);
}

const live: Parameters<typeof LivePlayback>[0]["live"] = {
  id: "test-fixture-live-1",
  title: "測試直播",
  slug: "test-fixture-live",
  status: "live",
  description: null,
  accentCopy: null,
  heroImageUrl: null,
  videoUrl: null,
  vendorId: "test-fixture-vendor-1",
  brand: { name: "測試品牌", logoUrl: null, primaryColor: "#000000", ctaColor: "#f97316" },
  form: null,
  interactionEvents: [],
  scheduledMessages: [],
  chatEnabled: false,
  products: [
    { id: "test-fixture-product-1", name: "測試商品一", description: null, priceCents: 1000, compareAtCents: null, currency: "TWD", imageUrl: null, checkoutUrl: null, offerLabel: null },
    { id: "test-fixture-product-2", name: "測試商品二", description: null, priceCents: 2000, compareAtCents: null, currency: "TWD", imageUrl: null, checkoutUrl: null, offerLabel: null },
  ],
};

function productSpotlightEvent(id: string, triggerSec: number, productId: string) {
  return {
    id,
    eventType: "product_spotlight",
    triggerSec,
    title: "商品聚焦",
    message: null,
    productId,
    ctaLabel: null,
    ctaUrl: null,
    role: null,
  };
}

function renderLive(
  overrides: Partial<Parameters<typeof LivePlayback>[0]["live"]> = {},
  onPartnerCheckout?: (productId: string) => void,
) {
  hookState.cursor = 0;
  hookState.refCursor = 0;
  hookState.effectCursor = 0;
  return LivePlayback({ live: { ...live, ...overrides }, onPartnerCheckout });
}

function AdmissionPlaybackHarness({ refreshKey }: { refreshKey: number }) {
  const admissionStatus = useLiveAdmission({
    vendorId: live.vendorId,
    liveId: live.id,
    admissionRequired: true,
    refreshKey,
  });
  const playbackSource = useLivePlaybackSource({ ...live, admissionRequired: true }, admissionStatus, refreshKey);
  return { admissionStatus, playbackSource };
}

function renderAdmissionPlayback(refreshKey = 0) {
  hookState.cursor = 0;
  hookState.refCursor = 0;
  hookState.effectCursor = 0;
  return AdmissionPlaybackHarness({ refreshKey });
}

function PlaybackSourceHarness({
  overrides,
  admissionStatus,
  refreshKey,
}: {
  overrides: Partial<Parameters<typeof LivePlayback>[0]["live"]>;
  admissionStatus: "checking" | "admitted" | "blocked";
  refreshKey: number;
}) {
  return useLivePlaybackSource({ ...live, admissionRequired: true, ...overrides }, admissionStatus, refreshKey);
}

function renderPlaybackSource(
  overrides: Partial<Parameters<typeof LivePlayback>[0]["live"]> = {},
  admissionStatus: "checking" | "admitted" | "blocked" = "admitted",
  refreshKey = 0,
) {
  hookState.cursor = 0;
  hookState.refCursor = 0;
  hookState.effectCursor = 0;
  return PlaybackSourceHarness({ overrides, admissionStatus, refreshKey });
}

async function flushHookEffects() {
  const pendingEffects = hookState.pendingEffects.splice(0);
  for (const pending of pendingEffects) {
    hookState.effects[pending.index]?.cleanup?.();
    const cleanup = pending.effect();
    hookState.effects[pending.index] = {
      dependencies: pending.dependencies,
      cleanup: typeof cleanup === "function" ? cleanup : undefined,
    };
  }
  await Promise.resolve();
  await Promise.resolve();
}

/** Lets an admission answer finish reading its body (A12-05) before the next render. */
async function settleMicrotasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function cleanupHookEffects() {
  for (const effect of hookState.effects) effect.cleanup?.();
  hookState.effects = [];
  hookState.pendingEffects = [];
  hookState.effectsEnabled = false;
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function checkoutButtons(tree: unknown) {
  return findElements(tree, (element) => (
    element.type === "button" && ["立即搶購", "結帳送出中…", "購買", "送出中…"].includes(textContent(element.props.children))
  ));
}

function checkoutErrors(tree: unknown) {
  return findElements(tree, (element) => element.props.role === "alert");
}

describe("LivePlayback checkout", () => {
  it("never carries an admitted claim into another tenant or live before effects run", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
    const AdmissionHarness = (vendorId: string, liveId: string, refreshKey = 0) => {
      hookState.cursor = 0;
      hookState.effectCursor = 0;
      return useLiveAdmission({ vendorId, liveId, refreshKey, admissionRequired: true });
    };
    expect(AdmissionHarness("tenant-a", "live-a")).toBe("checking");
    await flushHookEffects();
    expect(AdmissionHarness("tenant-a", "live-a")).toBe("admitted");
    expect(AdmissionHarness("tenant-b", "live-a")).toBe("checking");
    expect(AdmissionHarness("tenant-a", "live-b")).toBe("checking");
    expect(AdmissionHarness("tenant-a", "live-a", 1)).toBe("checking");
  });

  it("does not carry the waiting room's initial admitted claim into the playing room", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const AdmissionHarness = (admissionRequired: boolean) => {
      hookState.cursor = 0;
      hookState.effectCursor = 0;
      return useLiveAdmission({ vendorId: "tenant-a", liveId: "live-a", refreshKey: 0, admissionRequired });
    };
    // Waiting room: nothing to admit yet, so the status is the harmless default.
    expect(AdmissionHarness(false)).toBe("admitted");
    expect(fetchMock).not.toHaveBeenCalled();
    // The room starts playing: no viewer-facing read or source request may rely on that old claim.
    expect(AdmissionHarness(true)).toBe("checking");
    await flushHookEffects();
    expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/live-admission" && (init as RequestInit).method === "POST")).toBe(true);
    expect(AdmissionHarness(true)).toBe("admitted");
  });

  it("reveals purchase broadcasts only after admission and product reveal, then removes them during revalidation", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval, location: { search: "" }, localStorage: {} });
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => Promise.resolve({
      ok: true,
      json: async () => String(input).startsWith("/api/live-playback-source?")
        ? { playbackUrl: "https://video.example.test/purchase.mp4", playbackStartSeconds: 0 }
        : {},
    })));
    const scope = { runtimeState: "playing" as const, status: "live", admissionRequired: true };
    const cards = (tree: unknown) => findElements(tree, element => element.type === LivePurchaseBroadcastPanel);
    const privateChat = (tree: unknown) => findElements(tree, element => element.type === LiveViewerPrivateChat);
    expect(cards(renderLive(scope))).toHaveLength(0);
    expect(privateChat(renderLive(scope))).toHaveLength(0);
    await flushHookEffects();
    renderLive(scope);
    await flushHookEffects();
    expect(cards(renderLive(scope))).toHaveLength(0);
    expect(privateChat(renderLive(scope))).toHaveLength(1);
    const revealed = { ...scope, interactionEvents: [productSpotlightEvent("purchase-reveal", 0, "test-fixture-product-1")] };
    const panel = cards(renderLive(revealed));
    expect(panel).toHaveLength(1);
    expect(panel[0].props).toMatchObject({ vendorId: live.vendorId, liveId: live.id, enabled: true, showOnMobile: true });
    // Presenter settings flow into the notices; the push poll only runs once admitted.
    expect(productPush.calls.at(-1)).toMatchObject({ vendorId: live.vendorId, liveId: live.id, enabled: true });
    productPush.view = { ...productPush.idle(), status: "ready", purchaseBroadcast: { enabled: false, showOnMobile: false } };
    expect(cards(renderLive(revealed))[0]?.props).toMatchObject({ enabled: false, showOnMobile: false });
    productPush.view = productPush.idle();
    (panel[0].props.onAdmissionInvalid as () => void)();
    expect(cards(renderLive(revealed))).toHaveLength(0);
    expect(privateChat(renderLive(revealed))).toHaveLength(0);
  });

  it("does not poll presenter pushes before admission", () => {
    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    expect(productPush.calls.length).toBeGreaterThan(0);
    expect(productPush.calls.every((call) => call.enabled === false)).toBe(true);
  });

  it("shows the presenter push in the chosen card size and re-opens it on a new push", () => {
    const pushed = {
      liveProductId: "lp-2", productId: "test-fixture-product-2", name: "推送商品", imageUrl: null,
      priceCents: 1500, compareAtCents: 2000, currency: "TWD", pushedAt: "2026-12-16T10:00:00.000Z",
    };
    productPush.view = { ...productPush.idle(), status: "ready", pushed, cardSize: "large" };
    const scriptEvents = [productSpotlightEvent("script-first", 0, "test-fixture-product-1")];
    let tree = renderLive({ interactionEvents: scriptEvents });
    const spotlight = () => findElements(tree, (element) => element.type === ProductSpotlightCard)[0];
    expect(spotlight()?.props).toMatchObject({ size: "large", state: "expanded" });
    expect(spotlight()?.props.product as { id: string; name: string }).toMatchObject({ id: "test-fixture-product-2", name: "推送商品" });

    const close = findElements(tree, (element) => element.type === "button" && element.props["aria-label"] === "關閉推薦商品浮卡")[0];
    (close?.props.onClick as () => void)();
    tree = renderLive({ interactionEvents: scriptEvents });
    expect(findElements(tree, (element) => element.props["data-spotlight-state"] !== undefined)).toHaveLength(0);

    // Pushing again (new pushedAt) shows the card again.
    productPush.view = { ...productPush.view, pushed: { ...pushed, pushedAt: "2026-12-16T10:05:00.000Z" } };
    tree = renderLive({ interactionEvents: scriptEvents });
    expect(spotlight()?.props.state).toBe("expanded");

    // Retracting returns to the script spotlight, still in the presenter's size.
    productPush.view = { ...productPush.view, pushed: null };
    tree = renderLive({ interactionEvents: scriptEvents });
    expect((spotlight()?.props.product as { id: string }).id).toBe("test-fixture-product-1");
    expect(spotlight()?.props.size).toBe("large");
    productPush.view = productPush.idle();
  });

  it("does not expose broadcasts through a legacy playback without admission", () => {
    const tree = renderLive({
      videoUrl: "https://video.example.test/legacy.mp4",
      admissionRequired: false,
      interactionEvents: [productSpotlightEvent("legacy-reveal", 0, "test-fixture-product-1")],
    });
    expect(findElements(tree, element => element.type === LivePurchaseBroadcastPanel)).toHaveLength(0);
    expect(findElements(tree, element => element.type === LiveViewerPrivateChat)).toHaveLength(0);
  });
  it("removes the bearer Live share from the browser URL while preserving safe navigation state", () => {
    expect(stripLiveShareFromUrl("https://app.example.test/live/webinar?share=tls1.fixture&ref=ignored#form"))
      .toBe("/live/webinar?ref=ignored#form");
  });
  it("builds a source-page-aware affiliate click endpoint", () => {
    expect(affiliateClickEndpoint("partner b")).toBe("/api/affiliate-clicks?sourcePage=partner+b");
    expect(affiliateClickEndpoint(null)).toBe("/api/affiliate-clicks");
  });

  it.each([
    ["", true],
    ["?utm_source=direct", true],
    ["?ref=EDEN10", false],
    ["?sourcePage=partner-page", false],
    ["?ref=&sourcePage=", true],
    // Its click replaces or clears the attribution; a reset sent beside it could win the race and drop the sale's credit.
    ["?share=tls1.fixture", false],
  ])("classifies %s as direct-entry attribution=%s", (search, expected) => {
    expect(shouldResetAffiliateAttribution(search)).toBe(expected);
  });

  afterEach(() => {
    cleanupHookEffects();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    productPush.view = productPush.idle();
    productPush.calls.length = 0;
    hookState.cursor = 0;
    hookState.refCursor = 0;
    hookState.effectCursor = 0;
    hookState.effectsEnabled = false;
    hookState.values = [];
    hookState.refs = [];
    hookState.effects = [];
    hookState.pendingEffects = [];
    navigation.pathname = "/live/test-fixture-live";
    vi.clearAllMocks();
  });

  it("submits every PayUni form-post field without redirecting to the product checkout URL", () => {
    const inputs: Array<{ type: string; name: string; value: string }> = [];
    const form = {
      method: "",
      action: "",
      style: { display: "" },
      appendChild: vi.fn((input: { type: string; name: string; value: string }) => inputs.push(input)),
      submit: vi.fn(),
    };
    const appendToBody = vi.fn();

    vi.stubGlobal("document", {
      createElement: vi.fn((tagName: string) => tagName === "form" ? form : { type: "", name: "", value: "" }),
      body: { appendChild: appendToBody },
    });
    vi.stubGlobal("window", { location: { href: "https://shop.example.test/product-checkout" } });

    const submitted = submitCheckout({
      formAction: "https://sandbox-api.payuni.com.tw/api/upp",
      formMethod: "POST",
      formPayload: {
        MerID: "merchant-123",
        Version: "2.0",
        EncryptInfo: "encrypted-payload",
        HashInfo: "signed-payload",
      },
      checkoutUrl: "https://checkout.example.test/should-not-redirect",
    });

    expect(submitted).toBe(true);
    expect(form.method).toBe("POST");
    expect(form.action).toBe("https://sandbox-api.payuni.com.tw/api/upp");
    expect(form.style.display).toBe("none");
    expect(inputs).toEqual([
      { type: "hidden", name: "MerID", value: "merchant-123" },
      { type: "hidden", name: "Version", value: "2.0" },
      { type: "hidden", name: "EncryptInfo", value: "encrypted-payload" },
      { type: "hidden", name: "HashInfo", value: "signed-payload" },
    ]);
    expect(appendToBody).toHaveBeenCalledWith(form);
    expect(form.submit).toHaveBeenCalledOnce();
    expect(window.location.href).toBe("https://shop.example.test/product-checkout");
  });

  it("detects Cloudflare Stream HLS playback URLs for browser player fallback", () => {
    expect(isHlsPlaybackUrl("https://videodelivery.net/video-1/manifest/video.m3u8")).toBe(true);
    expect(isHlsPlaybackUrl("https://customer-example.cloudflarestream.com/video-1/manifest/video.m3u8")).toBe(true);
    expect(isHlsPlaybackUrl("http://videodelivery.net/video-1/manifest/video.m3u8")).toBe(false);
    expect(isHlsPlaybackUrl("https://videodelivery.net/video-1/watch")).toBe(false);
    expect(isHlsPlaybackUrl("not-a-url")).toBe(false);
  });

  it("never renders an HLS manifest as the native src, but keeps mp4 and non-HLS sources", () => {
    const hls = "https://videodelivery.net/aaa.bbb.ccc/manifest/video.m3u8";
    const renewed = "https://videodelivery.net/ddd.eee.fff/manifest/video.m3u8";
    const mp4 = "https://video.example.test/recording.mp4";
    expect(playbackMediaProps({ playbackUrl: hls, playbackStartSeconds: 0 }, hls, false).src).toBeUndefined();
    expect(playbackMediaProps({ playbackUrl: renewed, playbackStartSeconds: 0 }, renewed, true).src).toBeUndefined();
    expect(playbackMediaProps({ playbackUrl: mp4, playbackStartSeconds: 0 }, mp4, false).src).toBe(mp4);
    expect(playbackMediaProps(null, null, false).src).toBeUndefined();
    expect(playbackMediaProps({ playbackUrl: hls, playbackStartSeconds: 0, protocol: "whep" } as never, hls, false).src).toBeUndefined();
  });

  it("does not expose a playable source before server admission", () => {
    const tree = renderLive({ admissionRequired: true, videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];

    expect(video?.props.src).toBeUndefined();
    expect(video?.props.controls).toBe(false);
    expect(video?.props.src).toBeUndefined();
  });

  it("keeps an authorized same-scope source while replay admission is checking", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({
      ok: true,
      json: async () => ({ playbackUrl: "https://video.example.test/authorized.mp4", playbackStartSeconds: 21 }),
    })));

    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" })).toBeNull();
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" })).toEqual({
      playbackUrl: "https://video.example.test/authorized.mp4",
      playbackStartSeconds: 21,
    });

    expect(renderPlaybackSource({ runtimeState: "replay", status: "ended" }, "checking", 1)).toEqual({
      playbackUrl: "https://video.example.test/authorized.mp4",
      playbackStartSeconds: 21,
    });
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "replay", status: "ended" }, "checking", 1)).toEqual({
      playbackUrl: "https://video.example.test/authorized.mp4",
      playbackStartSeconds: 21,
    });
  });

  it.each([
    ["blocked admission", { runtimeState: "playing", status: "live" }, "blocked"],
    ["waiting runtime", { runtimeState: "waiting", status: "scheduled" }, "admitted"],
    ["unavailable runtime", { runtimeState: "unavailable", status: "ended" }, "admitted"],
    ["changed live scope", { id: "test-fixture-live-2", runtimeState: "playing", status: "live" }, "checking"],
    ["changed vendor scope", { vendorId: "test-fixture-vendor-2", runtimeState: "playing", status: "live" }, "checking"],
  ] as const)("clears an authorized source for %s", async (_label, overrides, admissionStatus) => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({
      ok: true,
      json: async () => ({ playbackUrl: "https://video.example.test/authorized.mp4", playbackStartSeconds: 9 }),
    })));

    renderPlaybackSource({ runtimeState: "playing", status: "live" });
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" })).not.toBeNull();

    expect(renderPlaybackSource(overrides, admissionStatus)).toBeNull();
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" }, "checking", 1)).toBeNull();
  });

  it.each([
    [600, { expiresInSeconds: 600 }],
    [0, {}],
    ["600", {}],
  ] as const)("keeps only a positive numeric signed-URL expiry from the source endpoint (%s)", async (expiresInSeconds, expected) => {
    hookState.effectsEnabled = true;
    const signedUrl = "https://videodelivery.net/aaa.bbb.ccc/manifest/video.m3u8";
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({
      ok: true,
      json: async () => ({ playbackUrl: signedUrl, playbackStartSeconds: 4, expiresInSeconds }),
    })));

    renderPlaybackSource({ runtimeState: "playing", status: "live" });
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" })).toEqual({
      playbackUrl: signedUrl,
      playbackStartSeconds: 4,
      ...expected,
    });
  });

  it("clears a cached source when replay revalidation fails", async () => {
    hookState.effectsEnabled = true;
    let sourceRequests = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      sourceRequests += 1;
      return sourceRequests === 1
        ? Promise.resolve({
          ok: true,
          json: async () => ({ playbackUrl: "https://video.example.test/authorized.mp4", playbackStartSeconds: 15 }),
        })
        : Promise.resolve({ ok: false });
    }));

    renderPlaybackSource({ runtimeState: "playing", status: "live" });
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "playing", status: "live" })).not.toBeNull();

    expect(renderPlaybackSource({ runtimeState: "replay", status: "ended" }, "admitted", 1)).not.toBeNull();
    await flushHookEffects();
    expect(renderPlaybackSource({ runtimeState: "replay", status: "ended" }, "admitted", 1)).toBeNull();
  });

  it("keeps an admitted playback source during one non-overlapping background renewal and removes it when rejected", async () => {
    vi.useFakeTimers();
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval });
    const initialAdmission = deferred<{ ok: boolean }>();
    const renewal = deferred<{ ok: boolean }>();
    const admissionResponses = [initialAdmission.promise, renewal.promise];
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (url.startsWith("/api/live-playback-source?")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ playbackUrl: "https://video.example.test/admitted.mp4" }),
        });
      }
      return admissionResponses.shift() ?? Promise.reject(new Error("unexpected admission request"));
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "checking", playbackSource: null });
    await flushHookEffects();
    initialAdmission.resolve({ ok: true });
    await initialAdmission.promise;
    await settleMicrotasks();

    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "admitted", playbackSource: null });
    await flushHookEffects();
    await Promise.resolve();
    const admitted = renderAdmissionPlayback();
    expect(admitted).toEqual({
      admissionStatus: "admitted",
      playbackSource: {
        playbackUrl: "https://video.example.test/admitted.mp4",
        playbackStartSeconds: 0,
      },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(renderAdmissionPlayback()).toEqual(admitted);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);

    renewal.resolve({ ok: false });
    await renewal.promise;
    await settleMicrotasks();
    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
    await flushHookEffects();
  });

  it("removes the admitted playback source when background renewal throws and the server gave no admission lifetime", async () => {
    vi.useFakeTimers();
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval });
    const renewal = deferred<{ ok: boolean }>();
    let admissionRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (url.startsWith("/api/live-playback-source?")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ playbackUrl: "https://video.example.test/admitted.mp4" }),
        });
      }
      admissionRequests += 1;
      return admissionRequests === 1 ? Promise.resolve({ ok: true }) : renewal.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAdmissionPlayback();
    await flushHookEffects();
    await Promise.resolve();
    renderAdmissionPlayback();
    await flushHookEffects();
    await Promise.resolve();
    expect(renderAdmissionPlayback().playbackSource).toEqual({
      playbackUrl: "https://video.example.test/admitted.mp4",
      playbackStartSeconds: 0,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
    renewal.reject(new Error("synthetic renewal failure"));
    await expect(renewal.promise).rejects.toThrow("synthetic renewal failure");
    await settleMicrotasks();
    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
    await flushHookEffects();
  });

  it("cleans the renewal timer and ignores a stale admission response after lifecycle disposal", async () => {
    vi.useFakeTimers();
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval });
    const initialAdmission = deferred<{ ok: boolean }>();
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => (
      init?.method === "DELETE" ? Promise.resolve({ ok: true }) : initialAdmission.promise
    )));

    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "checking", playbackSource: null });
    await flushHookEffects();
    // The renewal interval and the in-flight request's timeout (A12-05).
    expect(vi.getTimerCount()).toBe(2);

    cleanupHookEffects();
    expect(vi.getTimerCount()).toBe(0);
    initialAdmission.resolve({ ok: true });
    await initialAdmission.promise;
    await settleMicrotasks();

    expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "checking", playbackSource: null });
  });

  describe("transient renewal failures (A12-05)", () => {
    const admittedSource = { playbackUrl: "https://video.example.test/admitted.mp4", playbackStartSeconds: 0 };
    const granted = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, expiresInMs: 90_000 }) });
    const answer = (status: number, body: unknown, retryAfter?: string) => Promise.resolve({
      ok: false,
      status,
      headers: { get: (name: string) => (name === "Retry-After" ? retryAfter ?? null : null) },
      json: async () => body,
    });

    /** Admission answers come from `next`; the first admission is granted with a 90 s lifetime. */
    function stubAdmission(next: (request: number, init: RequestInit) => Promise<unknown>) {
      let admissionRequests = 0;
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "DELETE") return Promise.resolve({ ok: true });
        if (String(input).startsWith("/api/live-playback-source?")) {
          return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: admittedSource.playbackUrl }) });
        }
        admissionRequests += 1;
        return admissionRequests === 1 ? granted() : next(admissionRequests, init ?? {});
      });
      vi.stubGlobal("fetch", fetchMock);
      return () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length;
    }

    async function startAdmitted() {
      vi.useFakeTimers();
      hookState.effectsEnabled = true;
      vi.stubGlobal("window", { setInterval, clearInterval });
      renderAdmissionPlayback();
      await flushHookEffects();
      await settleMicrotasks();
      renderAdmissionPlayback();
      await flushHookEffects();
      await settleMicrotasks();
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "admitted", playbackSource: admittedSource });
    }

    async function advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await settleMicrotasks();
    }

    it("keeps playing through network errors, 429 and 5xx while the granted admission lasts, then stops at its expiry", async () => {
      const failures = [
        () => Promise.reject(new TypeError("synthetic network failure")),
        () => answer(429, { error: "Too many requests", retryable: true }, "1"),
        () => answer(503, { error: "Playback temporarily unavailable", retryable: true }, "2"),
        () => answer(500, { error: "Unable to admit playback", retryable: true }, "5"),
        // A proxy's 502 without the admission body is passing too.
        () => answer(502, null),
      ];
      const postCount = stubAdmission((request) => (failures[(request - 2) % failures.length] ?? failures[0]!)());
      await startAdmitted();

      // The first renewal fails at 30 s; retries back off (about 2, 5, 10, 20 s) without stopping playback.
      await advance(30_000);
      expect(postCount()).toBe(2);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "admitted", playbackSource: admittedSource });
      await advance(30_000);
      expect(postCount()).toBeGreaterThanOrEqual(4);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "admitted", playbackSource: admittedSource });
      // Still inside the 90 s lifetime minus the 10 s margin, counted from when the first request was sent.
      await advance(19_000);
      expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
      await advance(1_500);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
      cleanupHookEffects();
    });

    it("resumes on the next successful retry and extends the admission from it", async () => {
      let failing = true;
      stubAdmission(() => (failing ? Promise.reject(new TypeError("synthetic network failure")) : granted()));
      await startAdmitted();

      await advance(30_000);
      expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
      failing = false;
      // The backoff retry (at most 2.4 s later) succeeds; the new lifetime runs from that request.
      await advance(2_500);
      await advance(75_000);
      expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
      cleanupHookEffects();
    });

    it("aborts a hung renewal and still stops playback when the granted admission ends", async () => {
      stubAdmission((_request, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      await startAdmitted();

      await advance(30_000);
      // The renewal hangs past the 15 s request timeout: aborted and retried, playback continues.
      await advance(16_000);
      expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
      await advance(35_000);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
      cleanupHookEffects();
    });

    it("still stops at the admission's end when its expiry timer fires early, with no failure to notice it (review n-1)", async () => {
      // The renewal never settles, even when aborted: no transient failure ever arrives.
      stubAdmission(() => new Promise(() => undefined));
      await startAdmitted();
      // The wall clock is set back 20 s, so the expiry timer (80 s) fires before the admission's end.
      vi.setSystemTime(Date.now() - 20_000);

      await advance(81_000);
      expect(renderAdmissionPlayback().admissionStatus).toBe("admitted");
      await advance(20_000);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
      cleanupHookEffects();
    });

    it.each([
      ["a refusal marked not retryable (viewer cap, quota, entitlement)", () => answer(429, { error: "Playback temporarily unavailable", retryable: false })],
      ["a Live that is gone", () => answer(404, { error: "Playback source not found", retryable: false })],
      ["a 403 without a body", () => answer(403, null)],
    ])("stops playback at once on %s even while the admission is still valid", async (_label, refusal) => {
      stubAdmission(refusal);
      await startAdmitted();

      await advance(30_000);
      expect(renderAdmissionPlayback()).toEqual({ admissionStatus: "blocked", playbackSource: null });
      cleanupHookEffects();
    });

    it("never retries faster than the backoff, even when the server asks for a shorter Retry-After", async () => {
      const postCount = stubAdmission(() => answer(503, { retryable: true }, "1"));
      await startAdmitted();

      await advance(30_000);
      expect(postCount()).toBe(2);
      // The first retry waits about 2 s (1.6-2.4 s with jitter), not the 1 s the server asked for.
      await advance(1_500);
      expect(postCount()).toBe(2);
      await advance(1_000);
      expect(postCount()).toBe(3);
      cleanupHookEffects();
    });
  });

  it("keeps refreshing a waiting brand room after zero until the server advances the lifecycle", async () => {
    vi.useFakeTimers();
    hookState.effectsEnabled = true;
    const serverNow = new Date(Date.now()).toISOString();
    const scheduledAt = new Date(Date.now() + 2_000).toISOString();
    const fetchMock = vi.fn();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
      setInterval,
      clearInterval,
    });
    vi.stubGlobal("fetch", fetchMock);

    const tree = renderLive({
      status: "scheduled",
      runtimeState: "waiting",
      scheduledAt,
      serverNow,
      admissionRequired: true,
      videoUrl: "https://video.example.test/should-not-load.mp4",
    });

    expect(textContent(tree)).toContain("即將開播");
    expect(textContent(tree)).toContain("距離開播");
    // D-47: no technical wording (capacity connection, playback source) in front of viewers.
    expect(textContent(tree)).not.toContain("品牌等候室");
    expect(textContent(tree)).not.toContain("直播容量");
    expect(textContent(tree)).not.toContain("播放來源");
    expect(findElements(tree, (element) => element.type === "video" || element.type === "audio" || element.type === "iframe")).toHaveLength(0);
    await flushHookEffects();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigation.refresh).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(navigation.refresh).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(navigation.refresh.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it.each([
    ["one hour and one second", 3_661_000, "距離開播 01:01:01"],
    ["more than 24 hours", 25 * 3_600_000, "距離開播 1 天 01:00:00"],
    ["59 seconds", 59_000, "距離開播 00:00:59"],
    ["a time already passed (never negative)", -5_000, "即將開始，正在更新直播狀態…"],
  ])("shows the waiting-room countdown as HH:MM:SS for %s", (_name, offsetMs, expected) => {
    vi.useFakeTimers();
    const serverNow = new Date(Date.now()).toISOString();
    // The device clock is hours off; only scheduledAt - serverNow may count.
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    const text = textContent(renderLive({ status: "scheduled", runtimeState: "waiting", serverNow, scheduledAt: new Date(Date.parse(serverNow) + offsetMs).toISOString(), admissionRequired: true }));
    expect(text).toContain(expected);
    expect(text).not.toContain("-");
  });

  it("puts the poster and the waiting video behind the room, then hands over to the main player at the start", async () => {
    const waiting = {
      status: "scheduled",
      runtimeState: "waiting" as const,
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      serverNow: new Date(Date.now()).toISOString(),
      admissionRequired: true,
      heroImageUrl: "https://img.example.test/poster.jpg",
      hasWaitingVideo: true as const,
    };
    const waitingTree = renderLive(waiting);
    const backdrops = findElements(waitingTree, (element) => typeof element.type === "function" && element.type.name === "LiveWaitingBackdrop");
    expect(backdrops).toHaveLength(1);
    expect(backdrops[0]!.props).toEqual({
      vendorId: live.vendorId,
      liveId: live.id,
      heroImageUrl: "https://img.example.test/poster.jpg",
      hasWaitingVideo: true,
      // The viewer's own start and the page's server time: the backdrop asks for the loop 60 minutes before.
      scheduledAt: waiting.scheduledAt,
      serverNow: waiting.serverNow,
    });
    // The room's card stays on top; the main player is not mounted and its dark overlay is not doubled.
    expect(findElements(waitingTree, (element) => element.props["data-testid"] === "live-waiting-room")).toHaveLength(1);
    expect(findElements(waitingTree, (element) => element.type === "video")).toHaveLength(0);

    // A room without the flag still gets the poster backdrop, but no video.
    const posterOnly = findElements(renderLive({ ...waiting, hasWaitingVideo: undefined }), (element) => typeof element.type === "function" && element.type.name === "LiveWaitingBackdrop");
    expect(posterOnly[0]!.props.hasWaitingVideo).toBe(false);

    // The server moves the room to playing: the backdrop unmounts (it releases its video) and the main video takes over.
    const playingTree = renderLive({ ...waiting, status: "live", runtimeState: "playing", videoUrl: "https://video.example.test/main.mp4", admissionRequired: false });
    expect(findElements(playingTree, (element) => typeof element.type === "function" && element.type.name === "LiveWaitingBackdrop")).toHaveLength(0);
    expect(findElements(playingTree, (element) => element.props["data-testid"] === "live-waiting-room")).toHaveLength(0);
    expect(findElements(playingTree, (element) => element.type === "video")).toHaveLength(1);
  });

  it("never shows the waiting backdrop outside the waiting room", () => {
    const isBackdrop = (element: ElementNode) => typeof element.type === "function" && element.type.name === "LiveWaitingBackdrop";
    expect(findElements(renderLive({ status: "ended", runtimeState: "unavailable", hasWaitingVideo: true }), isBackdrop)).toHaveLength(0);
    expect(findElements(renderLive({ status: "ended", runtimeState: "replay", hasWaitingVideo: true }), isBackdrop)).toHaveLength(0);
  });

  it("renders unavailable as a lifecycle state without admission, source, or media requests", async () => {
    hookState.effectsEnabled = true;
    const fetchMock = vi.fn();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
      setInterval,
      clearInterval,
    });
    vi.stubGlobal("fetch", fetchMock);

    const tree = renderLive({
      status: "ended",
      runtimeState: "unavailable",
      admissionRequired: true,
      videoUrl: "https://video.example.test/should-not-load.mp4",
    });

    expect(textContent(tree)).toContain("此活動目前無法觀看");
    expect(textContent(tree)).not.toContain("直播容量目前暫停服務");
    expect(textContent(tree)).not.toContain("直播暫時無法播放");
    // D-47: the unavailable notice no longer explains capacity or media loading.
    expect(textContent(tree)).not.toContain("這不是直播容量暫停");
    expect(textContent(tree)).not.toContain("媒體來源");
    expect(findElements(tree, (element) => element.type === "video" || element.type === "audio" || element.type === "iframe")).toHaveLength(0);
    await flushHookEffects();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates playback offsets, defaults a missing API offset to zero, and exposes the source object", async () => {
    expect(normalizePlaybackStartSeconds(12.5)).toBe(12.5);
    expect(normalizePlaybackStartSeconds(Number.NaN)).toBe(0);
    expect(normalizePlaybackStartSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizePlaybackStartSeconds(-1)).toBe(0);
    expect(normalizePlaybackStartSeconds("12")).toBe(0);
    expect(getWaitingCountdownSeconds("invalid", new Date().toISOString())).toBeNull();

    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval, location: { search: "" }, localStorage: {} });
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (String(input).startsWith("/api/live-playback-source?")) {
        return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: "https://video.example.test/admitted.mp4" }) });
      }
      return Promise.resolve({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderAdmissionPlayback();
    await flushHookEffects();
    renderAdmissionPlayback();
    await flushHookEffects();

    expect(renderAdmissionPlayback().playbackSource).toEqual({
      playbackUrl: "https://video.example.test/admitted.mp4",
      playbackStartSeconds: 0,
    });
  });

  it("seeks a playing source once per source and offset identity", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval, location: { search: "" }, localStorage: {} });
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (String(input).startsWith("/api/live-playback-source?")) {
        return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: "https://video.example.test/offset.mp4", playbackStartSeconds: 12.5 }) });
      }
      return Promise.resolve({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    const tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    const currentTarget = { currentTime: 99 };
    const onLoadedMetadata = video.props.onLoadedMetadata as (event: { currentTarget: HTMLVideoElement }) => void;
    onLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(12.5);
    currentTarget.currentTime = 44;
    onLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(44);
  });

  it("waits for new metadata before seeking when the HLS playback URL changes", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval, location: { search: "" }, localStorage: {} });
    let sourceRequestCount = 0;
    let admissionRequestCount = 0;
    const renewal = deferred<{ ok: boolean }>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (init?.method === "POST") {
        admissionRequestCount += 1;
        return admissionRequestCount === 1 ? Promise.resolve({ ok: true }) : renewal.promise;
      }
      if (String(input).startsWith("/api/live-playback-source?")) {
        sourceRequestCount += 1;
        return Promise.resolve({
          ok: true,
          json: async () => sourceRequestCount === 1
            ? { playbackUrl: "https://video.example.test/hls-a/manifest/video.m3u8", playbackStartSeconds: 12 }
            : { playbackUrl: "https://video.example.test/hls-b/manifest/video.m3u8", playbackStartSeconds: 34 },
        });
      }
      return Promise.resolve({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    let tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    const firstVideo = findElements(tree, (element) => element.type === "video")[0];
    if (!firstVideo) throw new Error("Expected first HLS video element");
    const currentTarget = {
      currentTime: 99,
      readyState: 1,
      src: "",
      canPlayType: vi.fn(() => "probably"),
    };
    const videoRef = firstVideo.props.ref as { current: HTMLVideoElement | null };
    videoRef.current = currentTarget as unknown as HTMLVideoElement;
    const firstLoadedMetadata = firstVideo.props.onLoadedMetadata as (event: { currentTarget: HTMLVideoElement }) => void;
    firstLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(12);

    currentTarget.currentTime = 77;
    (firstVideo.props.onEnded as () => void)();
    tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    renewal.resolve({ ok: true });
    await renewal.promise;
    await settleMicrotasks();
    tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });

    const secondVideo = findElements(tree, (element) => element.type === "video")[0];
    if (!secondVideo) throw new Error("Expected replacement HLS video element");
    expect(secondVideo.props.ref).toBe(videoRef);
    // hls.js owns the manifest: the renewed URL must never be rendered as a native src.
    expect(secondVideo.props.src).toBeUndefined();
    expect(currentTarget.currentTime).toBe(77);

    const secondLoadedMetadata = secondVideo.props.onLoadedMetadata as (event: { currentTarget: HTMLVideoElement }) => void;
    secondLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(34);
    currentTarget.currentTime = 55;
    secondLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(55);
  });

  it("refreshes route and admission once on ended, then applies replay zero for the same URL", async () => {
    hookState.effectsEnabled = true;
    vi.stubGlobal("window", { setInterval, clearInterval, location: { search: "" }, localStorage: {} });
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (String(input).startsWith("/api/live-playback-source?")) {
        return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: "https://video.example.test/same.mp4", playbackStartSeconds: 0 }) });
      }
      return Promise.resolve({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    await flushHookEffects();
    let tree = renderLive({ runtimeState: "playing", status: "live", admissionRequired: true });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected playing video element");
    const currentTarget = { currentTime: 99, readyState: 1 };
    const videoRef = video.props.ref as { current: HTMLVideoElement | null };
    videoRef.current = currentTarget as unknown as HTMLVideoElement;
    const onLoadedMetadata = video.props.onLoadedMetadata as (event: { currentTarget: HTMLVideoElement }) => void;
    onLoadedMetadata({ currentTarget: currentTarget as unknown as HTMLVideoElement });
    expect(currentTarget.currentTime).toBe(0);
    currentTarget.currentTime = 37;

    (video.props.onEnded as () => void)();
    (video.props.onEnded as () => void)();
    expect(navigation.refresh).toHaveBeenCalledOnce();

    tree = renderLive({ runtimeState: "replay", status: "ended", admissionRequired: true });
    await flushHookEffects();
    tree = renderLive({ runtimeState: "replay", status: "ended", admissionRequired: true });
    await flushHookEffects();
    tree = renderLive({ runtimeState: "replay", status: "ended", admissionRequired: true });
    await flushHookEffects();

    expect(currentTarget.currentTime).toBe(0);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
    expect(findElements(tree, (element) => element.type === "video")).toHaveLength(1);
  });

  it("useHlsPlayback attaches signed sources with their expiry and renews through the playback-source endpoint (F-093)", async () => {
    hookState.effectsEnabled = true;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ playbackUrl: "https://videodelivery.net/ddd.eee.fff/manifest/video.m3u8", expiresInSeconds: 600 }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const video = { canPlayType: vi.fn(() => ""), src: "" } as unknown as HTMLVideoElement;
    const videoRef = { current: video };
    const signedSource = { playbackUrl: "https://videodelivery.net/aaa.bbb.ccc/manifest/video.m3u8", playbackStartSeconds: 0, expiresInSeconds: 600 };
    function HlsPlaybackHarness({ source, runtimeState }: { source: typeof signedSource | null; runtimeState: "playing" | "replay" }) {
      useHlsPlayback({ videoRef, playableSource: source, playableUrl: source?.playbackUrl ?? null, vendorId: live.vendorId, liveId: live.id, runtimeState });
      return null;
    }
    const run = (source: typeof signedSource | null, runtimeState: "playing" | "replay" = "playing") => {
      hookState.cursor = 0;
      hookState.refCursor = 0;
      hookState.effectCursor = 0;
      HlsPlaybackHarness({ source, runtimeState });
    };

    run(signedSource);
    await flushHookEffects();
    expect(attachHlsPlayback).toHaveBeenCalledTimes(1);
    const options = vi.mocked(attachHlsPlayback).mock.calls[0]![0];
    expect(options).toMatchObject({ video, url: signedSource.playbackUrl, expiresInSeconds: 600 });

    // A runtime label change alone does not re-attach the player, but renewal uses the latest scope.
    run(signedSource, "replay");
    await flushHookEffects();
    expect(attachHlsPlayback).toHaveBeenCalledTimes(1);
    await expect(options.fetchSource()).resolves.toEqual({
      playbackUrl: "https://videodelivery.net/ddd.eee.fff/manifest/video.m3u8",
      playbackStartSeconds: 0,
      expiresInSeconds: 600,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`/api/live-playback-source?vendorId=${encodeURIComponent(live.vendorId)}&liveId=${encodeURIComponent(live.id)}`);

    run(null);
    await flushHookEffects();
    expect(attachHlsPlayback).toHaveBeenCalledTimes(1);
  });

  it("does not report video_play for the resume after a signed-URL source swap (F-093)", () => {
    vi.stubGlobal("window", { location: { search: "" }, localStorage: {} });
    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    const onPlay = video.props.onPlay as (event: { currentTarget: unknown }) => void;
    const listeners = new Map<string, () => void>();
    const element = {
      currentTime: 30,
      paused: false,
      src: "",
      play: vi.fn(() => Promise.resolve()),
      addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
      removeEventListener: (name: string) => listeners.delete(name),
    };
    const videoPlays = () => vi.mocked(trackClientAnalytics).mock.calls
      .filter(([event]) => (event as { eventType?: string }).eventType === "video_play").length;

    swapNativePlaybackSource(element as unknown as HTMLVideoElement, "https://videodelivery.net/ddd.eee.fff/manifest/video.m3u8");
    listeners.get("loadedmetadata")?.();
    onPlay({ currentTarget: element });
    expect(videoPlays()).toBe(0);

    onPlay({ currentTarget: element });
    expect(videoPlays()).toBe(1);
  });

  it("flushes validated playback seconds with the shared page lineage", async () => {
    vi.stubGlobal("window", {
      location: { search: "?sourcePage=partner-page" },
      localStorage: {},
    });
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000001") });
    vi.mocked(postStreamUsageHeartbeat).mockResolvedValue("recorded");

    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");

    (video.props.onPlay as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 0 } });
    for (let currentTime = 1; currentTime <= 60; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({
        currentTarget: { currentTime },
      });
    }

    expect(postStreamUsageHeartbeat).toHaveBeenCalledWith(
      {
        vendorId: live.vendorId,
        liveId: live.id,
        sourcePageSlug: "partner-page",
        eventId: "00000000-0000-4000-8000-000000000001",
        watchSeconds: 60,
      },
      fetch,
      { signal: expect.any(AbortSignal) },
    );
  });

  it("keeps sending heartbeats from a hidden tab for 5 minutes and still enforces the quota there (R461-01)", async () => {
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
    });
    vi.stubGlobal("document", { visibilityState: "hidden" });
    let eventCounter = 0;
    vi.stubGlobal("crypto", { randomUUID: vi.fn(() => `00000000-0000-4000-8000-${String(++eventCounter).padStart(12, "0")}`) });
    vi.mocked(postStreamUsageHeartbeat)
      .mockResolvedValueOnce("recorded")
      .mockResolvedValueOnce("recorded")
      .mockResolvedValueOnce("recorded")
      .mockResolvedValueOnce("recorded")
      .mockResolvedValueOnce("quota_exhausted");

    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    let video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");

    const pause = vi.fn();
    (video.props.onPlay as (event: { currentTarget: { currentTime: number; pause: () => void } }) => void)({ currentTarget: { currentTime: 0, pause } });
    for (let currentTime = 1; currentTime <= 300; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number; pause: () => void } }) => void)({
        currentTarget: { currentTime, pause },
      });
      // Let each in-flight heartbeat settle as it would between real seconds.
      await Promise.resolve();
      await Promise.resolve();
    }

    const calls = vi.mocked(postStreamUsageHeartbeat).mock.calls;
    expect(calls).toHaveLength(5);
    expect(calls.map(([heartbeat]) => heartbeat.watchSeconds)).toEqual([60, 60, 60, 60, 60]);
    expect(new Set(calls.map(([heartbeat]) => heartbeat.eventId)).size).toBe(5);

    // The fifth heartbeat, sent while still hidden, hit the quota: playback stops.
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    video = findElements(tree, (element) => element.type === "video")[0];
    expect(video).toBeUndefined();
    expect(findElements(tree, (element) => typeof element.type === "function" && element.type.name === "StreamQuotaAlert")).toHaveLength(1);
  });

  it("sends the sub-minute remainder with a keepalive heartbeat on pagehide", async () => {
    hookState.effectsEnabled = true;
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
      setInterval,
      clearInterval,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000045") });
    vi.mocked(postStreamUsageHeartbeat).mockResolvedValue("recorded");

    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    await flushHookEffects();
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    (video.props.onPlay as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 0 } });
    for (let currentTime = 1; currentTime <= 45; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime } });
    }
    expect(postStreamUsageHeartbeat).not.toHaveBeenCalled();

    const onPageHide = listeners.get("pagehide");
    if (!onPageHide) throw new Error("Expected a pagehide listener");
    onPageHide();

    expect(postStreamUsageHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: "00000000-0000-4000-8000-000000000045", watchSeconds: 45 }),
      fetch,
      { signal: expect.any(AbortSignal), keepalive: true },
    );
    cleanupHookEffects();
  });

  it("stops controls and exposes an accessible recovery message when Stream quota is exhausted", async () => {
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
    });
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000002") });
    vi.mocked(postStreamUsageHeartbeat).mockResolvedValue("quota_exhausted");

    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    let video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");

    const pause = vi.fn();
    (video.props.onPlay as (event: { currentTarget: { currentTime: number; pause: () => void } }) => void)({
      currentTarget: { currentTime: 0, pause },
    });
    for (let currentTime = 1; currentTime <= 60; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number; pause: () => void } }) => void)({
        currentTarget: { currentTime, pause },
      });
    }
    await vi.waitFor(() => expect(postStreamUsageHeartbeat).toHaveBeenCalledOnce());
    await Promise.resolve();

    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    video = findElements(tree, (element) => element.type === "video")[0];
    const quotaAlertComponent = findElements(tree, (element) => (
      typeof element.type === "function" && element.type.name === "StreamQuotaAlert"
    ))[0];
    if (!quotaAlertComponent || typeof quotaAlertComponent.type !== "function") {
      throw new Error("Expected Stream quota alert component");
    }
    const alerts = findElements(quotaAlertComponent.type({}), (element) => element.props.role === "alert");

    expect(video).toBeUndefined();
    expect(alerts.map((alert) => textContent(alert))).toContain(
      "直播已暫停播放請聯絡主辦單位，或稍後重新整理頁面。",
    );
    // D-47: viewers never see quota wording.
    expect(alerts.map((alert) => textContent(alert)).join("")).not.toMatch(/額度/);

  });

  it("retries one ambiguous usage batch with the same event identity and does not show the quota alert", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
    });
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000003") });
    vi.mocked(postStreamUsageHeartbeat)
      .mockResolvedValueOnce("retryable_failure")
      .mockResolvedValueOnce("retryable_failure")
      .mockResolvedValueOnce("recorded");

    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");

    (video.props.onPlay as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 0 } });
    for (let currentTime = 1; currentTime <= 60; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({
        currentTarget: { currentTime },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000003", 0) ?? 0);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000003", 1) ?? 0);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(3);

    const payloads = vi.mocked(postStreamUsageHeartbeat).mock.calls.map(([payload]) => payload);
    expect(payloads).toEqual([
      expect.objectContaining({ eventId: "00000000-0000-4000-8000-000000000003", watchSeconds: 60 }),
      expect.objectContaining({ eventId: "00000000-0000-4000-8000-000000000003", watchSeconds: 60 }),
      expect.objectContaining({ eventId: "00000000-0000-4000-8000-000000000003", watchSeconds: 60 }),
    ]);
    expect(crypto.randomUUID).toHaveBeenCalledOnce();

    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", runtimeState: "replay", status: "ended" });
    expect(findElements(tree, (element) => element.props.role === "alert")).toHaveLength(0);
    expect(findElements(tree, (element) => element.type === "video")[0]?.props.controls).toBe(true);
  });

  it("bounds automatic retries and does not turn progress events into a request storm", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
    });
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000004") });
    vi.mocked(postStreamUsageHeartbeat).mockResolvedValue("retryable_failure");

    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    (video.props.onPlay as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 0 } });
    for (let currentTime = 1; currentTime <= 60; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime } });
    }

    await vi.runAllTimersAsync();
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(1 + STREAM_USAGE_RETRY_DELAYS_MS.length);
    for (let currentTime = 61; currentTime <= 120; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime } });
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(1 + STREAM_USAGE_RETRY_DELAYS_MS.length);
    expect(crypto.randomUUID).toHaveBeenCalledOnce();
  });

  it("cancels the retry schedule when a later attempt confirms quota exhaustion", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {},
    });
    vi.stubGlobal("crypto", { randomUUID: vi.fn().mockReturnValue("00000000-0000-4000-8000-000000000005") });
    vi.mocked(postStreamUsageHeartbeat)
      .mockResolvedValueOnce("retryable_failure")
      .mockResolvedValueOnce("quota_exhausted");

    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    (video.props.onPlay as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 0 } });
    for (let currentTime = 1; currentTime <= 60; currentTime += 1) {
      (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime } });
    }

    await vi.advanceTimersByTimeAsync(getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000005", 0) ?? 0);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(postStreamUsageHeartbeat).toHaveBeenCalledTimes(2);
    expect(crypto.randomUUID).toHaveBeenCalledOnce();

    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    expect(findElements(tree, (element) => (
      typeof element.type === "function" && element.type.name === "StreamQuotaAlert"
    ))).toHaveLength(1);
    expect(findElements(tree, (element) => element.type === "video")).toHaveLength(0);
  });

  it("adds stable event-derived jitter while keeping every retry within its bounded window", () => {
    const firstViewer = STREAM_USAGE_RETRY_DELAYS_MS.map((_delay, attempt) => (
      getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000006", attempt)
    ));
    const secondViewer = STREAM_USAGE_RETRY_DELAYS_MS.map((_delay, attempt) => (
      getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000007", attempt)
    ));

    expect(firstViewer).toEqual(STREAM_USAGE_RETRY_DELAYS_MS.map((base, attempt) => (
      getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000006", attempt)
    )));
    firstViewer.forEach((delay, attempt) => {
      const base = STREAM_USAGE_RETRY_DELAYS_MS[attempt];
      expect(delay).not.toBeNull();
      expect(delay).toBeGreaterThanOrEqual(base);
      expect(delay).toBeLessThanOrEqual(base + Math.floor(base * 0.25));
    });
    expect(firstViewer).not.toEqual(secondViewer);
    expect(getStreamUsageRetryDelayMs("00000000-0000-4000-8000-000000000006", 3)).toBeNull();
  });

  it.each([
    ["scheduled", "即將直播"],
    ["live", "直播中"],
    ["ended", "精彩回放"],
    ["unknown", "直播"],
  ])("maps %s to the truthful %s public status", (status, label) => {
    expect(getLiveStatusLabel(status)).toBe(label);
  });

  it.each([
    ["scheduled VOD already playing", { status: "scheduled", runtimeState: "playing" as const }, "直播中"],
    ["live input playing", { status: "live", runtimeState: "playing" as const }, "直播中"],
    ["replay", { status: "ended", runtimeState: "replay" as const }, "精彩回放"],
    ["waiting", { status: "scheduled", runtimeState: "waiting" as const }, "即將直播"],
  ])("brand header label follows the runtime state: %s", (_name, overrides, label) => {
    const tree = renderLive(overrides);
    const header = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "LiveBrandHeader")[0];
    if (!header) throw new Error("Expected brand header");
    const headerCopy = textContent((header.type as (props: Record<string, unknown>) => unknown)(header.props));
    const liveBadges = findElements(tree, (element) => element.type === LiveBadge);
    if (overrides.runtimeState === "playing") {
      // While playing, the LIVE badge on the video carries the status (screen readers hear 「直播中」).
      expect(liveBadges).toHaveLength(1);
      expect(textContent(LiveBadge({}))).toContain(label);
      expect(headerCopy).not.toContain(label);
    } else {
      expect(liveBadges).toHaveLength(0);
      expect(headerCopy).toContain(label);
    }
  });

  it("only points aria-controls at the panel that currently exists", () => {
    const navigation = PlaybackNavigation({ panel: "chat", onPanelChange: vi.fn() });
    const inactiveButtons = findElements(navigation, (element) => element.type === "button");
    expect(inactiveButtons.every((button) => button.props["aria-controls"] === undefined)).toBe(true);

    const productsNavigation = PlaybackNavigation({ panel: "products", onPanelChange: vi.fn() });
    const productButton = findElements(productsNavigation, (element) => (
      element.type === "button" && textContent(element.props.children) === "商品"
    ))[0];

    expect(productButton?.props["aria-controls"]).toBe("live-playback-panel");
  });

  it("keeps a fixed chat / products / registration tab list with roving focus", () => {
    const navigation = PlaybackNavigation({ panel: "chat", onPanelChange: vi.fn(), productsAvailable: false });
    const tabs = findElements(navigation, (element) => element.type === "button");

    expect(tabs.map((button) => textContent(button.props.children))).toEqual(["聊天", "商品", "報名"]);
    expect(tabs.every((tab) => tab.props.role === "tab")).toBe(true);
    expect(tabs.map((tab) => tab.props["aria-selected"])).toEqual([true, false, false]);
    expect(tabs.map((tab) => tab.props.tabIndex)).toEqual([0, -1, -1]);
    expect(findElements(navigation, (element) => element.props.role === "tablist")).toHaveLength(1);
  });

  it.each([
    ["chat", "ArrowRight", "products"],
    ["chat", "ArrowLeft", "form"],
    ["form", "ArrowRight", "chat"],
    ["products", "Home", "chat"],
    ["chat", "End", "form"],
  ] as const)("moves from %s with %s to %s and focuses that tab", (panel, key, expected) => {
    const onPanelChange = vi.fn();
    const navigation = PlaybackNavigation({ panel, onPanelChange });
    const tablist = findElements(navigation, (element) => element.props.role === "tablist")[0];
    const focus = vi.fn();
    const querySelector = vi.fn(() => ({ focus }));
    const preventDefault = vi.fn();
    (tablist?.props.onKeyDown as (event: unknown) => void)({ key, preventDefault, currentTarget: { querySelector } });

    expect(onPanelChange).toHaveBeenCalledExactlyOnceWith(expected);
    expect(querySelector).toHaveBeenCalledWith(`#live-tab-${expected}`);
    expect(focus).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("ignores keys that are not tab navigation", () => {
    const onPanelChange = vi.fn();
    const tablist = findElements(PlaybackNavigation({ panel: "chat", onPanelChange }), (element) => element.props.role === "tablist")[0];
    (tablist?.props.onKeyDown as (event: unknown) => void)({ key: "Enter", preventDefault: vi.fn(), currentTarget: { querySelector: vi.fn() } });
    expect(onPanelChange).not.toHaveBeenCalled();
  });

  it("shows an empty products tab, not the catalog, before a timed product spotlight", () => {
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents: [] });
    const navigation = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    if (!navigation) throw new Error("Expected playback navigation");
    expect(navigation.props.productsAvailable).toBe(false);
    (navigation.props.onPanelChange as (panel: "products") => void)("products");
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents: [] });

    const panel = findElements(tree, (element) => element.props.id === "live-playback-panel")[0];
    expect(panel?.props["aria-label"]).toBe("直播商品");
    const empty = findElements(panel, (element) => element.type === EmptyState)[0];
    expect(empty?.props.title).toBe("目前還沒有上架商品");
    expect(textContent(tree)).not.toContain("測試商品一");
    expect(textContent(tree)).not.toMatch(/[0-9]+ 件/);
    expect(checkoutButtons(tree)).toHaveLength(0);
  });

  it("shows a non-submittable recovery state for an invalid registration schema", () => {
    let tree = renderLive({ form: null, formConfigurationUnavailable: true });
    const navigation = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    expect(navigation).toBeDefined();
    (navigation!.props.onPanelChange as (panel: "form") => void)("form");

    tree = renderLive({ form: null, formConfigurationUnavailable: true });
    const alerts = findElements(tree, (element) => element.props.role === "alert");

    expect(alerts.map((alert) => textContent(alert))).toContain("報名表欄位需要商家重新確認，目前暫停接收資料。");
  });

  it.each(["javascript:alert(1)", "data:text/html,unsafe", "//attacker.example.test/path"])(
    "does not submit an unsafe provider form action %s",
    (formAction) => {
      const createElement = vi.fn();
      vi.stubGlobal("document", { createElement });

      expect(submitCheckout({
        formAction,
        formMethod: "POST",
        formPayload: { MerID: "merchant-123" },
      })).toBe(false);
      expect(createElement).not.toHaveBeenCalled();
    },
  );

  it("blocks unsafe CTA navigation even when legacy data already contains it", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });

    expect(openExternalUrl("javascript:alert(document.cookie)")).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(openExternalUrl("https://shop.example.test/offer")).toBe(true);
    expect(open).toHaveBeenCalledWith(
      "https://shop.example.test/offer",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("shows a safe visible error when a timed CTA has no valid destination", async () => {
    vi.stubGlobal("window", {
      location: { search: "" },
      open: vi.fn(),
      localStorage: {},
    });
    const interactionEvents = [{
      id: "test-fixture-cta",
      eventType: "cta_switch",
      triggerSec: 0,
      title: "了解活動",
      message: null,
      productId: null,
      ctaLabel: "立即了解",
      ctaUrl: "javascript:alert(document.cookie)",
      role: null,
    }];

    let tree = renderLive({ interactionEvents });
    const ctaButton = findElements(
      tree,
      (element) => element.type === "button" && element.props["aria-label"] === "立即了解",
    )[0];
    if (!ctaButton) throw new Error("Expected timed CTA button");
    await (ctaButton.props.onClick as () => Promise<void>)();

    tree = renderLive({ interactionEvents });
    expect(checkoutErrors(tree)).toHaveLength(1);
    expect(textContent(checkoutErrors(tree)[0]?.props.children)).toBe("目前無法開啟這個連結，請稍後再試。");
    expect(findElements(tree, (element) => element.props.role === "dialog")).toHaveLength(0);
    expect(trackClientAnalytics).not.toHaveBeenCalled();
  });

  it("keeps sale intent on native checkout even when the player has a stale external URL", async () => {
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo", search: "" }, localStorage: {} });
    const products = live.products.map((product) => ({ ...product, checkoutUrl: "https://merchant.example.test/old" }));
    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products });
    const advanced = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "LiveAdvancedInteractions")[0];
    expect(advanced).toBeTruthy();
    await (advanced!.props.onCheckout as (productId: string, runId: string) => Promise<void>)("test-fixture-product-1", "sale-run");
    expect(navigation.push).toHaveBeenCalledWith(`/checkout/${live.vendorId}/test-fixture-product-1?flashSale=sale-run`);
    expect(window.location.href).toBe("https://app.example.test/live/demo");
  });

  it("pauses for external product intent, keeps cancel side-effect free, and confirms only once", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      location: { href: "https://app.example.test/live/demo", search: "" },
      localStorage: {},
    });
    const products = live.products.map((product) => product.id === "test-fixture-product-1"
      ? { ...product, checkoutUrl: "https://merchant.example.test/buy" }
      : product);
    const interactionEvents = [productSpotlightEvent("external-product", 0, "test-fixture-product-1")];
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products, interactionEvents });
    const video = findElements(tree, (element) => element.type === "video")[0];
    const pause = vi.fn();
    if (!video) throw new Error("Expected video element");
    (video.props.ref as { current: unknown }).current = { pause };
    const buy = checkoutButtons(tree).find((button) => textContent(button.props.children) === "立即搶購");
    if (!buy) throw new Error("Expected spotlight checkout button");

    await (buy.props.onClick as () => Promise<void>)();
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products, interactionEvents });
    const dialog = findElements(tree, (element) => element.props.role === "dialog")[0];
    expect(pause).toHaveBeenCalledOnce();
    expect(dialog?.props["aria-modal"]).toBe("true");
    expect(textContent(dialog)).toContain("離開後直播聲音會中斷");
    expect(trackClientAnalytics).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigation.push).not.toHaveBeenCalled();
    expect(window.location.href).toBe("https://app.example.test/live/demo");

    const cancel = findElements(dialog, (element) => element.type === "button" && textContent(element.props.children) === "留在直播")[0];
    (cancel?.props.onClick as () => void)();
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products, interactionEvents });
    expect(findElements(tree, (element) => element.props.role === "dialog")).toHaveLength(0);
    expect(trackClientAnalytics).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.href).toBe("https://app.example.test/live/demo");

    await (checkoutButtons(tree).find((button) => textContent(button.props.children) === "立即搶購")?.props.onClick as () => Promise<void>)();
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products, interactionEvents });
    const confirmDialog = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "ExternalNavigationConfirmDialog")[0];
    if (!confirmDialog) throw new Error("Expected external navigation dialog component");
    const confirm = confirmDialog.props.onConfirm as () => Promise<void>;
    const firstConfirm = confirm();
    const duplicateConfirm = confirm();
    const confirmingTree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", products, interactionEvents });
    const confirmingButton = findElements(confirmingTree, (element) => element.type === "button" && textContent(element.props.children) === "正在前往…")[0];
    expect(confirmingButton?.props.disabled).toBe(true);
    expect(confirmingButton?.props["aria-busy"]).toBe(true);
    await Promise.all([firstConfirm, duplicateConfirm]);

    expect(vi.mocked(trackClientAnalytics).mock.calls.filter(([event]) => event.eventType === "product_click")).toHaveLength(1);
    expect(window.location.href).toBe("https://merchant.example.test/buy");
    expect(navigation.push).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pauses for external CTA intent and keeps cancel and duplicate confirm one-shot", async () => {
    const open = vi.fn();
    const pendingAnalytics = deferred<boolean>();
    vi.mocked(trackClientAnalytics).mockReturnValueOnce(pendingAnalytics.promise);
    vi.stubGlobal("window", { location: { search: "" }, localStorage: {}, open });
    const interactionEvents = [{
      id: "external-cta",
      eventType: "cta_switch",
      triggerSec: 0,
      title: "外部活動",
      message: null,
      productId: null,
      ctaLabel: "查看外部活動",
      ctaUrl: "https://merchant.example.test/campaign",
      role: null,
    }];
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    const video = findElements(tree, (element) => element.type === "video")[0];
    const pause = vi.fn();
    if (!video) throw new Error("Expected video element");
    (video.props.ref as { current: unknown }).current = { pause };
    const cta = findElements(tree, (element) => element.props["aria-label"] === "查看外部活動")[0];
    await (cta?.props.onClick as () => Promise<void>)();

    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    expect(pause).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(trackClientAnalytics).not.toHaveBeenCalled();
    const cancel = findElements(tree, (element) => element.type === "button" && textContent(element.props.children) === "留在直播")[0];
    (cancel?.props.onClick as () => void)();
    expect(open).not.toHaveBeenCalled();
    expect(trackClientAnalytics).not.toHaveBeenCalled();

    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    await (findElements(tree, (element) => element.props["aria-label"] === "查看外部活動")[0]?.props.onClick as () => Promise<void>)();
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    const confirmDialog = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "ExternalNavigationConfirmDialog")[0];
    const confirm = confirmDialog?.props.onConfirm as () => Promise<void>;
    const firstConfirm = confirm();
    const duplicateConfirm = confirm();
    expect(open).toHaveBeenCalledExactlyOnceWith("https://merchant.example.test/campaign", "_blank", "noopener,noreferrer");
    expect(vi.mocked(trackClientAnalytics).mock.results[0]?.value).toBe(pendingAnalytics.promise);
    await Promise.all([firstConfirm, duplicateConfirm]);

    expect(vi.mocked(trackClientAnalytics).mock.calls.filter(([event]) => event.eventType === "cta_click")).toHaveLength(1);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://merchant.example.test/campaign", "_blank", "noopener,noreferrer");
  });

  it("keeps internal products immediate without a dialog or playback pause", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { location: { search: "" }, localStorage: {} });
    const interactionEvents = [productSpotlightEvent("internal-product", 0, "test-fixture-product-1")];
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    const video = findElements(tree, (element) => element.type === "video")[0];
    const pause = vi.fn();
    if (!video) throw new Error("Expected video element");
    (video.props.ref as { current: unknown }).current = { pause };
    const navigationComponent = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    (navigationComponent?.props.onPanelChange as (panel: "products") => void)("products");
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    const buy = checkoutButtons(tree)[0];
    await (buy.props.onClick as () => Promise<void>)();

    expect(navigation.push).toHaveBeenCalledExactlyOnceWith("/checkout/test-fixture-vendor-1/test-fixture-product-1");
    expect(findElements(renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents }), (element) => element.props.role === "dialog")).toHaveLength(0);
    expect(pause).not.toHaveBeenCalled();
    expect(vi.mocked(trackClientAnalytics).mock.calls.filter(([event]) => event.eventType === "product_click")).toHaveLength(1);
  });

  it("fails closed before intent for an invalid external product URL", async () => {
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo", search: "" }, localStorage: {} });
    const products = [{ ...live.products[0], checkoutUrl: "javascript:alert(document.cookie)" }, live.products[1]];
    const interactionEvents = [productSpotlightEvent("unsafe-product", 0, "test-fixture-product-1")];
    const tree = renderLive({ products, interactionEvents });
    await (checkoutButtons(tree)[0].props.onClick as () => Promise<void>)();
    const updated = renderLive({ products, interactionEvents });

    expect(findElements(updated, (element) => element.props.role === "dialog")).toHaveLength(0);
    expect(checkoutErrors(updated)).toHaveLength(1);
    expect(trackClientAnalytics).not.toHaveBeenCalled();
    expect(navigation.push).not.toHaveBeenCalled();
    expect(window.location.href).toBe("https://app.example.test/live/demo");
  });

  it("labels merchant-configured interaction roles, product spotlights, and CTAs truthfully", () => {
    const interactionEvents = [
      {
        id: "test-fixture-product",
        eventType: "product_spotlight",
        triggerSec: 0,
        title: "商品聚焦",
        message: null,
        productId: "test-fixture-product-2",
        ctaLabel: null,
        ctaUrl: null,
        role: null,
      },
      {
        id: "test-fixture-cta",
        eventType: "cta_switch",
        triggerSec: 0,
        title: "看活動",
        message: null,
        productId: null,
        ctaLabel: "查看活動",
        ctaUrl: "https://shop.example.test/deal",
        role: null,
      },
    ];

    const tree = renderLive({
      interactionEvents,
      scheduledMessages: [{
        id: "test-fixture-chat",
        source: "scheduled",
        triggerSec: 0,
        body: "歡迎來到直播",
        actor: { name: "直播小編", avatarUrl: null, label: "官方角色", presentationRole: "official" },
      }],
    });
    const pageCopy = textContent(tree);
    const chatPanel = findElements(tree, (element) => element.type === LiveChatPanel)[0];

    // D-47: viewers never see script / pre-recorded wording.
    expect(pageCopy).not.toContain("部分互動為商家預先設定的腳本");
    expect(pageCopy).not.toContain("不代表即時真人留言、真實購買或觀看人數");
    expect(pageCopy).not.toContain("腳本");
    expect(pageCopy).not.toContain("商家腳本");
    expect(pageCopy).toContain("推薦商品");
    expect(chatPanel?.props.scheduledMessages).toEqual([expect.objectContaining({ id: "test-fixture-chat", source: "scheduled" })]);
    expect(chatPanel?.props.enabled).toBe(false);
  });

  it("shows no script or simulation disclosure when the live has no scripted events (D-47)", () => {
    const pageCopy = textContent(renderLive({ interactionEvents: [], scheduledMessages: [] }));
    expect(pageCopy).not.toContain("沒有商家預設互動腳本");
    expect(pageCopy).not.toContain("不會模擬真人留言或購買行為");
    expect(pageCopy).not.toContain("腳本");
    expect(pageCopy).not.toContain("預錄");
  });

  it("tells viewers in plain words when the room cannot be entered (D-47)", () => {
    const tree = renderLive({ admissionRequired: true, videoUrl: "https://video.example.test/recording.mp4" });
    const overlay = findElements(tree, (element) => (
      typeof element.type === "function" && element.type.name === "LiveAdmissionOverlay"
    ))[0];
    if (!overlay || typeof overlay.type !== "function") throw new Error("Expected the admission overlay");
    const render = overlay.type as (props: { status: string }) => unknown;

    expect(textContent(render({ status: "checking" }))).toBe("正在進入直播間…請稍候，馬上就好。");
    const blocked = textContent(render({ status: "blocked" }));
    expect(blocked).toBe("直播暫時無法播放請稍後再回來，或重新整理頁面。");
    for (const copy of [textContent(render({ status: "checking" })), blocked]) {
      expect(copy).not.toMatch(/容量|來源|建立播放/);
    }
    expect(render({ status: "admitted" })).toBeNull();
  });

  it("does not expose products before a valid spotlight event and shows them at the trigger second", () => {
    const interactionEvents = [productSpotlightEvent("spotlight-later", 10, "test-fixture-product-2")];
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });

    expect(findElements(tree, (element) => element.props["data-spotlight-state"] !== undefined)).toHaveLength(0);
    expect(findElements(tree, (element) => element.type === PlaybackNavigation)[0]?.props.productsAvailable).toBe(false);
    expect(textContent(tree)).not.toContain("測試商品一");
    expect(textContent(tree)).not.toContain("測試商品二");

    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 10 } });
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });

    expect(findElements(tree, (element) => element.props["data-spotlight-state"] === "expanded")).toHaveLength(1);
    expect(findElements(tree, (element) => element.type === PlaybackNavigation)[0]?.props.productsAvailable).toBe(true);
    expect(textContent(tree)).toContain("測試商品二");
  });

  it("supports minimizing, closing, and reopening the event-driven card from the independent product panel", () => {
    const interactionEvents = [productSpotlightEvent("spotlight-now", 0, "test-fixture-product-2")];
    let tree = renderLive({ interactionEvents });
    const minimize = findElements(tree, (element) => element.type === "button" && element.props["aria-label"] === "縮小推薦商品浮卡")[0];
    if (!minimize) throw new Error("Expected spotlight minimize button");

    (minimize.props.onClick as () => void)();
    tree = renderLive({ interactionEvents });
    const minimized = findElements(tree, (element) => element.props["data-spotlight-state"] === "minimized")[0];
    expect(minimized?.props["aria-label"]).toBe("展開推薦商品：測試商品二");
    expect(minimized?.props["aria-expanded"]).toBe("false");

    (minimized?.props.onClick as () => void)();
    tree = renderLive({ interactionEvents });
    expect(findElements(tree, (element) => element.props["data-spotlight-state"] === "expanded")).toHaveLength(1);
    const close = findElements(tree, (element) => element.type === "button" && element.props["aria-label"] === "關閉推薦商品浮卡")[0];
    if (!close) throw new Error("Expected spotlight close button");
    (close.props.onClick as () => void)();

    tree = renderLive({ interactionEvents });
    expect(findElements(tree, (element) => element.props["data-spotlight-state"] !== undefined)).toHaveLength(0);
    const navigation = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    if (!navigation) throw new Error("Expected playback navigation");
    (navigation.props.onPanelChange as (panel: "products") => void)("products");
    tree = renderLive({ interactionEvents });
    expect(findElements(tree, (element) => element.props["aria-label"] === "直播商品")).toHaveLength(1);
    const reopen = findElements(tree, (element) => element.type === "button" && element.props["aria-label"] === "重新開啟推薦商品浮卡：測試商品二")[0];
    if (!reopen) throw new Error("Expected spotlight reopen button");
    (reopen.props.onClick as () => void)();

    tree = renderLive({ interactionEvents });
    expect(findElements(tree, (element) => element.props["data-spotlight-state"] === "expanded")).toHaveLength(1);
  });

  it.each(["minimized", "dismissed"] as const)("keeps the %s card state while a newer event changes the product", (state) => {
    const interactionEvents = [
      productSpotlightEvent("spotlight-first", 0, "test-fixture-product-1"),
      productSpotlightEvent("spotlight-second", 10, "test-fixture-product-2"),
    ];
    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
    const stateButtonLabel = state === "minimized" ? "縮小推薦商品浮卡" : "關閉推薦商品浮卡";
    const stateButton = findElements(tree, (element) => element.type === "button" && element.props["aria-label"] === stateButtonLabel)[0];
    if (!stateButton) throw new Error(`Expected spotlight ${state} button`);
    (stateButton.props.onClick as () => void)();

    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    (video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void)({ currentTarget: { currentTime: 10 } });
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });

    if (state === "minimized") {
      const minimized = findElements(tree, (element) => element.props["data-spotlight-state"] === "minimized")[0];
      expect(minimized?.props["aria-label"]).toBe("展開推薦商品：測試商品二");
    } else {
      expect(findElements(tree, (element) => element.props["data-spotlight-state"] !== undefined)).toHaveLength(0);
      const navigation = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
      if (!navigation) throw new Error("Expected playback navigation");
      (navigation.props.onPanelChange as (panel: "products") => void)("products");
      tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", interactionEvents });
      expect(findElements(tree, (element) => element.props["aria-label"] === "重新開啟推薦商品浮卡：測試商品二")).toHaveLength(1);
    }
  });

  it("renders scheduled official and audience messages only at or after their trigger second", () => {
    const scheduledMessages: ScheduledRuntimeMessage[] = [
      {
        id: "scheduled-official",
        source: "scheduled",
        triggerSec: 10,
        body: "官方提醒",
        actor: { name: "直播小編", avatarUrl: null, label: "官方角色", presentationRole: "official" },
      },
      {
        id: "scheduled-audience",
        source: "scheduled",
        triggerSec: 10,
        body: "觀眾提醒",
        actor: { name: "小明", avatarUrl: null, label: "一般觀眾", presentationRole: "audience" },
      },
    ];

    let tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", scheduledMessages });
    expect(findElements(tree, (element) => element.type === LiveChatPanel)[0]?.props.scheduledMessages).toEqual([]);

    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    const onTimeUpdate = video.props.onTimeUpdate as (event: { currentTarget: { currentTime: number } }) => void;
    onTimeUpdate({ currentTarget: { currentTime: 9.99 } });
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", scheduledMessages });
    expect(findElements(tree, (element) => element.type === LiveChatPanel)[0]?.props.scheduledMessages).toEqual([]);

    onTimeUpdate({ currentTarget: { currentTime: 10 } });
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", scheduledMessages });
    expect(findElements(tree, (element) => element.type === LiveChatPanel)[0]?.props.scheduledMessages).toEqual(scheduledMessages);

    onTimeUpdate({ currentTarget: { currentTime: 9.25 } });
    tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", scheduledMessages });
    expect(findElements(tree, (element) => element.type === LiveChatPanel)[0]?.props.scheduledMessages).toEqual([]);
  });

  it("does not label a different live product as a scripted recommendation when the spotlight target is stale", () => {
    const interactionEvents = [{
      id: "test-fixture-stale-product",
      eventType: "product_spotlight",
      triggerSec: 0,
      title: "失效商品聚焦",
      message: null,
      productId: "product-not-in-live",
      ctaLabel: null,
      ctaUrl: null,
      role: null,
    }];

    const pageCopy = textContent(renderLive({ interactionEvents }));

    expect(pageCopy).not.toContain("測試商品一");
    expect(pageCopy).not.toContain("推薦商品");
    expect(findElements(renderLive({ interactionEvents }), (element) => element.props["data-spotlight-state"] !== undefined)).toHaveLength(0);
  });

  it("shows no script disclosure when the live has no interaction events", () => {
    const pageCopy = textContent(renderLive({ interactionEvents: [] }));

    expect(pageCopy).not.toContain("目前沒有商家預設互動腳本");
    expect(pageCopy).not.toContain("播放到指定秒數後，商家預先設定的互動腳本會出現在這裡");
    expect(findElements(renderLive({ interactionEvents: [] }), (element) => element.type === LiveChatPanel)[0]?.props.scheduledMessages).toEqual([]);
  });

  it("builds an encoded same-origin checkout route and rejects missing identities", () => {
    expect(checkoutPagePath("vendor 123", "product/123")).toBe("/checkout/vendor%20123/product%2F123");
    expect(checkoutPagePath("", "product-123")).toBeNull();
    expect(checkoutPagePath("vendor-123", "   ")).toBeNull();
    expect(isInternalCheckoutPath("/checkout/vendor-123/product-123")).toBe(true);
    expect(isInternalCheckoutPath("/checkout/vendor-123")).toBe(false);
  });

  it("uses client navigation for internal checkout and preserves hard navigation for external checkout", async () => {
    const navigateInternal = vi.fn();
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo" } });

    await expect(requestCheckout({ vendorId: "vendor-123", productId: "product-123", navigateInternal })).resolves.toBe(true);
    expect(navigateInternal).toHaveBeenCalledWith("/checkout/vendor-123/product-123");
    expect(window.location.href).toBe("https://app.example.test/live/demo");

    navigateInternal.mockClear();
    await expect(requestCheckout({
      vendorId: "vendor-123",
      productId: "product-123",
      checkoutUrl: "https://merchant.example.test/buy",
      navigateInternal,
    })).resolves.toBe(true);
    expect(navigateInternal).not.toHaveBeenCalled();
    expect(window.location.href).toBe("https://merchant.example.test/buy");
  });

  it("renders a reachable play/pause control in the replay overlay, not only the covered native controls", () => {
    navigation.pathname = "/live/test-fixture-live";
    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4", runtimeState: "replay", status: "ended" });
    const toggles = findElements(tree, (element) => element.type === PlaybackToggleButton);
    expect(toggles).toHaveLength(1);
    expect(toggles[0]?.props.isPaused).toBe(true);
    const navigationBar = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    expect(findElements(navigationBar, (element) => element.type === PlaybackToggleButton)).toHaveLength(0);

    const noVideo = renderLive({ videoUrl: null, runtimeState: "replay", status: "ended" });
    expect(findElements(noVideo, (element) => element.type === PlaybackToggleButton)).toHaveLength(0);
  });

  it("toggles the video between play and pause with an accessible label", () => {
    const video = { paused: true, play: vi.fn(() => Promise.resolve()), pause: vi.fn() };
    const videoRef = { current: video as unknown as HTMLVideoElement };

    const paused = PlaybackToggleButton({ videoRef, isPaused: true });
    expect(paused.props["aria-label"]).toBe("播放影片");
    expect(textContent(paused)).toContain("播放");
    (paused.props.onClick as () => void)();
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(video.pause).not.toHaveBeenCalled();

    video.paused = false;
    const playing = PlaybackToggleButton({ videoRef, isPaused: false });
    expect(playing.props["aria-label"]).toBe("暫停影片");
    expect(textContent(playing)).toContain("暫停");
    (playing.props.onClick as () => void)();
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it("keeps the video branch mounted while presenting checkout miniplayer controls", () => {
    navigation.pathname = "/checkout/test-fixture-vendor-1/test-fixture-product-1";
    const tree = renderLive({ videoUrl: "https://video.example.test/recording.mp4" });
    const video = findElements(tree, (element) => element.type === "video");
    const shell = findElements(tree, (element) => element.props["data-testid"] === "persistent-live-player")[0];
    expect(video).toHaveLength(1);
    expect(String(shell?.props.className)).toContain("fixed");
    expect(textContent(tree)).toContain("測試直播");
    expect(findElements(shell, (element) => element.props["aria-label"] === "返回直播")).toHaveLength(1);
    expect(findElements(shell, (element) => element.props["aria-label"] === "播放直播")).toHaveLength(1);
    expect(findElements(shell, (element) => element.props["aria-label"] === "將直播靜音")).toHaveLength(1);
    expect(findElements(shell, (element) => element.props["aria-label"] === "展開直播小窗")).toHaveLength(1);
  });

  it("routes purchase intent to the local buyer-details page without calling the payment API", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo" } });

    await expect(requestCheckout({
      vendorId: "vendor-123",
      productId: "product-123",
    })).resolves.toBe(true);

    expect(window.location.href).toBe("/checkout/vendor-123/product-123");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes an external-checkout product to its validated merchant URL", async () => {
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo" } });
    await expect(requestCheckout({ vendorId: "vendor-123", productId: "product-123", checkoutUrl: "https://merchant.example.test/buy" })).resolves.toBe(true);
    expect(window.location.href).toBe("https://merchant.example.test/buy");
  });

  it("does not navigate or call payment when a checkout identity is incomplete", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { href: "https://app.example.test/live/demo" } });

    await expect(requestCheckout({ vendorId: "vendor-123", productId: "" })).resolves.toBe(false);

    expect(window.location.href).toBe("https://app.example.test/live/demo");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps every purchase button locked until slow local navigation settles or times out", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      location: {
        search: "",
        pathname: "/live/demo",
        href: "https://app.example.test/live/demo",
      },
      localStorage: {},
    });
    const interactionEvents = [productSpotlightEvent("checkout-spotlight", 0, "test-fixture-product-1")];
    const renderCheckoutLive = () => renderLive({ interactionEvents });

    let tree = renderCheckoutLive();
    const playbackNavigation = findElements(tree, (element) => element.type === PlaybackNavigation)[0];
    if (!playbackNavigation) throw new Error("Expected playback navigation");
    (playbackNavigation.props.onPanelChange as (panel: "products") => void)("products");
    tree = renderCheckoutLive();

    const initialButtons = checkoutButtons(tree);
    expect(initialButtons).toHaveLength(3);
    const firstCheckout = initialButtons[0].props.onClick as () => Promise<void>;
    const secondCheckout = initialButtons[1].props.onClick as () => Promise<void>;
    const pendingNavigation = firstCheckout();

    expect(navigation.push).toHaveBeenCalledExactlyOnceWith("/checkout/test-fixture-vendor-1/test-fixture-product-1");
    expect(checkoutButtons(renderCheckoutLive()).every((button) => button.props.disabled === true)).toBe(true);

    await secondCheckout();
    expect(navigation.push).toHaveBeenCalledTimes(1);
    await pendingNavigation;

    expect(checkoutButtons(renderCheckoutLive()).every((button) => button.props.disabled === true)).toBe(true);
    expect(checkoutErrors(renderCheckoutLive())).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(CHECKOUT_NAVIGATION_LOCK_TIMEOUT_MS);
    expect(checkoutButtons(renderCheckoutLive()).every((button) => button.props.disabled === false)).toBe(true);
    expect(textContent(checkoutErrors(renderCheckoutLive()))).toContain("結帳頁載入逾時");
  });
});

describe("LivePlayback downline product destinations (A21-09)", () => {
  const liveUrl = "https://app.example.test/live/demo";
  const shareCode = `tls1.${"s".repeat(43)}`;
  const spotlight = { interactionEvents: [productSpotlightEvent("spot", 0, "test-fixture-product-1")] };
  const externalProducts = live.products.map((product) => ({ ...product, checkoutUrl: "https://upline.example.test/buy" }));
  const answer = (destination: unknown) => new Response(JSON.stringify({ destination }), { status: 200 });
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    hookState.cursor = 0;
    hookState.refCursor = 0;
    hookState.values = [];
    hookState.refs = [];
    cleanupHookEffects();
    navigation.push.mockReset();
    vi.mocked(trackClientAnalytics).mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    productPush.view = productPush.idle();
    cleanupHookEffects();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const enter = (search: string) => vi.stubGlobal("window", { location: { href: `${liveUrl}${search}`, search }, localStorage: {} });
  const dialogs = (tree: unknown) => findElements(tree, (element) => element.props.role === "dialog");
  async function press(overrides: Parameters<typeof renderLive>[0] = spotlight, onPartnerCheckout?: (productId: string) => void) {
    const button = checkoutButtons(renderLive(overrides, onPartnerCheckout))[0];
    if (!button) throw new Error("Expected a product button");
    await (button.props.onClick as () => Promise<void>)();
    return renderLive(overrides, onPartnerCheckout);
  }

  it.each([
    ["promo page", "?sourcePage=downline-page&ref=CODE", { sourcePage: "downline-page", referralCode: "CODE" }],
    ["live share link", `?share=${shareCode}`, { shareCode }],
  ])("opens the existing leave dialog on the downline's external link for a viewer from the %s", async (_name, search, clue) => {
    enter(search);
    fetchMock.mockResolvedValue(answer({ kind: "external", url: "https://downline.example.test/buy", partnerName: "合成夥伴" }));
    const tree = await press();
    expect(dialogs(tree)).toHaveLength(1);
    // Where it leads and whose page it is, not the upline's product: name and price there may differ.
    const text = textContent(dialogs(tree));
    expect(text).toContain("夥伴「合成夥伴」");
    expect(text).toContain("downline.example.test");
    // The domain stands on its own line; the partner's own text cannot run into it.
    const [name] = findElements(dialogs(tree), (element) => element.type === "bdi");
    expect(textContent(name)).toBe("合成夥伴");
    const [domain] = findElements(dialogs(tree), (element) => element.props["data-testid"] === "partner-destination-domain");
    expect(textContent(domain)).toBe("downline.example.test");
    expect(domain!.props.className).toMatch(/\bblock\b/u);
    expect(text).toContain("價格以該網站為準");
    expect(text).not.toContain(live.products[0]!.name);
    expect(navigation.push).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/live-product-destination");
    expect(init).toMatchObject({ method: "POST", cache: "no-store", headers: { "X-CelebrateDeal-Client": "web" } });
    expect(JSON.parse(init.body as string)).toEqual({ vendorId: live.vendorId, liveId: live.id, productId: "test-fixture-product-1", ...clue });

    const confirm = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "ExternalNavigationConfirmDialog")[0];
    await (confirm!.props.onConfirm as () => Promise<void>)();
    expect(window.location.href).toBe("https://downline.example.test/buy");
  });

  it("sends the viewer to the platform checkout of the downline's own product, and says so to the mini-player", async () => {
    enter("?sourcePage=downline-page");
    fetchMock.mockResolvedValue(answer({ kind: "platform", productId: "downline-product" }));
    const onPartnerCheckout = vi.fn();
    const tree = await press({ ...spotlight, products: externalProducts }, onPartnerCheckout);
    expect(onPartnerCheckout).toHaveBeenCalledExactlyOnceWith("downline-product");
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/downline-product`);
    expect(dialogs(tree)).toHaveLength(0);
    // The click statistics keep counting the product shown in the room.
    expect(vi.mocked(trackClientAnalytics).mock.calls[0]?.[0]).toMatchObject({ eventType: "product_click", payload: { productId: "test-fixture-product-1" } });
  });

  it("applies to a card the host pushed", async () => {
    enter("?sourcePage=downline-page");
    productPush.view = { ...productPush.idle(), status: "ready", pushed: { liveProductId: "lp-2", productId: "test-fixture-product-2", name: "測試商品二", imageUrl: null, priceCents: 2000, compareAtCents: null, currency: "TWD", pushedAt: "2026-12-16T01:00:00.000Z" } };
    fetchMock.mockResolvedValue(answer({ kind: "platform", productId: "downline-product" }));
    await press({});
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({ productId: "test-fixture-product-2" });
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/downline-product`);
  });

  it("asks nothing and answers at once for a viewer who did not come through a downline", async () => {
    enter("?ref=CODE");
    await press();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/test-fixture-product-1`);
  });

  // The viewer's own signed cookies already name a downline; the page props only say so.
  const reload = (type = "reload", name = liveUrl) => vi.stubGlobal("window", {
    location: { href: liveUrl, pathname: "/live/demo", search: "" }, localStorage: {}, performance: { getEntriesByType: () => [{ type, name }] },
  });
  it.each<[string, () => void, LivePartnerRecords, boolean]>([
    ["a registration names one", () => enter(""), { registration: true }, true],
    ["a reload keeps an earlier click", () => reload(), { click: true }, true],
    ["going back keeps an earlier click", () => reload("back_forward"), { click: true }, true],
    ["a direct visit starts over", () => enter(""), { click: true }, false],
    ["only another page of this document was reloaded", () => reload("reload", "https://app.example.test/lp/other"), { click: true }, false],
    ["a reload without evidence", () => reload(), {}, false],
  ])("asks without a clue in the URL only when it can matter: %s", async (_name, open, partnerRecords, asks) => {
    open();
    fetchMock.mockResolvedValue(answer({ kind: "platform", productId: "downline-product" }));
    await press({ ...spotlight, partnerRecords });
    expect(fetchMock).toHaveBeenCalledTimes(asks ? 1 : 0);
    // No identity and no guess leaves the browser: the server reads its own cookies.
    if (asks) expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({ vendorId: live.vendorId, liveId: live.id, productId: "test-fixture-product-1" });
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/${asks ? "downline-product" : "test-fixture-product-1"}`);
  });

  it.each([
    ["a name that looks like a domain", "www.brand.com", null],
    ["a domain in full-width letters", "ｂｒａｎｄ．ｃｏｍ", null],
    ["a domain behind a sentence", "王小明」提供的商品頁：shop.brand.com", null],
    ["a web address", "https://brand", null],
    ["characters that turn the text around", "王\u202e小明\u2066\n", "王小明"],
    ["a very long name", "名".repeat(120), `${"名".repeat(20)}…`],
    ["no name", "", null],
  ])("does not let %s pass for the destination", async (_name, partnerName, shown) => {
    enter("?sourcePage=downline-page");
    fetchMock.mockResolvedValue(answer({ kind: "external", url: "https://downline.example.test/buy", partnerName }));
    const tree = dialogs(await press());
    expect(findElements(tree, (element) => element.type === "bdi").map((element) => textContent(element))).toEqual(shown === null ? [] : [shown]);
    if (shown === null) expect(textContent(tree)).not.toMatch(/brand|「」/iu);
    expect(textContent(tree)).toContain("downline.example.test");
  });

  it("keeps the leave dialog of the upline's own external link as it was", async () => {
    enter("");
    const text = textContent(dialogs(await press({ ...spotlight, products: externalProducts })));
    expect(text).toContain(`前往「${live.products[0]!.name}」`);
    expect(text).not.toContain("夥伴");
  });

  it("waits five seconds in all for the answer, then uses the upline's destination", async () => {
    vi.useFakeTimers();
    enter("?sourcePage=downline-page");
    fetchMock.mockImplementation((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const pressed = press();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(navigation.push).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await pressed;
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/test-fixture-product-1`);
  });

  describe("recording the entry", () => {
    const [CLICK, RESET] = ["/api/affiliate-clicks", "/api/affiliate-attribution/direct-entry"];
    const urls = () => fetchMock.mock.calls.map(([url]) => url as string);
    beforeEach(() => vi.useFakeTimers());

    it.each<[string, (() => Promise<Response>)[], string[]]>([
      ["is done when the first try succeeds", [async () => new Response(null)], [CLICK]],
      ["is tried once more when the server was busy", [async () => new Response(null, { status: 503 }), async () => new Response(null)], [CLICK, CLICK]],
      ["is tried once more when the network failed", [async () => { throw new TypeError("offline"); }, async () => new Response(null)], [CLICK, CLICK]],
      ["clears the old attribution after two failures", [async () => new Response(null, { status: 429 }), async () => new Response(null, { status: 429 }), async () => new Response(null)], [CLICK, CLICK, RESET]],
      ["clears it at once when the entry was refused", [async () => new Response(null, { status: 400 }), async () => new Response(null)], [CLICK, RESET]],
      ["tries the clearing twice as well", [async () => new Response(null, { status: 400 }), async () => new Response(null, { status: 503 }), async () => new Response(null)], [CLICK, RESET, RESET]],
    ])("%s", async (_name, responses, expected) => {
      for (const respond of responses) fetchMock.mockImplementationOnce(respond);
      const recorded = recordLiveEntryClick(CLICK, { liveId: live.id });
      await vi.runAllTimersAsync();
      await recorded;
      expect(urls()).toEqual(expected);
    });

    it("says how old the entry is once it is late, so a newer one is not cleared", async () => {
      const ages = () => fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers["x-celebratedeal-entry-age"] ?? null);
      fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
      const recorded = recordLiveEntryClick(CLICK, { liveId: live.id });
      await vi.runAllTimersAsync();
      await recorded;
      expect(urls()).toEqual([CLICK, CLICK, RESET, RESET]);
      expect(ages()).toEqual([null, "1000", "1000", "2000"]);
    });

    it("reads the answer to its end, so no request stays open", async () => {
      const response = new Response("{}");
      fetchMock.mockResolvedValue(response);
      await recordLiveEntryClick(CLICK, { liveId: live.id });
      expect(response.bodyUsed).toBe(true);
    });
  });

  /** Runs only the click effect and the direct-entry reset of one render; returns the requests they send. */
  function entryRequests(overrides: Parameters<typeof renderLive>[0]) {
    hookState.effectsEnabled = true;
    const tree = renderLive({ runtimeState: "playing", ...overrides });
    const reset = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "DirectEntryAttributionReset")[0]!;
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    hookState.pendingEffects.find(({ effect }) => effect.toString().includes("affiliateClickEndpoint"))?.effect();
    const roomEffects = hookState.pendingEffects.length;
    (reset.type as (props: unknown) => unknown)(reset.props);
    for (const { effect } of hookState.pendingEffects.slice(roomEffects)) effect();
    hookState.effectsEnabled = false;
    const isReset = ([url]: unknown[]) => url === "/api/affiliate-attribution/direct-entry";
    return {
      reset: fetchMock.mock.calls.some(isReset),
      clicks: fetchMock.mock.calls.filter((call) => !isReset(call)).map(([url, init]) => ({ url, ...JSON.parse((init as { body: string }).body) as Record<string, unknown> })),
    };
  }
  it("records a returning registrant's click once and leaves the attribution of everyone else as it was", () => {
    enter("");
    const registrant = entryRequests({ partnerRecords: { registration: true, click: true } });
    expect(registrant).toMatchObject({ reset: false, clicks: [{ url: "/api/affiliate-clicks", registration: true, liveId: live.id }] });
    expect(registrant.clicks).toHaveLength(1);
  });
  it.each<[string, () => void, Parameters<typeof renderLive>[0], { reset: boolean; clicks: number }]>([
    ["a direct viewer starts over and records nothing", () => enter(""), {}, { reset: true, clicks: 0 }],
    ["a direct viewer with an old click starts over", () => enter(""), { partnerRecords: { click: true } }, { reset: true, clicks: 0 }],
    ["a reload keeps the newest click, also over the registration's", () => reload(), { partnerRecords: { click: true, registration: true } }, { reset: false, clicks: 0 }],
    ["a reloaded direct viewer starts over as before", () => reload(), {}, { reset: true, clicks: 0 }],
    // Before the broadcast too: reloading the waiting room must not turn an old downline's click into this visit.
    ["a direct viewer with an old click in the waiting room", () => enter(""), { runtimeState: "waiting", partnerRecords: { click: true } }, { reset: true, clicks: 0 }],
    // The waiting room: the share code leaves the URL at once, so its click cannot wait for the broadcast.
    ["a share link in the waiting room", () => enter(`?share=${shareCode}`), { runtimeState: "waiting" }, { reset: false, clicks: 1 }],
    ["a promo page in the waiting room still waits", () => enter("?sourcePage=downline-page"), { runtimeState: "waiting" }, { reset: false, clicks: 0 }],
  ])("%s", (_name, open, overrides, expected) => {
    open();
    const { reset, clicks } = entryRequests(overrides);
    expect({ reset, clicks: clicks.length }).toEqual(expected);
    expect(clicks.some((click) => "registration" in click)).toBe(false);
  });

  it("remembers the entry while the document lives, for a room opened again after its checkout", async () => {
    enter(`?share=${shareCode}`);
    expect(readLivePartnerEntry("live-remembered").liveShareCode).toBe(shareCode);
    rememberLivePartnerEntry("live-remembered", readLivePartnerEntry("live-remembered"));
    enter("");
    expect(readLivePartnerEntry("live-remembered").liveShareCode).toBe(shareCode);
    expect(readLivePartnerEntry("another-live")).toEqual({ sourcePageSlug: null, liveShareCode: null, referralCode: null });
    // Coming back is the same entry, so the server may skip a click it already has; a first visit never says so.
    expect(isResumedLivePartnerEntry("live-remembered", readLivePartnerEntry("live-remembered"))).toBe(true);
    expect(isResumedLivePartnerEntry("another-live", readLivePartnerEntry("live-remembered"))).toBe(false);
    // A new clue replaces it as a whole.
    enter("?sourcePage=downline-page");
    expect(readLivePartnerEntry("live-remembered")).toEqual({ sourcePageSlug: "downline-page", liveShareCode: null, referralCode: null });
    expect(isResumedLivePartnerEntry("live-remembered", readLivePartnerEntry("live-remembered"))).toBe(false);
  });

  it("says so in the click of a room opened again in the same document", () => {
    const code = `tls1.${"r".repeat(43)}`;
    enter(`?share=${code}`);
    expect(entryRequests({ id: "live-reopened" }).clicks[0]).not.toHaveProperty("resumed");
    rememberLivePartnerEntry("live-reopened", readLivePartnerEntry("live-reopened"));
    enter("");
    fetchMock.mockClear();
    hookState.cursor = 0; hookState.refCursor = 0; hookState.values = []; hookState.refs = [];
    cleanupHookEffects();
    expect(entryRequests({ id: "live-reopened" }).clicks).toEqual([expect.objectContaining({ shareCode: code, resumed: true })]);
  });

  it.each([
    ["nothing is set", () => Promise.resolve(answer(null)), 1],
    ["the answer is an unsafe link", () => Promise.resolve(answer({ kind: "external", url: "javascript:alert(1)" })), 1],
    ["the answer is malformed", () => Promise.resolve(answer({ kind: "platform" })), 1],
    ["the request is refused", () => Promise.resolve(new Response(null, { status: 429 })), 1],
    ["the server is busy", () => Promise.resolve(new Response(null, { status: 503 })), 2],
    ["the network fails", () => Promise.reject(new TypeError("offline")), 2],
  ])("keeps the upline's destination when %s", async (_name, respond, calls) => {
    enter("?sourcePage=downline-page");
    fetchMock.mockImplementation(respond);
    await press();
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/test-fixture-product-1`);
  });

  it("keeps the flash price on the original product and does not look up a replacement", async () => {
    enter("?sourcePage=downline-page");
    const tree = renderLive(spotlight);
    const advanced = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "LiveAdvancedInteractions")[0];
    await (advanced!.props.onCheckout as (productId: string, runId: string) => Promise<void>)("test-fixture-product-1", "sale-run");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/test-fixture-product-1?flashSale=sale-run`);
  });

  it("ignores a second press while the first is being answered", async () => {
    enter("?sourcePage=downline-page");
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    const button = checkoutButtons(renderLive(spotlight))[0]!;
    const [first, second] = [(button.props.onClick as () => Promise<void>)(), (button.props.onClick as () => Promise<void>)()];
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(checkoutButtons(renderLive(spotlight)).every((element) => element.props.disabled === true)).toBe(true);
    pending.resolve(answer({ kind: "platform", productId: "downline-product" }));
    await Promise.all([first, second]);
    expect(navigation.push).toHaveBeenCalledOnce();
  });

  it("drops the pending answer when the viewer takes the flash sale meanwhile", async () => {
    enter("?sourcePage=downline-page");
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    const tree = renderLive(spotlight);
    const pressed = (checkoutButtons(tree)[0]!.props.onClick as () => Promise<void>)();
    const advanced = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "LiveAdvancedInteractions")[0];
    await (advanced!.props.onCheckout as (productId: string, runId: string) => Promise<void>)("test-fixture-product-1", "sale-run");
    pending.resolve(answer({ kind: "external", url: "https://downline.example.test/buy" }));
    await pressed;
    expect(navigation.push).toHaveBeenCalledExactlyOnceWith(`/checkout/${live.vendorId}/test-fixture-product-1?flashSale=sale-run`);
    expect(dialogs(renderLive(spotlight))).toHaveLength(0);
  });

  it("does not pull the viewer back to checkout when the answer arrives after they left the room", async () => {
    enter("?sourcePage=downline-page");
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    hookState.effectsEnabled = true;
    const button = checkoutButtons(renderLive(spotlight))[0]!;
    // Run only the mount effect that notes leaving the room; the others need a real browser.
    const leaveEffect = hookState.pendingEffects.find(({ effect }) => effect.toString().includes("lookupIdRef"));
    const unmount = leaveEffect?.effect();
    const pressed = (button.props.onClick as () => Promise<void>)();
    (unmount as () => void)();
    pending.resolve(answer({ kind: "platform", productId: "downline-product" }));
    await pressed;
    expect(navigation.push).not.toHaveBeenCalled();
    expect(trackClientAnalytics).not.toHaveBeenCalled();
  });
});

describe("LivePlayback evergreen session", () => {
  type EvergreenData = NonNullable<Parameters<typeof LivePlayback>[0]["live"]["evergreen"]>;

  function evergreenData(startOffsetMs: number, overrides: Partial<EvergreenData> = {}): EvergreenData {
    const start = new Date(Date.now() + startOffsetMs);
    return {
      assigned: true,
      mode: "just_in_time",
      timezone: "Asia/Taipei",
      roomState: startOffsetMs > 0 ? "waiting_countdown" : "playing",
      sessionStartAt: start.toISOString(),
      sessionEndAt: new Date(start.getTime() + 1_800_000).toISOString(),
      offsetSeconds: Math.max(0, -startOffsetMs / 1_000),
      nextRevealAtSec: null,
      canRejoin: false,
      ...overrides,
    };
  }

  function stubBrowser(fetchMock: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout, location: { search: "" }, localStorage: {} });
    vi.stubGlobal("fetch", fetchMock);
  }

  async function settle() {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  }

  beforeEach(() => {
    hookState.cursor = 0;
    hookState.refCursor = 0;
    hookState.effectCursor = 0;
    hookState.effectsEnabled = true;
    hookState.values = [];
    hookState.refs = [];
    hookState.effects = [];
    hookState.pendingEffects = [];
    navigation.pathname = "/live/test-fixture-live";
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanupHookEffects();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks the server for a session on the first visit without sending any time, then re-renders", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    stubBrowser(fetchMock);
    const unassigned = { status: "scheduled", runtimeState: "waiting" as const, admissionRequired: true, evergreen: evergreenData(60_000, { assigned: false }) };

    const tree = renderLive(unassigned);
    expect(textContent(tree)).toContain("正在為你安排場次");
    expect(findElements(tree, (element) => element.type === "video")).toHaveLength(0);
    await flushHookEffects();
    await settle();

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/live-evergreen-session", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ vendorId: live.vendorId, liveId: live.id, intent: "claim" });
    expect(navigation.refresh).toHaveBeenCalledOnce();

    // The server rendered again and still has no session: the browser refused the cookie.
    renderLive(unassigned);
    await flushHookEffects();
    expect(textContent(renderLive(unassigned))).toContain("請允許此網站使用 Cookie");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("shows the visitor's own session time and countdown without media, then refreshes at the start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-29T06:03:30.000Z"));
    const fetchMock = vi.fn();
    stubBrowser(fetchMock);
    const evergreen = evergreenData(90_000);
    const waiting = {
      status: "scheduled",
      runtimeState: "waiting" as const,
      scheduledAt: evergreen.sessionStartAt,
      serverNow: new Date(Date.now()).toISOString(),
      admissionRequired: true,
      evergreen,
    };

    const tree = renderLive(waiting);
    const text = textContent(tree);
    expect(text).toContain("即將開播");
    expect(text).not.toContain("品牌等候室");
    expect(text).not.toContain("播放來源");
    expect(text).toContain("你的場次：");
    expect(text).toContain("（Asia/Taipei）");
    expect(text).toContain("距離你的場次開始 00:01:30");
    expect(text).not.toContain("不是即時直播");
    expect(findElements(tree, (element) => element.type === "video")).toHaveLength(0);
    await flushHookEffects();
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(89_000);
    expect(navigation.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(navigation.refresh).toHaveBeenCalled();
  });

  it("locks playback to the session clock so seeking or speed cannot reach later offers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-29T06:20:00.000Z"));
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve({ ok: true });
      if (String(input).startsWith("/api/live-playback-source?")) {
        return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: "https://video.example.test/evergreen.mp4", playbackStartSeconds: 40 }) });
      }
      return Promise.resolve({ ok: true });
    });
    stubBrowser(fetchMock);
    const playing = {
      status: "scheduled",
      runtimeState: "playing" as const,
      admissionRequired: true,
      evergreen: evergreenData(-40_000, { nextRevealAtSec: 100 }),
      // The server would withhold the later offer; it is shipped here to prove the client clock also holds it back.
      interactionEvents: [productSpotlightEvent("spotlight-reached", 30, "test-fixture-product-1"), productSpotlightEvent("spotlight-later", 60, "test-fixture-product-2")],
    };

    renderLive(playing);
    await flushHookEffects();
    renderLive(playing);
    await flushHookEffects();
    let tree = renderLive(playing);
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    expect(video.props.controls).toBe(false);
    const header = findElements(tree, (element) => typeof element.type === "function" && element.type.name === "LiveBrandHeader")[0];
    if (!header) throw new Error("Expected brand header");
    // An evergreen session reads as live: the LIVE badge (「直播中」 for screen readers), no pre-recorded wording.
    expect(findElements(tree, (element) => element.type === LiveBadge)).toHaveLength(1);
    expect(textContent((header.type as (props: Record<string, unknown>) => unknown)(header.props))).not.toContain("預錄");
    expect(textContent(tree)).not.toContain("不是即時直播");
    expect(textContent(tree)).not.toContain("預先錄製");

    const media = { currentTime: 40, playbackRate: 1 };
    const target = { currentTarget: media as unknown as HTMLVideoElement };
    media.currentTime = 1_500;
    (video.props.onSeeking as (event: typeof target) => void)(target);
    expect(media.currentTime).toBeLessThanOrEqual(41);
    media.playbackRate = 2;
    (video.props.onRateChange as (event: typeof target) => void)(target);
    expect(media.playbackRate).toBe(1);

    media.currentTime = 1_500;
    (video.props.onTimeUpdate as (event: typeof target) => void)(target);
    expect(media.currentTime).toBeLessThanOrEqual(41);
    tree = renderLive(playing);
    const spotlight = findElements(tree, (element) => element.props["data-spotlight-state"] === "expanded");
    expect(spotlight).toHaveLength(1);
    expect(textContent(spotlight)).toContain("測試商品一");
    expect(textContent(tree)).not.toContain("測試商品二");

    // Resuming far behind the session rejoins at the session's current second.
    media.currentTime = 5;
    (video.props.onPlay as (event: typeof target) => void)(target);
    expect(media.currentTime).toBeGreaterThanOrEqual(40);

    // The session clock keeps running even while the video is paused.
    await vi.advanceTimersByTimeAsync(21_000);
    tree = renderLive(playing);
    expect(textContent(tree)).toContain("測試商品二");

    // At the next withheld offer second the page re-renders from the server.
    expect(navigation.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(navigation.refresh).toHaveBeenCalled();
  });

  it("re-claims once, without re-rendering, when the server flags an unrecorded verified registration", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    stubBrowser(fetchMock);
    const flagged = { status: "scheduled", runtimeState: "waiting" as const, admissionRequired: true, evergreen: evergreenData(60_000, { recordRegistration: true }) };

    renderLive(flagged);
    await flushHookEffects();
    await settle();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/live-evergreen-session", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ vendorId: live.vendorId, liveId: live.id, intent: "claim" });
    expect(navigation.refresh).not.toHaveBeenCalled();

    // The same session is never claimed twice from this page.
    renderLive(flagged);
    await flushHookEffects();
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not claim for an assigned session the server did not flag", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    stubBrowser(fetchMock);
    renderLive({ status: "scheduled", runtimeState: "waiting" as const, admissionRequired: true, evergreen: evergreenData(60_000) });
    await flushHookEffects();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers an ended visitor the next session through the server", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    stubBrowser(fetchMock);
    const ended = {
      status: "scheduled",
      runtimeState: "unavailable" as const,
      admissionRequired: true,
      evergreen: evergreenData(-1_900_000, { roomState: "ended", canRejoin: true }),
    };
    const tree = renderLive(ended);
    expect(textContent(tree)).toContain("你的場次已結束");
    expect(textContent(tree)).toContain("場次已結束");
    const rejoin = findElements(tree, (element) => element.type === "button" && textContent(element.props.children) === "安排下一場")[0];
    if (!rejoin) throw new Error("Expected rejoin button");
    (rejoin.props.onClick as () => void)();
    await settle();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/live-evergreen-session", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ vendorId: live.vendorId, liveId: live.id, intent: "rejoin" });
    expect(navigation.refresh).toHaveBeenCalledOnce();
  });

  it("opens the registration form from the consultation CTA once the session reaches it", () => {
    hookState.effectsEnabled = false;
    const form = { id: "form-1", headline: "預約諮詢", description: null, fields: [{ key: "email", label: "Email", type: "email", required: true }], submitLabel: "送出", successMessage: "完成" };
    const consultation = { id: "evergreen-consultation", eventType: "evergreen_consultation", triggerSec: 0, title: "預約諮詢", message: null, productId: null, ctaLabel: "預約諮詢", ctaUrl: null, role: null };
    const overrides = { videoUrl: "https://video.example.test/recording.mp4", form, interactionEvents: [consultation], evergreen: evergreenData(-10_000) };
    const tree = renderLive(overrides);
    const button = findElements(tree, (element) => element.type === "button" && textContent(element.props.children).includes("預約諮詢"))[0];
    if (!button) throw new Error("Expected consultation CTA");
    (button.props.onClick as () => void)();
    expect(findElements(renderLive(overrides), (element) => element.props["aria-label"] === "直播報名")).toHaveLength(1);
  });
});


describe("LivePlayback live-window autoplay", () => {
  const sourceUrl = "https://video.example.test/recording.mp4";

  type FakeVideo = {
    currentTime: number;
    duration: number;
    muted: boolean;
    volume: number;
    paused: boolean;
    play: ReturnType<typeof vi.fn>;
  };
  type MediaEventHandler = (event: { currentTarget: unknown }) => void;

  function fakeVideo(play: FakeVideo["play"]): FakeVideo {
    return { currentTime: 0, duration: Number.NaN, muted: false, volume: 1, paused: true, play };
  }

  function notAllowed() {
    return Object.assign(new Error("autoplay blocked"), { name: "NotAllowedError" });
  }

  function videoOf(tree: unknown) {
    const video = findElements(tree, (element) => element.type === "video")[0];
    if (!video) throw new Error("Expected video element");
    return video;
  }

  function findByTestId(tree: unknown, testId: string) {
    return findElements(tree, (element) => element.props["data-testid"] === testId)[0];
  }

  /** Renders the live window, wires a fake media element and fires loadedmetadata. */
  async function loadLive(media: FakeVideo, overrides: Partial<Parameters<typeof renderLive>[0]> = {}) {
    const options = { runtimeState: "playing" as const, status: "live" as const, videoUrl: sourceUrl, ...overrides };
    await flushHookEffects();
    const first = videoOf(renderLive(options));
    (first.props.ref as { current: unknown }).current = media;
    (first.props.onLoadedMetadata as MediaEventHandler)({ currentTarget: media });
    await flushHookEffects();
    await Promise.resolve();
    await Promise.resolve();
    return options;
  }

  beforeEach(() => {
    hookState.cursor = 0;
    hookState.refCursor = 0;
    hookState.effectCursor = 0;
    hookState.effectsEnabled = true;
    hookState.values = [];
    hookState.refs = [];
    hookState.effects = [];
    hookState.pendingEffects = [];
    navigation.pathname = "/live/test-fixture-live";
    vi.clearAllMocks();
    vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout, location: { search: "" }, localStorage: {} });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    cleanupHookEffects();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hides native controls and the play/pause toggle inside the live window, and shows them in replay", () => {
    const liveTree = renderLive({ runtimeState: "playing", status: "live", videoUrl: sourceUrl });
    expect(videoOf(liveTree).props.controls).toBe(false);
    expect(findElements(liveTree, (element) => element.type === PlaybackToggleButton)).toHaveLength(0);
    expect(findByTestId(liveTree, "live-mute-toggle")).toBeDefined();
    expect(findByTestId(liveTree, "live-fullscreen")).toBeDefined();

    const replayTree = renderLive({ runtimeState: "replay", status: "ended", videoUrl: sourceUrl });
    expect(videoOf(replayTree).props.controls).toBe(true);
    expect(findElements(replayTree, (element) => element.type === PlaybackToggleButton)).toHaveLength(1);
    expect(findByTestId(replayTree, "live-mute-toggle")).toBeUndefined();
  });

  it("calls play() once the source metadata is ready, after seeking to the live position", async () => {
    const media = fakeVideo(vi.fn(() => Promise.resolve()));
    media.currentTime = 99;
    const options = await loadLive(media);

    expect(media.play).toHaveBeenCalledTimes(1);
    expect(media.currentTime).toBe(0);
    expect(media.muted).toBe(false);
    expect(findByTestId(renderLive(options), "live-autoplay-unmute")).toBeUndefined();
  });

  it("does not autoplay a replay", async () => {
    const media = fakeVideo(vi.fn(() => Promise.resolve()));
    await loadLive(media, { runtimeState: "replay", status: "ended" });
    expect(media.play).not.toHaveBeenCalled();
  });

  it("retries muted when the browser blocks autoplay, then offers a labelled unmute button with a live status", async () => {
    const media = fakeVideo(vi.fn()
      .mockRejectedValueOnce(notAllowed())
      .mockResolvedValueOnce(undefined));
    const options = await loadLive(media);

    expect(media.play).toHaveBeenCalledTimes(2);
    expect(media.muted).toBe(true);

    // The element is playing now; the video's own events keep the paused/muted state in step.
    const video = videoOf(renderLive(options));
    (video.props.onPlay as MediaEventHandler)({ currentTarget: media });
    (video.props.onVolumeChange as MediaEventHandler)({ currentTarget: media });
    const tree = renderLive(options);
    const unmute = findByTestId(tree, "live-autoplay-unmute");
    if (!unmute) throw new Error("Expected the unmute overlay button");
    expect(unmute.type).toBe("button");
    expect(textContent(unmute.props.children)).toContain("點一下開啟聲音");
    const status = findByTestId(tree, "live-autoplay-status");
    expect(status?.props.role).toBe("status");
    expect(status?.props["aria-live"]).toBe("polite");
    expect(textContent(status?.props.children)).toContain("已靜音開始播放");

    (unmute.props.onClick as () => void)();
    expect(media.muted).toBe(false);
    (video.props.onVolumeChange as MediaEventHandler)({ currentTarget: media });
    const after = renderLive(options);
    expect(findByTestId(after, "live-autoplay-unmute")).toBeUndefined();
    expect(textContent(findByTestId(after, "live-autoplay-status")?.props.children)).toBe("");
  });

  it("falls back to a visible start button when even muted autoplay is refused", async () => {
    const media = fakeVideo(vi.fn()
      .mockRejectedValueOnce(notAllowed())
      .mockRejectedValueOnce(notAllowed())
      .mockResolvedValue(undefined));
    const options = await loadLive(media);

    expect(media.muted).toBe(false);
    const resume = findByTestId(renderLive(options), "live-autoplay-resume");
    if (!resume) throw new Error("Expected the start button");
    expect(textContent(resume.props.children)).toContain("點一下觀看直播");
    (resume.props.onClick as () => void)();
    expect(media.play).toHaveBeenCalledTimes(3);
  });

  it("rejoins the live position when playback resumes after a pause", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T10:00:00.000Z"));
    const fetchMock = vi.fn((input: string | URL | Request) => {
      if (String(input).startsWith("/api/live-playback-source?")) {
        return Promise.resolve({ ok: true, json: async () => ({ playbackUrl: sourceUrl, playbackStartSeconds: 20 }) });
      }
      return Promise.resolve({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const media = fakeVideo(vi.fn(() => Promise.resolve()));
    const options = { runtimeState: "playing" as const, status: "live" as const, admissionRequired: true };
    await flushHookEffects();
    renderLive(options);
    await flushHookEffects();
    renderLive(options);
    await flushHookEffects();
    const video = videoOf(renderLive(options));
    (video.props.ref as { current: unknown }).current = media;
    (video.props.onLoadedMetadata as MediaEventHandler)({ currentTarget: media });
    expect(media.currentTime).toBe(20);
    expect(media.play).toHaveBeenCalledTimes(1);

    // The viewer pauses at 25s (OS media keys) and comes back 40 seconds later.
    media.currentTime = 25;
    await vi.advanceTimersByTimeAsync(40_000);
    (video.props.onPlay as MediaEventHandler)({ currentTarget: media });
    expect(media.currentTime).toBeCloseTo(60, 0);

    // A resume that is already at the live position is not nudged.
    media.currentTime = 60.5;
    (video.props.onPlay as MediaEventHandler)({ currentTarget: media });
    expect(media.currentTime).toBe(60.5);
  });

  it("does not move a replay when it resumes", async () => {
    const media = fakeVideo(vi.fn(() => Promise.resolve()));
    const options = await loadLive(media, { runtimeState: "replay", status: "ended" });
    media.currentTime = 12;
    (videoOf(renderLive(options)).props.onPlay as MediaEventHandler)({ currentTarget: media });
    expect(media.currentTime).toBe(12);
  });

  it("tells the viewer the live resumes by itself when they leave for an external page", () => {
    const dialogOf = (overrides: Parameters<typeof renderLive>[0]) => findElements(renderLive(overrides),
      (element) => typeof element.type === "function" && element.type.name === "ExternalNavigationConfirmDialog")[0];
    expect(dialogOf({ runtimeState: "playing", status: "live", videoUrl: sourceUrl })?.props.resumesOnCancel).toBe(true);
    expect(dialogOf({ runtimeState: "replay", status: "ended", videoUrl: sourceUrl })?.props.resumesOnCancel).toBe(false);
  });
});
