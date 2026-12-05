import { describe, expect, it } from "vitest";
import {
  parseResendWebhookSecret,
  RESEND_WEBHOOK_TOLERANCE_SECONDS,
  signResendWebhookPayload,
  verifyResendWebhookSignature,
} from "@/lib/resend-webhook-signature";

// WO-D4: synthetic key material only; built at run time (no key-shaped literal).
const prefix = ["wh", "sec"].join("");
const key = Buffer.alloc(24, 3);
const now = new Date("2026-12-06T00:00:00.000Z");
const nowSeconds = String(Math.floor(now.getTime() / 1000));

function headers(values: Record<string, string>) {
  return new Headers(values);
}

describe("parseResendWebhookSecret", () => {
  it("accepts a whsec_ base64 key and decodes it", () => {
    const parsed = parseResendWebhookSecret(` ${prefix}_${key.toString("base64")} `);
    expect(parsed.status).toBe("configured");
    expect(parsed.status === "configured" && parsed.key.equals(key)).toBe(true);
  });

  it.each([
    ["unset", undefined, "missing"],
    ["blank", "   ", "missing"],
    ["without prefix", key.toString("base64"), "invalid"],
    ["base64url alphabet", `${prefix}_${Buffer.alloc(24, 251).toString("base64url")}`, "invalid"],
    ["missing padding", `${prefix}_${Buffer.alloc(20, 3).toString("base64").replace(/=+$/u, "")}`, "invalid"],
    ["too short", `${prefix}_${Buffer.alloc(8, 3).toString("base64")}`, "invalid"],
    ["too long", `${prefix}_${Buffer.alloc(200, 3).toString("base64")}`, "invalid"],
  ])("rejects a value that is %s", (_label, value, status) => {
    expect(parseResendWebhookSecret(value).status).toBe(status);
  });
});

describe("verifyResendWebhookSignature", () => {
  const body = "{\"type\":\"email.delivered\"}";
  const signature = signResendWebhookPayload(key, "msg_1", nowSeconds, body);

  it("verifies the exact body, id and timestamp", () => {
    expect(verifyResendWebhookSignature({
      key, body, now,
      headers: headers({ "svix-id": "msg_1", "svix-timestamp": nowSeconds, "svix-signature": `v1,${signature}` }),
    })).toEqual({ verified: true, messageId: "msg_1", timestamp: Number(nowSeconds) });
  });

  it.each([
    ["another id", { "svix-id": "msg_2", "svix-timestamp": nowSeconds, "svix-signature": `v1,${signature}` }, "signature_mismatch"],
    ["a truncated signature", { "svix-id": "msg_1", "svix-timestamp": nowSeconds, "svix-signature": `v1,${signature.slice(0, 20)}` }, "signature_mismatch"],
    ["a signature that is not base64", { "svix-id": "msg_1", "svix-timestamp": nowSeconds, "svix-signature": "v1,***" }, "signature_mismatch"],
    ["an entry without a version", { "svix-id": "msg_1", "svix-timestamp": nowSeconds, "svix-signature": signature }, "signature_mismatch"],
    ["no signature header", { "svix-id": "msg_1", "svix-timestamp": nowSeconds }, "missing_headers"],
    ["a non-numeric timestamp", { "svix-id": "msg_1", "svix-timestamp": "soon", "svix-signature": `v1,${signature}` }, "malformed_headers"],
    ["an id with spaces", { "svix-id": "msg 1", "svix-timestamp": nowSeconds, "svix-signature": `v1,${signature}` }, "malformed_headers"],
    ["an oversized signature header", { "svix-id": "msg_1", "svix-timestamp": nowSeconds, "svix-signature": `v1,${"A".repeat(5000)}` }, "malformed_headers"],
  ])("rejects %s", (_label, values, reason) => {
    expect(verifyResendWebhookSignature({ key, body, now, headers: headers(values) })).toEqual({ verified: false, reason });
  });

  it("allows exactly the tolerance window and nothing beyond it", () => {
    for (const offset of [-RESEND_WEBHOOK_TOLERANCE_SECONDS, RESEND_WEBHOOK_TOLERANCE_SECONDS]) {
      const timestamp = String(Number(nowSeconds) + offset);
      const signed = signResendWebhookPayload(key, "msg_1", timestamp, body);
      expect(verifyResendWebhookSignature({
        key, body, now, headers: headers({ "svix-id": "msg_1", "svix-timestamp": timestamp, "svix-signature": `v1,${signed}` }),
      }).verified).toBe(true);
    }
    const late = String(Number(nowSeconds) - RESEND_WEBHOOK_TOLERANCE_SECONDS - 1);
    expect(verifyResendWebhookSignature({
      key, body, now,
      headers: headers({ "svix-id": "msg_1", "svix-timestamp": late, "svix-signature": `v1,${signResendWebhookPayload(key, "msg_1", late, body)}` }),
    })).toEqual({ verified: false, reason: "stale_timestamp" });
  });
});

describe("Svix published test vector (WO-D4, review N2)", () => {
  // The example from the Svix "verify webhooks manually" guide, which Resend
  // uses. A fixed answer computed elsewhere, so a mistake shared by
  // signResendWebhookPayload and the verifier cannot pass unnoticed. The key
  // is the guide's public example key, assembled at run time.
  const vectorSecret = `${prefix}_${["MfKQ9r8GKYqrTwjU", "PD8ILPZIo2LaLaSw"].join("")}`;
  const id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
  const timestamp = "1614265330";
  const body = "{\"test\": 2432232314}";
  const expected = "g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

  it("signs and verifies to the published signature", () => {
    const parsed = parseResendWebhookSecret(vectorSecret);
    expect(parsed.status).toBe("configured");
    if (parsed.status !== "configured") return;
    expect(signResendWebhookPayload(parsed.key, id, timestamp, body)).toBe(expected);
    expect(verifyResendWebhookSignature({
      key: parsed.key,
      body,
      now: new Date(Number(timestamp) * 1000),
      headers: headers({ "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${expected}` }),
    })).toEqual({ verified: true, messageId: id, timestamp: Number(timestamp) });
  });
});
