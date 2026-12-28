import { describe, expect, it } from "vitest";

import { voidCommissionConfirmMessage } from "./void-affiliate-commission-form";

const target = { label: "乙夥伴", vendorName: "甲商家", monthKey: "2026-05", commissionAmountCents: 123400 };

describe("voidCommissionConfirmMessage (A20-10)", () => {
  it.each([["pending", "確認作廢這筆聯盟佣金？"], ["paid", "確認沖回這筆已付款佣金的帳目？"]])("names who and how much before a %s commission is voided", (status, title) => {
    const [first, ...details] = voidCommissionConfirmMessage(status, target).split("\n");
    expect(first).toBe(title);
    expect(details).toEqual(expect.arrayContaining(["推廣者：乙夥伴", "商家：甲商家", "入帳月份：2026-05", "原始佣金：NT$1,234"]));
  });
});
