import { describe, expect, it, vi } from "vitest";

import { ATTENDANCE_PRIVACY_MIN_COUNT } from "@/lib/live-attendance-analytics";
import {
  DIRECT_SOURCE_LABEL,
  MAX_LABEL_CHARS,
  attendanceWithheldFlags,
  buildSourcePerformance,
  loadLiveSourcePerformance,
  sanitizeSourceText,
  type SourceQueryRow,
} from "@/lib/live-source-performance";
import { findForbiddenTerms } from "@/lib/ui-copy-glossary-scan";

function row(partial: Partial<SourceQueryRow> & Pick<SourceQueryRow, "kind">): SourceQueryRow {
  return {
    rank: null,
    promoKey: null,
    promoCode: null,
    utmSource: null,
    utmCampaign: null,
    registrations: 0,
    verified: 0,
    attended: 0,
    paidOrders: 0,
    paidCents: 0,
    groupCount: 1,
    ...partial,
  };
}

describe("sanitizeSourceText", () => {
  it("空值與全空白回傳 null", () => {
    expect(sanitizeSourceText(null)).toBeNull();
    expect(sanitizeSourceText(undefined)).toBeNull();
    expect(sanitizeSourceText("  \n\t ")).toBeNull();
  });

  it("移除控制與方向字元、合併空白", () => {
    expect(sanitizeSourceText("a‮b\u0007c\n  d")).toBe("a b c d");
  });

  it("超過上限就截斷並加上「…」，且不會切斷字元", () => {
    const text = sanitizeSourceText("😀".repeat(100));
    expect(Array.from(text ?? "")).toHaveLength(MAX_LABEL_CHARS + 1);
    expect(text?.endsWith("…")).toBe(true);
  });

  it("HTML 字串原樣保留為文字（由畫面跳脫輸出）", () => {
    expect(sanitizeSourceText("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("attendanceWithheldFlags（出席小人數門檻）", () => {
  it("沒有 1 到 4 人的列時，全部照常顯示（含 0 人）", () => {
    expect(attendanceWithheldFlags([0, 5, 20])).toEqual([false, false, false]);
  });

  it("門檻是 D3 的 5 人：4 人隱藏、5 人顯示", () => {
    expect(ATTENDANCE_PRIVACY_MIN_COUNT).toBe(5);
    expect(attendanceWithheldFlags([4, 4])).toEqual([true, true]);
    expect(attendanceWithheldFlags([5, 5])).toEqual([false, false]);
  });

  it("只有一列被隱藏時，連出席最少的另一列一起隱藏，避免用總數減其他列反推", () => {
    expect(attendanceWithheldFlags([1, 9, 6, 0])).toEqual([true, false, true, false]);
  });

  it("隱藏的列合計已達門檻就不再多隱藏", () => {
    expect(attendanceWithheldFlags([2, 3, 9])).toEqual([true, true, false]);
  });

  it("所有出席的列都隱藏後仍不夠門檻（整場出席不到 5 人）就全部隱藏", () => {
    expect(attendanceWithheldFlags([1, 2, 0])).toEqual([true, true, false]);
  });
});

describe("buildSourcePerformance", () => {
  it("依排名排序，「直接或未標記」在後、「其他」最後，並加總", () => {
    const result = buildSourcePerformance([
      row({ kind: "other", registrations: 4, verified: 3, groupCount: 4, paidOrders: 1, paidCents: 500 }),
      row({ kind: "direct", registrations: 10, verified: 8 }),
      row({ kind: "utm", rank: 2, utmSource: "b", utmCampaign: "x", registrations: 6 }),
      row({ kind: "promo", rank: 1, promoKey: "k", promoCode: "code-a", registrations: 7, verified: 7, paidOrders: 2, paidCents: 3_000 }),
    ]);

    expect(result.rows.map((item) => item.kind)).toEqual(["promo", "utm", "direct", "other"]);
    expect(result.rows.map((item) => item.label)).toEqual(["code-a", "b / x", DIRECT_SOURCE_LABEL, "其他（4 個來源）"]);
    expect(result.totalRegistrations).toBe(27);
    expect(result.totalVerified).toBe(18);
    expect(result.totalPaidOrders).toBe(3);
    expect(result.totalPaidAmountCents).toBe(3_500);
    expect(result.hasMergedSources).toBe(true);
    expect(new Set(result.rows.map((item) => item.key)).size).toBe(4);
  });

  it("bigint 轉成數字；缺值的連結參數顯示白話占位字", () => {
    const result = buildSourcePerformance([
      row({ kind: "utm", rank: BigInt(1), utmSource: null, utmCampaign: "spring", registrations: BigInt(3), verified: BigInt(2), attended: BigInt(0) }),
    ]);
    expect(result.rows[0]).toMatchObject({ label: "（未填來源） / spring", registrations: 3, verified: 2, attendees: 0 });
  });

  it("出席被隱藏的列不帶數字", () => {
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoCode: "a", registrations: 3, attended: 2 }),
      row({ kind: "direct", registrations: 20, attended: 12 }),
    ]);
    expect(result.rows[0]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.rows[1]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.attendanceWithheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"attendees":2');
  });

  it("惡意的推廣碼與連結參數在回傳前就被清理與截長", () => {
    const evil = "<b>x</b>‮" + "y".repeat(500);
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoCode: evil, registrations: 1 }),
      row({ kind: "utm", rank: 2, utmSource: evil, utmCampaign: evil, registrations: 1 }),
    ]);
    for (const item of result.rows) {
      expect(Array.from(item.label).length).toBeLessThanOrEqual(2 * (MAX_LABEL_CHARS + 1) + 3);
      expect(item.label).not.toContain("‮");
    }
  });

  it("畫面會顯示的文字沒有詞彙表禁用詞", () => {
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoCode: null, registrations: 1 }),
      row({ kind: "utm", rank: 2, registrations: 1 }),
      row({ kind: "direct", registrations: 1 }),
      row({ kind: "other", registrations: 1, groupCount: 2 }),
    ]);
    expect(findForbiddenTerms(result.rows.map((item) => item.label).join("\n"))).toEqual([]);
  });
});

describe("loadLiveSourcePerformance", () => {
  it("一次查詢，vendorId 與 liveId 都以參數帶入", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const result = await loadLiveSourcePerformance({ $queryRaw: queryRaw } as never, { vendorId: "vendor-a", liveId: "live-a" });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const query = queryRaw.mock.calls[0]![0] as { values: unknown[]; sql: string };
    expect(query.values).toContain("vendor-a");
    expect(query.values).toContain("live-a");
    // 每一張表都有帶商家條件，使用者輸入不會拼進 SQL 字串。
    expect(query.sql).not.toContain("vendor-a");
    for (const table of ['"RegistrationForm" rf', '"AffiliateClick" ac', '"PaymentTransaction" pt', '"CommerceOrder" co', '"LiveRegistrationAttendance" lra']) {
      expect(query.sql).toContain(table);
    }
    expect(result.rows).toEqual([]);
  });
});
