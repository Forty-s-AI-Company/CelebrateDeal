import { describe, expect, it } from "vitest";
import { COMMERCE_ORDER_STATUSES } from "@/lib/commerce-order-domain";
import {
  SUPPORT_CASE_CATEGORIES,
  SUPPORT_CASE_PRIORITIES,
  SUPPORT_CASE_STATUSES,
} from "@/lib/support-case-domain";
import {
  buyerOrderStatusLabel,
  buyerSupportCategoryLabel,
  buyerSupportPriorityLabel,
  buyerSupportStatusLabel,
} from "./buyer-support-labels";

const cases = [
  ["訂單狀態", COMMERCE_ORDER_STATUSES, buyerOrderStatusLabel],
  ["案件分類", SUPPORT_CASE_CATEGORIES, buyerSupportCategoryLabel],
  ["案件狀態", SUPPORT_CASE_STATUSES, buyerSupportStatusLabel],
  ["優先級", SUPPORT_CASE_PRIORITIES, buyerSupportPriorityLabel],
] as const;

describe("買家客服頁白話標籤", () => {
  for (const [name, codes, label] of cases) {
    it(`${name}：每個已知代碼都有中文標籤，且不等於原始代碼`, () => {
      for (const code of codes) {
        const text = label(code);
        expect(text).toMatch(/[一-鿿]/u);
        expect(text).not.toBe(code);
        expect(text).not.toMatch(/[a-z_]{3,}/);
      }
    });

    it(`${name}：未知代碼顯示「其他」，不外露原始字串`, () => {
      for (const unknown of ["weird_state", "toString", "__proto__", "", null, undefined]) {
        expect(label(unknown)).toBe("其他");
      }
    });
  }

  it("優先級不再顯示 P0/P1/P2", () => {
    expect(SUPPORT_CASE_PRIORITIES.map(buyerSupportPriorityLabel)).toEqual(["緊急", "優先處理", "一般"]);
  });
});
