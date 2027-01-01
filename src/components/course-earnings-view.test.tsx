import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CourseEarningsCard, CourseEarningsView } from "@/components/course-earnings-view";
import type { CourseEarningItem, CourseEarnings } from "@/lib/course-earnings";

const mocks = vi.hoisted(() => ({ requireVendorContext: vi.fn(), readCourseEarnings: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorContext: mocks.requireVendorContext }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/course-earnings", () => ({ readCourseEarnings: mocks.readCourseEarnings }));

import CourseEarningsPage from "@/app/(app)/course-earnings/page";

const totals = { pendingConfirmationCents: 40_000, payableCents: 80_000, accumulatingCents: 0, disputeHeldCents: 0, paidByMerchantCents: 0, paidCents: 0, lifetimeCents: 120_000 };
const item: CourseEarningItem = {
  allocationId: "allocation-1", occurredAt: new Date("2026-07-10T04:00:00.000Z"), courseName: "合成課程", priceCents: 1_000_000,
  shareBps: 1_250, amountCents: 125_000, refundedCents: 0, currency: "TWD", status: "payable",
};
const earnings = (override: Partial<CourseEarnings> = {}): CourseEarnings => ({
  totals, minimumPayoutCents: 50_000, unpaidTeamCount: 1, items: [item], page: 1, pageSize: 20, itemCount: 1, pageCount: 1, ...override,
});
const render = (value: CourseEarnings) => renderToStaticMarkup(<CourseEarningsView earnings={value} basePath="/course-earnings" />);

describe("course earnings card and detail (A22-07)", () => {
  it("shows the accumulated amount with what is payable and pending, linking to the detail", () => {
    const html = renderToStaticMarkup(<CourseEarningsCard href="/course-earnings" totals={totals} />);
    expect(html).toContain('href="/course-earnings"');
    expect(html).toContain("課程分潤累積");
    expect(html).toContain("NT$1,200");
    expect(html).toContain("可匯款 NT$800・待確認 NT$400");
  });

  it("lists date, course, price, rate, amount and status of each sale without a wide table", () => {
    const html = render(earnings());
    for (const text of ["2026年7月10日", "合成課程", "NT$10,000", "12.5%", "NT$1,250", "可匯款"]) expect(html).toContain(text);
    expect(html).not.toContain("<table");
    expect(html).not.toMatch(/min-w-\[|overflow-x-/u);
    expect(html).toContain("grid-cols-2");
    expect(html).not.toContain("由商家付款");
    expect(html).not.toContain("退款扣回");
    expect(html).not.toContain("下一頁");
  });

  it("shows what a refund took back as a negative amount and each status in Chinese", () => {
    const statuses = ["pending_confirmation", "accumulating", "dispute_open", "paid", "paid_by_merchant", "refunded", "void"] as const;
    const html = render(earnings({ items: statuses.map((status) => ({ ...item, allocationId: status, status, refundedCents: status === "refunded" ? 125_000 : 0 })) }));
    for (const label of ["待確認", "累積中", "等待爭議結果", "已匯款", "由商家付款", "已退款", "已作廢"]) expect(html).toContain(label);
    expect(html).toContain("退款扣回 -NT$1,250");
  });

  /** The text of one total card: label, amount and hint. */
  const total = (html: string, label: string) =>
    html.match(new RegExp(`<p class="text-sm text-slate-500">${label}</p>(?:<p[^>]*>[^<]*</p>)+`, "u"))?.[0].replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
  const withTotals = (override: Partial<typeof totals>) => render(earnings({ totals: { ...totals, ...override } }));

  it("shows the accumulating balance with the minimum, without rounding it up", () => {
    expect(total(withTotals({ accumulatingCents: 49_950 }), "累積中")).toBe("累積中 NT$499.50 滿 NT$500 匯款");
    expect(total(render(earnings()), "累積中")).toBe("累積中 NT$0");
  });

  it("never calls an accumulating balance a dispute, and says what a negative one does", () => {
    const refunding = withTotals({ accumulatingCents: 60_000 });
    expect(total(refunding, "累積中")).toBe("累積中 NT$600 扣掉退款後滿 NT$500 匯款");
    expect(refunding).not.toContain("等待爭議結果</p>");
    expect(total(withTotals({ accumulatingCents: -60_000 }), "累積中")).toBe("累積中 -NT$600 之後的分潤會先扣回 NT$600");
  });

  it("says the minimum is per team when more than one team holds unpaid months (A23)", () => {
    // 600 payable in one team and 200 accumulating in another: the 200 waits for its own team's minimum.
    const twoTeams = render(earnings({ totals: { ...totals, payableCents: 60_000, accumulatingCents: 20_000 }, unpaidTeamCount: 2 }));
    expect(total(twoTeams, "累積中")).toBe("累積中 NT$200 每個團隊分開累積，各滿 NT$500 匯款");
    // Two teams under the minimum can add up to more than it without anything being refunded.
    expect(total(render(earnings({ totals: { ...totals, accumulatingCents: 60_000 }, unpaidTeamCount: 2 })), "累積中")).toBe("累積中 NT$600 每個團隊分開累積，各滿 NT$500 匯款");
    expect(total(render(earnings({ totals: { ...totals, accumulatingCents: -60_000 }, unpaidTeamCount: 2 })), "累積中")).toBe("累積中 -NT$600 之後的分潤會先扣回 NT$600");
  });

  it("shows money held for a dispute in its own card, only when there is some", () => {
    const held = withTotals({ accumulatingCents: 10_000, disputeHeldCents: 80_000 });
    expect(total(held, "等待爭議結果")).toBe("等待爭議結果 NT$800");
    expect(total(held, "累積中")).toBe("累積中 NT$100 滿 NT$500 匯款");
    expect(total(render(earnings()), "等待爭議結果")).toBeUndefined();
  });

  it("shows the merchant-paid total only when there is one, the empty state, and page links", () => {
    expect(render(earnings({ totals: { ...totals, paidByMerchantCents: 100 } }))).toContain("由商家付款");
    expect(render(earnings({ items: [], itemCount: 0 }))).toContain("還沒有課程分潤");
    const html = render(earnings({ page: 2, pageCount: 3 }));
    expect(html).toContain('href="/course-earnings?page=1"');
    expect(html).toContain('href="/course-earnings?page=3"');
  });
});

describe("/course-earnings page", () => {
  const vendor = { id: "vendor-1", betaFeatureGrants: ["courses"] };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireVendorContext.mockResolvedValue({ auth: { member: { id: "member-1", role: "admin" } }, vendor });
    mocks.readCourseEarnings.mockResolvedValue(earnings());
  });

  it("reads only the signed-in member of the current merchant, whatever the address says", async () => {
    const searchParams = Promise.resolve({ page: "2", vendorMemberId: "member-other", vendorId: "vendor-other" });
    renderToStaticMarkup(await CourseEarningsPage({ searchParams }));
    expect(mocks.readCourseEarnings).toHaveBeenCalledExactlyOnceWith({}, { vendorId: "vendor-1", vendorMemberId: "member-1", page: 2 });
  });

  it("is a 404 while the courses module is closed", async () => {
    mocks.requireVendorContext.mockResolvedValue({ auth: { member: { id: "member-1", role: "admin" } }, vendor: { id: "vendor-1", betaFeatureGrants: [] } });
    await expect(CourseEarningsPage({})).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(mocks.readCourseEarnings).not.toHaveBeenCalled();
  });
});
