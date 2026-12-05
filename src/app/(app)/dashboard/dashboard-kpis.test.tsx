import { renderToStaticMarkup } from "react-dom/server";
import { formatCurrency } from "@/lib/format";
import { beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ active: 0, peak: 0, completed: 0, empty: false, verified: 2, views: 5 }));

function count<T>(value: T): Promise<T> {
  if (probe.empty) value = (typeof value === "number" ? 0 : []) as T;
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
    formSubmission: { groupBy: () => count([{ verificationStatus: "VERIFIED", _count: { _all: probe.verified } }]) },
    liveChatMessage: { count: () => count(3) },
    interactionEvent: { count: () => count(4) },
    $queryRaw: () => count([{ eventType: "page_view", uniqueVisitors: probe.views }]),
    commerceOrder: { groupBy: () => count([
      { status: "paid", currency: "TWD", _count: { _all: 2 }, _sum: { totalAmountCents: 358000 } },
      { status: "pending_payment", currency: "TWD", _count: { _all: 4 }, _sum: { totalAmountCents: 100000 } },
    ]) },
    emailDelivery: { groupBy: () => count([
      { status: "sent", _count: { _all: 7 } },
      { status: "failed", _count: { _all: 2 } },
      { status: "exhausted", _count: { _all: 3 } },
    ]) },
  }),
}));

import DashboardKpis from "./dashboard-kpis";

beforeEach(() => { probe.active = 0; probe.peak = 0; probe.completed = 0; probe.empty = false; probe.verified = 2; probe.views = 5; });

describe("Dashboard KPI read model", () => {
  it("runs six reads in two bounded groups and renders their measured result", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));

    expect(html).not.toContain("<details");
    expect(probe.completed).toBe(6);
    expect(probe.peak).toBe(3);
    expect(html).toContain('data-dashboard-read-operation-count="6"');
    expect(html).toContain("近 7 天觀看人次");
    expect(html).toContain("近 7 天建立、完成付款且未退款的訂單");
    expect(html).toContain("近 7 天建立、完成付款且未退款的金額（TWD）");
    expect(html).toContain(formatCurrency(358000, "TWD"));
    expect(html).toContain("近 7 天訂單建立");
    expect(html).not.toContain("Dashboard KPI 暫時無法載入");
  });
});

describe("Dashboard KPI metric wording", () => {
  it("labels the ratio as approximate and counts exhausted emails as failed", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html).toContain("已驗證報名數 ÷ 觀看人次（約略比例，兩者不是同一群人）");
    expect(html).toContain("40%");
    expect(html).toMatch(/Email 寄送失敗（含重試用盡）<\/p><p[^>]*>5<\/p>/);
  });

  it("does not show a misleading number when registrations exceed views", async () => {
    probe.verified = 8;
    probe.views = 5;
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html).toContain("超過 100%（口徑不同）");
    expect(html).not.toMatch(/約略比例，兩者不是同一群人）<\/p><p[^>]*>160%/);
  });

  it("shows 0% when there are no views", async () => {
    probe.views = 0;
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html).toMatch(/約略比例，兩者不是同一群人）<\/p><p[^>]*>0%<\/p>/);
  });
});

describe("Dashboard KPI metric help", () => {
  it("puts a keyboard-operable explanation button next to every KPI without moving the value", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    for (const name of ["觀看人次", "報名", "完成 Email 驗證", "商品點擊", "訂單建立", "完成付款且未退款的訂單", "完成付款且未退款的金額", "Email 寄送成功", "Email 寄送失敗", "已驗證報名數 ÷ 觀看人次", "真實留言", "排程留言腳本"]) {
      expect(html).toContain(`aria-label="${name}怎麼算"`);
    }
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(12);
    expect(html).toContain("不是「人數」");
    expect(html).toMatch(/近 7 天觀看人次<\/p><p[^>]*>5<\/p>/);
  });
});

describe("Dashboard KPI presentation", () => {
  it("collapses empty metrics without removing metric names or issuing extra reads", async () => {
    probe.empty = true;
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor" }));
    expect(html).toContain("<details");
    expect(html).not.toMatch(/<details[^>]*\sopen(?:[\s=>])/);
    expect(html).toContain("目前指標尚無活動資料，展開查看全部指標");
    expect(html).toContain("近 7 天報名");
    expect(html).toContain("近 7 天轉換漏斗");
    expect(probe.completed).toBe(6);
  });

  it("keeps load failures visible instead of treating them as zero activity", async () => {
    const html = renderToStaticMarkup(await DashboardKpis({ vendorId: "synthetic-vendor", diagnosticFailureScope: "analytics" }));
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("<details");
    expect(html).not.toContain("目前指標尚無活動資料");
  });
});
