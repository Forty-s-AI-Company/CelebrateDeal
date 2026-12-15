import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { getCurrentAuth } from "@/lib/auth";
import { betaAgreementApiResponse } from "@/lib/beta-agreement";
import { getDb } from "@/lib/db";
import { LiveProductPushCommandSchema } from "@/lib/live-product-push-contract";
import { commandLiveProductPush, loadLiveProductPushHostState, LiveProductPushError } from "@/lib/live-product-push";
import { checkRateLimit } from "@/lib/rate-limit";

// Host controls for the pushed product card, card size and purchase ticker.
// Same role rule as the other instructor controls (presenter layout,
// instructor cards, danmaku): an active owner/admin member of the current
// vendor; writes also wait for the 封測合作協議 (O-11). Every id is bound to
// that vendor in the final DB operation (src/lib/live-product-push.ts).
// Deliberately not gated on `browser_live`: pushing a product card is a plain
// Live control (the host console /lives/[id]/chat has no module gate); only
// the browser broadcasting tools (presenter layout, live-media) need it.
// Rate limits: a coarse per-IP limit before the session lookup, then a
// per-user one, so several managers behind one office IP do not share it.
const headers = { "Cache-Control": "private, no-store" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const LiveId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

async function handle(request: Request, writing: boolean) {
  const rejected = requireSameOriginRequest(request, { requireClientHeader: true })
    ?? await checkRateLimit(request, "live-product-push-host", 600, 60_000);
  if (rejected) { rejected.headers.set("Cache-Control", "private, no-store"); return rejected; }
  const auth = await getCurrentAuth();
  if (!auth?.vendor || !auth.member || auth.member.status !== "active" || !["owner", "admin"].includes(auth.member.role)) {
    return json({ error: "沒有推送商品的權限。" }, 403);
  }
  const limited = await checkRateLimit(request, `live-product-push-host-user:${auth.user.id}`, 120, 60_000, { clientIp: null });
  if (limited) { limited.headers.set("Cache-Control", "private, no-store"); return limited; }
  const params = new URL(request.url).searchParams;
  if (request.url.length > 2048 || [...params.keys()].some(key => params.getAll(key).length !== 1)) return json({ error: "請求格式不正確。" }, 400);
  try {
    if (writing) {
      if (params.size !== 0) return json({ error: "請求格式不正確。" }, 400);
      const agreementRequired = await betaAgreementApiResponse(auth, headers);
      if (agreementRequired) return agreementRequired;
      const parsed = LiveProductPushCommandSchema.safeParse(await readJsonBody(request, 1024));
      if (!parsed.success) return json({ error: "推送設定不正確。" }, 400);
      const state = await commandLiveProductPush(getDb(), {
        vendor: auth.vendor, actor: { userId: auth.user.id, role: auth.member.role }, command: parsed.data,
      });
      return json({ state });
    }
    if ([...params.keys()].some(key => key !== "liveId")) return json({ error: "請求格式不正確。" }, 400);
    const liveId = LiveId.safeParse(params.get("liveId"));
    if (!liveId.success) return json({ error: "活動不正確。" }, 400);
    const state = await loadLiveProductPushHostState(getDb(), auth.vendor, liveId.data);
    if (!state) return json({ error: "找不到活動。" }, 404);
    return json({ state });
  } catch (error) {
    if (error instanceof LiveProductPushError) return json({ error: error.message, ...(error.state ? { state: error.state } : {}) }, error.status);
    return json({ error: "商品推送暫時無法使用，請稍後再試。" }, 500);
  }
}

export async function GET(request: Request) { return handle(request, false); }
export async function POST(request: Request) { return handle(request, true); }
