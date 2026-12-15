import { z } from "zod";
import { requireSameOriginRequest } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { LiveChatError, resolveViewerAdmissionContext } from "@/lib/live-chat";
import { liveChatIpTrustConfig } from "@/lib/live-chat-request-security";
import { LiveProductPushAccessDenied, readViewerLiveProductPush } from "@/lib/live-product-push";
import { liveViewerTokenFromRequest } from "@/lib/live-quota-admission";
import { liveViewerPassFromRequest, liveViewerPassRateLimitIdentity } from "@/lib/live-viewer-pass";
import { checkRateLimit } from "@/lib/rate-limit";
import { getRequestClientIp } from "@/lib/request-client-ip";
import { retryableBusyResponse } from "@/lib/retryable-busy-response";
import { isTransientDbBusy } from "@/lib/serializable-retry";

// Viewer read of the host-pushed product card and the room's display settings.
// Same guards as /api/live-purchase-broadcasts (same origin, client header,
// admission, rate limit, private no-store), with the per-viewer bucket of
// /api/live-updates so a classroom behind one address is not throttled.
const headers = { "Cache-Control": "private, no-store", "CDN-Cache-Control": "no-store", "Vary": "Cookie", "X-Content-Type-Options": "nosniff" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const noStore = (response: Response) => { for (const [name, value] of Object.entries(headers)) response.headers.set(name, value); return response; };
const Identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const Query = z.object({ vendorId: Identifier, liveId: Identifier }).strict();

export async function GET(request: Request) {
  const originError = requireSameOriginRequest(request, { requireClientHeader: true });
  if (originError) return noStore(originError);
  if (request.url.length > 2048) return json({ error: "Invalid push scope" }, 400);
  const query = new URL(request.url).searchParams;
  if ([...query.keys()].some(key => query.getAll(key).length !== 1)) return json({ error: "Invalid push scope" }, 400);
  const parsed = Query.safeParse(Object.fromEntries(query));
  if (!parsed.success) return json({ error: "Invalid push scope" }, 400);
  const { vendorId, liveId } = parsed.data;
  const token = liveViewerTokenFromRequest(request, liveId);
  if (!token) return json({ error: "Viewer admission required" }, 401);

  const clientIp = getRequestClientIp(request, liveChatIpTrustConfig());
  // 6 polls a minute at the 10 s cadence; 30 leaves room for visibility refreshes and retries.
  const ipLimited = await checkRateLimit(request, "live-product-push-read-ip", 30 * 30, 60_000, { clientIp });
  if (ipLimited) return noStore(ipLimited);
  const identity = liveViewerPassRateLimitIdentity(request, { vendorId, liveId, admissionToken: token }) ?? clientIp;
  const limited = await checkRateLimit(request, "live-product-push-read", 30, 60_000, { clientIp: identity });
  if (limited) return noStore(limited);

  try {
    const db = getDb();
    // A valid signed pass replaces the per-poll session read (as the live updates poll does).
    await resolveViewerAdmissionContext(db, { vendorId, liveId, admissionToken: token }, liveViewerPassFromRequest(request, liveId));
    return json(await readViewerLiveProductPush(db, { vendorId, liveId }));
  } catch (error) {
    if (error instanceof LiveChatError || error instanceof LiveProductPushAccessDenied) return json({ error: "Viewer admission required" }, 401);
    if (isTransientDbBusy(error)) return retryableBusyResponse(503, { error: "Product push temporarily unavailable" }, 2, headers);
    return json({ error: "Unable to load product push" }, 500);
  }
}
