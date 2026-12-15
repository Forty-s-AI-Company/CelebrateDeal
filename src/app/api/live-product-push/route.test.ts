import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ origin: vi.fn(), token: vi.fn(), pass: vi.fn(), identity: vi.fn(), limit: vi.fn(), admission: vi.fn(), read: vi.fn(), db: {} }));
vi.mock("@/lib/api-security", () => ({ requireSameOriginRequest: mocks.origin }));
vi.mock("@/lib/db", () => ({ getDb: () => mocks.db }));
vi.mock("@/lib/live-quota-admission", () => ({ liveViewerTokenFromRequest: mocks.token }));
vi.mock("@/lib/live-viewer-pass", () => ({ liveViewerPassFromRequest: mocks.pass, liveViewerPassRateLimitIdentity: mocks.identity }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/live-chat", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/live-chat")>(), resolveViewerAdmissionContext: mocks.admission }));
vi.mock("@/lib/live-product-push", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/live-product-push")>(), readViewerLiveProductPush: mocks.read }));
import { GET } from "./route";
import { LiveChatError } from "@/lib/live-chat";
import { LiveProductPushAccessDenied } from "@/lib/live-product-push";
import { LiveProductPushPayload } from "@/lib/live-product-push-contract";

const token = "a".repeat(43);
const request = (query = "vendorId=vendor-1&liveId=live-1") => new Request(`http://localhost:3000/api/live-product-push?${query}`);
const state = {
  pushed: { liveProductId: "lp-1", productId: "product-1", name: "直播商品", imageUrl: null, priceCents: 1200, compareAtCents: 2000, currency: "TWD", pushedAt: "2026-12-16T01:00:00.000Z" },
  cardSize: "large", purchaseBroadcast: { enabled: false, showOnMobile: true },
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.origin.mockReturnValue(null); mocks.token.mockReturnValue(token); mocks.pass.mockReturnValue("signed-pass");
  mocks.identity.mockReturnValue("pass:viewer-1"); mocks.limit.mockResolvedValue(null);
  mocks.admission.mockResolvedValue({ admissionToken: token }); mocks.read.mockResolvedValue(state);
});

describe("GET /api/live-product-push", () => {
  it("checks origin, admission (signed pass first) and both rate limits, then returns the strict payload privately", async () => {
    const req = request(); const result = await GET(req);
    expect(mocks.origin).toHaveBeenCalledWith(req, { requireClientHeader: true });
    expect(mocks.limit.mock.calls.map(call => [call[1], call[2]])).toEqual([["live-product-push-read-ip", 900], ["live-product-push-read", 30]]);
    expect(mocks.limit.mock.calls[1]![4]).toEqual({ clientIp: "pass:viewer-1" });
    expect(mocks.admission).toHaveBeenCalledWith(mocks.db, { vendorId: "vendor-1", liveId: "live-1", admissionToken: token }, "signed-pass");
    expect(mocks.read).toHaveBeenCalledWith(mocks.db, { vendorId: "vendor-1", liveId: "live-1" });
    expect(LiveProductPushPayload.parse(await result.json())).toEqual(state);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("cdn-cache-control")).toBe("no-store");
    expect(result.headers.get("vary")).toBe("Cookie");
  });
  it("rejects duplicate, unknown and malformed scope parameters before any read", async () => {
    for (const query of ["vendorId=vendor-1&vendorId=vendor-2&liveId=live-1", "vendorId=vendor-1&liveId=live-1&all=true", "vendorId=vendor-1&liveId=..", "liveId=live-1"]) {
      expect((await GET(request(query))).status).toBe(400);
    }
    expect(mocks.admission).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
  });
  it("answers 401 without the admission cookie, or for a foreign / expired admission or a vanished live", async () => {
    mocks.token.mockReturnValueOnce(null);
    expect((await GET(request())).status).toBe(401);
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.admission.mockRejectedValueOnce(new LiveChatError("access_denied"));
    let result = await GET(request());
    expect(result.status).toBe(401); expect(await result.json()).toEqual({ error: "Viewer admission required" });
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.read.mockRejectedValueOnce(new LiveProductPushAccessDenied());
    result = await GET(request());
    expect(result.status).toBe(401);
  });
  it("keeps no-store on origin denial and rate limiting and reads nothing", async () => {
    mocks.origin.mockReturnValue(new Response(null, { status: 403 }));
    let result = await GET(request()); expect(result.status).toBe(403); expect(result.headers.get("cache-control")).toBe("private, no-store");
    mocks.origin.mockReturnValue(null); mocks.limit.mockResolvedValueOnce(null).mockResolvedValueOnce(new Response(null, { status: 429 }));
    result = await GET(request()); expect(result.status).toBe(429); expect(result.headers.get("cdn-cache-control")).toBe("no-store");
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("answers a generic 500 without details on an unexpected error", async () => {
    mocks.read.mockRejectedValueOnce(new Error("secret detail"));
    const result = await GET(request());
    expect(result.status).toBe(500);
    expect(JSON.stringify(await result.json())).not.toContain("secret");
  });
});
