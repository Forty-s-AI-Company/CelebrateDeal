import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/platform-referral-actions", () => ({ claimPlatformReferralCodeAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="csrfToken" value="csrf-test" /> }));

import { PlatformReferralProgramView, platformReferralLink } from "./platform-referral-program-view";
import type { PlatformReferralDashboard } from "@/lib/platform-referral-self-serve";

const emptyDashboard: PlatformReferralDashboard = {
  code: null,
  referredVendorCount: 0,
  paidVendorCount: 0,
  totals: { recorded: 0, processing: 0, paid: 0, reversed: 0 },
  commissionCount: 0,
  rows: [],
};

const code = { id: "code-1", code: "k7p3mx9qrt", commissionRateBps: 2000, isActive: true, createdAt: new Date("2026-12-19T00:00:00Z") };

describe("PlatformReferralProgramView", () => {
  it("offers a button to get the code when the user has none", () => {
    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={emptyDashboard} appUrl="https://app.example.test" />);

    expect(html).toContain("推薦朋友");
    expect(html).toContain("取得我的推薦連結");
    expect(html).toContain('name="csrfToken"');
    expect(html).toContain("目前推薦佣金只先記帳，還不會撥款");
    expect(html).toContain("還沒有佣金");
    // Only the CSRF token is posted; no owner, code or rate field.
    expect(html).not.toMatch(/name="(ownerUserId|userId|codeId|commissionRateBps)"/u);
  });

  it("shows the link, the rate, totals and details without identifying the referred merchants", () => {
    const dashboard: PlatformReferralDashboard = {
      code,
      referredVendorCount: 3,
      paidVendorCount: 2,
      totals: { recorded: 2_600, processing: 700, paid: 1_500, reversed: 3_400 },
      commissionCount: 3,
      rows: [
        { id: "c1", monthKey: "2026-12", currency: "TWD", originalCents: 1_000, netCents: 600, reversedCents: 400, status: "recorded", partiallyReversed: true },
        { id: "c2", monthKey: "2026-11", currency: "TWD", originalCents: 3_000, netCents: 0, reversedCents: 3_000, status: "reversed", partiallyReversed: false },
        { id: "c3", monthKey: "2026-10", currency: "TWD", originalCents: 1_500, netCents: 1_500, reversedCents: 0, status: "paid", partiallyReversed: false },
      ],
    };

    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={dashboard} appUrl="https://app.example.test" status="code_ready" />);

    expect(html).toContain("https://app.example.test/r/k7p3mx9qrt");
    expect(html).toContain("複製連結");
    expect(html).toContain("20%");
    expect(html).toContain("你的推薦連結已準備好");
    expect(html).toContain("NT$26");
    expect(html).toContain("NT$34");
    expect(html).toContain("2026 年 12 月");
    expect(html).toContain("原 NT$10，已扣回 NT$4");
    expect(html).toContain("已沖回");
    expect(html).toContain("已撥款");
    expect(html).not.toContain("取得我的推薦連結");
    expect(html).not.toMatch(/@|電話：|Email：/u);
  });

  it("tells the user when their code was deactivated", () => {
    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={{ ...emptyDashboard, code: { ...code, isActive: false } }} appUrl="https://app.example.test" />);

    expect(html).toContain("你的推薦連結已停用");
    expect(html).not.toContain("/r/k7p3mx9qrt");
    expect(html).not.toContain("取得我的推薦連結");
  });

  it("builds the link on the canonical app URL and escapes the code", () => {
    expect(platformReferralLink("https://app.example.test/", "abc")).toBe("https://app.example.test/r/abc");
    expect(platformReferralLink("https://app.example.test", "a/b")).toBe("https://app.example.test/r/a%2Fb");
  });
});
