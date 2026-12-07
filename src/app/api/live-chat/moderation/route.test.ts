import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), db: vi.fn(), load: vi.fn(), rate: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentAuth: mocks.auth }));
vi.mock("@/lib/db", () => ({ getDb: mocks.db }));
vi.mock("@/lib/live-chat-moderation", () => ({ loadLiveChatModeration: mocks.load }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rate }));

import { GET } from "./route";

const actor = { user: { id: "user-a" }, vendor: { id: "tenant-a" }, member: { id: "member-a", role: "owner", status: "active" } };
function request(query = "liveId=live-a", headers: Record<string, string> = {}) {
  return new Request(`https://app.example.test/api/live-chat/moderation?${query}`, {
    headers: { origin: "https://app.example.test", "x-celebratedeal-client": "web", ...headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(actor);
  mocks.db.mockReturnValue({});
  mocks.rate.mockResolvedValue(null);
  mocks.load.mockResolvedValue({ phase: "open", messages: [] });
});

it("answers 401 without a session and 403 for non-manager or inactive members, before any read", async () => {
  mocks.auth.mockResolvedValue(null);
  expect((await GET(request())).status).toBe(401);
  mocks.auth.mockResolvedValue({ ...actor, vendor: null });
  expect((await GET(request())).status).toBe(401);
  mocks.auth.mockResolvedValue({ ...actor, member: { ...actor.member, role: "accountant" } });
  expect((await GET(request())).status).toBe(403);
  mocks.auth.mockResolvedValue({ ...actor, member: { ...actor.member, status: "inactive" } });
  expect((await GET(request())).status).toBe(403);
  expect(mocks.load).not.toHaveBeenCalled();
});

it("rejects cross-site or header-less requests and malformed queries", async () => {
  expect((await GET(new Request("https://app.example.test/api/live-chat/moderation?liveId=live-a", { headers: { origin: "https://evil.example.test", "x-celebratedeal-client": "web" } }))).status).toBeGreaterThanOrEqual(400);
  expect((await GET(new Request("https://app.example.test/api/live-chat/moderation?liveId=live-a", { headers: { origin: "https://app.example.test" } }))).status).toBeGreaterThanOrEqual(400);
  expect((await GET(request("liveId=live-a&vendorId=tenant-b"))).status).toBe(400);
  expect((await GET(request("liveId=a&liveId=b"))).status).toBe(400);
  expect((await GET(request("liveId=bad%20id"))).status).toBe(400);
  expect((await GET(request(""))).status).toBe(400);
  expect(mocks.load).not.toHaveBeenCalled();
});

it("binds the read to the session vendor, never to a query vendor, and keeps the response uncached", async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ phase: "open", messages: [] });
  expect(mocks.load).toHaveBeenCalledWith({}, { vendorId: "tenant-a", liveId: "live-a" });
  expect(mocks.rate).toHaveBeenCalledWith(expect.anything(), "live-chat-moderation:user-a", 60, 60_000, { clientIp: null });
});

it("answers 404 when the live is not this vendor's, and passes rate limits through", async () => {
  mocks.load.mockResolvedValue(null);
  expect((await GET(request())).status).toBe(404);
  mocks.rate.mockResolvedValue(new Response("slow", { status: 429 }));
  expect((await GET(request())).status).toBe(429);
});
