import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  vendorId: string;
  liveId: string;
  formSubmissionId: string | null;
  roleId: string | null;
  authorName: string;
  body: string;
  source: string;
  status: string;
  isSimulated: boolean;
  createdAt: Date;
  updatedAt: Date;
};

type FindManyArgs = {
  where: {
    vendorId: string;
    liveId: string;
    source: string;
    status: string;
    isSimulated: boolean;
    createdAt?: { gte: Date };
  };
  take: number;
};

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  checkRateLimit: vi.fn(),
  getRequestClientIp: vi.fn(),
  hasActiveLiveViewerSession: vi.fn(),
  findMessages: vi.fn(),
  queryHidden: vi.fn(),
  findSubmission: vi.fn(),
  findBlacklist: vi.fn(),
  findRuns: vi.fn(),
  findSpotlight: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/request-client-ip", async (original) => ({
  ...await original<typeof import("@/lib/request-client-ip")>(),
  getRequestClientIp: mocks.getRequestClientIp,
}));
vi.mock("@/lib/live-quota-admission", async (original) => ({
  ...await original<typeof import("@/lib/live-quota-admission")>(),
  hasActiveLiveViewerSession: mocks.hasActiveLiveViewerSession,
}));

import {
  clearLiveChatBlacklistCache,
  encodeLiveChatCursor,
  encodeLiveUpdatesCursor,
  invalidateLiveHiddenMessageCache,
  LIVE_UPDATES_HIDDEN_CACHE_TTL_MS,
  LIVE_UPDATES_HIDDEN_LOOKBACK_MS,
  selectHiddenIdsSince,
} from "@/lib/live-chat";
import { FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";
import { liveViewerSessionCookieName } from "@/lib/live-quota-admission";
import { createLiveViewerPass, liveViewerPassCookieName } from "@/lib/live-viewer-pass";
import { GET } from "./route";

const admissionToken = "A".repeat(43);
const t0 = new Date("2026-08-17T10:00:00.000Z");

function row(id: string, overrides: Partial<Row> = {}): Row {
  return {
    id,
    vendorId: "v1",
    liveId: "l1",
    formSubmissionId: "submission-1",
    roleId: null,
    authorName: "王小明",
    body: `message ${id}`,
    source: "viewer",
    status: "visible",
    isSimulated: false,
    createdAt: t0,
    ...overrides,
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? t0,
  };
}

let store: Row[] = [];

type RawQuery = { sql: string; values: unknown[] };

/**
 * The hidden-id read is raw SQL (A8-05 review MINOR-1): the status, source and
 * simulated filters are literals in the SQL text, vendor and live are bound.
 */
function runHiddenQuery(query: RawQuery) {
  const [vendorId, liveId] = query.values;
  const limit = Number(/LIMIT (\d+)/u.exec(query.sql)?.[1]);
  return store
    .filter((message) => message.vendorId === vendorId && message.liveId === liveId
      && message.status === "hidden" && message.source === "viewer" && !message.isSimulated)
    .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime() || (left.id < right.id ? 1 : -1))
    .slice(0, limit)
    .map((message) => ({ id: message.id, updatedAt: message.updatedAt }));
}

/** Evaluates the route's real createdAt range filter against the in-memory rows. */
function runFindMany({ where, take }: FindManyArgs) {
  return store
    .filter((message) => message.vendorId === where.vendorId
      && message.liveId === where.liveId
      && message.source === where.source
      && message.status === where.status
      && message.isSimulated === where.isSimulated
      && (!where.createdAt || message.createdAt >= where.createdAt.gte))
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1))
    .slice(0, take);
}

function cookie(options: { chat?: boolean; admission?: boolean; pass?: string } = {}) {
  const parts: string[] = [];
  if (options.admission !== false) parts.push(`${liveViewerSessionCookieName("l1")}=${admissionToken}`);
  if (options.chat) parts.push(`${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=fss1.submission-1.1784332800.${"a".repeat(43)}`);
  if (options.pass) parts.push(`${liveViewerPassCookieName("l1")}=${encodeURIComponent(options.pass)}`);
  return parts.join("; ");
}

function request(query: string, init: { headers?: Record<string, string>; cookie?: string } = {}) {
  return new Request(`https://app.example.test/api/live-updates?${query}`, {
    headers: {
      origin: "https://app.example.test",
      "x-celebratedeal-client": "web",
      cookie: init.cookie ?? cookie(),
      ...(init.headers ?? {}),
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearLiveChatBlacklistCache();
  invalidateLiveHiddenMessageCache();
  store = [];
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("CSRF_SECRET", "route-test-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("RATE_LIMIT_PROVIDER", "cloudflare_waf");
  vi.stubEnv("LIVE_CHAT_INGRESS_SECRET", "route-test-live-chat-ingress-secret-value-longer-than-32");
  mocks.getDb.mockReturnValue({
    liveChatMessage: { findMany: mocks.findMessages },
    $queryRaw: mocks.queryHidden,
    formSubmission: { findFirst: mocks.findSubmission },
    blacklist: { findMany: mocks.findBlacklist },
    liveInteractionRun: { findMany: mocks.findRuns, findUnique: vi.fn() },
    liveInteractionResponse: { count: vi.fn(), findUnique: vi.fn(), groupBy: vi.fn() },
    liveQuestion: { findFirst: mocks.findSpotlight },
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.getRequestClientIp.mockReturnValue("203.0.113.5");
  mocks.hasActiveLiveViewerSession.mockResolvedValue(true);
  mocks.findMessages.mockImplementation(async (args: FindManyArgs) => runFindMany(args));
  mocks.queryHidden.mockImplementation(async (query: RawQuery) => runHiddenQuery(query));
  mocks.findSubmission.mockResolvedValue(null);
  mocks.findBlacklist.mockResolvedValue([]);
  mocks.findRuns.mockResolvedValue([]);
  mocks.findSpotlight.mockResolvedValue(null);
});

describe("GET /api/live-updates", () => {
  it("requires the trusted client header and never caches a rejection", async () => {
    const response = await GET(new Request("https://app.example.test/api/live-updates?vendorId=v1&liveId=l1", {
      headers: { origin: "https://app.example.test", cookie: cookie() },
    }));
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
    expect(mocks.findMessages).not.toHaveBeenCalled();
  });

  it("applies the rate limit before touching the database", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    const response = await GET(request("vendorId=v1&liveId=l1"));
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
  });

  it.each([
    "vendorId=v1&vendorId=v2&liveId=l1",
    "vendorId=v1&liveId=l1&extra=1",
    "vendorId=v1",
    "vendorId=v1&liveId=l1&include=chat,presence",
    "vendorId=v1&liveId=l1&include=",
    "vendorId=v1&liveId=l1&since=not-a-cursor",
    "vendorId=v1&liveId=l1&hiddenSince=-1",
    "vendorId=v1&liveId=l1&hiddenSince=1.5",
    "vendorId=v1&liveId=l1&hiddenSince=12345678901234",
    "vendorId=v1&liveId=l1&hiddenSince=1e12",
    "vendorId=v1&liveId=l1&hiddenSince=",
    "vendorId=v1&liveId=l1&hiddenSince=1&hiddenSince=2",
  ])("rejects the malformed query %s with 400 and no data", async (query) => {
    const response = await GET(request(query));
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.findMessages).not.toHaveBeenCalled();
    expect(mocks.findRuns).not.toHaveBeenCalled();
  });

  it("returns 401 without an admission cookie and reads nothing", async () => {
    const response = await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ admission: false }) }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.findMessages).not.toHaveBeenCalled();
    expect(mocks.findRuns).not.toHaveBeenCalled();
  });

  it("rejects a viewer admitted to another live or tenant without reading chat or interactions", async () => {
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);
    const response = await GET(request("vendorId=other-vendor&liveId=other-live", { cookie: `${liveViewerSessionCookieName("other-live")}=${admissionToken}` }));
    expect(response.status).toBe(401);
    expect(mocks.hasActiveLiveViewerSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      vendorId: "other-vendor",
      liveId: "other-live",
      token: admissionToken,
    }));
    expect(mocks.findMessages).not.toHaveBeenCalled();
    expect(mocks.findRuns).not.toHaveBeenCalled();
    expect(mocks.findSpotlight).not.toHaveBeenCalled();
  });

  it("uses only the cookie of the Live asked about: another Live's admission cookie is never presented (A7-06)", async () => {
    // cookie() carries the admission cookie of live l1 only.
    const response = await GET(request("vendorId=v1&liveId=l2"));
    expect(response.status).toBe(401);
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
    expect(mocks.findMessages).not.toHaveBeenCalled();
  });

  it("no longer reads the old shared admission cookie (A10-03)", async () => {
    const response = await GET(request("vendorId=v1&liveId=l1", { cookie: `celebratedeal_live_viewer=${admissionToken}` }));
    expect(response.status).toBe(401);
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
    expect(mocks.findMessages).not.toHaveBeenCalled();
  });

  it("accepts a valid signed pass without reading the session row", async () => {
    const pass = createLiveViewerPass({
      vendorId: "v1",
      liveId: "l1",
      viewerSessionId: "session-1",
      admissionToken,
      sessionExpiresAt: new Date(Date.now() + 90_000),
    });
    const response = await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass }) }));
    expect(response.status).toBe(200);
    expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
  });

  it("falls back to the session row when the pass is bound to another live, and refuses if that fails", async () => {
    const pass = createLiveViewerPass({
      vendorId: "v1",
      liveId: "l1",
      viewerSessionId: "session-1",
      admissionToken,
      sessionExpiresAt: new Date(Date.now() + 90_000),
    });
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);
    // The pass, presented under l2's own cookie name, is bound to l1.
    const response = await GET(request("vendorId=v1&liveId=l2", { cookie: `${liveViewerSessionCookieName("l2")}=${admissionToken}; ${liveViewerPassCookieName("l2")}=${encodeURIComponent(pass)}` }));
    expect(response.status).toBe(401);
    expect(mocks.hasActiveLiveViewerSession).toHaveBeenCalledTimes(1);
    expect(mocks.findMessages).not.toHaveBeenCalled();
  });

  describe("limiter identity (A4-03 MINOR-1)", () => {
    function passFor(viewerSessionId: string, token = admissionToken, now?: Date) {
      return createLiveViewerPass({
        vendorId: "v1", liveId: "l1", viewerSessionId, admissionToken: token,
        sessionExpiresAt: new Date(Date.now() + 90_000), ...(now ? { now } : {}),
      });
    }
    function limiterIdentity() {
      const call = mocks.checkRateLimit.mock.calls.at(-1) as [Request, string, number, number, { clientIp: string | null }];
      expect(call[1]).toBe("live-updates-read");
      return call[4].clientIp;
    }

    it("buckets viewers behind one shared IP by their verified pass, not by the IP", async () => {
      await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass: passFor("session-1") }) }));
      const first = limiterIdentity();
      await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass: passFor("session-2") }) }));
      const second = limiterIdentity();
      expect(first).toMatch(/^viewer-session:[0-9a-f]{32}$/u);
      expect(second).toMatch(/^viewer-session:[0-9a-f]{32}$/u);
      expect(first).not.toBe(second);
      expect(first).not.toContain("session-1");
      // The same session keeps the same bucket across refreshed passes.
      await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass: passFor("session-1") }) }));
      expect(limiterIdentity()).toBe(first);
    });

    it("also applies a loose per-IP cap (180 x 30) before the per-viewer bucket (MAJOR-A)", async () => {
      await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass: passFor("session-1") }) }));
      const keys = (mocks.checkRateLimit.mock.calls as [Request, string, number, number, { clientIp: string | null }][])
        .map(([, key, limit, , options]) => [key, limit, options.clientIp]);
      expect(keys[0]).toEqual(["live-updates-read-ip", 5400, "203.0.113.5"]);
      expect(keys[1]![0]).toBe("live-updates-read");
      expect(keys[1]![1]).toBe(180);

      mocks.checkRateLimit.mockReset();
      mocks.checkRateLimit.mockImplementation(async (_request: Request, key: string) =>
        key === "live-updates-read-ip" ? new Response(null, { status: 429 }) : null);
      const limited = await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass: passFor("session-2") }) }));
      expect(limited.status).toBe(429);
      expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
      expect(mocks.hasActiveLiveViewerSession).not.toHaveBeenCalled();
    });

    it("does not accept a pass issued for another live in the query as the viewer bucket", async () => {
      await GET(request("vendorId=v1&liveId=l2", { cookie: cookie({ pass: passFor("session-1") }) }));
      expect(limiterIdentity()).toBe("203.0.113.5");
    });

    it("falls back to the trusted IP for a missing, forged, expired or foreign-cookie pass", async () => {
      const valid = passFor("session-1");
      const forged = `${valid.slice(0, -4)}AAAA`;
      for (const pass of [undefined, forged, passFor("session-1", admissionToken, new Date(Date.now() - 10 * 60_000)), passFor("session-1", "another-admission-token")]) {
        await GET(request("vendorId=v1&liveId=l1", { cookie: cookie(pass ? { pass } : {}) }));
        expect(limiterIdentity()).toBe("203.0.113.5");
      }
    });
  });

  it("refuses an expired pass and consults the session row", async () => {
    const pass = createLiveViewerPass({
      vendorId: "v1",
      liveId: "l1",
      viewerSessionId: "session-1",
      admissionToken,
      sessionExpiresAt: new Date(Date.now() + 90_000),
      now: new Date(Date.now() - 10 * 60_000),
    });
    mocks.hasActiveLiveViewerSession.mockResolvedValue(false);
    const response = await GET(request("vendorId=v1&liveId=l1", { cookie: cookie({ pass }) }));
    expect(response.status).toBe(401);
    expect(mocks.hasActiveLiveViewerSession).toHaveBeenCalledTimes(1);
  });

  describe("since cursor", () => {
    it("returns the latest page oldest-first with a cursor when called without since", async () => {
      store = [row("m1", { createdAt: new Date(t0.getTime() + 1) }), row("m2", { createdAt: new Date(t0.getTime() + 2) })];
      const response = await GET(request("vendorId=v1&liveId=l1&include=chat"));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = await response.json();
      expect(body.chat.messages.map((message: { id: string }) => message.id)).toEqual(["m1", "m2"]);
      expect(body.chat.reset).toBe(false);
      expect(body.chat.viewer).toEqual({ canPost: false, displayName: null, reason: "verification_required" });
      expect(typeof body.cursor).toBe("string");
      expect(body.interactions).toBeUndefined();
    });

    const ids = (body: { chat: { messages: Array<{ id: string }> } }) => body.chat.messages.map((message) => message.id);
    const at = (seconds: number, extraMs = 0) => new Date(t0.getTime() + seconds * 1_000 + extraMs);

    it("delivers rows after the cursor and echoes the cursor when nothing is new", async () => {
      store = [row("m1", { createdAt: at(0) }), row("m2", { createdAt: at(10) })];
      const first = await (await GET(request("vendorId=v1&liveId=l1&include=chat"))).json();

      store.push(row("m3", { createdAt: at(30) }));
      const next = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${first.cursor}`))).json();
      // m1 is older than the 5 s lookback window; m2 (the cursor row) is re-read.
      expect(ids(next)).toEqual(["m2", "m3"]);
      expect(next.cursor).not.toBe(first.cursor);

      const idle = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${next.cursor}`))).json();
      expect(ids(idle)).toEqual(["m3"]);
      expect(idle.chat.reset).toBe(false);
      expect(idle.cursor).toBe(next.cursor);
    });

    it("re-reads a 5 second lookback so a late-committed older row is delivered, and nothing older", async () => {
      store = [row("early", { createdAt: at(0) }), row("seen", { createdAt: at(10) })];
      const since = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: at(10), id: "seen" });
      // Committed after "seen" but stamped earlier; "early" is outside the window.
      store.push(row("late", { createdAt: at(8) }));
      const body = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`))).json();
      expect(ids(body)).toEqual(["late", "seen"]);
      expect(body.chat.reset).toBe(false);
      expect(mocks.findMessages).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: at(5) } }),
      }));
      // The cursor never moves backwards for a late row.
      expect(body.cursor).toBe(since);
    });

    it("orders rows that share the same millisecond by id and never loses the next one", async () => {
      store = [row("a", { createdAt: t0 }), row("b", { createdAt: t0 }), row("c", { createdAt: t0 })];
      const cursorAtB = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: t0, id: "b" });
      const body = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${cursorAtB}`))).json();
      expect(ids(body)).toEqual(["a", "b", "c"]);
      expect(body.cursor).not.toBe(cursorAtB);

      store.push(row("d", { createdAt: t0 }));
      const afterC = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${body.cursor}`))).json();
      expect(ids(afterC)).toEqual(["a", "b", "c", "d"]);
      expect(afterC.cursor).not.toBe(body.cursor);
    });

    it("flags a gap longer than one page of new rows and returns only the latest page", async () => {
      store = Array.from({ length: 60 }, (_, index) => row(`m${String(index).padStart(2, "0")}`, { createdAt: at(1, index) }));
      const since = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: t0, id: "m" });
      const body = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`))).json();
      expect(body.chat.reset).toBe(true);
      expect(body.chat.messages).toHaveLength(50);
      expect(body.chat.messages[0].id).toBe("m10");
      expect(body.chat.messages[49].id).toBe("m59");
    });

    it("counts only rows after the cursor toward reset, never the lookback overlap", async () => {
      // 30 already-delivered rows inside the lookback window plus 40 new ones.
      const overlap = Array.from({ length: 30 }, (_, index) => row(`o${String(index).padStart(2, "0")}`, { createdAt: at(6, index) }));
      const fresh = Array.from({ length: 40 }, (_, index) => row(`n${String(index).padStart(2, "0")}`, { createdAt: at(10, 100 + index) }));
      store = [...overlap, ...fresh];
      const since = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: at(10), id: "z" });
      const body = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`))).json();
      expect(body.chat.reset).toBe(false);
      expect(body.chat.messages).toHaveLength(70);
      expect(body.chat.messages[0].id).toBe("o00");
      expect(body.chat.messages[69].id).toBe("n39");

      // 60 new rows still trip reset even with overlap rows present.
      store = [...overlap, ...Array.from({ length: 60 }, (_, index) => row(`p${String(index).padStart(2, "0")}`, { createdAt: at(10, 100 + index) }))];
      const gap = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`))).json();
      expect(gap.chat.reset).toBe(true);
      expect(gap.chat.messages).toHaveLength(50);
      expect(gap.chat.messages[0].id).toBe("p10");
    });

    it("rejects a cursor issued for another live, a backward paging cursor, and a tampered cursor", async () => {
      const otherLive = encodeLiveUpdatesCursor({ liveId: "l2", createdAt: t0, id: "a" });
      const backward = encodeLiveChatCursor({ createdAt: t0, id: "a" });
      const own = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: t0, id: "a" });
      for (const since of [otherLive, backward, `${own}x`, `${own.slice(0, -2)}${own.endsWith("AA") ? "BB" : "AA"}`]) {
        const response = await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`));
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(mocks.findMessages).not.toHaveBeenCalled();
    });
  });

  describe("hiddenIds", () => {
    const longAgo = new Date(t0.getTime() - 3 * 60 * 60_000);

    it("lists hidden viewer rows of any age, with and without since, and never other lives, simulated or scripted rows", async () => {
      store = [
        row("visible", { createdAt: new Date(t0.getTime() + 1_000) }),
        row("old-hidden", { createdAt: longAgo, status: "hidden" }),
        row("other-live", { createdAt: longAgo, status: "hidden", liveId: "l2" }),
        row("other-vendor", { createdAt: longAgo, status: "hidden", vendorId: "v2" }),
        row("simulated", { createdAt: longAgo, status: "hidden", isSimulated: true }),
        row("scripted", { createdAt: longAgo, status: "hidden", source: "scheduled", roleId: "role-1", formSubmissionId: null }),
      ];
      const snapshot = await (await GET(request("vendorId=v1&liveId=l1&include=chat"))).json();
      expect(snapshot.chat.messages.map((message: { id: string }) => message.id)).toEqual(["visible"]);
      expect(snapshot.chat.hiddenIds).toEqual(["old-hidden"]);

      const since = encodeLiveUpdatesCursor({ liveId: "l1", createdAt: new Date(t0.getTime() + 1_000), id: "visible" });
      const next = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&since=${since}`))).json();
      expect(next.chat.hiddenIds).toEqual(["old-hidden"]);
    });

    it("reads the hidden ids once per cache window across viewers, then again after it", async () => {
      store = [row("hidden-1", { status: "hidden" })];
      const hiddenReads = () => mocks.queryHidden.mock.calls.length;
      await GET(request("vendorId=v1&liveId=l1&include=chat"));
      await GET(request("vendorId=v1&liveId=l1&include=chat"));
      expect(hiddenReads()).toBe(1);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(Date.now() + LIVE_UPDATES_HIDDEN_CACHE_TTL_MS + 1));
        await GET(request("vendorId=v1&liveId=l1&include=chat"));
      } finally {
        vi.useRealTimers();
      }
      expect(hiddenReads()).toBe(2);
    });

    it("returns a watermark and, when it comes back, only the hides since then (A8-05)", async () => {
      const now = Date.now();
      store = [
        row("hidden-old", { createdAt: longAgo, status: "hidden", updatedAt: new Date(now - 10 * 60_000) }),
        row("hidden-in-lookback", { createdAt: longAgo, status: "hidden", updatedAt: new Date(now - LIVE_UPDATES_HIDDEN_LOOKBACK_MS + 5_000) }),
        row("hidden-new", { createdAt: longAgo, status: "hidden", updatedAt: new Date(now) }),
      ];
      const full = await (await GET(request("vendorId=v1&liveId=l1&include=chat"))).json();
      expect(full.chat.hiddenIds.sort()).toEqual(["hidden-in-lookback", "hidden-new", "hidden-old"]);
      expect(typeof full.chat.hiddenSince).toBe("number");
      expect(full.chat.hiddenSince).toBeGreaterThanOrEqual(now);

      const incremental = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&hiddenSince=${full.chat.hiddenSince}`))).json();
      expect(incremental.chat.hiddenIds.sort()).toEqual(["hidden-in-lookback", "hidden-new"]);
      // The watermark comes from the cached read, not from the request.
      expect(incremental.chat.hiddenSince).toBe(full.chat.hiddenSince);

      // A watermark from far ahead returns nothing; it never widens what is read.
      const ahead = await (await GET(request("vendorId=v1&liveId=l1&include=chat&hiddenSince=9999999999999"))).json();
      expect(ahead.chat.hiddenIds).toEqual([]);
      expect(mocks.queryHidden).toHaveBeenCalledTimes(1);
    });

    it("keeps a hide exactly at the lookback floor and drops one a millisecond older", async () => {
      const watermark = t0.getTime();
      const floor = watermark - LIVE_UPDATES_HIDDEN_LOOKBACK_MS;
      store = [
        row("at-floor", { createdAt: longAgo, status: "hidden", updatedAt: new Date(floor) }),
        row("just-before", { createdAt: longAgo, status: "hidden", updatedAt: new Date(floor - 1) }),
      ];
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(t0);
        const body = await (await GET(request(`vendorId=v1&liveId=l1&include=chat&hiddenSince=${watermark}`))).json();
        expect(body.chat.hiddenIds).toEqual(["at-floor"]);
        expect(body.chat.hiddenSince).toBe(watermark);
      } finally {
        vi.useRealTimers();
      }
      expect(selectHiddenIdsSince({ readAt: watermark, rows: [{ id: "a", hiddenAt: floor }, { id: "b", hiddenAt: floor - 1 }] }, watermark)).toEqual(["a"]);
    });

    it("ignores the hidden watermark when chat is not requested", async () => {
      store = [row("hidden-1", { status: "hidden" })];
      const response = await GET(request("vendorId=v1&liveId=l1&include=interactions&hiddenSince=1"));
      expect(response.status).toBe(200);
      expect((await response.json()).chat).toBeUndefined();
      expect(mocks.findMessages).not.toHaveBeenCalled();
    });

    it("sends at most 500 ids, most recently hidden first", async () => {
      store = Array.from({ length: 3 }, (_, index) => row(`h${index}`, { status: "hidden" }));
      await GET(request("vendorId=v1&liveId=l1&include=chat"));
      const hiddenCall = mocks.queryHidden.mock.calls[0]?.[0] as RawQuery;
      const sql = hiddenCall.sql.replace(/\s+/gu, " ");
      expect(sql).toContain('ORDER BY "updatedAt" DESC, "id" DESC LIMIT 500');
      // Literals, not bound parameters, so a generic plan can still use the partial index.
      expect(sql).toContain(`"status" = 'hidden' AND "source" = 'viewer' AND "isSimulated" = false`);
      expect(hiddenCall.values).toEqual(["v1", "l1"]);
    });
  });

  it("never returns scripted-role, simulated, hidden or other-live rows and exposes no viewer count (D-10)", async () => {
    store = [
      row("real", { createdAt: new Date(t0.getTime() + 1) }),
      row("scripted", { source: "scheduled", roleId: "role-1", formSubmissionId: null, createdAt: new Date(t0.getTime() + 2) }),
      row("simulated", { isSimulated: true, createdAt: new Date(t0.getTime() + 3) }),
      row("hidden", { status: "hidden", createdAt: new Date(t0.getTime() + 4) }),
      row("elsewhere", { liveId: "l2", createdAt: new Date(t0.getTime() + 5) }),
      row("other-tenant", { vendorId: "v2", createdAt: new Date(t0.getTime() + 6) }),
    ];
    const response = await GET(request("vendorId=v1&liveId=l1"));
    const body = await response.json();
    expect(body.chat.messages.map((message: { id: string }) => message.id)).toEqual(["real"]);
    expect(mocks.findMessages).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ vendorId: "v1", liveId: "l1", source: "viewer", status: "visible", isSimulated: false }),
    }));
    expect(JSON.stringify(body)).not.toMatch(/viewerCount|onlineCount|presence/u);
  });

  it("reports canPost for a verified viewer and withholds contact data", async () => {
    mocks.findSubmission.mockResolvedValue({
      id: "submission-1",
      name: "王小明",
      email: "lead@example.test",
      phone: "0912345678",
      formId: "form-1",
      live: { formId: "form-1" },
    });
    vi.stubEnv("CSRF_SECRET", "route-test-secret-longer-than-thirty-two-bytes");
    const { createFormSubmissionChatSessionToken } = await import("@/lib/form-submission-chat-session");
    const token = createFormSubmissionChatSessionToken({ submissionId: "submission-1" });
    const headers = { cookie: `${liveViewerSessionCookieName("l1")}=${admissionToken}; ${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${encodeURIComponent(token)}` };
    const response = await GET(request("vendorId=v1&liveId=l1&include=chat", { headers, cookie: headers.cookie }));
    const body = await response.json();
    expect(body.chat.viewer).toEqual({ canPost: true, displayName: "王小明", reason: null });
    expect(JSON.stringify(body)).not.toContain("lead@example.test");
    expect(mocks.findSubmission).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ liveId: "l1", form: { vendorId: "v1" }, live: { id: "l1", vendorId: "v1" } }),
    }));
  });

  describe("include selection and poll hint", () => {
    it("reads only the requested halves", async () => {
      const chatOnly = await GET(request("vendorId=v1&liveId=l1&include=chat"));
      expect(chatOnly.status).toBe(200);
      // The message page and the (cached) hidden-id read.
      expect(mocks.findMessages).toHaveBeenCalledTimes(1);
      expect(mocks.queryHidden).toHaveBeenCalledTimes(1);
      expect(mocks.findRuns).not.toHaveBeenCalled();
      expect(mocks.findSpotlight).not.toHaveBeenCalled();

      vi.clearAllMocks();
      mocks.hasActiveLiveViewerSession.mockResolvedValue(true);
      mocks.findRuns.mockResolvedValue([]);
      mocks.findSpotlight.mockResolvedValue(null);
      const interactionsOnly = await GET(request("vendorId=v1&liveId=l1&include=interactions"));
      const body = await interactionsOnly.json();
      expect(interactionsOnly.status).toBe(200);
      expect(mocks.findMessages).not.toHaveBeenCalled();
      expect(mocks.queryHidden).not.toHaveBeenCalled();
      expect(body).toEqual({ cursor: null, nextPollMs: 3_000, interactions: { runs: [], spotlight: null } });
    });

    it("scopes the interaction queries to the requested vendor and live and polls faster while something is active", async () => {
      mocks.findSpotlight.mockResolvedValue({ id: "q1", body: "請問可以退款嗎？", displayName: null, spotlightedAt: new Date("2026-08-17T10:01:00.000Z") });
      const response = await GET(request("vendorId=v1&liveId=l1&include=interactions"));
      const body = await response.json();
      expect(mocks.findRuns).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ vendorId: "v1", liveId: "l1", source: "manual" }),
      }));
      expect(mocks.findSpotlight).toHaveBeenCalledWith(expect.objectContaining({
        where: { vendorId: "v1", liveId: "l1", status: "spotlight" },
      }));
      expect(body.nextPollMs).toBe(2_000);
      expect(body.interactions.spotlight.id).toBe("q1");
    });

    it("answers a busy connection pool (P2028) as a retryable 503, not a 500 (A13-09)", async () => {
      mocks.findMessages.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2028", clientVersion: "synthetic" }));
      const response = await GET(request("vendorId=v1&liveId=l1"));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("2");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ error: "Live updates temporarily unavailable", retryable: true });
    });

    it("answers with a generic 500 when a read fails", async () => {
      mocks.findMessages.mockRejectedValueOnce(new Error("database detail"));
      const response = await GET(request("vendorId=v1&liveId=l1"));
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(JSON.stringify(await response.json())).not.toContain("database detail");
    });
  });
});
