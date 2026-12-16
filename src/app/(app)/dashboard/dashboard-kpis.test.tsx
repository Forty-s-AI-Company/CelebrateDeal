import { renderToStaticMarkup } from "react-dom/server";
import { formatCurrency } from "@/lib/format";
import { beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({
  active: 0,
  peak: 0,
  completed: 0,
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  messages: 3,
  emails: [] as Array<{ status: string; _count: { _all: number } }>,
  headline: {} as Record<string, unknown>,
  analytics: {} as Record<string, unknown>,
}));

function defaults() {
  probe.headline = {
    currentRegistrations: 21, currentVerified: 2, previousRegistrations: 10, previousVerified: 1,
    currentCreated: 6, previousCreated: 3, currentPaid: 2, previousPaid: 2,
    currentRevenue: 358000, previousRevenue: 716000, currentCommission: 12_000, previousCommission: 0,
    hasLive: true,
  };
  probe.analytics = { currentViews: 5, previousViews: 5, currentProductClicks: 3, currentCtaClicks: 1 };
  probe.messages = 3;
  probe.emails = [
    { status: "sent", _count: { _all: 7 } },
    { status: "failed", _count: { _all: 2 } },
    { status: "exhausted", _count: { _all: 3 } },
  ];
}

function count<T>(value: T): Promise<T> {
  probe.active += 1;
  probe.peak = Math.max(probe.peak, probe.active);
  return new Promise((resolve) => setTimeout(() => {
    probe.active -= 1;
    probe.completed += 1;
    resolve(value);
  }, 5));
}

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    liveChatMessage: { count: () => count(probe.messages) },
    interactionEvent: { count: () => count(4) },
    $queryRaw: (query: { sql: string; values: unknown[] }) => {
      probe.queries.push(query);
      return count([query.sql.includes("\"AnalyticsEvent\"") ? probe.analytics : probe.headline]);
    },
    emailDelivery: { groupBy: () => count(probe.emails) },
  }),
}));

import DashboardKpis, { DashboardSecondaryMetrics, periodChange } from "./dashboard-kpis";

beforeEach(() => { probe.active = 0; probe.peak = 0; probe.completed = 0; probe.queries = []; defaults(); });

describe("Dashboard KPI read model", () => {
  it("runs five reads in two bounded groups and renders the five headline tiles", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));

    expect(probe.completed).toBe(5);
    expect(probe.peak).toBe(3);
    expect(html).toContain('data-dashboard-scope="kpis"');
    expect(html).toContain('data-dashboard-read-operation-count="5"');
    expect(html).toContain("近 7 天");
    for (const label of ["報名", "觀看", "下單", "營收", "佣金"]) expect(html).toContain(`>${label}</span>`);
    expect(html.match(/data-slot="stat-tile"/g)).toHaveLength(5);
    expect(html).toContain(formatCurrency(358000, "TWD"));
    expect(html).toContain(formatCurrency(12_000, "TWD"));
    expect(html).not.toContain("Dashboard KPI 暫時無法載入");
    // Secondary figures are not in the headline region.
    expect(html).not.toContain("Email 寄送成功");
  });

  it("binds every raw query to the vendor it was given", async () => {
    await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true });
    expect(probe.queries).toHaveLength(2);
    for (const query of probe.queries) {
      // The vendor id is a bound parameter, never interpolated into SQL text.
      expect(query.values).toContain("synthetic-vendor");
      expect(query.sql).not.toContain("synthetic-vendor");
      expect(query.sql).toMatch(/"vendorId" = \?/);
    }
  });

  it("shows the change against the previous 7 days on each tile", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));
    expect(html).toContain("較前 7 天");
    expect(html).toMatch(/<span class="sr-only">增加<\/span>\+110%/);
    expect(html).toMatch(/<span class="sr-only">減少<\/span>-50%/);
    expect(html).toMatch(/<span class="sr-only">持平<\/span>±0%/);
    // Commission had no previous value: an absolute increase, shown neutral rather than good or bad.
    expect(html).toContain(`+${formatCurrency(12_000, "TWD")}`);
  });
});

describe("commission tile by role (review m-4)", () => {
  it("shows four tiles and never queries commissions for a non-finance member", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: false }));
    expect(html.match(/data-slot="stat-tile"/g)).toHaveLength(4);
    for (const label of ["報名", "觀看", "下單", "營收"]) expect(html).toContain(`>${label}</span>`);
    expect(html).not.toContain(">佣金</span>");
    expect(html).not.toContain(formatCurrency(12_000, "TWD"));
    expect(html).not.toContain('aria-label="佣金怎麼算"');
    expect(html).toContain("營收為新台幣");
    // Four tiles: 2×2 on phones and tablets, one row on wide screens; no tile spans two columns.
    expect(html).toContain("xl:grid-cols-4");
    expect(html).not.toContain("last:col-span-2");
    // Same five reads, but the headline SQL does not touch the commission tables.
    expect(probe.completed).toBe(5);
    const headline = probe.queries.find((query) => query.sql.includes("\"CommerceOrder\""))!;
    expect(headline.sql).not.toContain("AffiliateCommission");
  });

  it("defaults to hiding commissions when the caller does not say", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html.match(/data-slot="stat-tile"/g)).toHaveLength(4);
    expect(probe.queries.some((query) => query.sql.includes("AffiliateCommission"))).toBe(false);
  });

  it("shows the commission tile and reads the ledger for a finance member", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));
    expect(html.match(/data-slot="stat-tile"/g)).toHaveLength(5);
    expect(html).toContain(">佣金</span>");
    expect(html).toContain("營收與佣金為新台幣");
    expect(probe.queries.some((query) => query.sql.includes("\"AffiliateCommissionLedgerEntry\""))).toBe(true);
  });

  it("keeps the brand-new empty state with four tiles", async () => {
    probe.headline = Object.fromEntries(Object.keys(probe.headline).map((key) => [key, key === "hasLive" ? false : 0]));
    probe.analytics = { currentViews: 0, previousViews: 0, currentProductClicks: 0, currentCtaClicks: 0 };
    probe.messages = 0;
    probe.emails = [];
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html).toContain("建立第一場直播後開始統計");
    expect(html.match(/<span class="sr-only">無資料<\/span>/g)).toHaveLength(4);
  });
});

describe("periodChange", () => {
  it("uses percentages when there is a previous value and an absolute amount otherwise", () => {
    expect(periodChange(12, 10)).toMatchObject({ value: "+20%", direction: "up", label: "較前 7 天" });
    expect(periodChange(5, 10)).toMatchObject({ value: "-50%", direction: "down" });
    expect(periodChange(10, 10)).toMatchObject({ value: "±0%", direction: "flat" });
    expect(periodChange(3, 0)).toMatchObject({ value: "+3", direction: "up" });
    expect(periodChange(0, 0)).toMatchObject({ value: "±0", direction: "flat" });
  });

  it("keeps the direction right when a net amount is negative (review N-3)", () => {
    // Commission net -1,000 last week (a dispute), +1,000 this week: an increase, not a decrease.
    expect(periodChange(1_000, -1_000)).toMatchObject({ value: "+200%", direction: "up" });
    expect(periodChange(-3_000, -1_000)).toMatchObject({ value: "-200%", direction: "down" });
    expect(periodChange(-500, 0, (value) => `NT$${value}`)).toMatchObject({ value: "-NT$500", direction: "down" });
  });
});

describe("Dashboard KPI metric help", () => {
  it("keeps a keyboard-operable 怎麼算 button on every headline tile", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));
    for (const name of ["報名", "觀看人次", "完成付款且未退款的訂單", "完成付款且未退款的金額", "佣金"]) {
      expect(html).toContain(`aria-label="${name}怎麼算"`);
    }
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(5);
    expect(html).toContain("不是「人數」");
  });
});

describe("Dashboard secondary metrics", () => {
  it("keeps every former figure, smaller, with its explanation", async () => {
    const element = await DashboardSecondaryMetrics({ vendorId: "synthetic-vendor" });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("其他指標");
    for (const name of ["完成 Email 驗證", "訂單建立", "商品點擊", "已驗證報名數 ÷ 觀看人次", "Email 寄送成功", "Email 寄送失敗", "真實留言", "排程留言腳本"]) {
      expect(html).toContain(`aria-label="${name}怎麼算"`);
    }
    expect(html).toContain("已驗證報名數 ÷ 觀看人次（約略比例，兩者不是同一群人）");
    expect(html).toContain("40%");
    expect(html).toMatch(/Email 寄送失敗（含重試用盡）.*?<dd[^>]*>5<\/dd>/);
    expect(html).toMatch(/訂單建立（含未付款）.*?<dd[^>]*>6<\/dd>/);
    expect(html).toContain("轉換漏斗");
  });

  it("does not show a misleading number when registrations exceed views", async () => {
    probe.headline = { ...probe.headline, currentVerified: 8 };
    const html = renderToStaticMarkup(await DashboardSecondaryMetrics({ vendorId: "synthetic-vendor" }));
    expect(html).toContain("超過 100%（口徑不同）");
    expect(html).not.toMatch(/兩者不是同一群人）.*?<dd[^>]*>160%/);
  });

  it("shows 0% when there are no views", async () => {
    probe.analytics = { ...probe.analytics, currentViews: 0 };
    const html = renderToStaticMarkup(await DashboardSecondaryMetrics({ vendorId: "synthetic-vendor" }));
    expect(html).toMatch(/兩者不是同一群人）.*?<dd[^>]*>0%<\/dd>/);
  });
});

describe("Dashboard KPI states", () => {
  it("shows a friendly empty state, not a row of zeros, for a merchant with no lives and no data", async () => {
    probe.headline = Object.fromEntries(Object.keys(probe.headline).map((key) => [key, key === "hasLive" ? false : 0]));
    probe.analytics = { currentViews: 0, previousViews: 0, currentProductClicks: 0, currentCtaClicks: 0 };
    probe.messages = 0;
    probe.emails = [];
    // Scheduled scripts (4 in the mock) are configuration, not activity.
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));
    expect(html).toContain("建立第一場直播後開始統計");
    expect(html.match(/<span class="sr-only">無資料<\/span>/g)).toHaveLength(5);
    expect(html).not.toContain("較前 7 天");
    expect(html).not.toMatch(/>0</);
  });

  it("shows real zeros when the merchant has lives but no activity this week", async () => {
    probe.headline = Object.fromEntries(Object.keys(probe.headline).map((key) => [key, key === "hasLive" ? true : 0]));
    probe.analytics = { currentViews: 0, previousViews: 0, currentProductClicks: 0, currentCtaClicks: 0 };
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", showCommission: true }));
    expect(html).not.toContain("<span class=\"sr-only\">無資料</span>");
    expect(html).toContain("NT$0");
  });

  it("keeps load failures visible instead of treating them as zero activity", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", diagnosticFailureScope: "analytics" }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Dashboard KPI 暫時無法載入");
    expect(html).not.toContain("建立第一場直播後開始統計");
    expect(await DashboardSecondaryMetrics({ vendorId: "synthetic-vendor", diagnosticFailureScope: "analytics" })).toBeNull();
  });
});
