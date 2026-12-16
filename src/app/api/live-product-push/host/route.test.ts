import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ auth: vi.fn(), sameOrigin: vi.fn(), limit: vi.fn(), agreement: vi.fn(), command: vi.fn(), load: vi.fn(), db: {} }));
vi.mock("@/lib/auth", () => ({ getCurrentAuth: m.auth }));
vi.mock("@/lib/db", () => ({ getDb: () => m.db }));
vi.mock("@/lib/api-security", async original => ({ ...await original<typeof import("@/lib/api-security")>(), requireSameOriginRequest: m.sameOrigin }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: m.limit }));
vi.mock("@/lib/beta-agreement", () => ({ betaAgreementApiResponse: m.agreement }));
vi.mock("@/lib/live-product-push", async original => ({
  ...await original<typeof import("@/lib/live-product-push")>(), commandLiveProductPush: m.command, loadLiveProductPushHostState: m.load,
}));
import { GET, POST } from "./route";
import { LiveProductPushError } from "@/lib/live-product-push";

const vendor = { id: "vendor-1", suspendedAt: null, betaFeatureGrants: [], enabledFeatureModules: [] };
const owner = { vendor, user: { id: "user-1" }, member: { status: "active", role: "owner" }, isPlatformAdmin: false };
const state = { liveId: "live-1", pushedLiveProductId: "lp-1" };
const get = (query = "liveId=live-1") => new Request(`https://app.example.test/api/live-product-push/host?${query}`);
const post = (body: unknown, query = "") => new Request(`https://app.example.test/api/live-product-push/host${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue(owner); m.sameOrigin.mockReturnValue(null); m.limit.mockResolvedValue(null); m.agreement.mockResolvedValue(null);
  m.command.mockResolvedValue(state); m.load.mockResolvedValue(state);
});

describe("host product push API", () => {
  it.each(["owner", "admin"])("lets an active %s read and push with the vendor and actor from the session", async role => {
    m.auth.mockResolvedValue({ ...owner, member: { status: "active", role } });
    const read = await GET(get());
    expect(read.status).toBe(200); expect(await read.json()).toEqual({ state });
    expect(m.load).toHaveBeenCalledWith(m.db, vendor, "live-1");
    const write = await POST(post({ action: "push", liveId: "live-1", liveProductId: "lp-1" }));
    expect(write.status).toBe(200);
    expect(m.command).toHaveBeenCalledWith(m.db, { vendor, actor: { userId: "user-1", role }, command: { action: "push", liveId: "live-1", liveProductId: "lp-1" } });
    expect(write.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([
    ["signed out", null],
    ["no vendor (suspended or platform)", { ...owner, vendor: null }],
    ["inactive member", { ...owner, member: { status: "disabled", role: "owner" } }],
    ["support", { ...owner, member: { status: "active", role: "support" } }],
    ["accountant", { ...owner, member: { status: "active", role: "accountant" } }],
    ["partner", { ...owner, member: { status: "active", role: "partner" } }],
  ])("denies %s before touching the database", async (_name, auth) => {
    m.auth.mockResolvedValue(auth);
    expect((await GET(get())).status).toBe(403);
    expect((await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }))).status).toBe(403);
    expect(m.load).not.toHaveBeenCalled(); expect(m.command).not.toHaveBeenCalled();
  });

  it("waits for the beta agreement on writes only", async () => {
    m.agreement.mockResolvedValue(Response.json({ error: { code: "BETA_AGREEMENT_REQUIRED" } }, { status: 403 }));
    expect((await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }))).status).toBe(403);
    expect(m.command).not.toHaveBeenCalled();
    expect((await GET(get())).status).toBe(200);
  });

  it.each([
    { action: "push", liveId: "live-1" },
    { action: "push", liveId: "live-1", liveProductId: "lp-1", vendorId: "vendor-2" },
    { action: "settings", liveId: "live-1" },
    { action: "settings", liveId: "live-1", cardSize: "huge" },
    { action: "explode", liveId: "live-1" },
    { action: "push", liveId: "../x", liveProductId: "lp-1" },
    { action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1", padding: "x".repeat(2000) },
    // Retract is a compare-and-set: the push the host is looking at is required.
    { action: "retract", liveId: "live-1" },
  ])("rejects malformed, foreign-scoped and oversized commands (%#)", async body => {
    expect((await POST(post(body))).status).toBe(400);
    expect(m.command).not.toHaveBeenCalled();
  });

  it("rejects extra query parameters", async () => {
    expect((await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }, "?vendorId=vendor-2"))).status).toBe(400);
    expect((await GET(get("liveId=live-1&vendorId=vendor-2"))).status).toBe(400);
    expect((await GET(get("liveId=live-1&liveId=live-2"))).status).toBe(400);
    expect(m.command).not.toHaveBeenCalled(); expect(m.load).not.toHaveBeenCalled();
  });

  it("maps domain errors to their status and hides unexpected ones", async () => {
    m.command.mockRejectedValueOnce(new LiveProductPushError(404, "這個商品不在本場可見商品中，無法推送。"));
    let result = await POST(post({ action: "push", liveId: "live-1", liveProductId: "lp-x" }));
    expect(result.status).toBe(404); expect(await result.json()).toEqual({ error: "這個商品不在本場可見商品中，無法推送。" });
    m.command.mockRejectedValueOnce(new LiveProductPushError(409, "活動已結束，無法推送商品。"));
    expect((await POST(post({ action: "push", liveId: "live-1", liveProductId: "lp-1" }))).status).toBe(409);
    // A lost compare-and-set answers 409 with the latest state for the panel.
    const latest = { liveId: "live-1", pushedLiveProductId: "lp-2", products: [] } as unknown as ConstructorParameters<typeof LiveProductPushError>[2];
    m.command.mockRejectedValueOnce(new LiveProductPushError(409, "其他管理員剛更換了推送的商品，畫面已更新，請確認後再操作。", latest));
    result = await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }));
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: "其他管理員剛更換了推送的商品，畫面已更新，請確認後再操作。", state: latest });
    m.command.mockRejectedValueOnce(new Error("db detail"));
    result = await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }));
    expect(result.status).toBe(500); expect(JSON.stringify(await result.json())).not.toContain("db detail");
    m.load.mockResolvedValueOnce(null);
    expect((await GET(get())).status).toBe(404);
  });

  it("keeps no-store on origin and rate-limit refusals", async () => {
    m.sameOrigin.mockReturnValueOnce(new Response(null, { status: 403 }));
    let result = await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }));
    expect(result.status).toBe(403); expect(result.headers.get("cache-control")).toBe("private, no-store");
    m.limit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    result = await GET(get());
    expect(result.status).toBe(429); expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(m.limit).toHaveBeenCalledWith(expect.any(Request), "live-product-push-host", 300, 60_000);
    expect(m.auth).not.toHaveBeenCalled();
  });

  it("limits each manager by user after sign-in, not by the shared office IP", async () => {
    expect((await GET(get())).status).toBe(200);
    expect(m.limit).toHaveBeenNthCalledWith(2, expect.any(Request), "live-product-push-host-user:user-1", 120, 60_000, { clientIp: null });
    m.limit.mockResolvedValueOnce(null).mockResolvedValueOnce(new Response(null, { status: 429 }));
    const result = await POST(post({ action: "retract", liveId: "live-1", expectedLiveProductId: "lp-1" }));
    expect(result.status).toBe(429); expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(m.command).not.toHaveBeenCalled();
  });
});
