import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  findMembership: vi.fn(),
  updateUser: vi.fn(),
  revokeSession: vi.fn(),
  recordConsent: vi.fn(),
  cookies: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    vendorMember: { findFirst: mocks.findMembership },
    userSession: { create: mocks.createSession, updateMany: mocks.revokeSession },
    user: { update: mocks.updateUser },
    userPolicyConsent: { createMany: mocks.recordConsent },
  }),
}));

import { DELETE, POST } from "./route";
import { WP4_SANDBOX_FIXTURE } from "@/lib/wp4-sandbox-fixture";
import { BETA_AGREEMENT_CONTEXT, BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";

const jobSecret = "test-fixture-job-secret";
const sourceSha = "a".repeat(40);

function request(authorization?: string, sha = sourceSha) {
  return new Request("https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/payuni/wp4-session", {
    method: "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      ["x-celebratedeal-source-sha"]: sha,
    },
  });
}

function requestWithBodySpy(authorization?: string) {
  const body = new ReadableStream({ start: (controller) => controller.close() });
  const cancel = vi.spyOn(body, "cancel");
  return {
    request: new Request("https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/payuni/wp4-session", {
      method: "POST",
      headers: authorization ? { authorization } : undefined,
      body,
      // Required by the Fetch implementation when a stream body is used.
      duplex: "half",
    } as RequestInit),
    cancel,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOB_SECRET", jobSecret);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://celebrate-deal-staging.carry-digital-nomad.in.net");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://ocbugvgojrunvenozsbx.supabase.co");
  vi.stubEnv("DATABASE_URL", "postgresql://db.ocbugvgojrunvenozsbx.supabase.co:5432/postgres");
  vi.stubEnv("DIRECT_URL", "postgresql://db.ocbugvgojrunvenozsbx.supabase.co:5432/postgres");
  vi.stubEnv("STAGING_DATABASE_URL", "postgresql://db.ocbugvgojrunvenozsbx.supabase.co:5432/postgres");
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("PAYUNI_ENV", "sandbox");
  vi.stubEnv("WP4_SANDBOX_EXECUTOR_ENABLED", "true");
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", sourceSha);
  mocks.findMembership.mockResolvedValue({ id: "member-1" });
  mocks.createSession.mockResolvedValue({ id: "session-1" });
  mocks.updateUser.mockResolvedValue({ id: "owner-preview" });
  mocks.recordConsent.mockResolvedValue({ count: 0 });
  mocks.revokeSession.mockResolvedValue({ count: 1 });
  mocks.cookies.mockResolvedValue({ get: () => ({ value: "synthetic-test-token" }) });
});

describe("DELETE /api/admin/ops/payuni/wp4-session", () => {
  function deleteRequest(authorization?: string, sha = sourceSha) {
    return new Request("https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/payuni/wp4-session", {
      method: "DELETE",
      headers: { ...(authorization ? { authorization } : {}), "x-celebratedeal-source-sha": sha },
    });
  }

  it("rejects callers without the job secret before reading the cookie", async () => {
    expect((await DELETE(deleteRequest())).status).toBe(401);
    expect(mocks.cookies).not.toHaveBeenCalled();
    expect(mocks.revokeSession).not.toHaveBeenCalled();
  });

  it("revokes only the matching synthetic owner session", async () => {
    const response = await DELETE(deleteRequest(`Bearer ${jobSecret}`));
    expect(response.status).toBe(204);
    expect(mocks.revokeSession).toHaveBeenCalledExactlyOnceWith({
      where: {
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        userId: WP4_SANDBOX_FIXTURE.userId,
        vendorId: WP4_SANDBOX_FIXTURE.vendorId,
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it("rejects source mismatch and missing matching session", async () => {
    expect((await DELETE(deleteRequest(`Bearer ${jobSecret}`, "b".repeat(40)))).status).toBe(404);
    expect(mocks.revokeSession).not.toHaveBeenCalled();
    mocks.revokeSession.mockResolvedValue({ count: 0 });
    expect((await DELETE(deleteRequest(`Bearer ${jobSecret}`))).status).toBe(404);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/admin/ops/payuni/wp4-session", () => {
  it("returns 401 before reading a body or touching the DB", async () => {
    const { request: unauthorizedRequest } = requestWithBodySpy();

    const response = await POST(unauthorizedRequest);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(mocks.findMembership).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("is disabled in production without DB access", async () => {
    vi.stubEnv("VERCEL_ENV", "production");

    const response = await POST(request(`Bearer ${jobSecret}`));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found" });
    expect(mocks.findMembership).not.toHaveBeenCalled();
    expect(mocks.recordConsent).not.toHaveBeenCalled();
  });

  it("rejects a source SHA mismatch without DB access", async () => {
    const response = await POST(request(`Bearer ${jobSecret}`, "b".repeat(40)));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found" });
    expect(mocks.findMembership).not.toHaveBeenCalled();
  });

  it("accepts a zero-byte proxy stream but rejects caller content before DB access", async () => {
    const body = new ReadableStream({ start: (controller) => controller.close() });
    const zeroByteRequest = new Request(
      "https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/payuni/wp4-session",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${jobSecret}`,
          ["x-celebratedeal-source-sha"]: sourceSha,
        },
        body,
        duplex: "half",
      } as RequestInit,
    );

    const zeroByteResponse = await POST(zeroByteRequest);
    expect(zeroByteResponse.status).toBe(204);
    expect(mocks.findMembership).toHaveBeenCalledTimes(2);

    mocks.findMembership.mockClear();
    mocks.createSession.mockClear();
    mocks.recordConsent.mockClear();
    const contentRequest = new Request(
      "https://celebrate-deal-staging.carry-digital-nomad.in.net/api/admin/ops/payuni/wp4-session",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${jobSecret}`,
          ["x-celebratedeal-source-sha"]: sourceSha,
          "content-type": "text/plain",
        },
        body: "caller-owned-content",
      },
    );
    const response = await POST(contentRequest);

    expect(response.status).toBe(404);
    expect(contentRequest.bodyUsed).toBe(true);
    expect(mocks.findMembership).not.toHaveBeenCalled();
    expect(mocks.recordConsent).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("fails closed when deployment lineage configuration is missing", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", undefined);

    const response = await POST(request(`Bearer ${jobSecret}`));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Service unavailable" });
    expect(mocks.findMembership).not.toHaveBeenCalled();
  });

  it.each([
    { name: "wrong owner membership", membership: null },
    { name: "inactive owner membership", membership: null },
  ])("does not create a session for a $name", async ({ membership }) => {
    mocks.findMembership.mockResolvedValue(membership);

    const response = await POST(request(`Bearer ${jobSecret}`));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found" });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.findMembership).toHaveBeenCalledWith({
      where: {
        vendorId: WP4_SANDBOX_FIXTURE.vendorId,
        userId: WP4_SANDBOX_FIXTURE.userId,
        role: "owner",
        status: "active",
        user: { status: "active" },
      },
      select: { id: true },
    });
  });

  it("sets only the hardened session cookie and atomically MFA-verifies the new session", async () => {
    const response = await POST(request(`Bearer ${jobSecret}`));
    const setCookie = response.headers.get("set-cookie") ?? "";

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(setCookie).toMatch(/^__Host-celebrate_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(setCookie).toContain("Max-Age=900");
    expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        userId: WP4_SANDBOX_FIXTURE.userId,
        vendorId: WP4_SANDBOX_FIXTURE.vendorId,
        mfaVerifiedAt: expect.any(Date),
      }),
    });
    expect(mocks.createSession.mock.calls[0]?.[0].data.mfaVerifiedAt).toBeInstanceOf(Date);
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("re-records the current beta agreement for the fixed fixture owner before issuing a session", async () => {
    const response = await POST(request(`Bearer ${jobSecret}`));

    expect(response.status).toBe(204);
    expect(mocks.recordConsent).toHaveBeenCalledExactlyOnceWith({
      data: [{
        userId: WP4_SANDBOX_FIXTURE.userId,
        vendorId: WP4_SANDBOX_FIXTURE.vendorId,
        context: BETA_AGREEMENT_CONTEXT,
        agreementVersion: BETA_AGREEMENT_VERSION,
      }],
      skipDuplicates: true,
    });
    expect(mocks.recordConsent.mock.invocationCallOrder[0]).toBeLessThan(mocks.createSession.mock.invocationCallOrder[0] ?? 0);
  });

  it("does not record consent without an active owner membership or on a rejected request", async () => {
    mocks.findMembership.mockResolvedValue(null);
    expect((await POST(request(`Bearer ${jobSecret}`))).status).toBe(404);
    expect((await POST(request())).status).toBe(401);
    expect((await POST(request(`Bearer ${jobSecret}`, "b".repeat(40)))).status).toBe(404);
    expect(mocks.recordConsent).not.toHaveBeenCalled();
  });

  it("issues no session when recording the agreement fails", async () => {
    mocks.recordConsent.mockRejectedValue(new Error("raw-db-error"));

    const response = await POST(request(`Bearer ${jobSecret}`));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "Service unavailable" });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("does not leak database errors, identities, or session data", async () => {
    mocks.findMembership.mockRejectedValue(new Error("owner-preview vendor-preview raw-db-error"));

    const response = await POST(request(`Bearer ${jobSecret}`));
    const body = await response.text();

    expect(response.status).toBe(503);
    expect(body).toBe('{"error":"Service unavailable"}');
    expect(body).not.toContain("owner-preview");
    expect(body).not.toContain("vendor-preview");
    expect(body).not.toContain("raw-db-error");
  });
});
