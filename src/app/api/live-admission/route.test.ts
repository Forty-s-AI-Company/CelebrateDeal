import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tx = {
  live: { findFirst: vi.fn(), updateMany: vi.fn() },
  paymentMethodReference: { findFirst: vi.fn(), findMany: vi.fn() },
  vendor: { findUnique: async () => ({ betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] }) },
  vendorUsageLimit: { findUnique: vi.fn() },
  liveViewerSession: { findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn() },
};
const db = {
  live: { findFirst: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
  liveViewerSession: { deleteMany: vi.fn() },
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
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
// The real admission runs (against the mocked transaction) unless a test
// replaces one result (review MINOR-C: the fixed session it admitted to).
const admission = vi.hoisted(() => ({ admitLiveViewer: vi.fn() }));
vi.mock("@/lib/live-quota-admission", async (original) => {
  const actual = await original<typeof import("@/lib/live-quota-admission")>();
  admission.admitLiveViewer.mockImplementation(actual.admitLiveViewer);
  return { ...actual, admitLiveViewer: admission.admitLiveViewer };
});

import { DELETE, POST } from "@/app/api/live-admission/route";
import { LIVE_VIEWER_PASS_COOKIE, liveViewerPassCookieName, verifyLiveViewerPass } from "@/lib/live-viewer-pass";
import { hashLiveViewerToken, LIVE_VIEWER_SESSION_COOKIE, liveViewerSessionCookieName } from "@/lib/live-quota-admission";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";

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
  // Self-contained: the pass HMAC key must not depend on the shell (R461-10).
  vi.stubEnv("CSRF_SECRET", "live-admission-route-test-secret-longer-than-32-bytes");
  db.live.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", ...runtimeReadyContent });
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
  db.liveViewerSession.deleteMany.mockResolvedValue({ count: 1 });
  db.$queryRaw.mockResolvedValue([{ id: "attendance-1" }]);
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/live-admission", () => {
  it("admits a viewer and returns only a generic success body", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ ok: true });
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
    // A pass issued before per-Live cookies must not survive a refusal either.
    expect(setCookieValue(response, LIVE_VIEWER_PASS_COOKIE)).toBe("");
  });

  it("refreshes an existing same-live cookie session", async () => {
    const token = "A".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1" });

    const response = await POST(request("POST", undefined, `${liveViewerSessionCookieName("live-1")}=${token}`));

    expect(response.status).toBe(200);
    expect(tx.liveViewerSession.update).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    expect(setCookieValue(response, liveViewerSessionCookieName("live-1"))).toBe(token);
    expect(verifyLiveViewerPass(setCookieValue(response, liveViewerPassCookieName("live-1")), {
      vendorId: "vendor-1",
      liveId: "live-1",
      admissionToken: token,
    })).toMatchObject({ viewerSessionId: "session-1" });
  });

  it("keeps a viewer admitted before per-Live cookies: the legacy cookie token is reused, not replaced (A7-06)", async () => {
    const token = "L".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1" });

    const response = await POST(request("POST", undefined, `${LIVE_VIEWER_SESSION_COOKIE}=${token}`));

    expect(response.status).toBe(200);
    expect(tx.liveViewerSession.update).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    // Same token, now under this Live's own cookie; the legacy cookie is left untouched.
    expect(setCookieValue(response, liveViewerSessionCookieName("live-1"))).toBe(token);
    expect(setCookieValue(response, LIVE_VIEWER_SESSION_COOKIE)).toBeNull();
  });

  it("does not reuse a legacy cookie token that belongs to another Live", async () => {
    const token = "M".repeat(43);
    // The legacy cookie holds the session of live-2 (the last Live this browser admitted to).
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-2", vendorId: "vendor-1", liveId: "live-2" });

    const response = await POST(request("POST", undefined, `${LIVE_VIEWER_SESSION_COOKIE}=${token}`));

    expect(response.status).toBe(200);
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
    expect(setCookieValue(response, liveViewerSessionCookieName("live-1"))).not.toBe(token);
  });

  it("keeps two Lives in one browser on their own tokens and cookies (A7-06)", async () => {
    const tokenOne = "P".repeat(43);
    const tokenTwo = "Q".repeat(43);
    tx.liveViewerSession.findUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) => {
      const byHash = new Map([
        [hashLiveViewerToken(tokenOne), { id: "session-1", vendorId: "vendor-1", liveId: "live-1" }],
        [hashLiveViewerToken(tokenTwo), { id: "session-2", vendorId: "vendor-1", liveId: "live-2" }],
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
    expect(tx.liveViewerSession.update).toHaveBeenCalledTimes(2);
  });

  it("maps viewer and credits quota failures to a bounded unavailable response", async () => {
    tx.liveViewerSession.count.mockResolvedValue(2);
    const viewerLimitResponse = await POST(request());
    expect(viewerLimitResponse.status).toBe(429);
    await expect(viewerLimitResponse.json()).resolves.toEqual({ error: "Playback temporarily unavailable" });

    tx.liveViewerSession.count.mockResolvedValue(0);
    tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 950 });
    const creditsResponse = await POST(request());
    expect(creditsResponse.status).toBe(429);
    await expect(creditsResponse.json()).resolves.toEqual({ error: "Playback temporarily unavailable" });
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
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable" });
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
    await expect(response.json()).resolves.toEqual({ error: "Playback source not found" });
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
    db.live.findFirst.mockResolvedValue(completed);
    db.live.updateMany.mockResolvedValue({ count: 1 });
    tx.live.findFirst.mockResolvedValue({ ...completed, status: "ended", endedAt: completionAt });

    const response = await POST(request());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Playback source not found" });
    expect(db.live.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "ended", endedAt: completionAt },
    }));
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("maps exhausted serializable admission conflicts to 503", async () => {
    db.$transaction
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce({ code: "P2034" });

    const response = await POST(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Playback temporarily unavailable" });
    expect(db.$transaction).toHaveBeenCalledTimes(3);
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
      db.live.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", ...ended });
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
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(setCookieValue(response, liveViewerPassCookieName("live-1"))).toBeTruthy();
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
    // A pass issued before per-Live cookies is cleared on leaving too.
    expect(setCookieValue(response, LIVE_VIEWER_PASS_COOKIE)).toBe("");
    expect(JSON.stringify(db.liveViewerSession.deleteMany.mock.calls)).not.toContain(token);
  });
});
