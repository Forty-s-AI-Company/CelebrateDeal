import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { resolveLivePartnerDestination } from "@/lib/live-partner-destination";
import { checkRateLimit } from "@/lib/rate-limit";
import { retryableBusyResponse } from "@/lib/retryable-busy-response";
import { isTransientDbBusy } from "@/lib/serializable-retry";

// A21-09: the live room asks this when a viewer brought in by a downline
// presses a product button; the clues are optional because the signed cookies
// of a returning viewer already tell who brought them in. POST keeps the share code out of URLs and logs,
// and the answer is per viewer, so it is never stored.
const headers = { "Cache-Control": "private, no-store", "CDN-Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });

const Identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const Payload = z.object({
  vendorId: Identifier,
  liveId: Identifier,
  productId: Identifier,
  sourcePage: z.string().max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/iu).optional(),
  shareCode: z.string().max(160).regex(/^tls1\.[A-Za-z0-9_-]{32,155}$/u).optional(),
  referralCode: z.string().min(1).max(80).optional(),
}).strict();

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;
  // Per address: only button presses arrive here, so 300 covers a shared classroom network.
  const limited = await checkRateLimit(request, "live-product-destination", 300, 60_000);
  if (limited) return limited;
  const parsed = Payload.safeParse(await readJsonBody(request));
  if (!parsed.success) return json({ error: "Invalid payload" }, 400);

  const { sourcePage, shareCode, referralCode, ...scope } = parsed.data;
  try {
    return json({
      destination: await resolveLivePartnerDestination({
        ...scope,
        cookieHeader: request.headers.get("cookie"),
        sourcePageSlug: sourcePage?.toLowerCase() ?? null,
        liveShareCode: shareCode ?? null,
        referralCode: referralCode ?? null,
      }),
    });
  } catch (error) {
    if (isTransientDbBusy(error)) return retryableBusyResponse(503, { error: "Product destination temporarily unavailable" }, 2, headers);
    return json({ error: "Unable to resolve product destination" }, 500);
  }
}
