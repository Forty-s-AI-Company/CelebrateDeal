import { describe, expect, it } from "vitest";
import {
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
  it("masks e-mail addresses in actor labels and target ids", () => {
    expect(maskIdentifier("owner@example.test")).toBe("o***@example.test");
    expect(maskIdentifier("payment-method-webhook:payuni")).toBe("payment-method-webhook:payuni");
    expect(maskIdentifier(null)).toBe("—");
    expect(maskIdentifier("x".repeat(130))).toHaveLength(121);
  });
});
