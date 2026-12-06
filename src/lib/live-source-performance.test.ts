import { describe, expect, it, vi } from "vitest";

import { ATTENDANCE_PRIVACY_MIN_COUNT } from "@/lib/live-attendance-analytics";
import {
  DIRECT_SOURCE_LABEL,
  MAX_LABEL_CHARS,
  attendanceColumnWithheld,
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

  it("只剩組合字元或空白、沒有任何可見字的值當作沒有值", () => {
    expect(sanitizeSourceText("͏")).toBeNull();
    expect(sanitizeSourceText(" ́ ")).toBeNull();
    expect(sanitizeSourceText("-")).toBe("-");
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
 * 窮舉攻擊者模型（複查 MAJOR-1R）。攻擊者知道隱藏規則、看得到每一列的「已驗證」、整欄是否顯示、
 * 顯示時每列的確切出席，以及 D3 的整場出席總數 T。對每一組已驗證人數 v 與每一種真實出席 a
 * （0 ≤ a[i] ≤ v[i]），把「與畫面完全一致」的所有真實情況列出來：整欄隱藏時，就是所有同樣 v、同樣 T、
 * 而且規則也判成隱藏的出席組合。
 *
 * 要證明的事：對每一個被隱藏、且已驗證 > 0 的列，
 * 1. 可能的出席值不只一種（除非光靠「已驗證上限與總數 T」就已經只有一種，那是 D3 本身就公開的資訊）；
 * 2. 規則沒有把「有人出席」（出席 0）或「有人沒出席」（出席 = 已驗證）排除掉，所以看不出任何一位有沒有出席。
 * 整欄顯示時每列的出席都是確切數字，但每一列都達到雙向門檻，看不出個人，不在這個檢查範圍。
 */
function exhaustLeaks(rowCount: number, maxVerified: number, minCount: number) {
  const leaks: string[] = [];
  let hiddenWorlds = 0;
  let shownWorlds = 0;
  const verifiedVectors = (position: number): number[][] => {
    if (position === rowCount) return [[]];
    const rest = verifiedVectors(position + 1);
    const out: number[][] = [];
    for (const tail of rest) for (let value = 0; value <= maxVerified; value += 1) out.push([value, ...tail]);
    return out;
  };
  for (const v of verifiedVectors(0)) {
    const verifiedTotal = v.reduce((sum, value) => sum + value, 0);
    // 以 T 分組：baseline 是只看「已驗證上限與總數」就能推出的範圍；hidden 是規則也判成隱藏的出席組合。
    const baseline = Array.from({ length: verifiedTotal + 1 }, () => v.map(() => new Set<number>()));
    const hidden = Array.from({ length: verifiedTotal + 1 }, () => v.map(() => new Set<number>()));
    const walk = (position: number, a: number[], sum: number) => {
      if (position === rowCount) {
        v.forEach((_, i) => baseline[sum]![i]!.add(a[i]!));
        const withheld = attendanceColumnWithheld(v.map((verified, i) => ({ verified, attended: a[i]! })), minCount);
        if (withheld) {
          hiddenWorlds += 1;
          v.forEach((_, i) => hidden[sum]![i]!.add(a[i]!));
        } else {
          shownWorlds += 1;
        }
        return;
      }
      for (let value = 0; value <= v[position]!; value += 1) walk(position + 1, [...a, value], sum + value);
    };
    walk(0, [], 0);
    for (let total = 0; total <= verifiedTotal; total += 1) {
      v.forEach((verified, i) => {
        const possible = hidden[total]![i]!;
        if (possible.size === 0 || verified === 0) return; // 這個 (v, T) 的畫面是整欄顯示，或這列沒有已驗證的人。
        const plain = baseline[total]![i]!;
        if (possible.size === 1 && plain.size > 1) leaks.push(`v=${v} T=${total} row=${i}：只剩 ${[...possible][0]}`);
        if (plain.has(0) && !possible.has(0)) leaks.push(`v=${v} T=${total} row=${i}：排除了「沒人出席」`);
        if (plain.has(verified) && !possible.has(verified)) leaks.push(`v=${v} T=${total} row=${i}：排除了「全員出席」`);
      });
    }
  }
  return { leaks, hiddenWorlds, shownWorlds };
}

describe("attendanceColumnWithheld（出席隱私規則：全有或全無）", () => {
  it("門檻是 D3 的 5 人，所有列都要雙向滿足：出席 ≥ 5 且未出席 ≥ 5 才顯示整欄", () => {
    expect(ATTENDANCE_PRIVACY_MIN_COUNT).toBe(5);
    expect(attendanceColumnWithheld(counts([10, 5], [10, 5]))).toBe(false);
    expect(attendanceColumnWithheld(counts([30, 12], [11, 6], [10, 5]))).toBe(false);
  });

  it("只要有一列不滿足，整欄都隱藏：出席太少、未出席太少、全員出席、0 人，都算不滿足", () => {
    const good = [20, 10] as [number, number];
    expect(attendanceColumnWithheld(counts(good, [10, 4]))).toBe(true); // 出席 4
    expect(attendanceColumnWithheld(counts(good, [9, 5]))).toBe(true); // 未出席 4
    expect(attendanceColumnWithheld(counts(good, [6, 6]))).toBe(true); // 全員出席
    expect(attendanceColumnWithheld(counts(good, [30, 0]))).toBe(true); // 0 人
    expect(attendanceColumnWithheld(counts(good, [0, 0]))).toBe(true); // 沒有已驗證的人
  });

  it("沒有任何來源列時不隱藏（沒有東西可顯示）", () => {
    expect(attendanceColumnWithheld([])).toBe(false);
  });

  it("回歸：複查報告的反例（只靠隱藏樣式就能推出推廣 D 那位確定出席）整欄隱藏", () => {
    // 已驗證 12／11／20／1，實際出席 6／5／4／1：舊規則會顯示「6、5、隱藏、隱藏」。
    expect(attendanceColumnWithheld(counts([12, 6], [11, 5], [20, 4], [1, 1]))).toBe(true);
    // 反方向：已驗證 1／10／10／10，實際出席 0／5／5／5。
    expect(attendanceColumnWithheld(counts([1, 0], [10, 5], [10, 5], [10, 5]))).toBe(true);
    // 已驗證 0 人的列：舊規則可以用減法直接算出被連帶隱藏的那一列。
    expect(attendanceColumnWithheld(counts([0, 0], [10, 5], [10, 5], [10, 5]))).toBe(true);
  });

  it("窮舉：2 列（已驗證 0 到 22、門檻 5）任何被隱藏的列都推不出確切人數，也看不出有沒有人出席", () => {
    const { leaks, hiddenWorlds, shownWorlds } = exhaustLeaks(2, 22, ATTENDANCE_PRIVACY_MIN_COUNT);
    expect(leaks.slice(0, 5)).toEqual([]);
    // 確認窮舉真的涵蓋到兩種畫面，而不是空跑。
    expect(hiddenWorlds).toBeGreaterThan(10_000);
    expect(shownWorlds).toBeGreaterThan(100);
  });

  it("窮舉：3 列（已驗證 0 到 12、門檻 5）", () => {
    const { leaks, hiddenWorlds, shownWorlds } = exhaustLeaks(3, 12, ATTENDANCE_PRIVACY_MIN_COUNT);
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(hiddenWorlds).toBeGreaterThan(100_000);
    expect(shownWorlds).toBeGreaterThan(0);
  });

  it("窮舉：4 列（已驗證 0 到 6，門檻縮成 2 以涵蓋「全部達標」與「部分達標」的樣式）", () => {
    const { leaks, hiddenWorlds, shownWorlds } = exhaustLeaks(4, 6, 2);
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(hiddenWorlds).toBeGreaterThan(100_000);
    expect(shownWorlds).toBeGreaterThan(0);
  });

  it("窮舉：3 列（已驗證 0 到 8，門檻 3）", () => {
    const { leaks, shownWorlds } = exhaustLeaks(3, 8, 3);
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(shownWorlds).toBeGreaterThan(0);
  });

  it("窮舉測試本身有效：舊的「連帶隱藏」規則會被它抓到洩漏", () => {
    // 逐字複製審查報告的舊規則，確認這個攻擊者模型真的找得到反例（避免測試永遠通過）。
    const oldFlags = (rows: { verified: number; attended: number }[], minCount: number) => {
      const notAttended = (row: { verified: number; attended: number }) => Math.max(row.verified - row.attended, 0);
      const withheld = rows.map((row) => !(row.attended >= minCount && notAttended(row) >= minCount));
      if (!withheld.some(Boolean)) return withheld;
      const enough = () => {
        let attended = 0;
        let absent = 0;
        rows.forEach((row, index) => {
          if (!withheld[index]) return;
          attended += row.attended;
          absent += notAttended(row);
        });
        return attended >= minCount && absent >= minCount;
      };
      const candidates = rows.map((row, index) => ({ index, verified: row.verified })).filter((item) => !withheld[item.index]).sort((a, b) => a.verified - b.verified || a.index - b.index);
      for (const candidate of candidates) {
        if (enough()) break;
        withheld[candidate.index] = true;
      }
      const visible = withheld.flatMap((flag, index) => (flag ? [] : [index]));
      if (visible.length === 1) withheld[visible[0]!] = true;
      return withheld;
    };
    // 反例：已驗證 12／11／20／1、實際出席 6／5／4／1，舊規則顯示「6、5、隱藏、隱藏」。
    const rows = counts([12, 6], [11, 5], [20, 4], [1, 1]);
    expect(oldFlags(rows, 5)).toEqual([false, false, true, true]);
    // 在「畫面完全相同」的所有真實情況裡，第 4 列（已驗證 1 人）只剩出席 = 1 一種可能。
    const v = rows.map((row) => row.verified);
    const total = rows.reduce((sum, row) => sum + row.attended, 0);
    const possible = new Set<number>();
    const walk = (position: number, a: number[], sum: number) => {
      if (position === v.length) {
        if (sum !== total) return;
        const flags = oldFlags(v.map((verified, i) => ({ verified, attended: a[i]! })), 5);
        const same = flags.every((flag, i) => flag === [false, false, true, true][i]) && a[0] === 6 && a[1] === 5;
        if (same) possible.add(a[3]!);
        return;
      }
      for (let value = 0; value <= v[position]!; value += 1) walk(position + 1, [...a, value], sum + value);
    };
    walk(0, [], 0);
    expect([...possible]).toEqual([1]);
    // 新規則對同一份資料整欄隱藏。
    expect(attendanceColumnWithheld(rows)).toBe(true);
  });
});

describe("buildSourcePerformance", () => {
  it("依排名排序，「直接或未標記」在後、「其他」最後，並加總", () => {
    const result = buildSourcePerformance([
      row({ kind: "unmatched", paidOrders: 1, paidCents: 100 }),
      row({ kind: "other", registrations: 4, verified: 3, groupCount: 4, paidOrders: 1, paidCents: 500 }),
      row({ kind: "direct", registrations: 10, verified: 8 }),
      row({ kind: "utm", rank: 2, utmSource: "b", utmCampaign: "x", registrations: 6 }),
      row({ kind: "promo", rank: 1, promoKey: "k", promoName: "code-a", registrations: 7, verified: 7, paidOrders: 2, paidCents: 3_000 }),
    ]);

    expect(result.rows.map((item) => item.kind)).toEqual(["promo", "utm", "direct", "other", "unmatched"]);
    expect(result.rows.map((item) => item.label)).toEqual(["code-a", "b / x", DIRECT_SOURCE_LABEL, "其他（4 個來源）", "無法對應報名的訂單"]);
    expect(result.rows.map((item) => item.includesSelfReported)).toEqual([false, true, false, false, false]);
    expect(result.totalRegistrations).toBe(27);
    expect(result.totalVerified).toBe(18);
    expect(result.totalPaidOrders).toBe(4);
    expect(result.totalPaidAmountCents).toBe(3_600);
    expect(result.hasMergedSources).toBe(true);
    expect(new Set(result.rows.map((item) => item.key)).size).toBe(5);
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
    // 有一列人數太少，整欄都隱藏；「無法對應報名的訂單」沒有出席欄，也不算隱藏。
    expect(result.rows[0]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.rows[1]).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.rows[2]).toMatchObject({ kind: "unmatched", label: "無法對應報名的訂單", attendees: null, attendanceWithheld: false, registrations: 0, paidOrders: 1 });
    expect(result.hasUnmatchedOrders).toBe(true);
    expect(result.attendanceWithheld).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"attendees":2');
    expect(JSON.stringify(result)).not.toContain('"attendees":12');
  });

  it("所有來源列（含「其他」與「直接或未標記」）都達標才顯示整欄出席；一列不達標就整欄不顯示", () => {
    const good = (partial: Partial<SourceQueryRow> & Pick<SourceQueryRow, "kind">) => row({ registrations: 20, verified: 20, attended: 10, ...partial });
    const allGood = buildSourcePerformance([
      good({ kind: "promo", rank: 1, promoName: "a" }),
      good({ kind: "direct" }),
      good({ kind: "other", groupCount: 3 }),
    ]);
    expect(allGood.rows.map((item) => item.attendees)).toEqual([10, 10, 10]);
    expect(allGood.attendanceWithheld).toBe(false);

    for (const weak of ["direct", "other"] as const) {
      const result = buildSourcePerformance([
        good({ kind: "promo", rank: 1, promoName: "a" }),
        good({ kind: weak, groupCount: 2, verified: 20, attended: 4 }),
      ]);
      expect(result.rows.map((item) => item.attendees), weak).toEqual([null, null]);
      expect(result.rows.every((item) => item.attendanceWithheld)).toBe(true);
      expect(result.attendanceWithheld).toBe(true);
    }
  });

  it("清理後標籤相同的連結參數併成一列，加總不變", () => {
    const result = buildSourcePerformance([
      row({ kind: "utm", rank: 1, utmSource: "fb", utmCampaign: "c", registrations: 3, verified: 2, paidOrders: 1, paidCents: 100 }),
      row({ kind: "utm", rank: 2, utmSource: "fb​", utmCampaign: "c", registrations: 2, verified: 1, paidOrders: 1, paidCents: 50 }),
      row({ kind: "utm", rank: 3, utmSource: "tw", utmCampaign: "c", registrations: 1 }),
    ]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({ label: "fb / c", registrations: 5, verified: 3, paidOrders: 2, paidAmountCents: 150 });
    expect(result.totalRegistrations).toBe(6);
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
