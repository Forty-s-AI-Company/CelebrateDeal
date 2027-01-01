import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireFinanceAdmin: vi.fn(),
  readPromoterBalances: vi.fn(),
  coursePayoutFindMany: vi.fn(),
  teamMembershipFindMany: vi.fn(),
  recordCoursePayoutOutcomeAction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/course-promoter-balance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/course-promoter-balance")>()), readPromoterBalances: mocks.readPromoterBalances,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({ coursePayout: { findMany: mocks.coursePayoutFindMany }, teamMembership: { findMany: mocks.teamMembershipFindMany } }),
}));
vi.mock("@/app/actions/course-payout-actions", () => ({
  recordCoursePayoutOutcomeAction: mocks.recordCoursePayoutOutcomeAction,
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import AdminCoursePayoutsPage from "./page";

const person = (label: string) => ({
  team: { name: "推廣團隊", vendor: { name: "課程商家" } }, vendorMember: { user: { name: `學生${label}`, email: `${label.toLowerCase()}@example.test` } },
});
const balance = (label: string, amounts: number[], state: string, openDeductionCents = 0) => ({
  vendorId: "vendor-1", membershipId: `membership-${label}`, state, openDeductionCents,
  unpaidCents: amounts.reduce((sum, amount) => sum + amount, 0),
  payouts: amounts.map((finalAmountCents, index) => ({ id: `payout-${label}-${index}`, monthKey: `2026-0${index + 6}`, finalAmountCents })),
});
const recorded = (id: string, status: string, overrides: Record<string, unknown>) => ({
  id, monthKey: "2026-05", status, finalAmountCents: 70_000, outcomeReference: null, outcomeReason: null, paidAt: null, vendor: { name: "課程商家" }, recipient: person("舊"), ...overrides,
});

const render = async (error?: string) => renderToStaticMarkup(await AdminCoursePayoutsPage({ searchParams: Promise.resolve(error ? { error } : {}) }));
const cardOf = (html: string, label: string) => html.split('data-testid="course-promoter-balance"').find((part) => part.includes(`學生${label}`))!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-admin" } });
  mocks.readPromoterBalances.mockResolvedValue([
    balance("A", [30_000, 40_000], "payable"),
    balance("B", [20_000], "accumulating"),
    balance("C", [90_000], "dispute_open", -10_000),
    balance("D", [-5_000], "accumulating"),
    balance("E", [5_000, -5_000], "accumulating"),
  ]);
  mocks.teamMembershipFindMany.mockResolvedValue(["A", "B", "C", "D"].map((label) => ({ id: `membership-${label}`, ...person(label) })));
  mocks.coursePayoutFindMany.mockResolvedValue([
    recorded("paid", "paid", { outcomeReference: "wire-2026-05" }),
    recorded("void", "void", { outcomeReason: "帳號不符" }),
  ]);
});

describe("platform course payout page (A22-06)", () => {
  it("offers one transfer per student only when it can be paid, with every month it covers", async () => {
    const html = await render();
    expect(mocks.requireFinanceAdmin).toHaveBeenCalledExactlyOnceWith();
    expect(html.match(/data-testid="course-promoter-balance"/gu)).toHaveLength(4);

    const payable = cardOf(html, "A");
    expect(payable).toContain("$700");
    expect(payable).toContain("可匯款");
    expect(payable).toContain("課程商家 · 推廣團隊");
    // Both forms post the student and exactly the rows shown.
    expect(payable.match(/name="membershipId" value="membership-A"/gu)).toHaveLength(2);
    expect(payable.match(/name="payoutId" value="payout-A-[01]"/gu)).toHaveLength(4);
    expect(payable).toContain("記錄已匯款");

    expect(cardOf(html, "B")).toContain("累積中，未滿 NT$500");
    // A23: the minimum is per team membership (readPromoterBalances), so the page must not say "per student".
    expect(html).toContain("每位學生在每個推廣團隊分開累積，滿 NT$500 才匯款；同一位學生參加兩個團隊，會分成兩張卡片、兩筆匯款。");
    expect(html).not.toContain("每位學生累積滿");
    expect(html).toMatch(/可匯款筆數<\/p><p[^>]*>1</u);
    expect(cardOf(html, "C")).toContain("拒付處理中");
    expect(cardOf(html, "C")).toContain("之後要扣的退款 NT$100");
    for (const label of ["B", "C", "D"]) expect(cardOf(html, label)).not.toContain("記錄已匯款");
    expect(cardOf(html, "D").split("已處理")[0]).not.toContain("<form");
    // Irreversible outcomes ask first, so the server HTML keeps them disabled until the page can ask.
    expect(html.match(/<button[^>]* disabled=""/gu)).toHaveLength(html.match(/<button/gu)!.length);
  });

  it("lists only what the platform recorded for students", async () => {
    const html = await render();
    expect(mocks.coursePayoutFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { recipientRole: "promoter", payer: "platform", status: { in: ["paid", "void"] } }, take: 100,
    }));
    expect(html).toContain("wire-2026-05");
    expect(html).toContain("帳號不符");
  });

  it("explains a refusal without reflecting raw input, and says when nothing is owed", async () => {
    mocks.readPromoterBalances.mockResolvedValue([]);
    mocks.coursePayoutFindMany.mockResolvedValue([]);
    const unknown = await render("raw-provider-error");
    expect(unknown).toContain('role="alert"');
    expect(unknown).toContain("課程出款操作未完成");
    expect(unknown).not.toContain("raw-provider-error");
    expect(unknown).toContain("目前沒有要付給學生的分潤");
    expect(unknown).not.toContain("<form");
    await expect(render("below_minimum")).resolves.toContain("未滿 NT$500，沒有記錄付款");
    await expect(render("dispute_open")).resolves.toContain("拒付還沒有結果");
    await expect(render("conflict")).resolves.toContain("資料已經更新");
    await expect(render("sole_share")).resolves.toContain("不能作廢");
  });
});
