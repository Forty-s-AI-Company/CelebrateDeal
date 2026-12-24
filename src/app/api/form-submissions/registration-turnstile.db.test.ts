import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import * as monitoring from "@/lib/monitoring";
import { resetOperationalErrorThrottleForTests } from "@/lib/operational-error-throttle";
import { checkRateLimit, resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { REGISTRATION_CONFIG_ALERT_INTERVAL_MS, UNVERIFIED_REGISTRATIONS_PER_SOURCE } from "@/lib/registration-human-check";
import { REGISTRATION_VERIFICATION_REQUIRED_MESSAGE } from "@/lib/registration-submission-client";
import { readRegistrationRetryDraft } from "@/lib/registration-form-retry";
import { TURNSTILE_ACTIONS, TURNSTILE_RESPONSE_FIELD, TURNSTILE_SITEVERIFY_URL } from "@/lib/turnstile";

// Only the ordinary per-IP limit is stubbed; the stricter quota is real.
vi.mock("@/lib/rate-limit", async (original) => ({
  ...await original<typeof import("@/lib/rate-limit")>(),
  checkRateLimit: vi.fn(async () => null),
}));

vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: vi.fn(),
}));

import { POST } from "@/app/api/form-submissions/route";

/**
 * A20-01: the Turnstile check of the public registration, end to end through
 * the route against PostgreSQL. Synthetic data only; Cloudflare is stubbed.
 */
const ORIGIN = "https://app.example.test";
const createdVendorIds: string[] = [];
const siteverify = vi.fn<(url: string, init: { body: URLSearchParams }) => Promise<Response>>();
const PASSED = { success: true, hostname: "app.example.test", action: TURNSTILE_ACTIONS.publicRegistration };

function cloudflareAnswers(body: unknown) {
  siteverify.mockImplementation(async () => Response.json(body));
}

/** Like Cloudflare: a token passes once, then is refused as a duplicate. */
function cloudflareAcceptsEachTokenOnce() {
  const used = new Set<string>();
  siteverify.mockImplementation(async (_url, init) => {
    const token = init.body.get("response")!;
    if (used.has(token)) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
    used.add(token);
    return Response.json(PASSED);
  });
}

function enableTurnstile() {
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "0x4AAAAAAASyntheticSiteKey");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "0x4AAAAAAASyntheticSecretKeyValue");
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "a20-01-route-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
  vi.stubEnv("RATE_LIMIT_PROVIDER", "memory");
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("TURNSTILE_ALLOWED_HOSTNAMES", undefined);
  vi.stubGlobal("fetch", siteverify);
  cloudflareAnswers({ success: false, "error-codes": ["invalid-input-response"] });
  enableTurnstile();
});

afterEach(async () => {
  resetInMemoryRateLimitForTests();
  resetOperationalErrorThrottleForTests();
  vi.mocked(monitoring.captureOperationalError).mockReset();
  siteverify.mockReset();
  vi.mocked(checkRateLimit).mockClear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
});

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const address = (label = "person") => `${label}-${unique()}@example.test`;

async function seedForm(label: string) {
  const suffix = `a20-01-${label}-${unique()}`;
  const vendor = await getDb().vendor.create({ data: { name: `Synthetic ${label}`, slug: suffix, email: `${suffix}@example.test` } });
  createdVendorIds.push(vendor.id);
  const form = await getDb().registrationForm.create({
    data: { vendorId: vendor.id, name: "Synthetic", slug: suffix, headline: "Synthetic", fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }] },
  });
  return { vendor, form };
}

function register(formId: string, email: string, options: { token?: unknown; ip?: string } = {}) {
  return POST(new Request(`${ORIGIN}/api/form-submissions`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "x-celebratedeal-client": "web", "x-forwarded-for": options.ip ?? "203.0.113.10" },
    body: JSON.stringify({ formId, payload: { name: "Person", email }, ...("token" in options ? { turnstileToken: options.token } : {}) }),
  }));
}

function registerNatively(fields: Record<string, string>, ip = "203.0.113.10") {
  return POST(new Request(`${ORIGIN}/api/form-submissions`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
    body: new URLSearchParams(fields),
  }));
}

const stored = (formId: string) => getDb().formSubmission.count({ where: { formId } });

async function useUpQuota(formId: string, options: { token?: unknown; ip?: string } = {}) {
  for (let index = 0; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE; index += 1) {
    expect((await register(formId, address(`quota-${index}`), options)).status).toBe(200);
  }
}

async function expectVerificationRequired(response: Response) {
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: "Human verification required" });
  const retryAfter = Number(response.headers.get("Retry-After"));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(600);
}

describe("registration with a valid token", () => {
  it("uses only the ordinary limit, however many people share the source", async () => {
    const { form } = await seedForm("valid");
    cloudflareAnswers(PASSED);
    for (let index = 0; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE + 3; index += 1) {
      expect((await register(form.id, address(), { token: `token-${index}` })).status).toBe(200);
    }
    expect(await stored(form.id)).toBe(UNVERIFIED_REGISTRATIONS_PER_SOURCE + 3);
    expect(siteverify).toHaveBeenCalledTimes(UNVERIFIED_REGISTRATIONS_PER_SOURCE + 3);
    expect(siteverify.mock.calls[0]![0]).toBe(TURNSTILE_SITEVERIFY_URL);
    // None of them took a slot of the stricter quota.
    await useUpQuota(form.id);
    await expectVerificationRequired(await register(form.id, address()));
    // Completing the check gets the visitor through even then.
    expect((await register(form.id, address(), { token: "fresh" })).status).toBe(200);
  });
});

describe("registration without a valid token", () => {
  it.each<[string, { token?: unknown }, () => void]>([
    ["no token", {}, () => undefined],
    ["a malformed token", { token: { nested: true } }, () => undefined],
    ["an oversized token", { token: "x".repeat(5_000) }, () => undefined],
    ["a rejected token", { token: "forged" }, () => cloudflareAnswers({ success: false, "error-codes": ["invalid-input-response"] })],
    ["a merchant sign-up token", { token: "t" }, () => cloudflareAnswers({ ...PASSED, action: TURNSTILE_ACTIONS.register })],
    ["a token solved on another host", { token: "t" }, () => cloudflareAnswers({ ...PASSED, hostname: "attacker.example.test" })],
    ["a Cloudflare timeout", { token: "t" }, () => siteverify.mockRejectedValue(new DOMException("timed out", "TimeoutError"))],
    ["a Cloudflare error", { token: "t" }, () => siteverify.mockImplementation(async () => new Response(null, { status: 500 }))],
  ])("still registers with %s, up to the stricter quota", async (_label, options, prepare) => {
    prepare();
    const { form } = await seedForm("strict");
    await useUpQuota(form.id, options);
    await expectVerificationRequired(await register(form.id, address(), options));
    expect(await stored(form.id)).toBe(UNVERIFIED_REGISTRATIONS_PER_SOURCE);
  });

  it("does not lose registrations to a half-configured deployment", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", undefined);
    const { form } = await seedForm("partial");
    expect((await register(form.id, address(), { token: "t" })).status).toBe(200);
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("counts each source and each merchant's form on its own", async () => {
    const [first, second] = [await seedForm("tenant-a"), await seedForm("tenant-b")];
    await useUpQuota(first.form.id);
    await expectVerificationRequired(await register(first.form.id, address()));
    expect((await register(first.form.id, address(), { ip: "203.0.113.11" })).status).toBe(200);
    await useUpQuota(second.form.id);
    await expectVerificationRequired(await register(second.form.id, address()));
  });

  it("opens again when the window has passed", async () => {
    const { form } = await seedForm("window");
    await useUpQuota(form.id);
    await expectVerificationRequired(await register(form.id, address()));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 + 1 });
    try {
      expect((await register(form.id, address())).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs ids and the outcome only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { vendor, form } = await seedForm("log");
    const email = address("private");
    await register(form.id, email, { token: "secret-token-value" });
    const lines = info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("registration_human_check_v1"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "registration_human_check_v1", vendorId: vendor.id, formId: form.id, reason: "rejected", admitted: true, at: expect.any(String) });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/secret-token-value|203\.0\.113|private-/u);
  });
});

describe("a misconfigured Turnstile (review m-2)", () => {
  const alerts = () => vi.mocked(monitoring.captureOperationalError).mock.calls;
  const loggedReasons = (info: { mock: { calls: unknown[][] } }) => info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("registration_human_check_v1")).map((line) => (JSON.parse(line) as { reason: string }).reason);

  it.each<[string, () => void]>([
    ["secret_invalid", () => siteverify.mockImplementation(async () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] }, { status: 400 }))],
    ["hostname_not_allowed", () => cloudflareAnswers({ ...PASSED, hostname: "forgotten.example.test" })],
    ["not_configured", () => vi.stubEnv("TURNSTILE_SECRET_KEY", undefined)],
  ])("logs %s and alerts once per window, with fixed values only", async (problem, prepare) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    prepare();
    const { form } = await seedForm("config");
    for (let index = 0; index < 3; index += 1) expect((await register(form.id, address("private"), { token: "secret-token-value" })).status).toBe(200);
    expect(loggedReasons(info)).toEqual([problem, problem, problem]);
    const context = { source: "registration_human_check", provider: "cloudflare_turnstile", operation: "public_registration", status: problem };
    const options = { fingerprint: ["registration-turnstile-misconfigured"], level: "error" };
    expect(alerts()).toEqual([[new Error("Turnstile is misconfigured for public registrations."), context, options]]);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REGISTRATION_CONFIG_ALERT_INTERVAL_MS });
    try {
      await register(form.id, address("private"), { token: "secret-token-value" });
    } finally {
      vi.useRealTimers();
    }
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toEqual([expect.any(Error), { ...context, suppressedEvents: 2 }, options]);
  });

  it.each<[string, { token?: unknown }, string, () => void]>([
    ["no token", {}, "missing", () => undefined],
    ["a forged token", { token: "forged" }, "rejected", () => undefined],
    ["a spent token", { token: "t" }, "rejected", () => cloudflareAnswers({ success: false, "error-codes": ["timeout-or-duplicate"] })],
    ["another form's genuine token", { token: "t" }, "action_mismatch", () => cloudflareAnswers({ ...PASSED, action: TURNSTILE_ACTIONS.register })],
    ["a Cloudflare outage", { token: "t" }, "unavailable", () => siteverify.mockImplementation(async () => new Response(null, { status: 500 }))],
  ])("cannot be reported by sending %s", async (_label, options, reason, prepare) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    prepare();
    const { form } = await seedForm("no-alert");
    expect((await register(form.id, address(), options)).status).toBe(200);
    expect(loggedReasons(info)).toEqual([reason]);
    expect(alerts()).toHaveLength(0);
  });
});

describe("sending the same registration again", () => {
  it("accepts a retry whose token is already spent, without using a slot", async () => {
    const { form } = await seedForm("retry-verified");
    cloudflareAcceptsEachTokenOnce();
    const email = address();
    expect((await register(form.id, email, { token: "once" })).status).toBe(200);
    await useUpQuota(form.id);
    expect((await register(form.id, email, { token: "once" })).status).toBe(200);
    expect((await register(form.id, ` ${email.toUpperCase()} `, { token: "once" })).status).toBe(200);
    expect(await stored(form.id)).toBe(UNVERIFIED_REGISTRATIONS_PER_SOURCE + 1);
  });

  it("charges an unverified registration once, however often it is retried", async () => {
    const { form } = await seedForm("retry-unverified");
    const email = address();
    for (let index = 0; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE + 2; index += 1) expect((await register(form.id, email)).status).toBe(200);
    for (let index = 1; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE; index += 1) expect((await register(form.id, address())).status).toBe(200);
    await expectVerificationRequired(await register(form.id, address()));
    expect((await register(form.id, email)).status).toBe(200);
  });

  it("answers a stranger the same whether or not the address is registered", async () => {
    const { form } = await seedForm("oracle");
    cloudflareAnswers(PASSED);
    const registered = address("registered");
    expect((await register(form.id, registered, { token: "t", ip: "203.0.113.20" })).status).toBe(200);
    cloudflareAnswers({ success: false });
    await useUpQuota(form.id);
    await expectVerificationRequired(await register(form.id, registered));
    await expectVerificationRequired(await register(form.id, address("unknown")));
  });
});

describe("native form posts", () => {
  it("registers without JavaScript on the stricter quota, then explains the refusal and keeps the answers", async () => {
    const { form } = await seedForm("native");
    const sourcePath = `/form/${form.slug}`;
    const fields = (email: string) => ({ formId: form.id, name: "Person", email, redirectTo: sourcePath, __registrationReturnPath: sourcePath });
    for (let index = 0; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE; index += 1) {
      const accepted = await registerNatively(fields(address()));
      expect(accepted.status).toBe(303);
      expect(accepted.headers.get("location")).toBe(`${ORIGIN}${sourcePath}?submitted=verification_required`);
    }
    const email = address();
    const refused = await registerNatively({ ...fields(email), [TURNSTILE_RESPONSE_FIELD]: "expired" });
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toBe(`${ORIGIN}${sourcePath}?registrationRetry=429`);
    expect(refused.headers.get("Retry-After")).toMatch(/^\d+$/u);
    const capability = /registration_retry=([A-Za-z0-9_-]{43})/u.exec(refused.headers.get("set-cookie") ?? "")?.[1];
    const draft = await readRegistrationRetryDraft(getDb(), { capability, formId: form.id, sourcePath });
    // The token is neither an answer nor kept.
    expect(draft).toMatchObject({ status: 429, reason: "verification_required", answers: { name: "Person", email } });
    expect(JSON.stringify(draft)).not.toContain("expired");
    expect(REGISTRATION_VERIFICATION_REQUIRED_MESSAGE).toContain("驗證");
  });

  it("reads the token the widget put into a native form", async () => {
    const { form } = await seedForm("native-token");
    cloudflareAnswers(PASSED);
    await useUpQuota(form.id, { token: "t" });
    const response = await registerNatively({ formId: form.id, name: "Person", email: address(), redirectTo: `/form/${form.slug}`, [TURNSTILE_RESPONSE_FIELD]: "native-token" });
    expect(response.status).toBe(303);
    expect(siteverify.mock.calls.at(-1)![1].body.get("response")).toBe("native-token");
    const answers = await getDb().formSubmission.findMany({ where: { formId: form.id }, select: { answers: true } });
    for (const row of answers) expect(Object.keys(row.answers as object).sort()).toEqual(["email", "name"]);
  });
});

describe("Turnstile not configured", () => {
  it("behaves as before: no call to Cloudflare, no stricter quota", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", undefined);
    vi.stubEnv("TURNSTILE_SECRET_KEY", undefined);
    const { form } = await seedForm("disabled");
    for (let index = 0; index < UNVERIFIED_REGISTRATIONS_PER_SOURCE + 3; index += 1) {
      expect((await register(form.id, address(), index % 2 ? { token: "ignored" } : {})).status).toBe(200);
    }
    expect(siteverify).not.toHaveBeenCalled();
    expect(checkRateLimit).toHaveBeenCalledTimes(UNVERIFIED_REGISTRATIONS_PER_SOURCE + 3);
  });
});
