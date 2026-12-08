import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn(),
  flush: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
  flush: mocks.flush,
}));

import { captureOperationalError, captureSyntheticMonitoringError } from "./monitoring";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.captureException.mockReturnValue("event-id");
  mocks.flush.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("captureOperationalError", () => {
  it.each([
    ["TLS handshake failed", "tls"],
    ["password authentication failed", "authentication"],
    ["request timed out", "network-timeout"],
    ["ECONNREFUSED", "connection-refused"],
    ["provider_rejected:429", "provider-rejected"],
    ["unexpected failure", "unknown"],
  ] as const)("maps %s to the safe %s category", (message, category) => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");

    captureOperationalError(new Error(message), { source: "unit_test" });

    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "OperationalError",
        message: "Operational error",
      }),
      {
        extra: {
          event: "operational_error",
          category,
          code: "unavailable",
          source: "unit_test",
        },
      },
    );
  });

  it("sends only an allowlisted diagnostic to Sentry", () => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");
    const sensitiveMessage = "failed at postgresql://user:password@private-host";
    const sensitiveToken = "test-fixture-provider-token";
    const error = Object.assign(new Error(sensitiveMessage), {
      code: "P1001",
      meta: { token: sensitiveToken },
    });

    captureOperationalError(error, {
      source: "admin_ops",
      checkedAt: "2026-07-25T13:00:00.000Z",
      token: sensitiveToken,
      endpoint: "https://private-host.example",
      provider: "value with spaces is rejected",
    });

    const serialized = JSON.stringify(mocks.captureException.mock.calls);
    expect(serialized).not.toContain(sensitiveMessage);
    expect(serialized).not.toContain(sensitiveToken);
    expect(serialized).not.toContain("private-host");
    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "OperationalError",
        message: "Operational error",
      }),
      {
        extra: {
          event: "operational_error",
          category: "unknown",
          code: "P1001",
          source: "admin_ops",
          checkedAt: "2026-07-25T13:00:00.000Z",
        },
      },
    );
  });

  it("keeps bounded signed provider codes and drops unsigned, free-text or card-like provider fields", () => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");

    captureOperationalError(new Error("provider_rejected"), {
      source: "payment_method_setup_webhook",
      callbackSource: "return",
      reason: "provider_declined",
      providerOuterStatus: "attacker-controlled",
      providerOuterStatusMismatch: true,
      providerStatus: "UPP02086",
      providerMessageCode: "商店未提供約定信用卡幕後交易",
      providerTradeStatus: "2",
      providerResCode: "05",
      creditHash: "opaque-credit-hash",
      card4No: "0001",
    }, { fingerprint: ["payment-method-setup", "provider_declined", "UPP02086"] });

    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "OperationalError" }),
      {
        extra: {
          event: "operational_error",
          category: "provider-rejected",
          code: "unavailable",
          source: "payment_method_setup_webhook",
          callbackSource: "return",
          providerOuterStatusMismatch: true,
          providerStatus: "UPP02086",
          providerTradeStatus: "2",
          providerResCode: "05",
        },
        fingerprint: ["payment-method-setup", "provider_declined", "UPP02086"],
      },
    );
  });

  it("keeps the rate limit provider alert fields and drops a key suffix passed by mistake (A8-02)", () => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");

    captureOperationalError(new Error("The operation was aborted due to timeout"), {
      source: "rate_limit",
      provider: "upstash_redis",
      status: "memory_fallback",
      operation: "login-source-email",
      suppressedEvents: 12,
      key: "login-source-email:buyer.synthetic@example.test",
    }, { fingerprint: ["rate-limit-provider-unavailable"], level: "error" });

    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "OperationalError" }),
      {
        extra: {
          event: "operational_error",
          category: "network-timeout",
          code: "unavailable",
          source: "rate_limit",
          provider: "upstash_redis",
          status: "memory_fallback",
          operation: "login-source-email",
          suppressedEvents: 12,
        },
        fingerprint: ["rate-limit-provider-unavailable"],
        level: "error",
      },
    );
  });

  it("uses the same safe payload for the local fallback logger", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SENTRY_DSN", undefined);
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", undefined);
    const sensitiveMessage = "request timed out with token=test-fixture-token";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    captureOperationalError(new Error(sensitiveMessage), {
      source: "admin_ops",
      password: "test-fixture-password",
    });

    expect(errorLog).toHaveBeenCalledExactlyOnceWith("operational_error", {
      event: "operational_error",
      category: "network-timeout",
      code: "unavailable",
      source: "admin_ops",
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(sensitiveMessage);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("test-fixture-password");
  });

  it("isolates a fatal synthetic issue and waits for Sentry transport flush", async () => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");

    await expect(captureSyntheticMonitoringError({
      source: "admin_ops",
      checkedAt: "2026-08-27T15:00:00.000Z",
    })).resolves.toEqual({ captured: true, flushed: true });

    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "OperationalError",
        message: "Operational error",
      }),
      {
        extra: {
          event: "operational_error",
          category: "unknown",
          code: "unavailable",
          source: "admin_ops",
          checkedAt: "2026-08-27T15:00:00.000Z",
        },
        fingerprint: [
          "celebratedeal-ops-smoke",
          expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        ],
        level: "fatal",
      },
    );
    expect(mocks.flush).toHaveBeenCalledExactlyOnceWith(5_000);
  });

  it("reports a missing monitoring provider without attempting a flush", async () => {
    vi.stubEnv("SENTRY_DSN", undefined);
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", undefined);

    await expect(captureSyntheticMonitoringError({ source: "admin_ops" })).resolves.toEqual({
      captured: false,
      flushed: false,
    });

    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.flush).not.toHaveBeenCalled();
  });

  it("reports a failed transport flush", async () => {
    vi.stubEnv("SENTRY_DSN", "test-fixture-dsn");
    mocks.flush.mockResolvedValue(false);

    await expect(captureSyntheticMonitoringError({ source: "admin_ops" })).resolves.toEqual({
      captured: true,
      flushed: false,
    });
  });
});
