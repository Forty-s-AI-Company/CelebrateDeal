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
    promoName: null,
    utmSource: null,
    utmCampaign: null,
    registrations: 0,
    verified: 0,
    attended: 0,
    paidOrders: 0,
    paidCents: 0,
    groupCount: 1,
    utmGroups: 0,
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

  it("疊加的組合字元（zalgo）最多留 2 個，一般帶聲調的字不受影響", () => {
    const zalgo = `a${"\u0301".repeat(30)}b`;
    expect(sanitizeSourceText(zalgo)).toBe(`a\u0301\u0301b`);
    expect(sanitizeSourceText("cafe\u0301")).toBe("cafe\u0301");
  });

  it("不可見的填充字元視為空白", () => {
    expect(sanitizeSourceText("\u3164\u115F\u2800")).toBeNull();
    expect(sanitizeSourceText("a\u3164b")).toBe("a b");
  });

  it("HTML 字串原樣保留為文字（由畫面跳脫輸出）", () => {
    expect(sanitizeSourceText("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
  });
});

/** 以「已驗證、出席」組成列。 */
function counts(...pairs: [number, number][]) {
  return pairs.map(([verified, attended]) => ({ verified, attended }));
}

/**
 * 攻擊者視角：只看得到每列的「已驗證」、可見列的出席數，以及 D3 區塊的整場出席總數；
 * 回傳每個被隱藏列「在所有與可見資料相符的真實值裡」可能的出席數集合（窮舉）。
 * 列數很少，所以直接窮舉。
 */
function possibleHiddenValues(rows: { verified: number; attended: number }[], flags: boolean[]) {
  const total = rows.reduce((sum, row) => sum + row.attended, 0);
  const hidden = rows.map((_, index) => index).filter((index) => flags[index]);
  const possible = hidden.map(() => new Set<number>());
  const walk = (position: number, chosen: number[], sum: number) => {
    if (position === hidden.length) {
      if (sum === total) chosen.forEach((value, i) => possible[i]!.add(value));
      return;
    }
    const row = rows[hidden[position]!]!;
    for (let value = 0; value <= row.verified; value += 1) walk(position + 1, [...chosen, value], sum + value);
  };
  const visibleSum = rows.reduce((sum, row, index) => (flags[index] ? sum : sum + row.attended), 0);
  walk(0, [], visibleSum);
  return { hidden, possible };
}

describe("attendanceWithheldFlags（出席隱私規則，D2 審查 MAJOR-1）", () => {
  it("門檻是 D3 的 5 人，兩個方向都要滿足：出席 ≥ 5 且未出席 ≥ 5 才顯示", () => {
    expect(ATTENDANCE_PRIVACY_MIN_COUNT).toBe(5);
    expect(attendanceWithheldFlags(counts([10, 5], [10, 5]))).toEqual([false, false]);
    // 出席 4：太少。
    expect(attendanceWithheldFlags(counts([10, 4], [20, 10], [20, 10]))[0]).toBe(true);
    // 未出席 4（已驗證 9、出席 5）：反過來看得出幾乎全員出席。
    expect(attendanceWithheldFlags(counts([9, 5], [20, 10], [20, 10]))[0]).toBe(true);
    // 全員出席。
    expect(attendanceWithheldFlags(counts([6, 6], [20, 10], [20, 10]))[0]).toBe(true);
  });

  it("0 人也隱藏：「隱藏」不等於「至少 1 人」，「顯示 0」也不會告訴你誰沒來", () => {
    const flags = attendanceWithheldFlags(counts([1, 0], [20, 10], [20, 10]));
    expect(flags[0]).toBe(true);
    expect(attendanceWithheldFlags(counts([30, 0], [20, 10], [20, 10]))[0]).toBe(true);
  });

  it("沒有任何列需要隱藏時全部顯示", () => {
    expect(attendanceWithheldFlags(counts([20, 10], [20, 10], [12, 6]))).toEqual([false, false, false]);
    expect(attendanceWithheldFlags([])).toEqual([]);
  });

  it("被隱藏的列合計不夠大時，再隱藏可顯示的列中最小的，直到出席與未出席合計都 ≥ 5", () => {
    // 第 0 列出席 1、未出席 0（合計不夠）；挑已驗證最少的可顯示列（第 2 列，12 人）連帶隱藏後合計夠了。
    const rows = counts([1, 1], [40, 20], [12, 6], [30, 15]);
    const flags = attendanceWithheldFlags(rows);
    expect(flags).toEqual([true, false, true, false]);
  });

  it("可顯示的只剩一列時，連它也隱藏", () => {
    const flags = attendanceWithheldFlags(counts([2, 1], [40, 20]));
    expect(flags).toEqual([true, true]);
  });

  it("全部都不夠時全部隱藏", () => {
    expect(attendanceWithheldFlags(counts([3, 2], [4, 1], [1, 0]))).toEqual([true, true, true]);
  });

  it("情境一：只有一個來源有人出席（3 人），不能用整場總數減出來", () => {
    const rows = counts([5, 3], [8, 0], [2, 0]);
    const flags = attendanceWithheldFlags(rows);
    expect(flags).toEqual([true, true, true]);
    const { possible } = possibleHiddenValues(rows, flags);
    expect(possible[0]!.size).toBeGreaterThan(1);
  });

  it("情境二：隱藏不等於至少 1 人；已驗證只有 1 人的來源，看不出這個人有沒有出席", () => {
    for (const attended of [0, 1]) {
      const rows = counts([1, attended], [30, 15], [30, 15]);
      const flags = attendanceWithheldFlags(rows);
      expect(flags[0], `出席 ${attended}`).toBe(true);
    }
    // 顯示出來的列不論個別是 0 或全員，一律不會出現在可顯示的列。
    expect(attendanceWithheldFlags(counts([5, 0], [5, 5], [30, 15]))).toEqual([true, true, true]);
  });

  it("情境三：用「已驗證」當上限反推（A：1/1、B：4/4，合計 5），單一列的確切值仍推不出來", () => {
    const rows = counts([1, 1], [4, 4], [30, 15], [30, 15]);
    const flags = attendanceWithheldFlags(rows);
    // A 與 B 都沒有「未出席」，兩列隱藏且合計未出席 0 < 5，所以要連帶隱藏更多列。
    expect(flags[0]).toBe(true);
    expect(flags[1]).toBe(true);
    const { hidden, possible } = possibleHiddenValues(rows, flags);
    for (const index of hidden) expect(possible[hidden.indexOf(index)]!.size, `第 ${index} 列`).toBeGreaterThan(1);
  });

  it("窮舉：任何被隱藏的列，在與可見資料相符的所有可能裡，出席值都不是唯一（涵蓋多種組合）", () => {
    const samples = [
      counts([5, 3], [8, 0], [2, 0]),
      counts([1, 1], [4, 4], [30, 15]),
      counts([6, 6], [6, 0], [30, 15], [30, 14]),
      counts([10, 5], [10, 5], [3, 3]),
      counts([7, 2], [7, 5], [40, 20], [40, 21]),
      counts([2, 1], [2, 1], [50, 25]),
      counts([12, 6], [12, 6], [12, 0]),
    ];
    for (const rows of samples) {
      const flags = attendanceWithheldFlags(rows);
      const { hidden, possible } = possibleHiddenValues(rows, flags);
      hidden.forEach((index, position) => {
        expect(possible[position]!.size, JSON.stringify({ rows, index })).toBeGreaterThan(1);
      });
      // 可顯示的列都符合雙向門檻，且至少有兩列（或根本沒有隱藏的列）。
      const shown = rows.filter((_, index) => !flags[index]);
      for (const row of shown) {
        expect(row.attended).toBeGreaterThanOrEqual(5);
        expect(row.verified - row.attended).toBeGreaterThanOrEqual(5);
      }
      if (hidden.length > 0) expect(shown.length).not.toBe(1);
    }
  });
});

describe("buildSourcePerformance", () => {
  it("依排名排序，「直接或未標記」在後、「其他」最後，並加總", () => {
    const result = buildSourcePerformance([
      row({ kind: "other", registrations: 4, verified: 3, groupCount: 4, paidOrders: 1, paidCents: 500 }),
      row({ kind: "direct", registrations: 10, verified: 8 }),
      row({ kind: "utm", rank: 2, utmSource: "b", utmCampaign: "x", registrations: 6 }),
      row({ kind: "promo", rank: 1, promoKey: "k", promoName: "code-a", registrations: 7, verified: 7, paidOrders: 2, paidCents: 3_000 }),
    ]);

    expect(result.rows.map((item) => item.kind)).toEqual(["promo", "utm", "direct", "other"]);
    expect(result.rows.map((item) => item.label)).toEqual(["code-a", "b / x", DIRECT_SOURCE_LABEL, "其他（4 個來源）"]);
    expect(result.rows.map((item) => item.includesSelfReported)).toEqual([false, true, false, false]);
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
    expect(result.rows[0]).toMatchObject({ label: "（未填來源） / spring", registrations: 3, verified: 2, attendees: null, attendanceWithheld: true });
  });

  it("出席被隱藏的列不帶數字", () => {
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoName: "a", registrations: 3, verified: 3, attended: 2 }),
      row({ kind: "direct", registrations: 20, verified: 20, attended: 12 }),
      row({ kind: "unmatched", paidOrders: 1, paidCents: 5_000 }),
    ]);
    // 可顯示的只剩一列，連它也隱藏；「無法對應報名的訂單」沒有出席欄，也不算隱藏。
    expect(result.rows[0]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.rows[1]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.rows[2]).toMatchObject({ kind: "unmatched", label: "無法對應報名的訂單", attendees: null, attendanceWithheld: false, registrations: 0, paidOrders: 1 });
    expect(result.hasUnmatchedOrders).toBe(true);
    expect(result.attendanceWithheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"attendees":2');
    expect(JSON.stringify(result)).not.toContain('"attendees":12');
  });

  it("「其他」合併了連結參數來源時標示含自報資料；只合併推廣碼時不標", () => {
    const withUtm = buildSourcePerformance([row({ kind: "other", groupCount: 3, utmGroups: 1, registrations: 3 })]);
    const promoOnly = buildSourcePerformance([row({ kind: "other", groupCount: 3, utmGroups: 0, registrations: 3 })]);
    expect(withUtm.rows[0]?.includesSelfReported).toBe(true);
    expect(promoOnly.rows[0]?.includesSelfReported).toBe(false);
  });

  it("惡意的推廣碼與連結參數在回傳前就被清理與截長", () => {
    const evil = "<b>x</b>‮" + "y".repeat(500);
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoName: evil, registrations: 1 }),
      row({ kind: "utm", rank: 2, utmSource: evil, utmCampaign: evil, registrations: 1 }),
    ]);
    for (const item of result.rows) {
      expect(Array.from(item.label).length).toBeLessThanOrEqual(2 * (MAX_LABEL_CHARS + 1) + 3);
      expect(item.label).not.toContain("‮");
    }
  });

  it("畫面會顯示的文字沒有詞彙表禁用詞", () => {
    const result = buildSourcePerformance([
      row({ kind: "promo", rank: 1, promoName: null, registrations: 1 }),
      row({ kind: "utm", rank: 2, registrations: 1 }),
      row({ kind: "direct", registrations: 1 }),
      row({ kind: "other", registrations: 1, groupCount: 2 }),
      row({ kind: "unmatched", paidOrders: 1 }),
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
