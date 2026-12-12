import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLiveViewerPass,
  LIVE_VIEWER_PASS_TTL_SECONDS,
  liveViewerPassCookieName,
  liveViewerPassCookieOptions,
  liveViewerPassFromRequest,
  liveViewerPassRateLimitIdentity,
  liveViewerPassRenewal,
  verifyLiveViewerPass,
} from "@/lib/live-viewer-pass";

const now = new Date("2026-10-21T08:00:00.000Z");
const admissionToken = "A".repeat(43);
const scope = { vendorId: "vendor-1", liveId: "live-1", admissionToken, now };
/** The pre-A7-06 pass cookie every Live shared; no code writes it since #799. */
const LEGACY_SHARED_PASS_COOKIE = "celebratedeal_live_pass";

function issue(overrides: Partial<Parameters<typeof createLiveViewerPass>[0]> = {}) {
  const issuedAt = overrides.now ?? now;
  return createLiveViewerPass({
    vendorId: "vendor-1",
    liveId: "live-1",
    viewerSessionId: "session-1",
    admissionToken,
    now,
    sessionExpiresAt: new Date(issuedAt.getTime() + 90_000),
    ...overrides,
  });
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "live-viewer-pass-test-secret-longer-than-32-bytes");
});

afterEach(() => vi.unstubAllEnvs());

describe("signed live viewer pass", () => {
  it("verifies for the exact vendor, live and admission cookie and expires with the viewer session", () => {
    const pass = issue();
    expect(pass.startsWith("lvp1.")).toBe(true);
    expect(pass).not.toContain(admissionToken);
    expect(verifyLiveViewerPass(pass, scope)).toEqual({
      vendorId: "vendor-1",
      liveId: "live-1",
      viewerSessionId: "session-1",
      expiresAt: new Date(now.getTime() + 90_000),
    });
    expect(verifyLiveViewerPass(pass, { ...scope, now: new Date(now.getTime() + 89_000) })).not.toBeNull();
    expect(verifyLiveViewerPass(pass, { ...scope, now: new Date(now.getTime() + 90_000) })).toBeNull();
  });

  it("never outlives the session and caps any expiry at two minutes", () => {
    expect(LIVE_VIEWER_PASS_TTL_SECONDS).toBe(120);
    const capped = issue({ sessionExpiresAt: new Date(now.getTime() + 60 * 60_000) });
    expect(verifyLiveViewerPass(capped, scope)?.expiresAt).toEqual(new Date(now.getTime() + 120_000));
    expect(() => issue({ sessionExpiresAt: now })).toThrow();
  });

  it.each([
    ["another live", { liveId: "live-2" }],
    ["another tenant", { vendorId: "vendor-2" }],
    ["another admission cookie", { admissionToken: "B".repeat(43) }],
    ["a missing admission cookie", { admissionToken: null }],
  ])("rejects a pass presented for %s", (_label, overrides) => {
    expect(verifyLiveViewerPass(issue(), { ...scope, ...overrides })).toBeNull();
  });

  it("rejects tampered, re-signed-elsewhere, far-future and malformed passes", () => {
    const pass = issue();
    const [version, payload, signature] = pass.split(".");
    const forged = Buffer.from(JSON.stringify({ v: "vendor-2", l: "live-1", s: "session-1", a: "0".repeat(32), e: 1 }), "utf8").toString("base64url");
    expect(verifyLiveViewerPass(`${version}.${forged}.${signature}`, scope)).toBeNull();
    expect(verifyLiveViewerPass(`${version}.${payload}.${"A".repeat(43)}`, scope)).toBeNull();
    expect(verifyLiveViewerPass(`${pass}.extra`, scope)).toBeNull();
    expect(verifyLiveViewerPass("lvp2" + pass.slice(4), scope)).toBeNull();
    expect(verifyLiveViewerPass("", scope)).toBeNull();
    expect(verifyLiveViewerPass(null, scope)).toBeNull();
    expect(verifyLiveViewerPass("x".repeat(2_000), scope)).toBeNull();

    // A pass from a deployment with another secret does not verify here.
    vi.stubEnv("CSRF_SECRET", "another-deployment-secret-longer-than-32-bytes");
    expect(verifyLiveViewerPass(pass, scope)).toBeNull();
    vi.stubEnv("CSRF_SECRET", "live-viewer-pass-test-secret-longer-than-32-bytes");

    // Issued "in the future" beyond the TTL window plus the 60-second clock-skew bound.
    expect(verifyLiveViewerPass(issue({ now: new Date(now.getTime() + 61_000), sessionExpiresAt: new Date(now.getTime() + 60 * 60_000) }), scope)).toBeNull();
  });

  it("tolerates a reading clock up to 60 seconds behind the issuer, never a later expiry", () => {
    const longSession = new Date(now.getTime() + 60 * 60_000);
    for (const aheadMs of [1_000, 2_000, 60_000]) {
      const issuedAt = new Date(now.getTime() + aheadMs);
      const pass = issue({ now: issuedAt, sessionExpiresAt: longSession });
      expect(verifyLiveViewerPass(pass, scope)?.expiresAt).toEqual(new Date(issuedAt.getTime() + LIVE_VIEWER_PASS_TTL_SECONDS * 1_000));
    }
    expect(verifyLiveViewerPass(issue({ now: new Date(now.getTime() + 61_000), sessionExpiresAt: longSession }), scope)).toBeNull();
    // Expiry stays the signed one.
    const pass = issue({ now: new Date(now.getTime() + 60_000), sessionExpiresAt: longSession });
    const expiresAt = now.getTime() + 60_000 + LIVE_VIEWER_PASS_TTL_SECONDS * 1_000;
    expect(verifyLiveViewerPass(pass, { ...scope, now: new Date(expiresAt - 1_000) })).not.toBeNull();
    expect(verifyLiveViewerPass(pass, { ...scope, now: new Date(expiresAt) })).toBeNull();
  });

  it("refuses to issue a pass without a complete binding", () => {
    expect(() => issue({ viewerSessionId: "" })).toThrow();
    expect(() => issue({ vendorId: "v".repeat(129) })).toThrow();
    expect(() => issue({ admissionToken: "" })).toThrow();
  });

  it("reads only its own cookie and sets httpOnly, lax, secure-on-https options", () => {
    const pass = issue();
    const request = new Request("https://app.example.test/api/live-chat/messages", {
      headers: { cookie: `other=1; ${liveViewerPassCookieName("live-1")}=${encodeURIComponent(pass)}` },
    });
    expect(liveViewerPassFromRequest(request, "live-1")).toBe(pass);
    expect(liveViewerPassFromRequest(new Request("https://app.example.test/"), "live-1")).toBeNull();
    expect(liveViewerPassCookieOptions(request)).toEqual({ httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 120 });
    expect(liveViewerPassCookieOptions(new Request("http://localhost/"), 0)).toMatchObject({ secure: false, maxAge: 0 });
  });

  it("keeps one pass cookie per Live so two Lives in one browser do not overwrite each other (A7-06)", () => {
    const passOne = issue();
    const passTwo = issue({ liveId: "live-2", viewerSessionId: "session-2" });
    expect(liveViewerPassCookieName("live-1")).not.toBe(liveViewerPassCookieName("live-2"));
    expect(liveViewerPassCookieName("live-1")).not.toBe(LEGACY_SHARED_PASS_COOKIE);
    expect(liveViewerPassCookieName("live-1")).toMatch(/^celebratedeal_live_pass_[0-9a-f]{24}$/u);
    const request = new Request("https://app.example.test/api/live-updates", {
      headers: { cookie: `${liveViewerPassCookieName("live-1")}=${encodeURIComponent(passOne)}; ${liveViewerPassCookieName("live-2")}=${encodeURIComponent(passTwo)}` },
    });
    expect(liveViewerPassFromRequest(request, "live-1")).toBe(passOne);
    expect(liveViewerPassFromRequest(request, "live-2")).toBe(passTwo);
    expect(liveViewerPassFromRequest(request, "live-3")).toBeNull();
  });

  it("no longer reads the old shared pass cookie, even when it holds a valid pass (A10-03)", () => {
    const scoped = issue();
    const legacy = issue({ viewerSessionId: "session-legacy" });
    const legacyOnly = new Request("https://app.example.test/", {
      headers: { cookie: `${LEGACY_SHARED_PASS_COOKIE}=${encodeURIComponent(legacy)}` },
    });
    expect(liveViewerPassFromRequest(legacyOnly, "live-1")).toBeNull();
    const both = new Request("https://app.example.test/", {
      headers: { cookie: `${LEGACY_SHARED_PASS_COOKIE}=${encodeURIComponent(legacy)}; ${liveViewerPassCookieName("live-1")}=${encodeURIComponent(scoped)}` },
    });
    expect(liveViewerPassFromRequest(both, "live-1")).toBe(scoped);
    expect(liveViewerPassFromRequest(both, "live-2")).toBeNull();
  });
});

describe("liveViewerPassRenewal (A12-05)", () => {
  function requestWith(pass: string, liveId = "live-1") {
    return new Request("https://app.example.test/api/live-admission", {
      method: "POST",
      headers: { cookie: `${liveViewerPassCookieName(liveId)}=${pass}` },
    });
  }

  it("names the pass's own viewer session and the same limiter identity the viewer polls use", () => {
    const pass = issue({ viewerSessionId: "session-9" });
    const renewal = liveViewerPassRenewal(requestWith(pass), scope);
    expect(renewal).toEqual({
      viewerSessionId: "session-9",
      rateLimitIdentity: liveViewerPassRateLimitIdentity(requestWith(pass), scope),
    });
    expect(renewal?.rateLimitIdentity).toMatch(/^viewer-session:[0-9a-f]{32}$/u);
    expect(renewal?.rateLimitIdentity).not.toContain("session-9");
  });

  it("is null for another Live, another vendor, another admission cookie, an expired or a forged pass", () => {
    const pass = issue();
    expect(liveViewerPassRenewal(requestWith(pass), scope)).not.toBeNull();
    expect(liveViewerPassRenewal(requestWith(pass), { ...scope, liveId: "live-2" })).toBeNull();
    expect(liveViewerPassRenewal(requestWith(pass, "live-2"), { ...scope, liveId: "live-2" })).toBeNull();
    expect(liveViewerPassRenewal(requestWith(pass), { ...scope, vendorId: "vendor-2" })).toBeNull();
    expect(liveViewerPassRenewal(requestWith(pass), { ...scope, admissionToken: "B".repeat(43) })).toBeNull();
    expect(liveViewerPassRenewal(requestWith(pass), { ...scope, now: new Date(now.getTime() + 91_000) })).toBeNull();
    expect(liveViewerPassRenewal(requestWith(`${pass.slice(0, -1)}${pass.endsWith("A") ? "B" : "A"}`), scope)).toBeNull();
    expect(liveViewerPassRenewal(new Request("https://app.example.test/api/live-admission"), scope)).toBeNull();
  });
});
