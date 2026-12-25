import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import {
  evergreenSettingEvents,
  revealEvergreenProducts,
  revealEvergreenTimeline,
  type EvergreenRevealPosition,
} from "@/lib/evergreen-offer-timeline";
import {
  evergreenSessionTokenFromCookieHeader,
  resolveEvergreenViewerSession,
  type EvergreenLiveRecord,
  type EvergreenViewerSession,
} from "@/lib/evergreen-viewer-session";
import { PersistentLivePlaybackRegistration } from "@/components/persistent-live-playback";
import { getDb } from "@/lib/db";
import { getRuntimeLivePublishReadiness } from "@/lib/live-runtime-readiness";
import { normalizeScheduledRuntimeMessage, type ScheduledRuntimeMessage } from "@/lib/live-chat-contract";
import { parseRegistrationFormFields } from "@/lib/registration-form-fields";
import { publicLiveAvailabilityWhere } from "@/lib/sellable-live";
import { resolveLiveRuntime, type LiveRuntimeState } from "@/lib/live-runtime-state";
import { isFixedSessionLive, resolveFixedSessionRuntime } from "@/lib/live-fixed-sessions";
import { registrationSessionTokenFromCookieHeader, resolveViewerFixedSessionForLive, sessionHintTokenFromCookieHeader } from "@/lib/live-fixed-sessions-store";
import { evergreenRegistrationRecordNeeded } from "@/lib/evergreen-session-assignment";
import { readLivePartnerRecords } from "@/lib/live-partner-entry";
import { buildShareMetadata, shareDescription, unavailableShareMetadata } from "@/lib/public-share-metadata";
import { publicInteractionMetadata } from "@/lib/public-interaction-metadata";
import { isProductPurchasable } from "@/lib/feature-gates";
import { turnstileSiteKey } from "@/lib/turnstile";
import { isWaitingVideoPlayable, WAITING_VIDEO_READINESS_SELECT } from "@/lib/live-waiting-video";

/** The registration form's Turnstile site key; no prop while Turnstile is not configured. */
function registrationTurnstileProp() {
  const siteKey = turnstileSiteKey();
  return siteKey ? { registrationTurnstileSiteKey: siteKey } : {};
}

const loadPublicLive = cache(async (slug: string) => {
  const serverNow = new Date();
  // Every non-status condition of the shared gate (the F-036 vendor
  // suspension) applies unchanged; only the status list is widened below.
  const { OR: publicStatuses, ...publicScope } = publicLiveAvailabilityWhere();
  const live = await getDb().live.findFirst({
    where: {
      slug,
      ...publicScope,
      // Keep the shared public gate for playable lives, but retain ended
      // lifecycle records locally so an expired replay can render a truthful
      // unavailable state instead of becoming an indistinguishable 404.
      OR: [
        ...(publicStatuses ?? []),
        { status: "ended", replayEnabled: false },
        { status: "ended", replayAvailableUntil: { lte: serverNow } },
      ],
    },
    include: {
      vendor: true,
      video: true,
      // Only the readiness fields: the waiting video's URL is served by
      // /api/live-waiting-source, never through the page props.
      waitingVideo: { select: WAITING_VIDEO_READINESS_SELECT },
      form: true,
      messageTemplate: true,
      interactionScript: {
        include: {
          events: {
            orderBy: { triggerSec: "asc" },
            include: { role: true },
          },
        },
      },
      products: {
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        include: { product: true },
      },
    },
  });
  return { live, serverNow };
});

/**
 * Reads (never assigns) the visitor's signed evergreen session. Cookies can
 * only be written by the session Route Handler, which the page calls when no
 * session exists yet. The raw Cookie header goes through the same parser the
 * Route Handlers use, so the page and the APIs always agree on the token.
 */
async function readEvergreenSession(
  live: EvergreenLiveRecord & { isEvergreen?: boolean | null; vendor: { timezone?: string | null } },
  serverNow: Date,
): Promise<EvergreenViewerSession | null> {
  if (live.isEvergreen !== true) return null;
  const token = evergreenSessionTokenFromCookieHeader((await headers()).get("cookie"), live.id);
  return resolveEvergreenViewerSession({
    live,
    vendorTimezone: live.vendor.timezone,
    token,
    intent: "read",
    now: serverNow,
  });
}

/**
 * The session this visitor follows on a fixed-session Live (指定場次): their
 * own verified registration's session (signed registration cookie, else the
 * session-hint cookie of a personal watch link, A2-10), else the public
 * schedule. Admission and playback resolve it the same way.
 */
async function readFixedSession(
  live: {
    id: string;
    vendorId: string;
    sessionMode: string;
    status: string;
    endedAt: Date | null;
    replayEnabled: boolean;
    replayAvailableUntil: Date | null;
    sessionReplayWindowHours: number | null;
    video: { durationSec: number | null } | null;
  },
  serverNow: Date,
) {
  if (!isFixedSessionLive(live)) return null;
  const cookieHeader = (await headers()).get("cookie");
  const session = await resolveViewerFixedSessionForLive(getDb(), live, {
    registrationToken: registrationSessionTokenFromCookieHeader(cookieHeader),
    sessionHintToken: sessionHintTokenFromCookieHeader(cookieHeader, live.id),
    now: serverNow,
  });
  const runtime = session
    ? resolveFixedSessionRuntime(live, session, serverNow)
    : { state: "waiting" as const, playbackStartSeconds: null };
  return { session, runtime };
}

/** The lifecycle state and start this visitor's page counts down to or plays from. */
function viewerSchedule(input: {
  runtime: { state: LiveRuntimeState };
  evergreen: EvergreenViewerSession | null;
  fixedSession: Awaited<ReturnType<typeof readFixedSession>>;
  liveScheduledAt: Date;
}) {
  if (input.fixedSession) {
    return {
      runtimeState: input.fixedSession.runtime.state,
      scheduledAt: (input.fixedSession.session?.startAt ?? input.liveScheduledAt).toISOString(),
    };
  }
  if (input.evergreen) {
    return { runtimeState: input.evergreen.runtimeState, scheduledAt: input.evergreen.sessionStartAt.toISOString() };
  }
  return { runtimeState: input.runtime.state, scheduledAt: input.liveScheduledAt.toISOString() };
}

function evergreenRevealPosition(session: EvergreenViewerSession): EvergreenRevealPosition {
  if (!session.assigned) return "none";
  if (session.runtimeState === "playing") return session.playback.offsetSeconds;
  if (session.runtimeState === "replay") return "all";
  return "none";
}

/**
 * A21-09: whether this viewer's own signed cookies name a downline of this
 * Live, so the room knows to ask for that downline's product links. Only a
 * team Live is asked about. Best effort: the room never depends on it.
 */
async function partnerRecordsProp(live: { id: string; vendorId: string; teamId: string | null }, now: Date) {
  if (!live.teamId) return {};
  const cookieHeader = (await headers()).get("cookie");
  try {
    const partnerRecords = await readLivePartnerRecords({ vendorId: live.vendorId, liveId: live.id, cookieHeader, now });
    return partnerRecords.registration || partnerRecords.click ? { partnerRecords } : {};
  } catch {
    return {};
  }
}

type ProjectableEvent = { eventType: string; triggerSec: number; productId: string | null };

/**
 * Evergreen offers are revealed server-side up to the visitor's own session
 * offset; later ones are withheld and only their next second is shipped.
 */
function projectEvergreenPage<E extends ProjectableEvent, P extends { product: { id: string }; offerLabel: string | null }>(
  session: EvergreenViewerSession,
  input: {
    events: E[];
    products: P[];
    pitchAtSeconds: number | null;
    consultationAtSeconds: number | null;
    consultationFormAvailable: boolean;
  },
) {
  const position = evergreenRevealPosition(session);
  const firstProduct = input.products[0];
  const timeline = revealEvergreenTimeline(
    [
      ...input.events,
      ...evergreenSettingEvents({
        pitchAtSeconds: input.pitchAtSeconds,
        consultationAtSeconds: input.consultationAtSeconds,
        pitchProduct: firstProduct ? { id: firstProduct.product.id, offerLabel: firstProduct.offerLabel } : null,
        consultationFormAvailable: input.consultationFormAvailable,
      }),
    ].sort((left, right) => left.triggerSec - right.triggerSec),
    position,
  );
  const products = revealEvergreenProducts(input.products.map((item) => ({ ...item, id: item.product.id })), timeline.events, position);
  return {
    events: timeline.events,
    products,
    evergreen: {
      assigned: session.assigned,
      mode: session.schedule.mode,
      timezone: session.schedule.timezone,
      roomState: session.playback.roomState,
      sessionStartAt: session.sessionStartAt.toISOString(),
      sessionEndAt: session.playback.sessionEndAt.toISOString(),
      offsetSeconds: session.playback.offsetSeconds,
      nextRevealAtSec: timeline.nextRevealAtSec,
      canRejoin: session.canRejoin,
    },
  };
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const { live } = await loadPublicLive(slug);
  // 與頁面使用同一套公開條件：找不到或尚未達發布條件時不洩漏任何內容。
  if (!live || !getRuntimeLivePublishReadiness(live).ready) return unavailableShareMetadata();
  return buildShareMetadata({
    title: live.title,
    description: shareDescription(live.accentCopy, live.description, `${live.vendor.name} 的直播`),
    imageUrl: live.heroImageUrl ?? live.vendor.logoUrl,
    siteName: live.vendor.name,
  });
}

/**
 * 開播前等候影片: a flag only (never the video's id or URL), and only in the
 * waiting room this viewer actually sees. The source comes from
 * /api/live-waiting-source.
 */
function waitingVideoProps(
  live: Parameters<typeof isWaitingVideoPlayable>[1] & { waitingVideo: Parameters<typeof isWaitingVideoPlayable>[0] },
  runtimeState: LiveRuntimeState,
  evergreen: EvergreenViewerSession | null,
): { hasWaitingVideo?: true } {
  if (runtimeState !== "waiting" || (evergreen && !evergreen.assigned)) return {};
  return isWaitingVideoPlayable(live.waitingVideo, live) ? { hasWaitingVideo: true } : {};
}

export default async function PublicLivePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { live, serverNow } = await loadPublicLive(slug);

  if (!live) {
    console.warn("PUBLIC_LIVE_NOT_FOUND_AVAILABILITY");
    notFound();
  }
  const runtime = resolveLiveRuntime({
    streamMode: live.streamMode,
    scheduledAt: live.scheduledAt,
    status: live.status,
    startedAt: live.startedAt,
    endedAt: live.endedAt,
    replayAvailableUntil: live.replayAvailableUntil,
    replayEnabled: live.replayEnabled,
    video: live.video ? { durationSec: live.video.durationSec } : null,
  }, serverNow);
  const readiness = getRuntimeLivePublishReadiness(live);
  if (!readiness.ready) {
    console.warn("PUBLIC_LIVE_NOT_FOUND_READINESS", readiness.blockers.map(({ code }) => code));
    notFound();
  }
  // An evergreen Live follows the visitor's own session instead of scheduledAt;
  // a fixed-session Live follows the session the registrant chose.
  // The evergreen rule itself is off for a fixed-session Live.
  const fixedSession = await readFixedSession(live, serverNow);
  const evergreen = await readEvergreenSession(live, serverNow);
  // Read-only: a verified registrant whose existing session is not recorded
  // yet is asked to claim once (the Route Handler records it). No query runs
  // without a valid registration cookie and a per-visitor session.
  const recordRegistration = evergreen
    ? await evergreenRegistrationRecordNeeded({
        live,
        session: evergreen,
        cookieHeader: (await headers()).get("cookie"),
        now: serverNow,
      })
    : false;
  const schedule = viewerSchedule({ runtime, evergreen, fixedSession, liveScheduledAt: live.scheduledAt });
  const runtimeState = schedule.runtimeState;
  const waitingVideoFlag = waitingVideoProps(live, runtimeState, evergreen);
  const sameVendorActiveForm = Boolean(live.form?.vendorId === live.vendorId && live.form.isActive);
  const parsedFormFields = sameVendorActiveForm ? parseRegistrationFormFields(live.form?.fields) : null;
  const formConfigurationUnavailable = Boolean(sameVendorActiveForm && parsedFormFields && !parsedFormFields.success);
  // Course products are not offered while the courses module is closed (F-001).
  const liveProducts = live.products.filter((item) => isProductPurchasable(live.vendor, item.product));
  const liveProductIds = new Set(liveProducts.map((item) => item.product.id));
  const publishedEvents = live.interactionScript?.vendorId === live.vendorId
    && live.interactionScript.status === "published"
    ? live.interactionScript.events
    : [];
  const scheduledMessages = publishedEvents
    .filter((event) => event.eventType === "chat_message" || event.eventType === "reminder")
    .map((event): ScheduledRuntimeMessage | null => normalizeScheduledRuntimeMessage({
      vendorId: live.vendorId,
      event: {
        id: event.id,
        eventType: event.eventType,
        triggerSec: event.triggerSec,
        message: event.message,
      },
      role: event.role
        ? {
            vendorId: event.role.vendorId,
            name: event.role.name,
            avatarUrl: event.role.avatarUrl,
            label: event.role.label,
            roleType: event.role.roleType,
            isActive: event.role.isActive,
            isScheduled: event.role.isScheduled,
          }
        : null,
    }))
    .filter((message): message is ScheduledRuntimeMessage => message !== null);
  const scriptedInteractionEvents = publishedEvents
      .filter((event) => event.eventType !== "chat_message" && event.eventType !== "reminder")
      .filter((event) => (
        event.eventType !== "product_spotlight"
        || Boolean(event.productId && liveProductIds.has(event.productId))
      ))
      .map((event) => ({
        id: event.id,
        eventType: event.eventType,
        triggerSec: event.triggerSec,
        title: event.title,
        message: event.message,
        productId: event.productId,
        ctaLabel: event.ctaLabel,
        ctaUrl: event.ctaUrl,
        ...publicInteractionMetadata(event, liveProductIds),
        role: event.role?.vendorId === live.vendorId
          ? {
              name: event.role.name,
              avatarUrl: event.role.avatarUrl,
              label: event.role.label,
            }
          : null,
      }));
  const publicForm = sameVendorActiveForm && live.form && parsedFormFields?.success
    ? {
        id: live.form.id,
        headline: live.form.headline,
        description: live.form.description,
        fields: parsedFormFields.data,
        submitLabel: live.form.submitLabel,
        successMessage: live.form.successMessage,
      }
    : null;
  const projected = evergreen
    ? projectEvergreenPage(evergreen, {
        events: scriptedInteractionEvents,
        products: liveProducts,
        pitchAtSeconds: live.evergreenPitchAtSeconds ?? null,
        consultationAtSeconds: live.evergreenConsultationAtSeconds ?? null,
        consultationFormAvailable: Boolean(publicForm),
      })
    : null;

  return (
    <PersistentLivePlaybackRegistration
      live={{
        id: live.id,
        title: live.title,
        slug: live.slug,
        status: live.status,
        runtimeState,
        scheduledAt: schedule.scheduledAt,
        ...(projected
          ? { evergreen: { ...projected.evergreen, ...(recordRegistration ? { recordRegistration: true as const } : {}) } }
          : {}),
        serverNow: serverNow.toISOString(),
        description: live.description,
        accentCopy: live.accentCopy,
        heroImageUrl: live.heroImageUrl,
        ...waitingVideoFlag,
        vendorId: live.vendorId,
        ...await partnerRecordsProp(live, serverNow),
        admissionRequired: true,
        chatEnabled: Boolean(sameVendorActiveForm && parsedFormFields?.success),
        brand: {
          name: live.vendor.name,
          logoUrl: live.vendor.logoUrl,
          primaryColor: live.vendor.primaryColor,
          ctaColor: live.vendor.ctaColor,
        },
        form: publicForm,
        ...registrationTurnstileProp(),
        ...(formConfigurationUnavailable ? { formConfigurationUnavailable: true } : {}),
        interactionEvents: projected?.events ?? scriptedInteractionEvents,
        scheduledMessages,
        products: (projected?.products ?? liveProducts).map((item) => ({
          id: item.product.id,
          name: item.product.name,
          description: item.product.description,
          priceCents: item.product.priceCents,
          compareAtCents: item.product.compareAtCents,
          currency: item.product.currency,
          imageUrl: item.product.imageUrl,
          checkoutUrl: item.product.checkoutUrl,
          offerLabel: item.offerLabel,
        })),
      }}
    />
  );
}
