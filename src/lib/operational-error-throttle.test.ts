import { beforeEach, describe, expect, it, vi } from "vitest";

const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: monitoring.captureOperationalError }));

import {
  captureThrottledOperationalError,
  OPERATIONAL_ERROR_ALERT_INTERVAL_MS,
  resetOperationalErrorThrottleForTests,
} from "./operational-error-throttle";

const context = { source: "live_admission", operation: "admit", status: "failed" };

describe("captureThrottledOperationalError", () => {
  let clock = 1_000_000;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000_000;
    monitoring.captureOperationalError.mockReset();
    resetOperationalErrorThrottleForTests();
  });

  it("reports the first error and only counts repeats inside the window", () => {
    const error = new Error("db down");
    expect(captureThrottledOperationalError("r", error, context, { now })).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      expect(captureThrottledOperationalError("r", error, context, { now })).toBe(false);
    }
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(error, context);
  });

  it("reports again after the window with the number held back", () => {
    const error = new Error("db down");
    captureThrottledOperationalError("r", error, context, { now });
    clock += 1_000;
    captureThrottledOperationalError("r", error, context, { now });
    captureThrottledOperationalError("r", error, context, { now });
    clock += OPERATIONAL_ERROR_ALERT_INTERVAL_MS;
    expect(captureThrottledOperationalError("r", error, context, { now })).toBe(true);
    expect(monitoring.captureOperationalError).toHaveBeenLastCalledWith(error, { ...context, suppressedEvents: 2 });
    clock += OPERATIONAL_ERROR_ALERT_INTERVAL_MS;
    captureThrottledOperationalError("r", error, context, { now });
    expect(monitoring.captureOperationalError).toHaveBeenLastCalledWith(error, context);
  });

  it("keys by route and error class independently", () => {
    class Boom extends Error {
      code = "P1001";
    }
    expect(captureThrottledOperationalError("a", new Error("x"), context, { now })).toBe(true);
    expect(captureThrottledOperationalError("b", new Error("x"), context, { now })).toBe(true);
    expect(captureThrottledOperationalError("a", new Boom("x"), context, { now })).toBe(true);
    expect(captureThrottledOperationalError("a", new Boom("y"), context, { now })).toBe(false);
    expect(monitoring.captureOperationalError).toHaveBeenCalledTimes(3);
  });

  it("hands a fixed fingerprint and level on to monitoring", () => {
    const error = new Error("x");
    const capture = { fingerprint: ["fixed"], level: "error" as const };
    captureThrottledOperationalError("r", error, context, { now, capture });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(error, context, capture);
  });

  it("never throws when monitoring does", () => {
    monitoring.captureOperationalError.mockImplementationOnce(() => {
      throw new Error("sentry down");
    });
    expect(captureThrottledOperationalError("r", new Error("x"), context, { now })).toBe(false);
  });
});
