// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardLivePerformance } from "@/lib/dashboard-overview-read-model";
import type { DashboardDetailsData } from "./dashboard-details";
import DashboardDetailsContent, { liveChartRows } from "./dashboard-details-view";
import { CONVERSION_OVER_CEILING_LABEL, conversionPercent, formatRankingMetric, rankLives } from "./dashboard-live-ranking";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

function live(index: number, values: Partial<DashboardLivePerformance> = {}): DashboardLivePerformance {
  return {
    id: `live-${index}`,
    title: `合成直播第 ${index} 場`,
    projectId: null,
    scheduledAt: new Date(Date.UTC(2026, 11, 15 - index, 12)),
    registrations: 10,
    views: 20,
    paidOrders: 0,
    revenueCents: 0,
    ...values,
  };
}

function data(overrides: Partial<DashboardDetailsData> = {}): DashboardDetailsData {
  return {
    now: new Date("2026-12-16T00:00:00.000Z"),
    livePerformance: [
      live(1, { paidOrders: 2, revenueCents: 300_000, registrations: 40 }),
      live(2, { paidOrders: 5, revenueCents: 100_000, registrations: 10 }),
      live(3, { paidOrders: 1, revenueCents: 900_000, registrations: 50 }),
      live(4),
    ],
    registrationSources: { promo: 3, utm: 1, direct: 6 },
    upcomingLives: [],
    affiliates: [{ code: "KOL-A", name: "合成夥伴", _count: { clicks: 5 } }],
    usageLimit: { creditsUsed: 3_600, creditsLimit: 10_000, billingPlan: { name: "Growth" } },
    scopeProjectId: null,
    isManager: true,
    ...overrides,
  };
}

async function render(value: DashboardDetailsData) {
  await act(async () => { root.render(<DashboardDetailsContent data={value} />); });
}

const rankedTitles = () => [...container.querySelectorAll("ol[aria-label^='依'] li")].map((item) => item.querySelector(".truncate")?.textContent);

describe("dashboard details view", () => {
  it("renders the two charts, the ranking, upcoming lives, affiliate summary and usage with units", async () => {
    await render(data());
    const headings = [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
    expect(headings).toEqual(["各場報名、觀看與下單", "報名來源佔比", "成效排行 TOP 5", "即將開播", "聯盟來源摘要", "用量 / 配額"]);
    expect(container.textContent).toContain("近 30 天");
    expect(container.textContent).toContain("3,600 點");
    expect(container.textContent).toContain("共 10,000 點");
    expect(container.textContent).toContain("已用 36%，剩餘 6,400 點");
    expect(container.textContent).toContain("目前沒有排定中的直播");
    expect(container.querySelector("a[href='/lives']")?.textContent).toBe("查看全部直播");
  });

  it("ranks by orders by default and switches with the pill toggle", async () => {
    await render(data());
    expect(rankedTitles()).toEqual(["合成直播第 2 場", "合成直播第 1 場", "合成直播第 3 場"]);
    expect(container.querySelector("a[href='/lives/live-2/analytics']")).not.toBeNull();

    const revenue = [...container.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((button) => button.textContent === "營收")!;
    await act(async () => { revenue.click(); });
    expect(rankedTitles()).toEqual(["合成直播第 3 場", "合成直播第 1 場", "合成直播第 2 場"]);
    expect(container.textContent).toContain("NT$9,000");

    const conversion = [...container.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((button) => button.textContent === "報名轉換率")!;
    await act(async () => { conversion.click(); });
    expect(rankedTitles()).toEqual(["合成直播第 2 場", "合成直播第 1 場", "合成直播第 3 場"]);
    expect(container.textContent).toContain("50%");
  });

  it("links only lives of the selected project; other projects and unattached lives stay plain text (no 404)", async () => {
    const lives = [
      live(1, { paidOrders: 3, projectId: "project-a" }),
      live(2, { paidOrders: 2, projectId: "project-b" }),
      live(3, { paidOrders: 1, projectId: null }),
    ];
    await render(data({ livePerformance: lives, scopeProjectId: "project-a" }));
    expect(rankedTitles()).toEqual(["合成直播第 1 場", "合成直播第 2 場", "合成直播第 3 場"]);
    expect(container.querySelector("a[href='/lives/live-1/analytics']")).not.toBeNull();
    expect(container.querySelector("a[href='/lives/live-2/analytics']")).toBeNull();
    expect(container.querySelector("a[href='/lives/live-3/analytics']")).toBeNull();
  });

  it("keeps every ranking link when no project is selected (all-projects overview or legacy account)", async () => {
    const lives = [live(1, { paidOrders: 3, projectId: "project-a" }), live(2, { paidOrders: 2, projectId: null })];
    await render(data({ livePerformance: lives, scopeProjectId: null }));
    expect(container.querySelector("a[href='/lives/live-1/analytics']")).not.toBeNull();
    expect(container.querySelector("a[href='/lives/live-2/analytics']")).not.toBeNull();
  });

  it("does not link ranking rows for members without live management", async () => {
    await render(data({ isManager: false }));
    expect(container.querySelector("a[href^='/lives/']")).toBeNull();
    expect(container.querySelector("a[href='/lives']")).toBeNull();
  });

  it("shows friendly empty states instead of empty charts for a new merchant", async () => {
    await render(data({ livePerformance: [], registrationSources: { promo: 0, utm: 0, direct: 0 }, affiliates: [], usageLimit: null }));
    expect(container.textContent).toContain("還沒有已開播的直播");
    expect(container.textContent).toContain("近 30 天還沒有報名");
    expect(container.textContent).toContain("還沒有下單的場次");
    expect(container.textContent).toContain("尚未設定方案");
    expect(container.querySelector("svg.recharts-surface")).toBeNull();
  });
});

describe("live chart and ranking helpers", () => {
  it("shows the latest eight lives oldest first and keeps duplicate labels apart", () => {
    const lives = Array.from({ length: 10 }, (_, index) => live(index + 1, { title: "同名直播", scheduledAt: new Date(Date.UTC(2026, 11, 10, index)) }));
    const rows = liveChartRows(lives);
    expect(rows).toHaveLength(8);
    expect(rows[0]!.live).toBe("12/10 同名直播");
    expect(rows[1]!.live).toBe("12/10 同名直播 (2)");
    expect(new Set(rows.map((row) => row.live)).size).toBe(8);
  });

  it("leaves out lives without the metric and keeps the newer live first on ties", () => {
    const lives = [live(1, { paidOrders: 2 }), live(2, { paidOrders: 2 }), live(3), live(4, { registrations: 0, paidOrders: 1 })];
    expect(rankLives(lives, "orders").map((entry) => entry.live.id)).toEqual(["live-1", "live-2", "live-4"]);
    expect(rankLives(lives, "conversion").map((entry) => entry.live.id)).toEqual(["live-1", "live-2"]);
    expect(conversionPercent({ registrations: 3, paidOrders: 1 })).toBe(33.3);
    expect(conversionPercent({ registrations: 0, paidOrders: 1 })).toBeNull();
  });

  it("never ranks a conversion above 100% first and does not show its misleading number (review m-5)", () => {
    const lives = [
      live(1, { registrations: 3, paidOrders: 5 }), // 166.7%: different groups of people
      live(2, { registrations: 10, paidOrders: 2 }), // 20%
      live(3, { registrations: 2, paidOrders: 9 }), // 450%
      live(4, { registrations: 10, paidOrders: 10 }), // exactly 100% is still a real number
    ];
    const ranked = rankLives(lives, "conversion");
    expect(ranked.map((entry) => entry.live.id)).toEqual(["live-4", "live-2", "live-1", "live-3"]);
    expect(formatRankingMetric("conversion", ranked[0]!.value)).toBe("100%");
    expect(formatRankingMetric("conversion", ranked[2]!.value)).toBe(CONVERSION_OVER_CEILING_LABEL);
    expect(CONVERSION_OVER_CEILING_LABEL).toBe("超過 100%（口徑不同）");
    // Other metrics are not affected.
    expect(rankLives(lives, "orders").map((entry) => entry.live.id)).toEqual(["live-4", "live-3", "live-1", "live-2"]);
  });
});

describe("ranking over 100% in the rendered card", () => {
  it("shows the protective label instead of the percentage", async () => {
    await render(data({ livePerformance: [live(1, { registrations: 3, paidOrders: 5 }), live(2, { registrations: 10, paidOrders: 2 })] }));
    const conversion = [...container.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((button) => button.textContent === "報名轉換率")!;
    await act(async () => { conversion.click(); });
    expect(rankedTitles()).toEqual(["合成直播第 2 場", "合成直播第 1 場"]);
    expect(container.textContent).toContain("超過 100%（口徑不同）");
    expect(container.textContent).not.toContain("166.7%");
    expect(container.textContent).toContain("超過 100% 的場次不顯示數字，排在最後");
  });

  it("explains that chart orders follow the single-live report and exclude any refund (recheck MINOR-1)", async () => {
    await render(data());
    expect(container.textContent).toContain("已付款而且沒有退款的訂單（有部分退款也不算），與單場分析頁相同");
    expect(container.textContent).not.toContain("部分退款都算");
    expect(container.textContent).not.toContain("扣掉退款金額");
  });
});
