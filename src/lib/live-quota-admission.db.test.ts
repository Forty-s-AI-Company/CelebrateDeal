import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A12-05 on the disposable PostgreSQL database: admission renewals run Read
// Committed and only extend their own unexpired row, while first entries keep
// the Serializable viewer cap. Vendors, Lives and viewer sessions are real;
// the route runs end to end. Synthetic: rate limiting (counted in the unit
// tests) and monitoring. No provider, e-mail or LINE call.
vi.mock("@/lib/rate-limit", async (original) => ({
  ...await original<typeof import("@/lib/rate-limit")>(),
  checkRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: vi.fn(),
}));

import { POST } from "@/app/api/live-admission/route";
import { getDb } from "@/lib/db";
import { hashLiveViewerToken, liveViewerSessionCookieName } from "@/lib/live-quota-admission";
import { createLiveViewerPass, liveViewerPassCookieName } from "@/lib/live-viewer-pass";

const db = getDb();
const vendorIds: string[] = [];
const MINUTE = 60_000;
const APP_URL = "https://admission-renewal.example.test";
const fromNow = (ms: number) => new Date(Date.now() + ms);

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "admission-renewal-disposable-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", APP_URL);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

/** A publish-ready VOD Live playing now (started 10 minutes ago, one hour long) with a viewer cap. */
async function playingLive(maxConcurrentViewers: number) {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `續期測試 ${key}`, slug: `renewal-${key}`, email: `vendor-${key}@example.test`, timezone: "Asia/Taipei" },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: {
      vendorId: vendor.id,
      name: "報名表",
      slug: `renewal-form-${key}`,
      headline: "報名",
      fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
    },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", sourceType: "url", videoUrl: "https://media.example.test/renewal.m3u8", durationSec: 3_600, status: "ready" },
  });
  const confirmation = await db.messageTemplate.create({
    data: { vendorId: vendor.id, name: "報名成功", channel: "email", trigger: "registration_confirmed", subject: "報名成功 {{live_title}}", body: "{{name}} {{live_url}}\n{{unsubscribe_url}}", isActive: true },
  });
  const live = await db.live.create({
    data: {
      vendorId: vendor.id,
      formId: form.id,
      videoId: video.id,
      messageTemplateId: confirmation.id,
      title: "續期測試直播",
      slug: `renewal-live-${key}`,
      scheduledAt: fromNow(-10 * MINUTE),
      status: "scheduled",
      streamMode: "vod",
      quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers },
    },
  });
  return { vendorId: vendor.id, liveId: live.id };
}

type Live = Awaited<ReturnType<typeof playingLive>>;

async function admit(live: Live, cookies: string[] = []) {
  const response = await POST(new Request(`${APP_URL}/api/live-admission`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: APP_URL,
      "x-celebratedeal-client": "web",
      ...(cookies.length > 0 ? { cookie: cookies.join("; ") } : {}),
    },
    body: JSON.stringify(live),
  }));
  const body = await response.json() as { retryable?: boolean };
  // The admission and pass cookies it set, as the browser sends them back.
  const set = response.headers.getSetCookie().map((header) => header.split(";")[0]!).filter((cookie) => !cookie.endsWith("="));
  return { status: response.status, retryable: body.retryable, cookies: set };
}

const tokenOf = (live: Live, cookies: string[]) => cookies
  .find((cookie) => cookie.startsWith(`${liveViewerSessionCookieName(live.liveId)}=`))!
  .split("=")[1]!;

function sessionOf(token: string) {
  return db.liveViewerSession.findUniqueOrThrow({ where: { tokenHash: hashLiveViewerToken(token) } });
}

function activeSessions(live: Live) {
  return db.liveViewerSession.count({ where: { ...live, expiresAt: { gt: new Date() } } });
}

describe("admission renewals on PostgreSQL (A12-05)", () => {
  it("keeps renewing an admitted viewer while new viewers race for the last seats, and never exceeds the cap", async () => {
    const live = await playingLive(3);
    const first = await admit(live);
    expect(first.status).toBe(200);
    const token = tokenOf(live, first.cookies);
    const before = await sessionOf(token);

    const [renewals, entries] = await Promise.all([
      Promise.all(Array.from({ length: 8 }, () => admit(live, first.cookies))),
      Promise.all(Array.from({ length: 6 }, () => admit(live))),
    ]);

    // Renewals never conflict with the Serializable first entries: all of them keep playing.
    expect(renewals.map((renewal) => renewal.status)).toEqual(Array.from({ length: 8 }, () => 200));
    expect(renewals.every((renewal) => tokenOf(live, renewal.cookies) === token)).toBe(true);
    // At most the two free seats go to new viewers; the rest are refused or told to retry.
    const admitted = entries.filter((entry) => entry.status === 200);
    expect(admitted.length).toBeLessThanOrEqual(2);
    for (const entry of entries.filter((candidate) => candidate.status !== 200)) {
      expect([[429, false], [503, true]]).toContainEqual([entry.status, entry.retryable]);
    }
    expect(await activeSessions(live)).toBeLessThanOrEqual(3);
    const after = await sessionOf(token);
    expect(after.id).toBe(before.id);
    expect(after.expiresAt.getTime()).toBeGreaterThanOrEqual(before.expiresAt.getTime());
  });

  it("does not let a renewal revive its own expired session past a full Live", async () => {
    const live = await playingLive(3);
    const viewer = await admit(live);
    expect((await admit(live)).status).toBe(200);
    expect((await admit(live)).status).toBe(200);
    // The viewer's row expires (it stopped renewing); a new viewer takes the freed seat.
    await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(tokenOf(live, viewer.cookies)) }, data: { expiresAt: fromNow(-1_000) } });
    expect((await admit(live)).status).toBe(200);

    // Its pass is still signed and unexpired, but the session row is not: a counted first entry, refused.
    const renewal = await admit(live, viewer.cookies);
    expect(renewal).toMatchObject({ status: 429, retryable: false });
    expect(await activeSessions(live)).toBe(3);
    expect((await sessionOf(tokenOf(live, viewer.cookies))).expiresAt.getTime()).toBeLessThan(Date.now());
  });

  it("revives that expired session, keeping its token, once a seat is free", async () => {
    const live = await playingLive(2);
    const viewer = await admit(live);
    const token = tokenOf(live, viewer.cookies);
    await db.liveViewerSession.update({ where: { tokenHash: hashLiveViewerToken(token) }, data: { expiresAt: fromNow(-1_000) } });

    const renewal = await admit(live, viewer.cookies);
    expect(renewal.status).toBe(200);
    expect(tokenOf(live, renewal.cookies)).toBe(token);
    expect((await sessionOf(token)).expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await db.liveViewerSession.count({ where: live })).toBe(1);
  });

  it("never extends another Live's or another vendor's session through a renewal", async () => {
    const ownLive = await playingLive(5);
    const otherLive = await playingLive(5);
    const viewer = await admit(ownLive);
    const token = tokenOf(ownLive, viewer.cookies);
    const own = await sessionOf(token);
    // A correctly signed pass for the other Live that names this viewer's own session and token.
    const crafted = [
      `${liveViewerSessionCookieName(otherLive.liveId)}=${token}`,
      `${liveViewerPassCookieName(otherLive.liveId)}=${createLiveViewerPass({
        ...otherLive, viewerSessionId: own.id, admissionToken: token, sessionExpiresAt: fromNow(60_000),
      })}`,
    ];

    const response = await admit(otherLive, crafted);

    // The renewal finds no row of that Live: it becomes a first entry there with a new session and token.
    expect(response.status).toBe(200);
    expect(tokenOf(otherLive, response.cookies)).not.toBe(token);
    expect(await db.liveViewerSession.count({ where: otherLive })).toBe(1);
    const unchanged = await sessionOf(token);
    expect(unchanged.liveId).toBe(ownLive.liveId);
    expect(unchanged.expiresAt).toEqual(own.expiresAt);
  });
});
