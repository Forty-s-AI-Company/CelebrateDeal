import { createCipheriv, createDecipheriv, createHash, randomInt, randomUUID } from "node:crypto";

/**
 * Synthetic PayUni for database tests (A21-02): locally signed UPP Notify
 * bodies and trade-query answers under fake merchant keys. Nothing here
 * contacts PayUni; `query` replaces `fetch` in the test that uses it.
 */
const HASH_KEY = "12345678901234567890123456789012";
const HASH_IV = "1234567890123456";
const MERCHANT = "TESTMER";

export const SYNTHETIC_PAYUNI_ENV: Record<string, string> = {
  PAYUNI_ENV: "sandbox",
  PAYUNI_SANDBOX_MERCHANT_ID: MERCHANT,
  PAYUNI_SANDBOX_HASH_KEY: HASH_KEY,
  PAYUNI_SANDBOX_HASH_IV: HASH_IV,
  PAYMENT_PROVIDER: "payuni",
  PAYMENT_RECONCILE_ENABLED: "true",
  VERCEL_ENV: "",
  CSRF_SECRET: "synthetic-payuni-secret-longer-than-32-bytes",
  NEXT_PUBLIC_APP_URL: "https://synthetic-payuni.example.test",
};

function encrypt(payload: Record<string, unknown>) {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(HASH_KEY), Buffer.from(HASH_IV), { authTagLength: 16 });
  const plaintext = new URLSearchParams(
    Object.entries(payload).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
  ).toString();
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
  return Buffer.from(`${encrypted}:::${cipher.getAuthTag().toString("base64")}`).toString("hex");
}

function signedBody(payload: Record<string, unknown>, outer: Record<string, string> = {}) {
  const encryptInfo = encrypt(payload);
  const hashInfo = createHash("sha256").update(`${HASH_KEY}${encryptInfo}${HASH_IV}`).digest("hex").toUpperCase();
  return new URLSearchParams({ MerID: MERCHANT, Version: "2.0", ...outer, EncryptInfo: encryptInfo, HashInfo: hashInfo }).toString();
}

function requestedOrder(init: RequestInit | undefined) {
  const encryptInfo = (init?.body as URLSearchParams).get("EncryptInfo")!;
  const [encrypted, tag] = Buffer.from(encryptInfo, "hex").toString("utf8").split(":::");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(HASH_KEY), Buffer.from(HASH_IV));
  decipher.setAuthTag(Buffer.from(tag!, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(encrypted!, "base64")), decipher.final()]).toString("utf8");
  return new URLSearchParams(plain).get("MerTradeNo")!;
}

/**
 * The two shapes a PayUni trade number is tested with (A21-14): digits only,
 * as in PayUni's own PHP SDK examples (19 and 20 digits), and letters with a
 * long digit run. Both always hold a run that looks like a card number.
 */
export const SYNTHETIC_TRADE_NUMBER_KINDS = ["digits", "alphanumeric"] as const;
export type SyntheticTradeNumberKind = (typeof SYNTHETIC_TRADE_NUMBER_KINDS)[number];

export function syntheticTradeDigits(length: number) {
  return Array.from({ length }, (_, index) => randomInt(index === 0 ? 1 : 0, 10)).join("");
}

export function syntheticTradeNumber(kind: SyntheticTradeNumberKind) {
  return kind === "digits" ? syntheticTradeDigits(20) : `ST123456789012${randomUUID().slice(0, 8)}`;
}

/** The signed UPP Notify request PayUni sends for one trade (TradeStatus 1 paid, 2 failed). */
export function payUniNotify(input: {
  orderNumber: string; tradeNo: string; amountCents: number; tradeStatus?: "1" | "2"; paymentType?: string;
  /** The unsigned envelope Status, when something on the way changed it. */
  outerStatus?: string;
  source?: "notify" | "return";
}) {
  const tradeStatus = input.tradeStatus ?? "1";
  const status = tradeStatus === "1" ? "SUCCESS" : "UNAPPROVED";
  return new Request(`https://app.example.test/api/webhooks/payments?provider=payuni&source=${input.source ?? "notify"}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: signedBody({
      MerID: MERCHANT, Status: status, TradeStatus: tradeStatus, PaymentType: input.paymentType ?? "1",
      MerTradeNo: input.orderNumber, TradeNo: input.tradeNo, TradeAmt: input.amountCents / 100,
    }, { Status: input.outerStatus ?? status }),
  });
}

/** A signed refund notice in PayUni's older notice shape (whether PayUni sends one is not confirmed in the Sandbox). */
export function payUniRefundNotice(input: { orderNumber: string; tradeNo: string; closeNo: string; refundAmountCents: number }) {
  return new Request("https://app.example.test/api/webhooks/payments?provider=payuni&source=notify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: signedBody({
      MerID: MERCHANT, EventType: "refunded", MerTradeNo: input.orderNumber, TradeNo: input.tradeNo,
      CloseNo: input.closeNo, RefundAmount: input.refundAmountCents / 100,
    }),
  });
}

export type SyntheticTrade = {
  tradeNo: string;
  tradeStatus: string;
  amountCents: number;
  paymentType?: string;
  dataSource?: "A" | "B";
  /** PayUni CloseStatus of a paid trade; "3" is a cancelled capture. */
  closeStatus?: string;
};
export type SyntheticPayUniAnswer = SyntheticTrade | "not_found" | "network";

/** Answers PayUni trade queries from `answers` (default: the order is unknown) and records every query. */
export function createSyntheticPayUniQuery() {
  const state = {
    answers: new Map<string, SyntheticPayUniAnswer>(),
    calls: [] as string[],
    /** Runs inside the provider call, before the answer returns. */
    during: null as null | ((orderNumber: string) => Promise<void> | void),
    async query(url: string | URL | Request, init?: RequestInit) {
      if (String(url) !== "https://sandbox-api.payuni.com.tw/api/trade/query") throw new Error(`Unexpected request in a synthetic test: ${String(url)}`);
      const orderNumber = requestedOrder(init);
      state.calls.push(orderNumber);
      const answer = state.answers.get(orderNumber) ?? "not_found";
      await state.during?.(orderNumber);
      if (answer === "network") throw Object.assign(new Error("synthetic timeout"), { name: "TimeoutError" });
      if (answer === "not_found") return new Response(signedBody({ Status: "QUERY03001" }));
      const amount = String(answer.amountCents / 100);
      return new Response(signedBody({
        Status: "SUCCESS",
        Result: {
          MerTradeNo: orderNumber, TradeNo: answer.tradeNo, TradeAmt: amount, TradeStatus: answer.tradeStatus,
          PaymentType: answer.paymentType ?? "1", DataSource: answer.dataSource ?? "A",
          ...(answer.tradeStatus === "1" ? { RemainAmt: amount } : {}),
          ...(answer.closeStatus ? { CloseStatus: answer.closeStatus } : {}),
        },
      }));
    },
  };
  return state;
}
