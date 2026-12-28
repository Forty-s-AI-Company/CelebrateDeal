import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/platform-referral-actions", () => ({ claimPlatformReferralCodeAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="csrfToken" value="csrf-test" /> }));

import { PlatformReferralProgramView, platformReferralLink } from "./platform-referral-program-view";
import type { PlatformReferralDashboard } from "@/lib/platform-referral-self-serve";
import type { PlatformReferralLevel } from "@/lib/platform-referral-tier";

const emptyDashboard: PlatformReferralDashboard = {
  code: null,
  level: null,
  referredVendorCount: 0,
  paidVendorCount: 0,
  totals: { recorded: 0, processing: 0, paid: 0, reversed: 0 },
  otherCurrencyCommissionCount: 0,
  commissionCount: 0,
  rows: [],
};

const code = { id: "code-1", code: "k7p3mx9qrt", commissionRateBps: 2000, isActive: true, createdAt: new Date("2026-12-19T00:00:00Z") };

const novice: PlatformReferralLevel = {
  monthKey: "2026-12", tier: "novice", payingVendorCount: 2, currentPayingVendorCount: 3, commissionRateBps: 2_000, discountBps: 500, negotiated: false, nextMonthCommissionRateBps: null,
};
const withLevel = (level: Partial<PlatformReferralLevel>) => renderToStaticMarkup(
  <PlatformReferralProgramView dashboard={{ ...emptyDashboard, code, level: { ...novice, ...level } }} appUrl="https://app.example.test" />,
);

describe("the referrer's level (A21-10)", () => {
  it("shows the level, paying merchants, both rates and how far the next level is", () => {
    const html = withLevel({});
    expect(html).toContain("我的推薦等級");
    expect(html).toContain("2026 年 12 月的等級");
    expect(html).toContain("新手");
    expect(html).toContain("3 家");
    expect(html).toContain("95 折");
    expect(html).toContain("再 7 家付費商家可升到「進階」。");
    for (const text of ["0～9 家", "10～29 家", "30～99 家", "100 家以上", "92 折", "9 折", "22%", "25%", "30%"]) expect(html).toContain(text);
    expect(html).toContain("目前佣金只記帳");
  });

  it("says what the next month brings when the number already reached another level", () => {
    expect(withLevel({ currentPayingVendorCount: 12 })).toContain("以目前的人數，下個月會是「進階」。再 18 家付費商家可升到「高手」。");
    expect(withLevel({ tier: "advanced", currentPayingVendorCount: 9 })).toContain("以目前的人數，下個月會是「新手」。再 1 家付費商家可升到「進階」。");
    expect(withLevel({ tier: "master", currentPayingVendorCount: 120 })).toContain("你已達到最高等級的人數。");
  });

  it("shows agreed rates instead of a level, and the commission rate that starts next month", () => {
    const html = withLevel({ negotiated: true, discountBps: 1_200, nextMonthCommissionRateBps: 3_500 });
    expect(html).toContain("個別約定");
    expect(html).toContain("88 折");
    expect(html).toContain("下個月 1 日起，你的佣金比例是 35%。");
    expect(html).not.toContain("可升到");
    expect(html).not.toContain("（目前等級）");
  });

  it("uses this month's rate in the explanation, not the one stored on the code", () => {
    const html = withLevel({ tier: "advanced", commissionRateBps: 2_200 });
    expect(html).toContain("當月佣金比例（這個月是 22%）");
    expect(html).not.toContain("這個月是 20%");
  });
});

describe("PlatformReferralProgramView", () => {
  it("offers a button to get the code when the user has none", () => {
    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={emptyDashboard} appUrl="https://app.example.test" />);

    expect(html).toContain("推薦朋友");
    expect(html).toContain("取得我的推薦連結");
    expect(html).toContain('name="csrfToken"');
    // Plain wording that promises no payout (m-6, n-1).
    expect(html).toContain("目前佣金只記帳。是否撥款與撥款方式，平台確認後會另行公告，正式撥款前會請你同意推薦條款。");
    // Renewal commissions (step 2): every monthly fee earns, in plain words.
    expect(html).toContain("朋友每個月付月費，系統每個月都會替你記一筆佣金。");
    expect(html).not.toContain("續費佣金之後開放");
    expect(html).not.toMatch(/就能得到|撥款方式與時間確定後/u);
    expect(html).toContain("看不到你的姓名");
    expect(html).toContain("還沒有佣金");
    // Only the CSRF token is posted; no owner, code or rate field.
    expect(html).not.toMatch(/name="(ownerUserId|userId|codeId|commissionRateBps)"/u);
  });

  it("shows the link, the rate, totals and details without identifying the referred merchants", () => {
    const dashboard: PlatformReferralDashboard = {
      code,
      level: { ...novice, monthKey: "2027-01" },
      referredVendorCount: 3,
      paidVendorCount: 2,
      totals: { recorded: 2_600, processing: 700, paid: 1_500, reversed: 3_400 },
      otherCurrencyCommissionCount: 0,
      commissionCount: 3,
      rows: [
        { id: "c1", kind: "renewal", monthKey: "2026-12", serviceMonthKey: "2026-11", currency: "TWD", originalCents: 1_000, netCents: 600, reversedCents: 400, status: "recorded", partiallyReversed: true, disputeOpen: true },
        { id: "c2", kind: "renewal", monthKey: "2026-11", serviceMonthKey: "2026-10", currency: "TWD", originalCents: 3_000, netCents: 0, reversedCents: 3_000, status: "reversed", partiallyReversed: false, disputeOpen: false },
        { id: "c4", kind: "plan_change", monthKey: "2026-10", serviceMonthKey: "2026-10", currency: "TWD", originalCents: 900, netCents: 900, reversedCents: 0, status: "recorded", partiallyReversed: false, disputeOpen: false },
        { id: "c3", kind: "first_payment", monthKey: "2026-10", serviceMonthKey: "2026-10", currency: "TWD", originalCents: 1_500, netCents: 1_500, reversedCents: 0, status: "paid", partiallyReversed: false, disputeOpen: false },
      ],
    };

    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={dashboard} appUrl="https://app.example.test" status="code_ready" />);

    expect(html).toContain("https://app.example.test/r/k7p3mx9qrt");
    expect(html).toContain("複製連結");
    expect(html).toContain("20%");
    expect(html).toContain("你的推薦連結已準備好");
    expect(html).toContain("NT$26");
    expect(html).toContain("NT$34");
    // Each row shows the month whose fee earned it, not the month it was recorded in (review NIT-1).
    expect(html).toContain("2026 年 11 月");
    expect(html).toContain("2026 年 10 月");
    expect(html).not.toContain("2026 年 12 月");
    expect(html).toContain("原 NT$10，已扣回 NT$4");
    expect(html).toContain("已沖回");
    expect(html).toContain("已撥款");
    expect(html).toContain("拒付處理中");
    expect(html).toContain("這個月的月費");
    expect(html).toContain("第一次付款");
    expect(html).toContain("換方案付款");
    expect(html).toContain("朋友實際付的金額 × 當月佣金比例（這個月是 20%）");
    expect(html).toContain("超量使用費、服務費與稅金不計入");
    expect(html).toContain("在同一個瀏覽器註冊或登入");
    expect(html).not.toContain("取得我的推薦連結");
    expect(html).not.toContain("其他幣別");
    expect(html).not.toMatch(/@|電話：|Email：/u);
  });

  it("tells the user when their code was deactivated, without a 'ready' message (n-5)", () => {
    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={{ ...emptyDashboard, code: { ...code, isActive: false } }} appUrl="https://app.example.test" status="code_ready" />);

    expect(html).toContain("你的推薦連結已停用");
    expect(html).not.toContain("已準備好");
    expect(html).not.toContain("/r/k7p3mx9qrt");
    expect(html).not.toContain("取得我的推薦連結");
  });

  it("keeps other currencies out of the TWD totals and says so (n-2)", () => {
    const html = renderToStaticMarkup(<PlatformReferralProgramView dashboard={{
      ...emptyDashboard,
      code,
      otherCurrencyCommissionCount: 1,
      commissionCount: 1,
      rows: [{ id: "usd-1", kind: "first_payment", monthKey: "2026-12", serviceMonthKey: "2026-12", currency: "USD", originalCents: 500, netCents: 500, reversedCents: 0, status: "recorded", partiallyReversed: false, disputeOpen: false }],
    }} appUrl="https://app.example.test" />);

    expect(html).toContain("另有 1 筆其他幣別的佣金沒有計入");
    expect(html).toContain("非台幣，未計入上方累計");
  });

  it("builds the link on the canonical app URL and escapes the code", () => {
    expect(platformReferralLink("https://app.example.test/", "abc")).toBe("https://app.example.test/r/abc");
    expect(platformReferralLink("https://app.example.test", "a/b")).toBe("https://app.example.test/r/a%2Fb");
  });
});
