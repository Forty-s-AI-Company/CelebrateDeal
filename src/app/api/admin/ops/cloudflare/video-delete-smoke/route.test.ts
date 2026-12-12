import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runStreamDeleteSmoke: vi.fn(), getDb: vi.fn(() => ({ synthetic: true })) }));

vi.mock("@/lib/stream-delete-smoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stream-delete-smoke")>();
  return { ...actual, runStreamDeleteSmoke: mocks.runStreamDeleteSmoke };
});
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));

import { POST } from "./route";

const smokeSecret = "test-fixture-ops-smoke-secret-0123456789abcdef";
const uid = "a".repeat(32);

function request(payload: unknown, authorization: string | null = `Bearer ${smokeSecret}`) {
  return new Request("https://app.example.test/api/admin/ops/cloudflare/video-delete-smoke", {
    method: "POST",
    headers: { ...(authorization ? { authorization } : {}), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPS_SMOKE_SECRET", smokeSecret);
  vi.stubEnv("JOB_SECRET", "test-fixture-job-secret-0123456789");
  vi.stubEnv("SMOKE_VENDOR_ID", "vendor-smoke");
  // The fixed staging project binding (same values as WP4_STAGING_BINDING and the staging Supabase ref).
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://celebrate-deal-staging.carry-digital-nomad.in.net");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://ocbugvgojrunvenozsbx.supabase.co");
  vi.stubEnv("DATABASE_URL", "postgresql:" + "//postgres.ocbugvgojrunvenozsbx:synthetic@aws-0-ap-northeast-1.pooler.supabase.com/postgres");
  vi.stubEnv("DIRECT_URL", "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres");
  vi.stubEnv("STAGING_DATABASE_URL", "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres");
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/admin/ops/cloudflare/video-delete-smoke", () => {
  it.each([null, "Bearer test-fixture-job-secret-0123456789", "Bearer wrong"])(
    "refuses %s without touching the database or Cloudflare",
    async (authorization) => {
      const response = await POST(request({ videoId: "video-1", expectedUid: uid }, authorization));
      expect(response.status).toBe(401);
      expect(mocks.runStreamDeleteSmoke).not.toHaveBeenCalled();
      expect(mocks.getDb).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["Production", "VERCEL_ENV", "production"],
    ["development", "VERCEL_ENV", "development"],
    ["no Vercel environment", "VERCEL_ENV", ""],
    ["a Preview of another Vercel project (e.g. the Production project)", "VERCEL_PROJECT_ID", "prj_other_project"],
    ["a Preview without a project id", "VERCEL_PROJECT_ID", ""],
    ["a Preview with another app origin", "NEXT_PUBLIC_APP_URL", "https://celebratedeal.example"],
    ["a Preview whose database is not staging", "DATABASE_URL", "postgresql:" + "//postgres:synthetic@db.otherproject.supabase.co/postgres"],
    ["a Preview without STAGING_DATABASE_URL", "STAGING_DATABASE_URL", ""],
  ])("answers 404 for %s, before authentication, the body or the database", async (_name, key, value) => {
    vi.stubEnv(key, value);
    for (const authorization of [`Bearer ${smokeSecret}`, null]) {
      const response = await POST(request({ videoId: "video-1", expectedUid: uid }, authorization));
      expect(response.status).toBe(404);
    }
    expect(mocks.runStreamDeleteSmoke).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("binds the vendor to SMOKE_VENDOR_ID and refuses any other vendor", async () => {
    const other = await POST(request({ vendorId: "vendor-other", videoId: "video-1", expectedUid: uid }));
    expect(other.status).toBe(403);
    vi.stubEnv("SMOKE_VENDOR_ID", "");
    expect((await POST(request({ videoId: "video-1", expectedUid: uid }))).status).toBe(503);
    expect(mocks.runStreamDeleteSmoke).not.toHaveBeenCalled();
  });

  it.each([
    { videoId: "video-1" },
    { videoId: "video-1", expectedUid: "A".repeat(32) },
    { videoId: "video-1", expectedUid: `${uid}0` },
    { videoId: "", expectedUid: uid },
    { videoId: "video-1", expectedUid: uid, uid: "b".repeat(32) },
  ])("rejects a malformed or widened request %#", async (payload) => {
    const response = await POST(request(payload));
    expect(response.status).toBe(400);
    expect(mocks.runStreamDeleteSmoke).not.toHaveBeenCalled();
  });

  it("runs the smoke for the smoke vendor only and returns the sanitized result", async () => {
    const result = { ok: true, archive: "archived", deletion: { outcome: "deleted", provider: "deleted", alreadyDeleted: false },
      firstDelete: null, db: { status: "deleted", readyCleared: true, retryRowsCleared: true, uidRetained: true }, probes: null };
    mocks.runStreamDeleteSmoke.mockResolvedValueOnce(result);
    const response = await POST(request({ videoId: "video-1", expectedUid: uid }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual(result);
    expect(mocks.runStreamDeleteSmoke).toHaveBeenCalledWith({ db: { synthetic: true }, vendorId: "vendor-smoke", videoId: "video-1", expectedUid: uid });
  });

  it.each([["not_found", 409], ["not_smoke_video", 409], ["not_configured", 503]] as const)(
    "maps a refused %s to %i",
    async (reason, status) => {
      mocks.runStreamDeleteSmoke.mockResolvedValueOnce({ ok: false, reason });
      const response = await POST(request({ videoId: "video-1", expectedUid: uid }));
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ ok: false, error: reason });
    },
  );

  it("never leaks an unexpected error", async () => {
    mocks.runStreamDeleteSmoke.mockRejectedValueOnce(new Error("sensitive provider detail token=abc"));
    const response = await POST(request({ videoId: "video-1", expectedUid: uid }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/sensitive|token/u);
  });
});
