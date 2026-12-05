import { describe, expect, it } from "vitest";
import { findForbiddenTerms } from "./ui-copy-glossary-scan";
import { METRIC_DEFINITIONS, METRIC_KEYS, getMetricDefinition } from "./metric-definitions";

describe("指標定義說明", () => {
  it("每個鍵都有名稱與白話定義，且鍵名清單與定義表一致", () => {
    expect(Object.keys(METRIC_DEFINITIONS).sort()).toEqual([...METRIC_KEYS].sort());
    for (const key of METRIC_KEYS) {
      const item = getMetricDefinition(key);
      expect(item.name.trim().length, key).toBeGreaterThan(0);
      expect(item.definition.trim().length, key).toBeGreaterThan(5);
      if (item.caveat !== undefined) expect(item.caveat.trim().length, key).toBeGreaterThan(5);
    }
  });

  it("名稱、定義與注意事項都沒有詞彙表禁用詞", () => {
    for (const key of METRIC_KEYS) {
      const { name, definition, caveat } = METRIC_DEFINITIONS[key];
      expect(findForbiddenTerms([name, definition, caveat ?? ""].join("\n")), key).toEqual([]);
    }
  });

  it("如實標出報告 11.2 的落差：觀看人次不是人數、訪客只是約略、成交轉換率是人工標記", () => {
    expect(METRIC_DEFINITIONS.views.caveat).toContain("不是「人數」");
    expect(METRIC_DEFINITIONS.siteVisitors.caveat).toContain("約略");
    expect(METRIC_DEFINITIONS.siteVisitors.caveat).toContain("機器人");
    expect(METRIC_DEFINITIONS.customerWonRate.caveat).toContain("由你手動標記，不是付款資料");
    expect(METRIC_DEFINITIONS.registrations.caveat).toContain("還沒點驗證信");
    expect(METRIC_DEFINITIONS.liveCheckouts.caveat).toContain("不是「還沒付款的訂單」");
  });
});
