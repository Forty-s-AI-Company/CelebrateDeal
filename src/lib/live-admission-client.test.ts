import { describe, expect, it } from "vitest";
import {
  LIVE_ADMISSION_EXPIRY_MARGIN_MS,
  liveAdmissionRetryDelay,
  liveAdmissionValidUntil,
  readLiveAdmissionOutcome,
} from "@/lib/live-admission-client";

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => body,
  };
}

describe("readLiveAdmissionOutcome (A12-05)", () => {
  it("reads the server-given lifetime of a granted admission", async () => {
    await expect(readLiveAdmissionOutcome(response(200, { ok: true, expiresInMs: 90_000 })))
      .resolves.toEqual({ kind: "admitted", validForMs: 90_000 });
    // Missing, malformed or absurd lifetimes give no grace (or at most the 2-minute pass lifetime).
    await expect(readLiveAdmissionOutcome(response(200, { ok: true }))).resolves.toEqual({ kind: "admitted", validForMs: null });
    await expect(readLiveAdmissionOutcome(response(200, { ok: true, expiresInMs: "90000" }))).resolves.toEqual({ kind: "admitted", validForMs: null });
    await expect(readLiveAdmissionOutcome(response(200, { ok: true, expiresInMs: -1 }))).resolves.toEqual({ kind: "admitted", validForMs: null });
    await expect(readLiveAdmissionOutcome(response(200, { ok: true, expiresInMs: 3_600_000 }))).resolves.toEqual({ kind: "admitted", validForMs: 120_000 });
    await expect(readLiveAdmissionOutcome({ ok: true })).resolves.toEqual({ kind: "admitted", validForMs: null });
  });

  it("follows an explicit retryable flag over the status", async () => {
    // The same 429 status is a passing limiter answer or a refusal (viewer cap, quota).
    await expect(readLiveAdmissionOutcome(response(429, { error: "Too many requests", retryable: true }, { "Retry-After": "7" })))
      .resolves.toEqual({ kind: "transient", retryAfterMs: 7_000 });
    await expect(readLiveAdmissionOutcome(response(429, { error: "Playback temporarily unavailable", retryable: false })))
      .resolves.toEqual({ kind: "refused" });
    await expect(readLiveAdmissionOutcome(response(503, { retryable: false }))).resolves.toEqual({ kind: "refused" });
  });

  it("treats 429 and 5xx without a body as passing and every other failure as a refusal", async () => {
    await expect(readLiveAdmissionOutcome(response(502, null))).resolves.toEqual({ kind: "transient", retryAfterMs: null });
    await expect(readLiveAdmissionOutcome(response(429, "not json"))).resolves.toEqual({ kind: "transient", retryAfterMs: null });
    for (const status of [400, 401, 403, 404]) {
      await expect(readLiveAdmissionOutcome(response(status, null))).resolves.toEqual({ kind: "refused" });
    }
    await expect(readLiveAdmissionOutcome({ ok: false })).resolves.toEqual({ kind: "refused" });
    await expect(readLiveAdmissionOutcome({
      ok: false,
      status: 503,
      json: async () => { throw new SyntaxError("synthetic invalid json"); },
    })).resolves.toEqual({ kind: "transient", retryAfterMs: null });
  });

  it("accepts only a plain seconds Retry-After, capped at one renewal interval", async () => {
    const transient = (value: string) => readLiveAdmissionOutcome(response(503, { retryable: true }, { "Retry-After": value }));
    await expect(transient("2")).resolves.toEqual({ kind: "transient", retryAfterMs: 2_000 });
    await expect(transient("600")).resolves.toEqual({ kind: "transient", retryAfterMs: 30_000 });
    await expect(transient("Wed, 21 Oct 2026 07:28:00 GMT")).resolves.toEqual({ kind: "transient", retryAfterMs: null });
    await expect(transient("-1")).resolves.toEqual({ kind: "transient", retryAfterMs: null });
  });
});

describe("liveAdmissionValidUntil (A12-05)", () => {
  it("counts from when the request was sent, minus the safety margin", () => {
    expect(liveAdmissionValidUntil(1_000_000, { validForMs: 90_000 })).toBe(1_000_000 + 90_000 - LIVE_ADMISSION_EXPIRY_MARGIN_MS);
  });

  it("gives no grace without a server-given lifetime", () => {
    expect(liveAdmissionValidUntil(1_000_000, { validForMs: null })).toBe(0);
  });
});

describe("liveAdmissionRetryDelay (A12-05)", () => {
  it("backs off 2, 5, 10, 20 s and then stays at 20 s", () => {
    const middle = () => 0.5;
    expect([1, 2, 3, 4, 5, 9].map((failures) => liveAdmissionRetryDelay(failures, null, middle)))
      .toEqual([2_000, 5_000, 10_000, 20_000, 20_000, 20_000]);
  });

  it("waits for a longer Retry-After but never longer than one renewal interval", () => {
    const middle = () => 0.5;
    expect(liveAdmissionRetryDelay(1, 7_000, middle)).toBe(7_000);
    expect(liveAdmissionRetryDelay(1, 1_000, middle)).toBe(2_000);
    expect(liveAdmissionRetryDelay(4, 30_000, () => 0.99)).toBe(30_000);
  });

  it("spreads retries by at most 20 % either way", () => {
    expect(liveAdmissionRetryDelay(1, null, () => 0)).toBe(1_600);
    expect(liveAdmissionRetryDelay(1, null, () => 0.999_999)).toBe(2_400);
    expect(liveAdmissionRetryDelay(0, null, () => 0.5)).toBe(2_000);
    expect(liveAdmissionRetryDelay(Number.NaN, null, () => 0.5)).toBe(2_000);
  });
});
