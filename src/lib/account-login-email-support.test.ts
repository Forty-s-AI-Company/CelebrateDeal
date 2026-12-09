import { describe, expect, it } from "vitest";
import {
  ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES,
  maskEmailsInSupportNote,
  supportLoginEmailEarliestApprovalAt,
  supportLoginEmailWaitMinutes,
} from "@/lib/account-login-email-support";

/** A10-01: the 30-minute wait before approval and the masked free text of the pending list. */
describe("support login email change helpers", () => {
  const createdAt = new Date("2026-12-09T02:00:00.000Z");

  it("puts the earliest approval 30 minutes after the request and rounds the minutes left up", () => {
    expect(ACCOUNT_LOGIN_EMAIL_SUPPORT_MIN_WAIT_MINUTES).toBe(30);
    expect(supportLoginEmailEarliestApprovalAt(createdAt)).toEqual(new Date("2026-12-09T02:30:00.000Z"));
    expect(supportLoginEmailWaitMinutes(createdAt, createdAt)).toBe(30);
    expect(supportLoginEmailWaitMinutes(createdAt, new Date("2026-12-09T02:00:01.000Z"))).toBe(30);
    expect(supportLoginEmailWaitMinutes(createdAt, new Date("2026-12-09T02:29:59.999Z"))).toBe(1);
    expect(supportLoginEmailWaitMinutes(createdAt, new Date("2026-12-09T02:30:00.000Z"))).toBe(0);
    expect(supportLoginEmailWaitMinutes(createdAt, new Date("2026-12-09T05:00:00.000Z"))).toBe(0);
  });

  it.each([
    ["Owner wrote from owner.name@example.test. Domain expired.", "Owner wrote from o***@example.test. Domain expired."],
    ["reply-to: OWNER@Example.Test", "reply-to: o***@example.test"],
    ["Email:a@b.test,b@c.test", "Email:a***@b.test,b***@c.test"],
    ["(owner@example.test) 與「second@example.test」", "(o***@example.test) 與「s***@example.test」"],
    ["請寄到owner@example.test。", "請***@example.test。"],
    ["broken@nodot and @handle", "*** and @handle"],
    ["Ticket CS-1024; owner approval OA-77.", "Ticket CS-1024; owner approval OA-77."],
    // Full-width "＠" from a Chinese input method, the small "﹫", and full-width letters (NFKC).
    ["本人來信 owner＠example.test", "本人來信 o***@example.test"],
    ["本人來信 owner﹫example.test", "本人來信 o***@example.test"],
    ["本人來信 ｏｗｎｅｒ＠ｅｘａｍｐｌｅ．ｔｅｓｔ。", "本人來信 o***@example.test。"],
  ])("masks the addresses in %j", (input, output) => {
    expect(maskEmailsInSupportNote(input)).toBe(output);
  });
});
