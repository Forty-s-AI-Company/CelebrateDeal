import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetOperationalErrorThrottleForTests } from "@/lib/operational-error-throttle";

const tx = {
  live: { findFirst: vi.fn(), updateMany: vi.fn() },
  paymentMethodReference: { findFirst: vi.fn(), findMany: vi.fn() },
  vendor: { findUnique: async () => ({ betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] }) },
  vendorUsageLimit: { findUnique: vi.fn() },
  liveViewerSession: { findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  // A14-08: lock_timeout and the Live's seat lock of a first entry.
  $executeRaw: vi.fn(async () => 1),
};
/** The Live as reconcileLiveRuntimeState reads it (outside admission). */
const reconcileLive = { findFirst: vi.fn() };
const db = {
  // A14-08: a first entry reads its entitlements through the plain client;
  // the admission's Live read (the one selecting `quotaPolicy`) reaches
  // `tx.live.findFirst` either way, reconciliation's reaches `reconcileLive`.
  live: {
    findFirst: vi.fn((args: { select?: Record<string, unknown> }) => (
      args.select && "quotaPolicy" in args.select ? tx.live.findFirst(args) : reconcileLive.findFirst(args)
    )),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
  // A15-04 (NIT-A): a first entry reads its own row through the plain client.
  liveViewerSession: { findUnique: tx.liveViewerSession.findUnique, deleteMany: vi.fn() },
  paymentMethodReference: tx.paymentMethodReference,
  vendor: tx.vendor,
  vendorUsageLimit: tx.vendorUsageLimit,
  // Q-11: the registration attendance upsert (src/lib/live-registration-attendance.ts).
  $queryRaw: vi.fn(),
};
const runtimeReadyContent = {
  streamMode: "live",
  scheduledAt: new Date("2026-08-07T05:59:00.000Z"),
  status: "live",
  startedAt: new Date("2026-08-07T05:59:00.000Z"),
  endedAt: null,
  replayAvailableUntil: null,
  replayEnabled: true,
  video: { id: "video-1", vendorId: "vendor-1", durationSec: null, sourceType: "url", status: "ready", cloudflareReadyToStream: false, cloudflareLiveInputUid: null, liveInputStatus: null },
  form: { vendorId: "vendor-1", isActive: true, fields: [
    { key: "name", label: "姓名", type: "text", required: true },
    { key: "email", label: "Email", type: "email", required: true },
  ] },
  messageTemplate: { vendorId: "vendor-1", channel: "email", trigger: "registration_confirmed", isActive: true, subject: "報名成功", body: "{{name}} {{unsubscribe_url}}" },
  interactionScript: null,
  products: [],
};

vi.mock("@/lib/db", () => ({ getDb: () => db }));
const rateLimit = vi.hoisted(() => ({
  checkRateLimit: vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null),
  // A14-02: the three renewal limits go to the limiter as one batch.
  checkRateLimits: vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null),
}));
vi.mock("@/lib/rate-limit", () => rateLimit);

type LimiterCheck = { key: string; limit: number; windowMs: number; options?: unknown };

/**
 * Every limit the route asked for, in order, as checkRateLimit arguments
 * (key, limit, windowMs[, options]): a batch counts as its checks in turn.
 */
function limiterCalls() {
  const single = rateLimit.checkRateLimit.mock.calls.map((call, index) => ({
    order: rateLimit.checkRateLimit.mock.invocationCallOrder[index]!,
    checks: [call.slice(1)],
  }));
  const batched = rateLimit.checkRateLimits.mock.calls.map((call, index) => ({
    order: rateLimit.checkRateLimits.mock.invocationCallOrder[index]!,
    checks: (call[1] as LimiterCheck[]).map(({ key, limit, windowMs, options }) => (
      options === undefined ? [key, limit, windowMs] : [key, limit, windowMs, options]
    )),
  }));
  return [...single, ...batched].sort((left, right) => left.order - right.order).flatMap(({ checks }) => checks);
}
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));
// The real admission runs (against the mocked transaction) unless a test
// replaces one result (review MINOR-C: the fixed session it admitted to).
const admission = vi.hoisted(() => ({ admitLiveViewer: vi.fn() }));
vi.mock("@/lib/live-quota-admission", async (original) => {
  const actual = await original<typeof import("@/lib/live-quota-admission")>();
  admission.admitLiveViewer.mockImplementation(actual.admitLiveViewer);
  return { ...actual, admitLiveViewer: admission.admitLiveViewer };
});

import { DELETE, POST } from "@/app/api/live-admission/route";
import { createLiveViewerPass, liveViewerPassCookieName, verifyLiveViewerPass } from "@/lib/live-viewer-pass";
import { StreamQuotaExceededError } from "@/lib/stream-quota";
import { hashLiveViewerToken, liveViewerSessionCookieName } from "@/lib/live-quota-admission";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";

/** The pre-A7-06 cookies every Live shared; no code writes or reads them since A10-03. */
const LEGACY_SHARED_SESSION_COOKIE = "celebratedeal_live_viewer";
const LEGACY_SHARED_PASS_COOKIE = "celebratedeal_live_pass";

function setCookieValue(response: Response, name: string) {
  const header = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  return header ? decodeURIComponent(header.slice(name.length + 1).split(";")[0] ?? "") : null;
}

function request(method: "POST" | "DELETE" = "POST", payload = { vendorId: "vendor-1", liveId: "live-1" }, cookie?: string) {
  return new Request("https://app.example.test/api/live-admission", {
    method,
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      "x-celebratedeal-client": "web",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetOperationalErrorThrottleForTests();
  // Self-contained: the pass HMAC key must not depend on the shell (R461-10).
  vi.stubEnv("CSRF_SECRET", "live-admission-route-test-secret-longer-than-32-bytes");
  reconcileLive.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", ...runtimeReadyContent });
  db.live.updateMany.mockResolvedValue({ count: 0 });
  tx.live.findFirst.mockResolvedValue({
    id: "live-1",
    vendorId: "vendor-1",
    quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 },
    ...runtimeReadyContent,
  });
  tx.paymentMethodReference.findFirst.mockResolvedValue({
    status: "verified",
    verifiedAt: new Date("2026-08-01T00:00:00.000Z"),
    expiresAt: null,
  });
  tx.paymentMethodReference.findMany.mockResolvedValue([]);
  tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 100 });
  tx.liveViewerSession.findUnique.mockResolvedValue(null);
  tx.liveViewerSession.count.mockResolvedValue(0);
  tx.liveViewerSession.create.mockResolvedValue({ id: "session-1" });
  tx.liveViewerSession.update.mockResolvedValue({ id: "session-1" });
  tx.liveViewerSession.updateMany.mockResolvedValue({ count: 1 });
  rateLimit.checkRateLimit.mockImplementation(async () => null);
  rateLimit.checkRateLimits.mockImplementation(async () => null);
  db.liveViewerSession.deleteMany.mockResolvedValue({ count: 1 });
  db.$queryRaw.mockResolvedValue([{ id: "attendance-1" }]);
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/live-admission", () => {
  it("admits a viewer and returns only a generic success body", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    const body = await response.json();
    // A12-05: the admission lifetime, relative so the viewer's clock does not matter.
    expect(body).toEqual({ ok: true, expiresInMs: 90_000 });
    expect(response.headers.getSetCookie().join("\n")).toContain("HttpOnly");
    expect(JSON.stringify(body)).not.toContain("token");
  });

  it("issues an httpOnly viewer pass that expires with the new session and is bound to the admission cookie", async () => {
    const response = await POST(request());

    const admissionToken = setCookieValue(response, liveViewerSessionCookieName("live-1"));
    const pass = setCookieValue(response, liveViewerPassCookieName("live-1"));
    expect(admissionToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const passHeader = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`));
    expect(passHeader).toMatch(/HttpOnly/iu);
    expect(passHeader).toMatch(/Max-Age=90/iu);
    expect(verifyLiveViewerPass(pass, { vendorId: "vendor-1", liveId: "live-1", admissionToken })).toMatchObject({
      viewerSessionId: "session-1",
    });
    expect(verifyLiveViewerPass(pass, { vendorId: "vendor-1", liveId: "live-2", admissionToken })).toBeNull();
  });

  it("clears any previous pass when admission is refused", async () => {
    tx.liveViewerSession.count.mockResolvedValue(2);
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(setCookieValue(response, liveViewerPassCookieName("live-1"))).toBe("");
    const cleared = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`));
    expect(cleared).toMatch(/Max-Age=0/iu);
    // A10-03: the old shared pass cookie is never read, so it is not touched either.
    expect(setCookieValue(response, LEGACY_SHARED_PASS_COOKIE)).toBeNull();
  });

  it("refreshes an existing same-live cookie session", async () => {
    const token = "A".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(Date.now() + 60_000) });

    const response = await POST(request("POST", undefined, `${liveViewerSessionCookieName("live-1")}=${token}`));

    expect(response.status).toBe(200);
    // A14-08: still holding its seat, so extended by the conditional update of its own row, without the seat lock.
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", tokenHash: hashLiveViewerToken(token) }),
    }));
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    expect(setCookieValue(response, liveViewerSessionCookieName("live-1"))).toBe(token);
    expect(verifyLiveViewerPass(setCookieValue(response, liveViewerPassCookieName("live-1")), {
      vendorId: "vendor-1",
      liveId: "live-1",
      admissionToken: token,
    })).toMatchObject({ viewerSessionId: "session-1" });
  });

  it("admits a browser that only holds the old shared cookie afresh instead of reusing its token (A10-03)", async () => {
    const token = "L".repeat(43);
    // Even a session row that would match this exact Live is never looked up by the old cookie.
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(Date.now() + 60_000) });

    const response = await POST(request("POST", undefined, `${LEGACY_SHARED_SESSION_COOKIE}=${token}`));

    expect(response.status).toBe(200);
    expect(tx.liveViewerSession.findUnique).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.updateMany).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
    const issued = setCookieValue(response, liveViewerSessionCookieName("live-1"));
    expect(issued).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(issued).not.toBe(token);
    // The old cookie is neither renewed nor rewritten; it expires on its own.
    expect(setCookieValue(response, LEGACY_SHARED_SESSION_COOKIE)).toBeNull();
  });

  it("keeps two Lives in one browser on their own tokens and cookies (A7-06)", async () => {
    const tokenOne = "P".repeat(43);
    const tokenTwo = "Q".repeat(43);
    tx.liveViewerSession.findUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) => {
      const byHash = new Map([
        [hashLiveViewerToken(tokenOne), { id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(Date.now() + 60_000) }],
        [hashLiveViewerToken(tokenTwo), { id: "session-2", vendorId: "vendor-1", liveId: "live-2", expiresAt: new Date(Date.now() + 60_000) }],
      ]);
      return byHash.get(where.tokenHash) ?? null;
    });
    tx.live.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      vendorId: "vendor-1",
      quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 },
      ...runtimeReadyContent,
    }));
    const both = `${liveViewerSessionCookieName("live-1")}=${tokenOne}; ${liveViewerSessionCookieName("live-2")}=${tokenTwo}`;

    const first = await POST(request("POST", { vendorId: "vendor-1", liveId: "live-1" }, both));
    const second = await POST(request("POST", { vendorId: "vendor-1", liveId: "live-2" }, both));

    expect(setCookieValue(first, liveViewerSessionCookieName("live-1"))).toBe(tokenOne);
    expect(setCookieValue(second, liveViewerSessionCookieName("live-2"))).toBe(tokenTwo);
    // Neither admission wrote the other Live's cookie, and both renewed instead of creating a new session.
    expect(setCookieValue(first, liveViewerSessionCookieName("live-2"))).toBeNull();
    expect(setCookieValue(second, liveViewerSessionCookieName("live-1"))).toBeNull();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    // A14-08: each extended by the conditional update of its own row of its own Live.
    expect(tx.liveViewerSession.updateMany.mock.calls.map(([args]) => (args as { where: object }).where)).toEqual([
      expect.objectContaining({ id: "session-1", liveId: "live-1", tokenHash: hashLiveViewerToken(tokenOne) }),
      expect.objectContaining({ id: "session-2", liveId: "live-2", tokenHash: hashLiveViewerToken(tokenTwo) }),
    ]);
  });

  it("maps viewer and credits quota failures to a bounded unavailable response", async () => {
    tx.liveViewerSession.count.mockResolvedValue(2);
    const viewerLimitResponse = await POST(request());
    expect(viewerLimitResponse.status).toBe(429);
    await expect(viewerLimitResponse.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });

    tx.liveViewerSession.count.mockResolvedValue(0);
    tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 950 });
    const creditsResponse = await POST(request());
    expect(creditsResponse.status).toBe(429);
    await expect(creditsResponse.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });
  });

  it("does not expose playback when a configured quota has no payment owner", async () => {
    tx.live.findFirst.mockResolvedValueOnce({
      id: "live-1",
      vendorId: "vendor-1",
      ...runtimeReadyContent,
      quotaPolicy: {
        quotaPayerScope: "MEMBER",
        usageAttributionMode: "CUSTOM",
        customAllocations: [{ teamId: "team-1", membershipId: "member-1", bps: 10_000 }],
      },
    });
    tx.paymentMethodReference.findMany.mockResolvedValueOnce([]);

    const response = await POST(request());

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("returns 404 before session creation when runtime sales readiness becomes stale", async () => {
    tx.live.findFirst.mockResolvedValueOnce({
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      products: [{ vendorId: "vendor-1", product: { vendorId: "vendor-1", isActive: false, fulfillmentTypeConfirmed: true } }],
      form: { vendorId: "vendor-1", isActive: true, fields: [] },
      messageTemplate: null,
      interactionScript: null,
    });

    const response = await POST(request());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Playback source not found", retryable: false });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ["replay disabled", { replayEnabled: false, replayAvailableUntil: null }],
    ["replay deadline expired", { replayEnabled: true, replayAvailableUntil: new Date("2026-08-07T06:00:00.000Z") }],
  ])("persists natural VOD completion before returning 404 when %s", async (_label, replay) => {
    const completionAt = new Date("2026-08-07T06:00:00.000Z");
    const completed = {
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      streamMode: "vod",
      status: "live",
      scheduledAt: new Date("2026-08-07T05:59:00.000Z"),
      startedAt: null,
      ...replay,
      video: { ...runtimeReadyContent.video, durationSec: 60 },
    };
    reconcileLive.findFirst.mockResolvedValue(completed);
    db.live.updateMany.mockResolvedValue({ count: 1 });
    tx.live.findFirst.mockResolvedValue({ ...completed, status: "ended", endedAt: completionAt });

    const response = await POST(request());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Playback source not found", retryable: false });
    expect(db.live.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "ended", endedAt: completionAt },
    }));
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("maps exhausted serializable admission conflicts to a retryable 503 that keeps the pass (A12-05)", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) db.$transaction.mockRejectedValueOnce({ code: "P2034" });

    const response = await POST(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: true });
    expect(response.headers.get("Retry-After")).toBe("2");
    expect(setCookieValue(response, liveViewerPassCookieName("live-1"))).toBeNull();
    expect(db.$transaction).toHaveBeenCalledTimes(5);
  });

  describe("registration attendance (Q-11 form_no_show)", () => {
    const registrationCookie = () => `${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: "submission-1" })}`;

    const statements = () => (db.$queryRaw.mock.calls as unknown as Array<[TemplateStringsArray, ...unknown[]]>)
      .map(([sql, ...values]) => ({ sql: sql.join("?"), values }));

    it("records the signed registration of an admitted viewer, bound to the admitted Live and vendor", async () => {
      const response = await POST(request("POST", undefined, registrationCookie()));
      expect(response.status).toBe(200);
      const attendance = statements().filter((statement) => statement.sql.includes('INSERT INTO "LiveRegistrationAttendance"'));
      expect(attendance).toHaveLength(1);
      expect(attendance[0]!.sql).toContain(`submission."verificationStatus" = 'VERIFIED'`);
      expect(attendance[0]!.values).toEqual(expect.arrayContaining(["vendor-1", "live-1", "submission-1"]));
    });

    it("credits watch time of the same registration only while the viewer's own session plays (Q-11 viewer_watch_progress)", async () => {
      // The fixture Live is a real live stream that is live: the session plays.
      expect((await POST(request("POST", undefined, registrationCookie()))).status).toBe(200);
      const credited = statements().filter((statement) => statement.sql.includes('INSERT INTO "LiveWatchProgress"'));
      expect(credited).toHaveLength(1);
      expect(credited[0]!.sql).toContain(`submission."verificationStatus" = 'VERIFIED'`);
      expect(credited[0]!.sql).toContain(`form."vendorId" = `);
      // Only server values: the admitted vendor and Live, and the signed cookie's registration. No body field is read.
      expect(credited[0]!.values).toEqual(expect.arrayContaining(["vendor-1", "live-1", "submission-1"]));

      // The same Live after it ended, admitted to its replay: attendance only, no watch time.
      db.$queryRaw.mockClear();
      const ended = { ...runtimeReadyContent, status: "ended", endedAt: new Date(Date.now() - 60_000) };
      reconcileLive.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", ...ended });
      tx.live.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 }, ...ended });
      expect((await POST(request("POST", undefined, registrationCookie()))).status).toBe(200);
      expect(statements().some((statement) => statement.sql.includes('INSERT INTO "LiveRegistrationAttendance"'))).toBe(true);
      expect(statements().some((statement) => statement.sql.includes("LiveWatchProgress"))).toBe(false);
    });

    it("binds the credit to the fixed session the admission returned (review MINOR-C)", async () => {
      admission.admitLiveViewer.mockResolvedValueOnce({
        token: "A".repeat(43), expiresAt: new Date(Date.now() + 60_000), reused: false, sessionId: "viewer-session-1",
        runtimeState: "playing", fixedSessionId: "fixed-session-9",
      });
      expect((await POST(request("POST", undefined, registrationCookie()))).status).toBe(200);
      const credited = statements().filter((statement) => statement.sql.includes('INSERT INTO "LiveWatchProgress"'));
      expect(credited).toHaveLength(1);
      expect(credited[0]!.sql).toContain(`submission."liveSessionId" = `);
      expect(credited[0]!.values).toContain("fixed-session-9");
      // Any other Live: the admission returns no fixed session and no session id is bound.
      db.$queryRaw.mockClear();
      expect((await POST(request("POST", undefined, registrationCookie()))).status).toBe(200);
      const unbound = statements().filter((statement) => statement.sql.includes('INSERT INTO "LiveWatchProgress"'));
      expect(unbound).toHaveLength(1);
      expect(unbound[0]!.values).not.toContain("fixed-session-9");
      expect(unbound[0]!.values).toContain(null);
    });

    it("does not let a body field choose the registration or add seconds", async () => {
      const response = await POST(request("POST", { vendorId: "vendor-1", liveId: "live-1", watchedSeconds: 99_999, formSubmissionId: "submission-2" } as never, registrationCookie()));
      // The strict payload refuses unknown fields before anything is written.
      expect(response.status).toBe(400);
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it("records nothing without a validly signed registration cookie or when admission is refused", async () => {
      await POST(request());
      await POST(request("POST", undefined, `${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=v1.submission-1.9999999999.forged`));
      tx.liveViewerSession.count.mockResolvedValue(2);
      expect((await POST(request("POST", undefined, registrationCookie()))).status).toBe(429);
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it("answers the admission unchanged when recording fails", async () => {
      db.$queryRaw.mockRejectedValue(new Error("attendance-private-detail"));
      const response = await POST(request("POST", undefined, registrationCookie()));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, expiresInMs: 90_000 });
      expect(setCookieValue(response, liveViewerPassCookieName("live-1"))).toBeTruthy();
    });
  });
});

describe("POST /api/live-admission renewals and transient failures (A12-05)", () => {
  /** Admission + pass cookies of a viewer admitted earlier to `passLiveId` with `passToken`. */
  function viewerCookies(options: { token: string; sessionId?: string; liveId?: string; passLiveId?: string; passToken?: string; expiresInMs?: number } ) {
    const liveId = options.liveId ?? "live-1";
    const pass = createLiveViewerPass({
      vendorId: "vendor-1",
      liveId: options.passLiveId ?? liveId,
      viewerSessionId: options.sessionId ?? "session-7",
      admissionToken: options.passToken ?? options.token,
      sessionExpiresAt: new Date(Date.now() + (options.expiresInMs ?? 60_000)),
    });
    return `${liveViewerSessionCookieName(liveId)}=${options.token}; ${liveViewerPassCookieName(liveId)}=${pass}`;
  }

  const scopesCalled = () => limiterCalls().map((call) => call[0]);

  it("renews a viewer with a verified pass in its own session bucket first, never in the per-IP first-entry bucket", async () => {
    const token = "R".repeat(43);
    const response = await POST(request("POST", undefined, viewerCookies({ token })));

    expect(response.status).toBe(200);
    // A14-02: the three renewal limits are one limiter call (one Upstash round trip).
    expect(rateLimit.checkRateLimits).toHaveBeenCalledOnce();
    expect(rateLimit.checkRateLimit).not.toHaveBeenCalled();
    expect(limiterCalls()).toEqual([
      // Review m-2: the session bucket comes first, so a session past its
      // allowance never spends the shared per-address allowance.
      ["live-admission-renewal", 12, 60_000, { clientIp: expect.stringMatching(/^viewer-session:[0-9a-f]{32}$/u) }],
      ["live-admission-renewal-live:live-1", 480, 60_000],
      ["live-admission-renewal-ip", 600, 60_000],
    ]);
    // Only its own unexpired row is extended: no capacity count, no new row.
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "session-7", vendorId: "vendor-1", liveId: "live-1", tokenHash: hashLiveViewerToken(token) }),
    }));
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    expect((db.$transaction.mock.calls[0] as unknown[] | undefined)?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 4_000 });
    expect(setCookieValue(response, liveViewerSessionCookieName("live-1"))).toBe(token);
    expect(verifyLiveViewerPass(setCookieValue(response, liveViewerPassCookieName("live-1")), {
      vendorId: "vendor-1", liveId: "live-1", admissionToken: token,
    })).toMatchObject({ viewerSessionId: "session-7" });
  });

  it.each([
    ["no pass", (token: string) => `${liveViewerSessionCookieName("live-1")}=${token}`],
    ["a pass for another Live", (token: string) => viewerCookies({ token, passLiveId: "live-2" })],
    ["a pass bound to another admission cookie", (token: string) => viewerCookies({ token, passToken: "Z".repeat(43) })],
    ["a forged pass", (token: string) => `${liveViewerSessionCookieName("live-1")}=${token}; ${liveViewerPassCookieName("live-1")}=lvp1.e30.${"A".repeat(43)}`],
  ])("counts a request with %s as a first entry under the per-IP limit", async (_label, cookies) => {
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(Date.now() + 60_000) });

    const response = await POST(request("POST", undefined, cookies("R".repeat(43))));

    expect(response.status).toBe(200);
    expect(limiterCalls()).toEqual([["live-admission", 120, 60_000]]);
    expect(rateLimit.checkRateLimits).not.toHaveBeenCalled();
    // No renewal of the pass's session ("session-7"): only the first entry's own-row extension (A14-08).
    expect(tx.liveViewerSession.updateMany.mock.calls.map(([args]) => (args as { where: { id: string } }).where.id)).toEqual(["session-1"]);
    expect((db.$transaction.mock.calls[0] as unknown[] | undefined)?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 4_000 });
  });

  it("falls back to a counted first entry when the renewing session is gone, under the viewer cap", async () => {
    tx.liveViewerSession.updateMany.mockResolvedValue({ count: 0 });

    const admitted = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));
    expect(admitted.status).toBe(200);
    expect(scopesCalled()).toEqual(["live-admission-renewal", "live-admission-renewal-live:live-1", "live-admission-renewal-ip", "live-admission"]);
    expect(tx.liveViewerSession.count).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
    expect(setCookieValue(admitted, liveViewerSessionCookieName("live-1"))).not.toBe("R".repeat(43));

    // A full Live refuses it like any new viewer, and the old pass is cleared.
    tx.liveViewerSession.count.mockResolvedValue(2);
    const refused = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });
    expect(refused.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`))).toMatch(/Max-Age=0/iu);
  });

  it("hands the request's abort signal to a first entry only, so a client that left stops waiting for a seat (A15-04 NIT-B)", async () => {
    const renewal = request("POST", undefined, viewerCookies({ token: "R".repeat(43) }));
    expect((await POST(renewal)).status).toBe(200);
    expect(admission.admitLiveViewer).toHaveBeenCalledOnce();
    expect(admission.admitLiveViewer.mock.calls[0]![1]).toMatchObject({ renewal: { viewerSessionId: "session-7" } });
    expect(admission.admitLiveViewer.mock.calls[0]![1]).not.toHaveProperty("signal");

    const firstEntry = request();
    expect((await POST(firstEntry)).status).toBe(200);
    expect(admission.admitLiveViewer).toHaveBeenCalledTimes(2);
    expect((admission.admitLiveViewer.mock.calls[1]![1] as { signal?: unknown }).signal).toBe(firstEntry.signal);

    // A renewal whose session is gone continues as a first entry with the signal too.
    tx.liveViewerSession.updateMany.mockResolvedValueOnce({ count: 0 });
    const fallback = request("POST", undefined, viewerCookies({ token: "R".repeat(43) }));
    expect((await POST(fallback)).status).toBe(200);
    expect((admission.admitLiveViewer.mock.calls[3]![1] as { signal?: unknown }).signal).toBe(fallback.signal);
  });

  it("refuses a renewal at once when an entitlement ends, clearing the pass", async () => {
    tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 950 });

    const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });
    expect(response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`))).toMatch(/Max-Age=0/iu);
    expect(tx.liveViewerSession.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a limiter 429", 429, "17", { error: "Too many requests", retryable: true }, "17"],
    ["an unavailable limiter provider", 503, "30", { error: "Playback temporarily unavailable", retryable: true }, "30"],
  ])("answers %s as retryable and keeps the viewer's cookies", async (_label, status, retryAfter, body, expectedRetryAfter) => {
    rateLimit.checkRateLimits.mockResolvedValueOnce(new Response(JSON.stringify({ error: "x" }), { status, headers: { "Retry-After": retryAfter } }));

    const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(body);
    expect(response.headers.get("Retry-After")).toBe(expectedRetryAfter);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("answers an unexpected server error as retryable without clearing the pass", async () => {
    tx.live.findFirst.mockRejectedValueOnce(new Error("synthetic database outage"));

    const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Unable to admit playback", retryable: true });
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.getSetCookie()).toEqual([]);
    // Review m-3: reported, with fixed labels only (no cookie, token or id).
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.any(Error),
      { source: "live_admission", operation: "admit", status: "failed" },
    );
  });

  it.each(["P2028", "P2024"])("answers a busy connection pool (%s) as a retryable 503 that keeps the pass (A13-09)", async (code) => {
    tx.live.findFirst.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code, clientVersion: "synthetic" }));

    const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: true });
    expect(response.headers.get("Retry-After")).toBe("2");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.any(Prisma.PrismaClientKnownRequestError),
      { source: "live_admission", operation: "admit", status: "busy" },
    );
  });

  it("reports a busy pool throttled and apart from real unexpected errors (A13-09)", async () => {
    const busy = () => new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2028", clientVersion: "synthetic" });
    tx.live.findFirst.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockRejectedValueOnce(new Error("synthetic database outage"));
    for (let i = 0; i < 3; i += 1) await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));
    // Two busy answers share one event; the real error still reports on its own.
    expect(monitoring.captureOperationalError).toHaveBeenCalledTimes(2);
    expect(monitoring.captureOperationalError.mock.calls.map(([, context]) => (context as { status: string }).status)).toEqual(["busy", "failed"]);
  });

  it("reports a repeated unexpected error once per window but answers every request the same (A13-04)", async () => {
    tx.live.findFirst.mockRejectedValue(new Error("synthetic database outage"));
    for (let i = 0; i < 3; i += 1) {
      const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Unable to admit playback", retryable: true });
      expect(response.headers.get("Retry-After")).toBe("5");
    }
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
  });

  it("does not report refusals, busy transactions or limiter answers to monitoring", async () => {
    tx.liveViewerSession.count.mockResolvedValue(2);
    expect((await POST(request())).status).toBe(429);
    rateLimit.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "3" } }));
    expect((await POST(request())).status).toBe(429);

    expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
  });

  it("refuses an exhausted stream-minute quota (was an unexpected 500) and clears the pass", async () => {
    admission.admitLiveViewer.mockRejectedValueOnce(new StreamQuotaExceededError());

    const response = await POST(request("POST", undefined, viewerCookies({ token: "R".repeat(43) })));

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable", retryable: false });
    expect(response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`))).toMatch(/Max-Age=0/iu);
  });

  it("still counts a malformed request against the first-entry limit", async () => {
    const response = await POST(request("POST", { vendorId: "vendor-1" } as never));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid admission request", retryable: false });
    expect(scopesCalled()).toEqual(["live-admission"]);
  });

  describe("with the real in-memory limiter", () => {
    beforeEach(async () => {
      const actual = await vi.importActual<typeof import("@/lib/rate-limit")>("@/lib/rate-limit");
      actual.resetInMemoryRateLimitForTests();
      vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
      rateLimit.checkRateLimit.mockImplementation((...args: unknown[]) => (
        actual.checkRateLimit as (...params: unknown[]) => Promise<Response | null>
      )(...args));
      rateLimit.checkRateLimits.mockImplementation((...args: unknown[]) => (
        actual.checkRateLimits as (...params: unknown[]) => Promise<Response | null>
      )(...args));
    });

    function fromClassroom(cookie?: string, liveId = "live-1") {
      const base = request("POST", { vendorId: "vendor-1", liveId }, cookie);
      const headers = new Headers(base.headers);
      headers.set("x-forwarded-for", "203.0.113.50");
      return new Request(base.url, { method: "POST", headers, body: JSON.stringify({ vendorId: "vendor-1", liveId }) });
    }

    /** `count` distinct viewers of `liveId`, each with its own session and token. */
    function classroomViewers(count: number, liveId = "live-1", offset = 0) {
      return Array.from({ length: count }, (_unused, index) => viewerCookies({
        token: `${liveId.slice(-1)}${String(offset + index).padStart(3, "0")}${"v".repeat(39)}`,
        sessionId: `${liveId}-session-${offset + index}`,
        liveId,
      }));
    }

    async function renewAll(viewers: string[], liveId = "live-1") {
      for (const [index, cookie] of viewers.entries()) {
        const response = await POST(fromClassroom(cookie, liveId));
        if (response.status !== 200) throw new Error(`${liveId} viewer ${index}: ${response.status}`);
      }
    }

    it("lets 200 viewers behind one address renew twice a minute while first entries stay at 120", async () => {
      const viewers = Array.from({ length: 200 }, (_unused, index) => viewerCookies({
        token: `${String(index).padStart(3, "0")}${"v".repeat(40)}`,
        sessionId: `session-${index}`,
      }));
      for (const round of [1, 2]) {
        for (const [index, cookie] of viewers.entries()) {
          const response = await POST(fromClassroom(cookie));
          if (response.status !== 200) throw new Error(`viewer ${index} renewal ${round}: ${response.status}`);
        }
      }

      // The same address is still held to 120 first entries a minute.
      for (let entry = 0; entry < 120; entry += 1) {
        expect((await POST(fromClassroom())).status).toBe(200);
      }
      const limited = await POST(fromClassroom());
      expect(limited.status).toBe(429);
      await expect(limited.json()).resolves.toEqual({ error: "Too many requests", retryable: true });
      expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    }, 60_000);

    it("holds one viewer session to 12 renewals a minute", async () => {
      const cookie = viewerCookies({ token: "S".repeat(43) });
      for (let renewal = 0; renewal < 12; renewal += 1) {
        expect((await POST(fromClassroom(cookie))).status).toBe(200);
      }
      const limited = await POST(fromClassroom(cookie));
      expect(limited.status).toBe(429);
      await expect(limited.json()).resolves.toMatchObject({ retryable: true });
      // Another viewer on the same address is not affected.
      expect((await POST(fromClassroom(viewerCookies({ token: "T".repeat(43), sessionId: "session-8" })))).status).toBe(200);
    });

    it("does not let one session past its allowance use up its address's renewals (review m-2)", async () => {
      const greedy = viewerCookies({ token: "G".repeat(43), sessionId: "session-greedy" });
      // Far more than the per-address allowances (480 per Live, 600 in all).
      for (let attempt = 0; attempt < 700; attempt += 1) await POST(fromClassroom(greedy));

      await renewAll(classroomViewers(200));
    }, 60_000);

    it("caps one address at 480 renewals of one Live and 600 across Lives each minute (review m-4)", async () => {
      await renewAll(classroomViewers(240));
      await renewAll(classroomViewers(240));
      const overLive = await POST(fromClassroom(classroomViewers(1, "live-1", 240)[0]));
      expect(overLive.status).toBe(429);
      await expect(overLive.json()).resolves.toEqual({ error: "Too many requests", retryable: true });
      expect(overLive.headers.getSetCookie()).toEqual([]);

      // Another Live from the same address has its own 480, until the address's 600 in all.
      await renewAll(classroomViewers(120, "live-2"), "live-2");
      const overAddress = await POST(fromClassroom(classroomViewers(1, "live-2", 120)[0], "live-2"));
      expect(overAddress.status).toBe(429);
      await expect(overAddress.json()).resolves.toMatchObject({ retryable: true });
      // A different address is not affected.
      expect((await POST(request("POST", undefined, viewerCookies({ token: "U".repeat(43), sessionId: "session-9" })))).status).toBe(200);
    }, 60_000);

    describe("on Upstash (A14-02)", () => {
      beforeEach(() => {
        vi.stubEnv("VERCEL_ENV", undefined);
        vi.stubEnv("RATE_LIMIT_PROVIDER", "upstash_redis");
        vi.stubEnv(["UPSTASH", "REDIS", "REST", "URL"].join("_"), "https://upstash.example.test");
        vi.stubEnv(["UPSTASH", "REDIS", "REST", "TO" + "KEN"].join("_"), ["unit", "credential"].join("-"));
      });
      afterEach(() => vi.unstubAllGlobals());

      const upstashAnswer = (...values: number[]) => new Response(JSON.stringify({ result: values }), { status: 200 });

      it("checks the three renewal limits in one Upstash round trip", async () => {
        const fetchMock = vi.fn(async () => upstashAnswer(1, 60_000, 1, 60_000, 1, 60_000));
        vi.stubGlobal("fetch", fetchMock);

        const response = await POST(fromClassroom(viewerCookies({ token: "R".repeat(43) })));

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        const command = JSON.parse(String(init.body)) as unknown[];
        expect(command[0]).toBe("EVAL");
        expect(command.slice(2)).toEqual([
          3,
          expect.stringMatching(/^celebratedeal:development:rl:live-admission-renewal:viewer-session:[0-9a-f]{32}$/u),
          "celebratedeal:development:rl:live-admission-renewal-live:live-1:203.0.113.50",
          "celebratedeal:development:rl:live-admission-renewal-ip:203.0.113.50",
          "12", "60000", "480", "60000", "600", "60000",
        ]);
      });

      it("answers a refusal of a later key as a retryable 429 with that key's Retry-After, keeping the cookies", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => upstashAnswer(2, 60_000, 481, 12_000)));

        const response = await POST(fromClassroom(viewerCookies({ token: "R".repeat(43) })));

        expect(response.status).toBe(429);
        await expect(response.json()).resolves.toEqual({ error: "Too many requests", retryable: true });
        expect(response.headers.get("Retry-After")).toBe("12");
        expect(response.headers.getSetCookie()).toEqual([]);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it("still holds a session to 12 renewals a minute on the memory fallback while Upstash is down", async () => {
        vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => {
          throw new Error("synthetic network failure");
        }));
        const cookie = viewerCookies({ token: "S".repeat(43) });
        for (let renewal = 0; renewal < 12; renewal += 1) {
          expect((await POST(fromClassroom(cookie))).status).toBe(200);
        }
        const limited = await POST(fromClassroom(cookie));
        expect(limited.status).toBe(429);
        await expect(limited.json()).resolves.toEqual({ error: "Too many requests", retryable: true });
        expect((await POST(fromClassroom(viewerCookies({ token: "T".repeat(43), sessionId: "session-8" })))).status).toBe(200);
      });
    });
  });
});

describe("DELETE /api/live-admission", () => {
  it("releases the server-side session by hashed cookie token", async () => {
    const token = "B".repeat(43);
    const response = await DELETE(request("DELETE", undefined, `${liveViewerSessionCookieName("live-1")}=${token}`));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(db.liveViewerSession.deleteMany).toHaveBeenCalledOnce();
    const cleared = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${liveViewerPassCookieName("live-1")}=`));
    expect(cleared).toMatch(/Max-Age=0/iu);
    expect(setCookieValue(response, LEGACY_SHARED_PASS_COOKIE)).toBeNull();
    expect(JSON.stringify(db.liveViewerSession.deleteMany.mock.calls)).not.toContain(token);
  });

  it("does not release anything for the old shared cookie (A10-03)", async () => {
    const response = await DELETE(request("DELETE", undefined, `${LEGACY_SHARED_SESSION_COOKIE}=${"B".repeat(43)}`));

    expect(response.status).toBe(200);
    expect(db.liveViewerSession.deleteMany).not.toHaveBeenCalled();
  });
});
