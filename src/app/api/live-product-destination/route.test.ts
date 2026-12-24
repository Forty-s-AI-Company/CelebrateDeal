import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ limit: vi.fn(), resolve: vi.fn(), busy: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/live-partner-destination", () => ({ resolveLivePartnerDestination: mocks.resolve }));
vi.mock("@/lib/serializable-retry", () => ({ isTransientDbBusy: mocks.busy }));
import { POST } from "./route";

const shareCode = `tls1.${"a".repeat(43)}`;
const scope = { vendorId: "vendor-1", liveId: "live-1", productId: "product-1" };
const request = (body: unknown, headers: Record<string, string> = {}) => new Request("https://app.example.test/api/live-product-destination", {
  method: "POST",
  headers: { origin: "https://app.example.test", "content-type": "application/json", "x-celebratedeal-client": "web", ...headers },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.limit.mockResolvedValue(null);
  mocks.busy.mockReturnValue(false);
  mocks.resolve.mockResolvedValue({ kind: "platform", productId: "product-2" });
});

describe("POST /api/live-product-destination", () => {
  it("passes the entry clues to the resolver and answers privately", async () => {
    const response = await POST(request({ ...scope, sourcePage: "Downline-Page", referralCode: "CODE" }, { cookie: "viewer=1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ destination: { kind: "platform", productId: "product-2" } });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith({ ...scope, cookieHeader: "viewer=1", sourcePageSlug: "downline-page", liveShareCode: null, referralCode: "CODE" });
    await POST(request({ ...scope, shareCode }));
    expect(mocks.resolve).toHaveBeenLastCalledWith({ ...scope, cookieHeader: null, sourcePageSlug: null, liveShareCode: shareCode, referralCode: null });
  });

  it("refuses a destination, a foreign origin, malformed clues and a rate-limited caller before any lookup", async () => {
    for (const body of [{ ...scope, url: "https://evil.example.test/" }, { ...scope, promoterMembershipId: "m-1" }, { ...scope, shareCode: "tf1.other" }, { ...scope, sourcePage: "../x" }, { liveId: "live-1" }]) {
      expect((await POST(request(body))).status).toBe(400);
    }
    expect((await POST(request(scope, { origin: "https://evil.example.test" }))).status).toBe(403);
    mocks.limit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request(scope))).status).toBe(429);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("answers retryable 503 when busy and a plain 500 otherwise, without details", async () => {
    mocks.resolve.mockRejectedValue(new Error("secret detail"));
    const failed = await POST(request(scope));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("secret");
    mocks.busy.mockReturnValue(true);
    const busy = await POST(request(scope));
    expect(busy.status).toBe(503);
    expect(await busy.json()).toMatchObject({ retryable: true });
  });
});
