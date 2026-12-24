import { captureOperationalError } from "@/lib/monitoring";

/** At most one monitoring event per route and error class in this window, per instance. */
export const OPERATIONAL_ERROR_ALERT_INTERVAL_MS = 10_000;
const MAX_TRACKED_KEYS = 200;

type ThrottleState = { lastAt: number; suppressed: number };

const states = new Map<string, ThrottleState>();

function errorClass(error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  // Only a bounded shape becomes part of the key; it is never sent anywhere.
  return `${name.slice(0, 64)}:${/^[A-Z0-9_]{1,32}$/u.test(code) ? code : ""}`;
}

/**
 * A13-04: `captureOperationalError` for a hot path that a client retries (for
 * example the viewer's admission renewal during a database outage). Per
 * instance, the same route and error class reports at most once every
 * `intervalMs`; the others are only counted, and the next report carries how
 * many were held back as `suppressedEvents`. `capture` is handed to
 * `captureOperationalError` as is (fingerprint, level). Returns whether this call
 * reported. Never throws, so it cannot change the caller's response.
 */
export function captureThrottledOperationalError(
  route: string,
  error: unknown,
  context: Record<string, unknown>,
  options: { intervalMs?: number; now?: () => number; capture?: Parameters<typeof captureOperationalError>[2] } = {},
): boolean {
  try {
    const now = (options.now ?? Date.now)();
    const intervalMs = options.intervalMs ?? OPERATIONAL_ERROR_ALERT_INTERVAL_MS;
    const key = `${route}|${errorClass(error)}`;
    let state = states.get(key);
    if (!state) {
      if (states.size >= MAX_TRACKED_KEYS) states.clear();
      state = { lastAt: Number.NEGATIVE_INFINITY, suppressed: 0 };
      states.set(key, state);
    }
    if (now - state.lastAt < intervalMs) {
      state.suppressed += 1;
      return false;
    }
    const suppressedEvents = state.suppressed;
    state.lastAt = now;
    state.suppressed = 0;
    const reported = suppressedEvents > 0 ? { ...context, suppressedEvents } : context;
    if (options.capture) captureOperationalError(error, reported, options.capture);
    else captureOperationalError(error, reported);
    return true;
  } catch {
    // Monitoring is best effort.
    return false;
  }
}

export function resetOperationalErrorThrottleForTests() {
  states.clear();
}
