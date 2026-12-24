import { parseSafeExternalHttpUrl } from "@/lib/external-url";

/** The downline's own destination for one live product; the server resolves it (live-partner-destination.ts). */
export type LivePartnerDestination =
  | { kind: "external"; url: string }
  | { kind: "platform"; productId: string };

/** How the viewer entered the room, read from the page URL. Clues only: the server validates them. */
export type LivePartnerEntry = {
  sourcePageSlug: string | null;
  liveShareCode: string | null;
  referralCode: string | null;
};

const ATTEMPTS = 2;
export const LIVE_PARTNER_DESTINATION_TIMEOUT_MS = 4_000;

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
  if (!hasLivePartnerEntry(input)) return null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LIVE_PARTNER_DESTINATION_TIMEOUT_MS);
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
      if (response.ok) return parseDestination(await response.json());
      if (response.status < 500) return null;
    } catch {
      // Network failure or timeout: one more try, then the upline's destination.
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

function parseDestination(payload: unknown): LivePartnerDestination | null {
  const destination = (payload as { destination?: unknown } | null)?.destination;
  if (!destination || typeof destination !== "object") return null;
  const { kind, url, productId } = destination as { kind?: unknown; url?: unknown; productId?: unknown };
  if (kind === "platform" && typeof productId === "string" && productId) return { kind, productId };
  const externalUrl = kind === "external" && typeof url === "string" ? parseSafeExternalHttpUrl(url) : null;
  return externalUrl ? { kind: "external", url: externalUrl } : null;
}
