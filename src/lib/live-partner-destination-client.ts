import { parseSafeExternalHttpUrl } from "@/lib/external-url";

const DIRECT_ENTRY_ATTRIBUTION_ENDPOINT = "/api/affiliate-attribution/direct-entry";

/** The downline's own destination for one live product; the server resolves it (live-partner-destination.ts). */
export type LivePartnerDestination =
  /** `partnerName` is the name the downline's public promo page shows. */
  | { kind: "external"; url: string; partnerName: string }
  | { kind: "platform"; productId: string };

/** How the viewer entered the room, read from the page URL. Clues only: the server validates them. */
export type LivePartnerEntry = {
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  referralCode: string | null;
};

/** Which of the viewer's own signed cookies name a downline for this Live (live-partner-entry.ts). Yes/no only. */
export type LivePartnerRecords = { registration?: true; click?: true };

const NO_ENTRY: LivePartnerEntry = { sourcePageSlug: null, liveShareCode: null, referralCode: null };
// The share code leaves the URL at once, so coming back to the room inside the
// same document (after a checkout page) would look like a direct visit. Kept in
// memory only; a reload relies on the signed attribution cookie instead.
const enteredWith = new Map<string, LivePartnerEntry>();

export function readLivePartnerEntry(liveId: string): LivePartnerEntry {
  if (typeof window === "undefined") return NO_ENTRY;
  const params = new URLSearchParams(window.location.search);
  const entry = { sourcePageSlug: params.get("sourcePage"), liveShareCode: params.get("share"), referralCode: params.get("ref") };
  return hasEntryClue(entry) ? entry : enteredWith.get(liveId) ?? NO_ENTRY;
}

export function rememberLivePartnerEntry(liveId: string, entry: LivePartnerEntry) {
  if (hasEntryClue(entry)) enteredWith.set(liveId, entry);
}

/** The room was already opened with this entry in this document, so its click may be recorded already. */
export function isResumedLivePartnerEntry(liveId: string, entry: LivePartnerEntry) {
  const known = enteredWith.get(liveId);
  return Boolean(known && known.sourcePageSlug === entry.sourcePageSlug && known.liveShareCode === entry.liveShareCode && known.referralCode === entry.referralCode);
}

const RETRY_DELAY_MS = 1_000;

/** One POST, tried once more when the server was busy or could not be reached. */
async function postOnceMore(url: string, body?: Record<string, unknown>) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CelebrateDeal-Client": "web" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.ok) return true;
      if (response.status < 500 && response.status !== 429) return false;
    } catch {
      // Not reached: try again.
    }
  }
  return false;
}

/** A direct visit starts a new attribution context. */
export function clearLiveEntryAttribution() {
  return postOnceMore(DIRECT_ENTRY_ATTRIBUTION_ENDPOINT);
}

/**
 * Records how the viewer entered. When that fails, an older downline's
 * attribution is still in the cookie while the buttons already follow the new
 * entry, so it is cleared: no commission is better than one for the wrong person.
 */
export async function recordLiveEntryClick(url: string, body: Record<string, unknown>) {
  if (!await postOnceMore(url, body)) await clearLiveEntryAttribution();
}

export function hasEntryClue(entry: LivePartnerEntry) {
  return Boolean(entry.sourcePageSlug || entry.liveShareCode || entry.referralCode);
}

/** This page was reloaded, restored or reached with back/forward: the same visit goes on, not a new entry. */
export function isReloadedPage() {
  if (typeof window === "undefined") return false;
  const [navigation] = (window.performance?.getEntriesByType?.("navigation") ?? []) as PerformanceNavigationTiming[];
  if (navigation?.type !== "reload" && navigation?.type !== "back_forward") return false;
  try {
    // A later in-app navigation to another page is a new entry there.
    return new URL(navigation.name).pathname === window.location.pathname;
  } catch {
    return false;
  }
}

const ATTEMPTS = 2;
/** For both attempts together: the buyer waits no longer than this. */
const LIVE_PARTNER_DESTINATION_TIMEOUT_MS = 5_000;

export function hasLivePartnerEntry(entry: LivePartnerEntry) {
  return Boolean(entry.sourcePageSlug || entry.liveShareCode);
}

/**
 * Asked when a product button is pressed, so a setting the downline changed
 * during the broadcast applies at once and nothing is cached. Null (nothing
 * set, or the lookup failed twice) keeps the upline's destination: a buyer is
 * never blocked by this lookup.
 */
export async function fetchLivePartnerDestination(
  input: { vendorId: string; liveId: string; productId: string } & LivePartnerEntry,
): Promise<LivePartnerDestination | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LIVE_PARTNER_DESTINATION_TIMEOUT_MS);
  for (let attempt = 0; attempt < ATTEMPTS && !controller.signal.aborted; attempt += 1) {
    try {
      const response = await fetch("/api/live-product-destination", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CelebrateDeal-Client": "web" },
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          vendorId: input.vendorId,
          liveId: input.liveId,
          productId: input.productId,
          ...(input.sourcePageSlug ? { sourcePage: input.sourcePageSlug } : {}),
          ...(input.liveShareCode ? { shareCode: input.liveShareCode } : {}),
          ...(input.referralCode ? { referralCode: input.referralCode } : {}),
        }),
      });
      if (response.status >= 500) continue;
      const destination = response.ok ? parseDestination(await response.json()) : null;
      clearTimeout(timeout);
      return destination;
    } catch {
      // Network failure: one more try within the time left, then the upline's destination.
    }
  }
  clearTimeout(timeout);
  return null;
}

function parseDestination(payload: unknown): LivePartnerDestination | null {
  const destination = (payload as { destination?: unknown } | null)?.destination;
  if (!destination || typeof destination !== "object") return null;
  const { kind, url, productId, partnerName } = destination as { kind?: unknown; url?: unknown; productId?: unknown; partnerName?: unknown };
  if (kind === "platform" && typeof productId === "string" && productId) return { kind, productId };
  const externalUrl = kind === "external" && typeof url === "string" ? parseSafeExternalHttpUrl(url) : null;
  return externalUrl ? { kind: "external", url: externalUrl, partnerName: typeof partnerName === "string" ? partnerName : "" } : null;
}
