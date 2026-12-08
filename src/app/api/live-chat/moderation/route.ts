import { requireSameOriginRequest } from "@/lib/api-security";
import { getCurrentAuth } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { loadLiveChatModeration } from "@/lib/live-chat-moderation";
import { checkRateLimit } from "@/lib/rate-limit";

const headers = { "Cache-Control": "private, no-store", "CDN-Cache-Control": "no-store", "Vary": "Cookie", "X-Content-Type-Options": "nosniff" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/** Merchant-only read of one live's chat rows for the moderation panel. */
export async function GET(request: Request) {
  const denied = requireSameOriginRequest(request, { requireClientHeader: true });
  if (denied) {
    for (const [key, value] of Object.entries(headers)) denied.headers.set(key, value);
    return denied;
  }
  const auth = await getCurrentAuth();
  if (!auth?.vendor || !auth.member) return json({ error: "Login required" }, 401);
  if (auth.member.status !== "active" || !["owner", "admin"].includes(auth.member.role)) return json({ error: "Forbidden" }, 403);
  const limited = await checkRateLimit(request, `live-chat-moderation:${auth.user.id}`, 60, 60_000, { clientIp: null });
  if (limited) {
    for (const [key, value] of Object.entries(headers)) limited.headers.set(key, value);
    return limited;
  }
  if (request.url.length > 512) return json({ error: "Invalid request" }, 400);
  const params = new URL(request.url).searchParams;
  if ([...params.keys()].some((key) => key !== "liveId" || params.getAll(key).length !== 1)) return json({ error: "Invalid request" }, 400);
  const liveId = params.get("liveId") ?? "";
  if (!ID_PATTERN.test(liveId)) return json({ error: "Invalid request" }, 400);
  const snapshot = await loadLiveChatModeration(getDb(), { vendorId: auth.vendor.id, liveId });
  if (!snapshot) return json({ error: "Not found" }, 404);
  return json(snapshot);
}
