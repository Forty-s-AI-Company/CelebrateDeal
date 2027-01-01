import { beforeEach, describe, expect, it, vi } from "vitest";

// The money rules run on PostgreSQL in src/lib/course-settlement.db.test.ts; here only what the action accepts and answers.
const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireFinanceAdminStepUp: vi.fn(),
  payCoursePromoter: vi.fn(),
  voidCoursePromoter: vi.fn(),
  transaction: vi.fn(),
  redirect: vi.fn((path: string) => { throw new Error(`redirect:${path}`); }),
  CoursePromoterPayoutError: class extends Error { constructor(readonly code: string) { super(code); } },
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: mocks.requireFinanceAdminStepUp }));
vi.mock("@/lib/course-promoter-payout", () => ({
  CoursePromoterPayoutError: mocks.CoursePromoterPayoutError, payCoursePromoter: mocks.payCoursePromoter, voidCoursePromoter: mocks.voidCoursePromoter,
}));
vi.mock("@/lib/db", () => ({ getDb: () => ({ $transaction: mocks.transaction }) }));
vi.mock("@/lib/audit", () => ({ requestAuditMeta: vi.fn(async () => ({ ipAddress: "198.51.100.7", userAgent: "synthetic-browser" })) }));

import { recordCoursePayoutOutcomeAction } from "./course-payout-actions";

const PAGE = "redirect:/admin/billing/course-payouts";
const tx = { name: "transaction" };

function formData(values: Record<string, string | string[]> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ membershipId: "membership-g", payoutId: ["payout-1", "payout-2", "payout-1"], status: "paid", outcomeReference: " wire-1 ", ...values })) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(key, item);
  }
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdminStepUp.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" } });
  mocks.transaction.mockImplementation(async (callback: (client: unknown) => Promise<unknown>) => callback(tx));
});

describe("recordCoursePayoutOutcomeAction", () => {
  it("records a transfer or a void in one Serializable transaction, as the finance admin", async () => {
    const outcome = { membershipId: "membership-g", payoutIds: ["payout-1", "payout-2"], actor: { id: "finance-1", role: "finance_admin" }, request: { ipAddress: "198.51.100.7", userAgent: "synthetic-browser" } };
    await expect(recordCoursePayoutOutcomeAction(formData())).rejects.toThrow(new RegExp(`${PAGE}$`, "u"));
    expect(mocks.requireFinanceAdminStepUp).toHaveBeenCalledExactlyOnceWith("/admin/billing/course-payouts");
    expect(mocks.payCoursePromoter).toHaveBeenCalledExactlyOnceWith(tx, { ...outcome, reference: "wire-1" });
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    await expect(recordCoursePayoutOutcomeAction(formData({ status: "void", outcomeReason: "帳號不符" }))).rejects.toThrow(new RegExp(`${PAGE}$`, "u"));
    expect(mocks.voidCoursePromoter).toHaveBeenCalledExactlyOnceWith(tx, { ...outcome, reason: "帳號不符" });
  });

  it.each([
    ["no reference", { outcomeReference: " " }],
    ["a reference that is too long", { outcomeReference: "x".repeat(201) }],
    ["a void without a reason", { status: "void" }],
    ["another status", { status: "pending" }],
    ["no student", { membershipId: "" }],
    ["no rows", { payoutId: [] }],
    ["an oversized row id", { payoutId: ["x".repeat(201)] }],
    ["too many rows", { payoutId: Array.from({ length: 501 }, (_, index) => `payout-${index}`) }],
  ])("refuses %s before it opens a transaction", async (_label, values) => {
    await expect(recordCoursePayoutOutcomeAction(formData(values))).rejects.toThrow(`${PAGE}?error=invalid_outcome`);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("answers a refusal and a conflict that survives the retries, and lets any other error through", async () => {
    mocks.payCoursePromoter.mockRejectedValueOnce(new mocks.CoursePromoterPayoutError("below_minimum"));
    await expect(recordCoursePayoutOutcomeAction(formData())).rejects.toThrow(`${PAGE}?error=below_minimum`);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    mocks.transaction.mockRejectedValue(Object.assign(new Error("write conflict"), { code: "P2034" }));
    await expect(recordCoursePayoutOutcomeAction(formData())).rejects.toThrow(`${PAGE}?error=conflict`);
    expect(mocks.transaction).toHaveBeenCalledTimes(4);
    mocks.transaction.mockRejectedValue(new Error("database is gone"));
    await expect(recordCoursePayoutOutcomeAction(formData())).rejects.toThrow("database is gone");
  });

  it("does nothing without a recent MFA step-up", async () => {
    mocks.requireFinanceAdminStepUp.mockRejectedValueOnce(new Error("redirect:/mfa"));
    await expect(recordCoursePayoutOutcomeAction(formData())).rejects.toThrow("redirect:/mfa");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
