import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn() }));

vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));

import { requireFinanceAdminStepUp } from "./finance-step-up";
import { STEP_UP_MFA_MAX_AGE_MINUTES } from "./recent-mfa";
import { SERVER_CLOCK_SKEW_MS } from "./server-clock-skew";

const NOW = new Date("2026-12-04T03:00:00.000Z");
const NEXT = "/admin/billing/settlements";
const VERIFY = `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(NEXT)}`;

function finance(mfaVerifiedAt: Date | null, mfaFactor: unknown = { id: "factor-admin" }) {
  return {
    user: { id: "admin-1", mfaFactor },
    session: { id: "session-admin", mfaVerifiedAt },
    vendor: null,
    member: { id: "admin-1", role: "platform_admin" },
    isPlatformAdmin: true,
  };
}

function verifiedAgo(ms: number) {
  return new Date(NOW.getTime() - ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.requireFinanceAdmin.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("requireFinanceAdminStepUp (A9-a)", () => {
  it("keeps the shared 15-minute window (D-29) and the shared 60s clock skew", () => {
    expect(STEP_UP_MFA_MAX_AGE_MINUTES).toBe(15);
    expect(SERVER_CLOCK_SKEW_MS).toBe(60_000);
  });

  it.each([
    ["verified just now", 0],
    ["verified 14 minutes ago", 14 * 60_000],
    ["verified exactly 15 minutes ago (inclusive edge)", 15 * 60_000],
    ["stamped 59 seconds in the future (inside the clock skew)", -59_000],
    ["stamped exactly at the clock skew edge", -SERVER_CLOCK_SKEW_MS],
  ])("passes and returns the finance context when %s", async (_label, ageMs) => {
    const context = finance(verifiedAgo(ageMs));
    mocks.requireFinanceAdmin.mockResolvedValue(context);
    await expect(requireFinanceAdminStepUp(NEXT)).resolves.toBe(context);
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    ["verified 15 minutes and 1 ms ago", 15 * 60_000 + 1],
    ["verified 16 minutes ago", 16 * 60_000],
    ["stamped 61 seconds in the future (beyond the clock skew)", -61_000],
    ["stamped one ms past the clock skew edge", -SERVER_CLOCK_SKEW_MS - 1],
  ])("sends the operator to /mfa/verify with a return path when %s", async (_label, ageMs) => {
    mocks.requireFinanceAdmin.mockResolvedValue(finance(verifiedAgo(ageMs)));
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow(VERIFY);
  });

  it("fails closed on a session that was never verified or has an invalid stamp", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue(finance(null));
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow(VERIFY);
    mocks.requireFinanceAdmin.mockResolvedValue(finance(new Date(Number.NaN)));
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow(VERIFY);
    mocks.requireFinanceAdmin.mockResolvedValue({ ...finance(null), session: null });
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow(VERIFY);
  });

  it("sends an account without a factor to setup instead of verify", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue(finance(verifiedAgo(0), null));
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow(
      `redirect:/mfa/setup?reason=step_up&next=${encodeURIComponent(NEXT)}`,
    );
  });

  it("lets the platform-admin guard reject first, so a merchant never reaches the step-up", async () => {
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(requireFinanceAdminStepUp(NEXT)).rejects.toThrow("redirect:/dashboard");
  });

  it("drops an external return path instead of redirecting off-site", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue(finance(verifiedAgo(16 * 60_000)));
    await expect(requireFinanceAdminStepUp("https://evil.example/admin")).rejects.toThrow(
      /^redirect:\/mfa\/verify\?reason=step_up$/u,
    );
  });
});
