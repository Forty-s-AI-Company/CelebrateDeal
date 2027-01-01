import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ payoutFindMany: vi.fn(), buttons: [] as Array<{ label: unknown; confirmMessage?: string }> }));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: vi.fn() }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ platformReferralPayout: { findMany: mocks.payoutFindMany }, platformReferralCode: { findMany: async () => [] }, $queryRaw: async () => [{ total: 0 }] }),
}));
vi.mock("@/app/actions/platform-referral-payout-actions", () => ({
  createPlatformReferralPayoutBatchAction: vi.fn(), recordPlatformReferralPayoutOutcomeAction: vi.fn(), recalculatePlatformReferralPayoutAction: vi.fn(),
  setPlatformReferralCodeActiveAction: vi.fn(), setPlatformReferralVendorStopAction: vi.fn(),
}));
vi.mock("@/lib/platform-referral-payout", () => ({ listPlatformReferralPayoutDifferences: async () => [] }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
// The confirmation text is not part of the server HTML, so it is read from the button's props.
vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children, confirmMessage }: { children: unknown; confirmMessage?: string }) => {
    mocks.buttons.push({ label: children, confirmMessage });
    return null;
  },
}));

import AdminPlatformReferralPayoutsPage from "./page";

describe("voiding a platform referral payout that carries an earlier month's difference (A22-05)", () => {
  it.each(["pending", "batched"])("says that the carried amount of a %s payout comes back, and only when there is one", async (status) => {
    const voidMessage = async (adjustmentAmountCents: number) => {
      mocks.buttons.length = 0;
      mocks.payoutFindMany.mockResolvedValue([{
        id: "payout-1", monthKey: "2026-07", createdAt: new Date("2026-08-01T00:00:00.000Z"), owner: { name: "推薦人", email: "owner@example.test" }, status,
        commissionAmountCents: 1_000, adjustmentAmountCents, finalAmountCents: 1_000 + adjustmentAmountCents, outcomeReference: null, outcomeReason: null, payoutBatch: null,
      }]);
      renderToStaticMarkup(await AdminPlatformReferralPayoutsPage({ searchParams: Promise.resolve({}) }));
      return mocks.buttons.find((button) => button.label === "記錄作廢")?.confirmMessage;
    };
    expect(await voidMessage(70_000)).toMatch(/其中補前期差額 NT\$700 會在下次建立批次時再出現。$/u);
    expect(await voidMessage(0)).toMatch(/確認作廢/u);
    expect(await voidMessage(0)).not.toContain("補前期差額");
  });
});
