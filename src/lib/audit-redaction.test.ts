import { describe, expect, it } from "vitest";
import {
  isPlainIdentifier,
  maskIdentifier,
  maskIpAddress,
  redactAuditSnapshotForDisplay,
  REDACTED_DEPTH,
  REDACTED_EMAIL,
  REDACTED_NUMBER,
  REDACTED_VALUE,
  scrubSensitiveText,
} from "@/lib/audit-redaction";

describe("maskIpAddress", () => {
  it("masks the last IPv4 octet", () => {
    expect(maskIpAddress("203.0.113.45")).toBe("203.0.113.*");
    expect(maskIpAddress(" 198.51.100.7 ")).toBe("198.51.100.*");
  });

  it("keeps only the first three IPv6 groups, expanding :: first", () => {
    expect(maskIpAddress("2001:db8:abcd:12::1")).toBe("2001:db8:abcd:*");
    expect(maskIpAddress("2001:DB8::1")).toBe("2001:db8:0:*");
    expect(maskIpAddress("fe80::1%eth0")).toBe("fe80:0:0:*");
    expect(maskIpAddress("::1")).toBe("0:0:0:*");
  });

  it("shows IPv4-mapped IPv6 as masked IPv4", () => {
    expect(maskIpAddress("::ffff:192.0.2.10")).toBe("192.0.2.*");
  });

  it("never echoes an unparsable value and shows a dash when empty", () => {
    expect(maskIpAddress("not-an-ip a@b.test")).toBe("無法辨識");
    expect(maskIpAddress("300.1.1.1")).toBe("無法辨識");
    expect(maskIpAddress("1:2:3:4:5:6:7:8:9")).toBe("無法辨識");
    expect(maskIpAddress("1::2::3")).toBe("無法辨識");
    expect(maskIpAddress(null)).toBe("—");
    expect(maskIpAddress("")).toBe("—");
  });
});

describe("scrubSensitiveText", () => {
  it("removes e-mail addresses, phone numbers and card-like digit runs", () => {
    expect(scrubSensitiveText("contact owner@example.test now")).toBe(`contact ${REDACTED_EMAIL} now`);
    expect(scrubSensitiveText("call 0912-345-678 or 0912345678")).toBe(`call ${REDACTED_NUMBER} or ${REDACTED_NUMBER}`);
    expect(scrubSensitiveText("intl +886912345678")).toBe(`intl ${REDACTED_NUMBER}`);
    expect(scrubSensitiveText("card 4111 1111 1111 1111 used")).toBe(`card ${REDACTED_NUMBER} used`);
  });

  it("keeps ids, dates and short numbers", () => {
    const text = "order CD-261205-0001 at 2026-12-05T10:00:00.000Z amount 1200 id ckx1y2z3";
    expect(scrubSensitiveText(text)).toBe(text);
  });
});

describe("scrubSensitiveText: phone numbers in less common spellings (A9-04)", () => {
  it.each([
    ["0912.345.678", "dots"],
    ["0912 345 678", "spaces"],
    ["0912-345-678", "hyphens"],
    ["0912345678", "no separator"],
    ["09 12 345 678", "pairs"],
    ["+886-912-345-678", "+886 with hyphens"],
    ["+886 912 345 678", "+886 with spaces"],
    ["+886.912.345.678", "+886 with dots"],
    ["886912345678", "886 without plus"],
    ["+886 (0)912 345 678", "+886 with a bracketed trunk 0"],
    ["02.2345.6789", "landline with dots"],
    ["(02)2345-6789", "landline with brackets"],
    ["+886 2 2345 6789", "landline with country code"],
  ])("masks %s (%s)", (phone) => {
    expect(scrubSensitiveText(`call ${phone} now`)).toBe(`call ${REDACTED_NUMBER} now`);
    expect(isPlainIdentifier(phone)).toBe(false);
    expect(maskIdentifier(phone)).toBe(REDACTED_NUMBER);
  });
});

describe("scrubSensitiveText: system ids are kept, personal data is not (A9-04)", () => {
  // Digit-heavy uuid groups used to be read as a 13+ digit card run.
  const digitUuid = "20261209-1234-4567-8901-123456789012";
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const cuid = "cmabc0def1ghi2jkl3mno4pqr";
  const ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

  it.each([
    ["uuid v4", uuid],
    ["uuid with digit-only groups", digitUuid],
    ["uppercase uuid", uuid.toUpperCase()],
    ["cuid", cuid],
    ["ULID", ulid],
    ["id after a label", `payment-method-webhook:${cuid}`],
    ["id in a sentence", `order ${digitUuid} paid by ${cuid}.`],
    ["order number", "CD-261205-0001"],
    ["ISO timestamp", "2026-12-05T10:00:00.000Z"],
  ])("keeps %s", (_label, text) => {
    expect(scrubSensitiveText(text)).toBe(text);
    expect(maskIdentifier(text)).toBe(text);
  });

  it.each([
    ["plain ids", uuid, true],
    ["cuid", cuid, true],
    ["label with id", `payment-method-webhook:${cuid}`, true],
    ["phone", "0912.345.678", false],
    ["e-mail", "owner@example.test", false],
  ])("isPlainIdentifier: %s", (_label, text, expected) => {
    expect(isPlainIdentifier(text)).toBe(expected);
  });

  it.each([
    ["phone next to an id", `${cuid} 0912.345.678`, `${cuid} ${REDACTED_NUMBER}`],
    ["phone right after a uuid", `${uuid}, 0912 345 678`, `${uuid}, ${REDACTED_NUMBER}`],
    ["card number next to an id", `${cuid} 4111 1111 1111 1111`, `${cuid} ${REDACTED_NUMBER}`],
    ["card number with hyphens", "4111-1111-1111-1111", REDACTED_NUMBER],
    ["national id next to an id", `${uuid} A123456789`, `${uuid} ${REDACTED_NUMBER}`],
    ["e-mail whose local part is a cuid", `${cuid}@example.test`, REDACTED_EMAIL],
    ["e-mail whose local part is a uuid", `${uuid}@example.test`, REDACTED_EMAIL],
    ["e-mail spelled with [at]", `${cuid} [at] example.test`, REDACTED_EMAIL],
    ["cuid-shaped value built around a phone number", "c0912345678abcdefghijklmn", `c${REDACTED_NUMBER}abcdefghijklmn`],
    ["id glued to a phone number", `${cuid}0912345678`, `${cuid}${REDACTED_NUMBER}`],
  ])("still masks personal data: %s", (_label, text, expected) => {
    expect(scrubSensitiveText(text)).toBe(expected);
  });

  it("still masks a password-like token next to an id", () => {
    expect(scrubSensitiveText(`${cuid} Passw0rd-ABCdef12`)).toBe(`${cuid} ${REDACTED_VALUE}`);
  });
});

describe("redactAuditSnapshotForDisplay", () => {
  it("shows allowlisted keys and hides every other value while keeping the key name", () => {
    const result = redactAuditSnapshotForDisplay({
      id: "rec_1",
      status: "active",
      vendorId: "vendor_1",
      suspendedAt: "2026-12-01T00:00:00.000Z",
      isActive: true,
      refundedAmountCents: 1200,
      attemptCount: 3,
      title: "Some product title",
      description: "free text",
      unknownField: 42,
    });
    expect(result).toEqual({
      id: "rec_1",
      status: "active",
      vendorId: "vendor_1",
      suspendedAt: "2026-12-01T00:00:00.000Z",
      isActive: true,
      refundedAmountCents: 1200,
      attemptCount: 3,
      title: REDACTED_VALUE,
      description: REDACTED_VALUE,
      unknownField: REDACTED_VALUE,
    });
  });

  it("hides sensitive keys even when an allow rule would match (deny wins)", () => {
    const result = redactAuditSnapshotForDisplay({
      email: "owner@example.test",
      maskedEmail: "o***@example.test",
      emailVerifiedAt: "2026-12-01T00:00:00.000Z",
      phone: "0912345678",
      passwordHash: "synthetic-hash",
      tokenId: "tok_1",
      sessionTokenHash: "abc",
      customerId: "cust_1",
      buyerName: "Synthetic Buyer",
      name: "Synthetic Person",
      ipAddress: "203.0.113.45",
      apiKey: "synthetic-key",
      recoveryCodeCount: 8,
      jti: "jwt-id",
    }) as Record<string, unknown>;
    for (const value of Object.values(result)) expect(value).toBe(REDACTED_VALUE);
    expect(JSON.stringify(result)).not.toMatch(/example\.test|0912345678|synthetic|Synthetic|203\.0\.113|jwt-id|tok_1|cust_1/u);
  });

  it("walks nested objects and arrays, hiding sensitive containers entirely", () => {
    const result = redactAuditSnapshotForDisplay({
      settlement: { id: "set_1", status: "locked", memo: "private memo", payouts: [{ id: "p1", amountCents: 500, bankAccount: "12345678901234" }] },
      customer: { id: "cust_1", status: "vip" },
      betaFeatureGrants: ["upsell_offers", "email_sequences"],
      headers: { authorization: "Bearer x" },
    });
    expect(result).toEqual({
      settlement: { id: "set_1", status: "locked", memo: REDACTED_VALUE, payouts: [{ id: "p1", amountCents: 500, bankAccount: REDACTED_VALUE }] },
      customer: REDACTED_VALUE,
      betaFeatureGrants: ["upsell_offers", "email_sequences"],
      headers: REDACTED_VALUE,
    });
  });

  it("scrubs e-mails and phone numbers inside allowlisted free text and truncates long strings", () => {
    const result = redactAuditSnapshotForDisplay({
      reason: "Buyer owner@example.test asked by phone 0912345678",
      status: "x".repeat(300),
    }) as { reason: string; status: string };
    expect(result.reason).toBe(`Buyer ${REDACTED_EMAIL} asked by phone ${REDACTED_NUMBER}`);
    expect(result.status.startsWith("x".repeat(200))).toBe(true);
    expect(result.status).toContain("已截斷");
    expect(result.status.length).toBeLessThan(220);
  });

  it("hides a top-level scalar, keeps null, and stops at the depth limit", () => {
    expect(redactAuditSnapshotForDisplay("owner@example.test")).toBe(REDACTED_VALUE);
    expect(redactAuditSnapshotForDisplay(12)).toBe(REDACTED_VALUE);
    expect(redactAuditSnapshotForDisplay(null)).toBeNull();
    expect(redactAuditSnapshotForDisplay(undefined)).toBeNull();
    const deep = { a: { b: { c: { d: { e: { f: { g: { id: "too-deep" } } } } } } } };
    expect(JSON.stringify(redactAuditSnapshotForDisplay(deep))).toContain(REDACTED_DEPTH);
    expect(JSON.stringify(redactAuditSnapshotForDisplay(deep))).not.toContain("too-deep");
  });

  it("hides allowlisted keys whose value is an object it cannot judge as a leaf", () => {
    // An allowlisted key holding a nested object is walked; its own leaves still need allowed keys.
    expect(redactAuditSnapshotForDisplay({ status: { secret: "s", status: "ok" } })).toEqual({ status: { secret: REDACTED_VALUE, status: "ok" } });
  });

  it("caps long arrays", () => {
    const result = redactAuditSnapshotForDisplay({ actions: Array.from({ length: 60 }, (_, index) => `a${index}`) }) as { actions: string[] };
    expect(result.actions).toHaveLength(51);
    expect(result.actions.at(-1)).toBe("…另有 10 筆");
  });
});

describe("maskIdentifier", () => {
  it("shows plain identifiers as-is", () => {
    expect(maskIdentifier("payment-method-webhook:payuni")).toBe("payment-method-webhook:payuni");
    expect(maskIdentifier("ckabc123def456ghi789jkl0")).toBe("ckabc123def456ghi789jkl0");
    expect(maskIdentifier("CD-261205-0001")).toBe("CD-261205-0001");
    expect(maskIdentifier(null)).toBe("—");
  });

  it("treats anything else as free text and scrubs it (m1)", () => {
    expect(maskIdentifier("owner@example.test")).toBe(REDACTED_EMAIL);
    expect(maskIdentifier("0912345678")).toBe(REDACTED_NUMBER);
    expect(maskIdentifier("A123456789")).toBe(REDACTED_NUMBER);
    expect(maskIdentifier("Synthetic-Passw0rd-Typed")).toBe(REDACTED_VALUE);
    expect(maskIdentifier("王小明 0912345678")).toBe(`王小明 ${REDACTED_NUMBER}`);
    expect(maskIdentifier("x".repeat(130))).toHaveLength(121);
  });
});

describe("isPlainIdentifier", () => {
  it("accepts ids and role labels, rejects personal data and password-like values", () => {
    expect(isPlainIdentifier("owner")).toBe(true);
    expect(isPlainIdentifier("ckabc123def456ghi789jkl0")).toBe(true);
    expect(isPlainIdentifier("owner@example.test")).toBe(false);
    expect(isPlainIdentifier("0912345678")).toBe(false);
    expect(isPlainIdentifier("tel0912345678")).toBe(false);
    expect(isPlainIdentifier("A123456789")).toBe(false);
    expect(isPlainIdentifier("Synthetic-Passw0rd-Typed")).toBe(false);
    expect(isPlainIdentifier("has space")).toBe(false);
  });
});

describe("scrubSensitiveText gaps found in review (m3)", () => {
  it.each([
    ["landline with dashes", "call 02-2345-6789 today", `call ${REDACTED_NUMBER} today`],
    ["landline with parentheses", "call (02)2345-6789", `call ${REDACTED_NUMBER}`],
    ["886 without +", "886912345678", REDACTED_NUMBER],
    ["+886 landline", "+886 2 2345 6789", REDACTED_NUMBER],
    ["mobile glued to letters", "tel0912345678", `tel${REDACTED_NUMBER}`],
    ["national ID", "身分證 A123456789", `身分證 ${REDACTED_NUMBER}`],
    ["resident ID", "A812345678", REDACTED_NUMBER],
    ["Chinese domain e-mail", "寄到 名字@例子.台灣 謝謝", `寄到 ${REDACTED_EMAIL} 謝謝`],
    ["[at] spelling", "a [at] b.com", REDACTED_EMAIL],
    ["password-like token", "pw is Xk9#mQ2!vL7pRt", `pw is ${REDACTED_VALUE}`],
  ])("%s", (_label, input, expected) => {
    expect(scrubSensitiveText(input)).toBe(expected);
  });

  it("keeps timestamps, uuids, cuids, order numbers and ordinary words", () => {
    const text = "at 2026-12-05T10:00:00.000Z uuid 3f2b1c4d-9a8e-4f7a-b6c5-1234567890ab cuid ckabc123def456ghi789jkl0 order CD-261205-0001 version 2.3.4 refundedAmountCents";
    expect(scrubSensitiveText(text)).toBe(text);
  });
});

describe("snapshot keys (m2, n4)", () => {
  it("renames keys that are themselves personal data and hides their subtree", () => {
    const result = redactAuditSnapshotForDisplay({
      "alice@example.com": { status: "ok" },
      "0912345678": "x",
      tel0912345678: "y",
      "收件人 王小明": "z",
      status: "ok",
    });
    expect(result).toEqual({
      "[鍵名已遮蔽 #1]": REDACTED_VALUE,
      "[鍵名已遮蔽 #2]": REDACTED_VALUE,
      "[鍵名已遮蔽 #3]": REDACTED_VALUE,
      "[鍵名已遮蔽 #4]": REDACTED_VALUE,
      status: "ok",
    });
    expect(JSON.stringify(result)).not.toMatch(/alice|0912345678|王小明/u);
  });

  it("caps the number of keys per object", () => {
    const wide = Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`field${index}Id`, `v${index}`]));
    const result = redactAuditSnapshotForDisplay(wide) as Record<string, unknown>;
    expect(Object.keys(result)).toHaveLength(101);
    expect(result["…"]).toBe("另有 30 個欄位");
  });

  it("hides LINE user ids and ip-prefixed keys even though they end in Id", () => {
    expect(redactAuditSnapshotForDisplay({ lineUserId: "U1234", ipId: "203.0.113.45", liveId: "live_1" })).toEqual({
      lineUserId: REDACTED_VALUE,
      ipId: REDACTED_VALUE,
      liveId: "live_1",
    });
  });
});

describe("A13-05: full-width and unusual phone spellings", () => {
  it.each([
    ["full-width digits", "０９１２３４５６７８"],
    ["full-width digits with ASCII hyphens", "０９１２-３４５-６７８"],
    ["full-width digits and full-width hyphens", "０９１２－３４５－６７８"],
    ["full-width +886", "＋８８６ ９１２ ３４５ ６７８"],
    ["ideographic spaces", "０９１２　３４５　６７８"],
    ["full-width dots", "０９１２．３４５．６７８"],
    ["full-width landline with parentheses", "（０２）２３４５－６７８９"],
    ["en dash separators", "0912–345–678"],
    ["underscore separators", "0912_345_678"],
    ["+886 with hyphens", "+886 912-345-678"],
    ["00886 prefix", "00886 912 345 678"],
    ["+886 with (0)", "+886 (0)912 345 678"],
  ])("hides %s", (_label, input) => {
    expect(scrubSensitiveText(input)).toBe(REDACTED_NUMBER);
    expect(isPlainIdentifier(input)).toBe(false);
    expect(maskIdentifier(input)).toBe(REDACTED_NUMBER);
  });

  it("hides a full-width phone inside a sentence and keeps the Chinese punctuation around it", () => {
    expect(scrubSensitiveText("電話：０９１２３４５６７８，請回電")).toBe(`電話：${REDACTED_NUMBER}，請回電`);
  });

  it("hides a full-width national id and a full-width e-mail", () => {
    expect(scrubSensitiveText("Ａ１２３４５６７８９")).toBe(REDACTED_NUMBER);
    expect(scrubSensitiveText("寄到 ａｂｃ＠ｅｘａｍｐｌｅ．ｃｏｍ")).toBe(`寄到 ${REDACTED_EMAIL}`);
  });

  it("leaves ordinary full-width Chinese punctuation alone", () => {
    const text = "已退款，原因：重複扣款（客服確認）！";
    expect(scrubSensitiveText(text)).toBe(text);
  });

  it("never treats a full-width or unusual phone as a plain identifier", () => {
    for (const input of ["０９１２３４５６７８", "0912_345_678", "00886912345678", "+886.912.345.678"]) {
      expect(isPlainIdentifier(input)).toBe(false);
    }
  });

  it("hides full-width phones in snapshot values and keys", () => {
    const redacted = redactAuditSnapshotForDisplay({ reason: "聯絡 ０９１２３４５６７８", "０９１２３４５６７８": "x" }) as Record<string, unknown>;
    expect(redacted.reason).toBe(`聯絡 ${REDACTED_NUMBER}`);
    expect(redacted["[鍵名已遮蔽 #1]"]).toBe(REDACTED_VALUE);
  });
});

describe("A13-05: ids that are not phone numbers stay readable", () => {
  it.each([
    ["uuid v4", "550e8400-e29b-41d4-a716-446655440000"],
    ["uuid v4 with digit-only groups", "12345678-1234-4123-8123-123456789012"],
    ["cuid", "ckabc123def456ghi789jkl0"],
    ["cuid with a 9-digit run", "ckx9120000abcdefghijklmno"],
    ["cuid with digits between letters", "clx912abc345def678ghi90jk"],
    ["ULID", "01ARZ3NDEKTSV4RRFFQ69G5FAV"],
    ["hex digest without hyphens", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"],
    ["hex id holding digits that look like a phone", "e5f3a9120345678b"],
    ["sha1", "9fceb02d0ae598e95dc970b74767f19372d61af8"],
    ["ObjectId", "507f1f77bcf86cd799439011"],
    ["ISO timestamp", "2026-12-12T09:12:34.567Z"],
    ["compact timestamp", "20261212091234567"],
    ["epoch milliseconds", "1765526400000"],
    ["order number", "CD-261205-0001"],
    ["digits split by hyphens", "order-912-345-678"],
    ["short digit run", "0912345"],
    ["version", "1.0.912.345.678"],
  ])("keeps %s", (_label, input) => {
    expect(scrubSensitiveText(input)).toBe(input);
    expect(maskIdentifier(input)).toBe(input);
  });

  it("keeps an id next to a phone and hides only the phone", () => {
    expect(scrubSensitiveText("ckx9120000abcdefghijklmno called ０９１２３４５６７８")).toBe(`ckx9120000abcdefghijklmno called ${REDACTED_NUMBER}`);
  });

  it("does not trust an id-shaped value built around a phone or card number", () => {
    expect(scrubSensitiveText("c0912345678abcdefghijklmn")).not.toContain("0912345678");
    expect(scrubSensitiveText("c4111111111111111abcdefgh")).not.toContain("4111111111111111");
    expect(scrubSensitiveText("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6 tel0912345678")).toContain(REDACTED_NUMBER);
  });

  it("still hides a card-like run that is not a timestamp", () => {
    expect(scrubSensitiveText("4111111111111111")).toBe(REDACTED_NUMBER);
    expect(scrubSensitiveText("4111 1111 1111 1111")).toBe(REDACTED_NUMBER);
  });
});
