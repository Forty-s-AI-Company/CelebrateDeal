import { createCipheriv, createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  attestOperationHost,
  capturePayUniConfirmationDialog,
  capturePayUniFormFieldDiagnostic,
  createPayUniPresubmitDiagnostic,
  defaultRequest,
  fillPayUniCardFields,
  fixedBrowserEnvironment,
  formatPayUniDialogDiagnostic,
  formatPayUniFormFieldDiagnostic,
  formatPayUniPresubmitDiagnostic,
  nativePayUniDialogCapture,
  payUniFormFieldFailure,
  prepareIssuedRecoveryCheckout,
  readFixedInputs,
  recordPayUniDialogCapture,
  recordPayUniExternalHost,
  selectPayUniOneTimeCredit,
  settlePayUniBeforeSubmit,
  settleTiming,
  trackPayUniRequests,
  validateInvocation,
  waitForPayUniPageReady,
} from "./mvp-payuni-sandbox-e2e.mjs";
import {
  PAYUNI_LOCAL_RATE_LIMIT_CODE,
  getDefaultPayuniRateGuard,
  isPayuniRateLimitError,
  watchPayuniResponses,
} from "./lib/payuni-rate-guard.mjs";
import { STAGING_ALIAS_HOST } from "./secure-staging-runner.mjs";

/**
 * A4-05: PayUni Sandbox drill for "the Notify never arrived" (A-2 05,
 * `/api/jobs/payment-reconcile`).
 *
 * Phase `pay` (this file) creates the fixed WP4 synthetic buyer checkout for
 * the attested staging deployment (one per source SHA, NT$1, server-priced),
 * then pays it in PayUni Sandbox with the callback targets withheld: before
 * the UPP form is posted, the runner decrypts the server-built EncryptInfo with
 * the Sandbox key, proves every field is the one the application built
 * (merchant, order number, server amount, card-only flag, the payment deadline
 * `TradeLExpireSec` (A7), the two staging callback URLs), and replaces only
 * NotifyURL and ReturnURL with a path that has no route on staging. PayUni's
 * Notify then gets a 404 and the payer's
 * Return POST is answered inside the isolated browser, so the application
 * never learns about the payment. Amount, order number and merchant are never
 * changed. The signed Return is decrypted in memory only to prove PayUni
 * reported the payment as paid; it is never forwarded.
 *
 * Phase `verify` lives in `payuni-lost-callback-proof.ts` (read-only staging
 * database snapshot plus a read-only PayUni query); it runs once right after
 * this step (expecting the callback to be missing) and again after the
 * reconcile job (expecting exactly one reconciled posting).
 *
 * The receipt carries fixed enums, booleans, counts and the sanitized PayUni
 * settlement codes (TradeStatus/CloseStatus/RemainAmt...) only: no order
 * number, trade number, URL, card value, key or provider text.
 */

/** v2 (A4-05): provider.afterPayment carries resultShape/rowCheck, and a paid receipt must agree with its query evidence. */
export const LOST_CALLBACK_PAY_SCHEMA = "celebratedeal-payuni-lost-callback-pay/v2";
export const PAYUNI_UPP_URL = "https://sandbox-api.payuni.com.tw/api/upp";
export const PAYUNI_QUERY_URL = "https://sandbox-api.payuni.com.tw/api/trade/query";
const PAYUNI_HOSTS = new Set(["sandbox-api.payuni.com.tw", "sandbox-vendor.payuni.com.tw"]);
/** No route exists here on staging: a Notify sent to it is a 404 and changes nothing. */
export const LOST_CALLBACK_SINK_PATH = "/api/qa/payuni-lost-callback-sink";
const APP_CALLBACK_PATH = "/api/webhooks/payments";
/** Exactly the fields `createCheckoutSession` encrypts for a PayUni UPP checkout (payuni.ts). */
export const UPP_ENCRYPTED_FIELDS = Object.freeze(["MerID", "MerTradeNo", "TradeAmt", "Timestamp", "ProdDesc", "TradeLExpireSec", "Credit", "ReturnURL", "NotifyURL"]);
/** `PAYUNI_TRADE_EXPIRE_SEC` in src/lib/checkout-payment-window.ts (parity locked by checkout-payment-window.test.ts). */
export const UPP_TRADE_EXPIRE_SEC = 600;
const FORM_FIELDS = Object.freeze(["MerID", "Version", "EncryptInfo", "HashInfo"]);
const FIXED_AMOUNT_CENTS = 100;
const SYNTHETIC_PAYER_EMAIL = "wp4-buyer-v1@invalid.example";
const REQUEST_TIMEOUT_MS = 30_000;
const RETURN_WAIT_MS = 90_000;
/** After a dismissed native dialog, how long a Return may still arrive before the drill stops. */
const NATIVE_DIALOG_RETURN_GRACE_MS = 15_000;
const PROVIDER_QUERY_ATTEMPTS = 6;
const PROVIDER_QUERY_INTERVAL_MS = 10_000;
const RECEIPT_DIRECTORY = "payuni-lost-callback";
const PAY_RECEIPT_FILENAME = "pay.json";

export const PAY_FAILURE_CODES = Object.freeze([
  "NONE",
  "INPUT_REJECTED",
  "KEYS_REJECTED",
  "ALIAS_ATTESTATION_FAILED",
  "CHECKOUT_PREPARATION_REJECTED",
  "CHECKOUT_SHAPE_REJECTED",
  "FORM_SIGNATURE_REJECTED",
  "FORM_FIELDS_REJECTED",
  "PAYMENT_PROVIDER_HTTP_REJECTED",
  "PAYMENT_PAGE_REJECTED",
  /** The card fields never settled (value, enabled button, quiet PayUni traffic): nothing was submitted. */
  "PAYMENT_FIELDS_UNSETTLED",
  "PAYMENT_CONFIRMATION_DIALOG",
  "PAYMENT_RETURN_UNOBSERVED",
  "PAYMENT_RETURN_REJECTED",
  "PAYMENT_NOT_PAID",
  "APP_CALLBACK_ATTEMPTED",
  "PROVIDER_QUERY_UNCONFIRMED",
  /** The local PayUni rate guard (scripts/lib/payuni-rate-guard.mjs) refused to send, or PayUni answered 403/429. */
  PAYUNI_LOCAL_RATE_LIMIT_CODE,
  "INTERNAL_REJECTED",
]);
const FAILURES = new Set(PAY_FAILURE_CODES);

class DrillError extends Error {
  constructor(code) {
    super(FAILURES.has(code) ? code : "INTERNAL_REJECTED");
    this.name = "DrillError";
    this.code = FAILURES.has(code) ? code : "INTERNAL_REJECTED";
  }
}

function reject(code) {
  throw new DrillError(code);
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

/**
 * The PayUni AES-256-GCM envelope with the Sandbox key material (same scheme
 * as `src/lib/payment-providers/payuni.ts`). Field order is kept so a
 * re-encrypted payload differs from the original only in the replaced values.
 */
export function payUniSandboxCrypto({ key, iv } = {}) {
  if (typeof key !== "string" || typeof iv !== "string" || Buffer.byteLength(key) !== 32 || Buffer.byteLength(iv) !== 16) {
    reject("KEYS_REJECTED");
  }
  return Object.freeze({
    encrypt(entries) {
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv), { authTagLength: 16 });
      const plaintext = new URLSearchParams(entries.map(([name, value]) => [name, String(value)])).toString();
      const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
      return Buffer.from(`${encrypted}:::${cipher.getAuthTag().toString("base64")}`).toString("hex");
    },
    /** Ordered [name, value] pairs; throws on a wrong key, a forged tag or a malformed envelope. */
    decrypt(value) {
      if (typeof value !== "string" || !/^[0-9a-f]+$/iu.test(value) || value.length > 16_384) throw new Error("envelope");
      const [encrypted, tag] = Buffer.from(value, "hex").toString("utf8").split(":::");
      if (!encrypted || !tag) throw new Error("envelope");
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]).toString("utf8");
      return [...new URLSearchParams(plaintext).entries()];
    },
    hash(value) {
      return createHash("sha256").update(`${key}${value}${iv}`).digest("hex").toUpperCase();
    },
  });
}

/** Process inputs for the pay phase. Never enumerates the environment. */
export function readSandboxKeyInputs(source = process.env) {
  return {
    merchantId: source.PAYUNI_SANDBOX_MERCHANT_ID,
    key: source.PAYUNI_SANDBOX_HASH_KEY,
    iv: source.PAYUNI_SANDBOX_HASH_IV,
  };
}

function wholeUnits(value) {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^(?:0|[1-9]\d{0,8})(?:\.0{1,2})?$/u.test(text)) return null;
  return Number(text.split(".")[0]);
}

export function appCallbackUrl(appOrigin, source) {
  const url = new URL(APP_CALLBACK_PATH, appOrigin);
  url.searchParams.set("provider", "payuni");
  url.searchParams.set("source", source);
  return url.toString();
}

export function sinkCallbackUrl(appOrigin, source) {
  const url = new URL(LOST_CALLBACK_SINK_PATH, appOrigin);
  url.searchParams.set("source", source);
  return url.toString();
}

/**
 * Replaces only NotifyURL and ReturnURL of the server-built UPP form. Every
 * other field must already be exactly what the application built for this
 * checkout, and the original HashInfo must verify with the Sandbox key, so a
 * wrong key, a production form or a changed amount fails closed before
 * anything is sent to PayUni.
 */
export function withheldCallbackForm({ formPayload, expected, crypto }) {
  if (!exactKeys(formPayload, FORM_FIELDS) || FORM_FIELDS.some((name) => typeof formPayload[name] !== "string" || !formPayload[name])) {
    reject("CHECKOUT_SHAPE_REJECTED");
  }
  const { merchantId, orderNumber, amountCents, appOrigin } = expected ?? {};
  if (typeof merchantId !== "string" || !merchantId || typeof orderNumber !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(orderNumber)
    || amountCents !== FIXED_AMOUNT_CENTS || appOrigin !== `https://${STAGING_ALIAS_HOST}`) {
    reject("CHECKOUT_SHAPE_REJECTED");
  }
  if (!safeEqual(formPayload.MerID, merchantId) || !safeEqual(crypto.hash(formPayload.EncryptInfo), formPayload.HashInfo)) {
    reject("FORM_SIGNATURE_REJECTED");
  }
  let entries;
  try {
    entries = crypto.decrypt(formPayload.EncryptInfo);
  } catch {
    reject("FORM_SIGNATURE_REJECTED");
  }
  const fields = new Map(entries);
  if (fields.size !== entries.length || fields.size !== UPP_ENCRYPTED_FIELDS.length
    || UPP_ENCRYPTED_FIELDS.some((name) => !fields.has(name))) reject("FORM_FIELDS_REJECTED");
  if (fields.get("MerID") !== merchantId
    || fields.get("MerTradeNo") !== orderNumber
    || wholeUnits(fields.get("TradeAmt")) !== amountCents / 100
    || fields.get("Credit") !== "1"
    || fields.get("TradeLExpireSec") !== String(UPP_TRADE_EXPIRE_SEC)
    || !/^\d{9,11}$/u.test(fields.get("Timestamp") ?? "")
    || fields.get("NotifyURL") !== appCallbackUrl(appOrigin, "notify")
    || fields.get("ReturnURL") !== appCallbackUrl(appOrigin, "return")) {
    reject("FORM_FIELDS_REJECTED");
  }
  const replacements = { NotifyURL: sinkCallbackUrl(appOrigin, "notify"), ReturnURL: sinkCallbackUrl(appOrigin, "return") };
  const encryptInfo = crypto.encrypt(entries.map(([name, value]) => [name, replacements[name] ?? value]));
  return Object.freeze({
    formPayload: Object.freeze({ MerID: formPayload.MerID, Version: formPayload.Version, EncryptInfo: encryptInfo, HashInfo: crypto.hash(encryptInfo) }),
    sinkReturnUrl: replacements.ReturnURL,
  });
}

/**
 * The signed UPP Return PayUni posted to the browser, reduced to one enum.
 * PAID needs a valid HashInfo, Status SUCCESS, TradeStatus 1, this order and
 * the server amount.
 */
export function classifySignedReturn(body, expected, crypto) {
  try {
    const text = Buffer.isBuffer(body) ? body.toString("utf8") : typeof body === "string" ? body : "";
    if (!text || text.length > 16_384) return "REJECTED";
    const outer = Object.fromEntries(new URLSearchParams(text).entries());
    if (typeof outer.EncryptInfo !== "string" || typeof outer.HashInfo !== "string"
      || !safeEqual(crypto.hash(outer.EncryptInfo), outer.HashInfo.trim())) return "REJECTED";
    const inner = Object.fromEntries(crypto.decrypt(outer.EncryptInfo));
    if (inner.MerTradeNo !== expected.orderNumber || wholeUnits(inner.TradeAmt) !== expected.amountCents / 100) return "REJECTED";
    return inner.Status === "SUCCESS" && String(inner.TradeStatus) === "1" ? "PAID" : "NOT_PAID";
  } catch {
    return "REJECTED";
  }
}

const SETTLEMENT_CODE_FIELDS = Object.freeze(["TradeStatus", "CloseStatus", "RefundStatus", "RefundType", "DataSource", "PaymentType"]);
const SETTLEMENT_AMOUNT_FIELDS = Object.freeze(["TradeAmt", "RemainAmt", "CloseAmt", "RefundAmt"]);

/** Only the PayUni settlement codes and the synthetic NT$1 amounts; any other value becomes OTHER. */
export function sanitizeSettlementRow(row) {
  const source = row && typeof row === "object" && !Array.isArray(row) ? row : {};
  const value = (name, pattern) => {
    const raw = source[name];
    if (raw === undefined || raw === null || raw === "") return "ABSENT";
    const text = String(raw).trim();
    return pattern.test(text) ? text : "OTHER";
  };
  return Object.freeze(Object.fromEntries([
    ...SETTLEMENT_CODE_FIELDS.map((name) => [name, value(name, /^[0-9A-Z]{1,4}$/u)]),
    ...SETTLEMENT_AMOUNT_FIELDS.map((name) => [name, value(name, /^\d{1,9}(?:\.\d{1,2})?$/u)]),
  ]));
}

/** How the decrypted query response carried its Result rows; a fixed enum, never a value. */
export const QUERY_RESULT_SHAPES = Object.freeze(["NONE", "ARRAY", "OBJECT", "JSON_STRING", "QUERY_STRING", "BRACKET_FIELDS", "ABSENT"]);
/** Why the single Result row was or was not accepted; a fixed enum, never a value. */
export const QUERY_ROW_CHECKS = Object.freeze(["NONE", "MATCHED", "NO_ROWS", "MULTIPLE_ROWS", "ROW_NOT_OBJECT", "ORDER_ABSENT", "ORDER_MISMATCH"]);
const BRACKET_RESULT_FIELD = /^Result(?:\[(\d+)\])?\[([^\]]+)\]$/u;

/**
 * Every Result row of a decrypted trade query, in provider order, plus the
 * encoding it arrived in. Same reading as the application's
 * `payUniResultRows` (src/lib/payment-providers/payuni.ts): PayUni encrypts a
 * PHP `http_build_query` string, so a Result array normally arrives as flat
 * `Result[0][MerTradeNo]=...` fields (#189 saw the same on trade/close).
 * Reading only `Result` turned a real paid row into "no rows" (A4-05,
 * run 45376157147: ROW_REJECTED six times after a signed paid Return).
 */
export function payUniResultRows(response) {
  const result = response?.Result;
  if (Array.isArray(result)) return { rows: result, shape: "ARRAY" };
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result);
      return { rows: Array.isArray(parsed) ? parsed : [parsed], shape: "JSON_STRING" };
    } catch {
      const parsed = Object.fromEntries(new URLSearchParams(result).entries());
      return { rows: Object.keys(parsed).length ? [parsed] : [], shape: "QUERY_STRING" };
    }
  }
  if (result && typeof result === "object") return { rows: [result], shape: "OBJECT" };
  const rows = new Map();
  for (const [key, value] of Object.entries(response ?? {})) {
    const match = BRACKET_RESULT_FIELD.exec(key);
    if (!match) continue;
    const index = Number(match[1] ?? "0");
    if (!Number.isSafeInteger(index) || index < 0) continue;
    const row = rows.get(index) ?? {};
    row[match[2]] = value;
    rows.set(index, row);
  }
  if (rows.size === 0) return { rows: [], shape: "ABSENT" };
  return { rows: [...rows.keys()].sort((left, right) => left - right).map((index) => rows.get(index)), shape: "BRACKET_FIELDS" };
}

function queryRowCheck(rows, orderNumber) {
  if (rows.length === 0) return "NO_ROWS";
  if (rows.length > 1) return "MULTIPLE_ROWS";
  const row = rows[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) return "ROW_NOT_OBJECT";
  // Same reading as the application's optionalPayloadText: only a string or a
  // number counts, trimmed; an empty value is absent and any other type
  // (array, object, boolean) never matches.
  const raw = row.MerTradeNo;
  if (raw === undefined || raw === null) return "ORDER_ABSENT";
  if (typeof raw !== "string" && typeof raw !== "number") return "ORDER_MISMATCH";
  const merTradeNo = String(raw).trim();
  if (!merTradeNo) return "ORDER_ABSENT";
  return merTradeNo === orderNumber ? "MATCHED" : "ORDER_MISMATCH";
}

/**
 * Read-only PayUni trade query (Ver 2.0) for one order number. Returns the
 * sanitized settlement of the single row, or a fixed status. Never returns
 * the order or trade number.
 *
 * @param {string} orderNumber
 * @param {{ crypto: ReturnType<typeof payUniSandboxCrypto>, merchantId: string, fetchImpl?: typeof fetch, now?: () => number }} options
 */
export async function queryProviderSettlement(orderNumber, { crypto, merchantId, fetchImpl = fetch, now = () => Date.now() }) {
  if (typeof orderNumber !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(orderNumber) || typeof merchantId !== "string" || !merchantId) {
    return Object.freeze({ status: "QUERY_INPUT_REJECTED", rows: 0, settlement: null });
  }
  try {
    const encryptInfo = crypto.encrypt([["MerID", merchantId], ["MerTradeNo", orderNumber], ["Timestamp", Math.floor(now() / 1000)]]);
    const response = await fetchImpl(PAYUNI_QUERY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "payuni" },
      body: new URLSearchParams({ MerID: merchantId, Version: "2.0", EncryptInfo: encryptInfo, HashInfo: crypto.hash(encryptInfo) }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return Object.freeze({ status: "QUERY_HTTP_REJECTED", rows: 0, settlement: null });
    const text = await response.text();
    let outer;
    try {
      outer = JSON.parse(text);
    } catch {
      outer = Object.fromEntries(new URLSearchParams(text).entries());
    }
    if (typeof outer?.EncryptInfo !== "string" || typeof outer.HashInfo !== "string"
      || !safeEqual(crypto.hash(outer.EncryptInfo), outer.HashInfo.trim())) {
      return Object.freeze({ status: "QUERY_SIGNATURE_REJECTED", rows: 0, settlement: null });
    }
    const inner = Object.fromEntries(crypto.decrypt(outer.EncryptInfo));
    if (inner.Status !== "SUCCESS") {
      const code = typeof inner.Status === "string" && /^[A-Z]{2,10}\d{2,10}$/u.test(inner.Status) ? inner.Status : "OTHER";
      return Object.freeze({ status: code === "QUERY03001" ? "NOT_FOUND" : "PROVIDER_STATUS_OTHER", providerCode: code, rows: 0, settlement: null });
    }
    const { rows, shape } = payUniResultRows(inner);
    const rowCheck = queryRowCheck(rows, orderNumber);
    if (rowCheck !== "MATCHED") {
      return Object.freeze({
        status: rowCheck === "MULTIPLE_ROWS" ? "MULTIPLE_ROWS" : "ROW_REJECTED",
        rows: Math.min(rows.length, 99), resultShape: shape, rowCheck, settlement: null,
      });
    }
    return Object.freeze({ status: "FOUND", rows: 1, resultShape: shape, rowCheck, settlement: sanitizeSettlementRow(rows[0]) });
  } catch {
    return Object.freeze({ status: "QUERY_FAILED", rows: 0, settlement: null });
  }
}

const QUERY_STATUS = /^[A-Z][A-Z0-9_]{0,31}$/u;

/**
 * The last query snapshot as receipt evidence: the fixed status, the
 * de-identified Result encoding and row check, and the sanitized settlement
 * codes. Anything outside the enums becomes NONE/OTHER; no value is copied.
 */
export function afterPaymentEvidence(snapshot) {
  return {
    status: typeof snapshot?.status === "string" && QUERY_STATUS.test(snapshot.status) ? snapshot.status : "OTHER",
    resultShape: QUERY_RESULT_SHAPES.includes(snapshot?.resultShape) ? snapshot.resultShape : "NONE",
    rowCheck: QUERY_ROW_CHECKS.includes(snapshot?.rowCheck) ? snapshot.rowCheck : "NONE",
    settlement: snapshot?.settlement ?? null,
  };
}

/** True once PayUni reports a complete (DataSource A) collected card trade. */
export function providerReportsPaid(snapshot) {
  return snapshot?.status === "FOUND" && snapshot.settlement?.TradeStatus === "1"
    && snapshot.settlement.DataSource === "A" && snapshot.settlement.PaymentType === "1";
}

export function createPayReceipt(sourceSha = null) {
  return {
    schemaVersion: LOST_CALLBACK_PAY_SCHEMA,
    sourceSha: typeof sourceSha === "string" && /^[a-f0-9]{40}$/u.test(sourceSha) ? sourceSha : null,
    environment: "sandbox",
    result: "BLOCKED",
    failure: "INPUT_REJECTED",
    checks: {
      aliasAttested: false,
      checkoutCreated: false,
      paymentAttemptReserved: false,
      callbackTargetsWithheld: false,
      providerReturnedPaid: false,
      appCallbacksBlockedInBrowser: 0,
      providerQueryPaid: false,
    },
    provider: { afterPayment: null, queryAttempts: 0 },
    sideEffects: { fixturePosts: 0, admissionPosts: 0, checkoutPosts: 0, paymentAttemptPosts: 0, paymentSubmissions: 0, refundSubmissions: 0 },
    safety: { rawIdentifiersPersisted: false, rawUrlsPersisted: false, secretsPersisted: false, productionOperations: false },
  };
}

function fail(receipt, code) {
  receipt.result = "BLOCKED";
  receipt.failure = FAILURES.has(code) ? code : "INTERNAL_REJECTED";
  return receipt;
}

/** The UPP response's HTTP status as an integer 100-599, or null when it cannot be read. */
export function uppHttpStatusOf(response) {
  try {
    const status = typeof response?.status === "function" ? response.status() : null;
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  } catch {
    return null;
  }
}

/**
 * The isolated payer browser. It reaches only the two PayUni Sandbox hosts;
 * the withheld Return is answered locally and an application callback URL is
 * never allowed through (counted, then aborted).
 *
 * An in-page "確定" modal after the submit stops the drill at once, without a
 * click. A native alert/confirm is dismissed first (never accepted: the same
 * outcome as Playwright's default) and then recorded; the drill waits up to
 * 15 more seconds for the Return, which is verified as usual if it arrives,
 * and stops otherwise. A de-identified diagnostic travels with the result:
 * the dialog text and button labels (masked, 200 characters), the blocked
 * third-party hosts, the PayUni POST count and the seconds since the submit.
 * When the drill stops on a dialog it also lists every reachable form control
 * of the page (name/id, label or placeholder, type, required, empty, checked,
 * :invalid; never a value) so a newly required PayUni field can be named; it
 * is read-only and runs after the stop decision, so it never changes the code.
 * That list always carries a fixed status (CAPTURED, TIMEOUT, SCRIPT_ERROR...),
 * so a failed read is printed as its reason instead of being silently dropped.
 *
 * Fill timing (A4-05): the drill waits for the UPP document to load, types the
 * four known fields key by key with a blur after each (shared with the WP4
 * runner), and clicks 確認送出 exactly once, only after the page has settled
 * (every field holds the typed value, checked in the page as true/false; the
 * button is enabled; no PayUni request in flight). A page that never settles is
 * not submitted: PAYMENT_FIELDS_UNSETTLED, and its field list is read after that
 * stop is fixed. A native dialog or a visible 確定 modal before the submit is
 * DIALOG_BEFORE_SUBMIT in the pre-submit state, also never submitted. The
 * pre-submit state travels in the diagnostic on every result after the fill,
 * so passing and stopped runs can be compared.
 */
export async function defaultLostCallbackBrowser(input, dependencies = {}) {
  const { chromium } = dependencies.playwright ?? await import("playwright");
  const browser = await chromium.launch({ headless: true, env: fixedBrowserEnvironment(), args: ["--no-proxy-server", "--disable-quic"] });
  const timing = settleTiming(dependencies);
  // Real runs always go through the local PayUni rate guard; a test that injects a fake Playwright
  // is not reaching PayUni, so it only uses a guard that it injects itself.
  const guard = dependencies.rateGuard ?? (dependencies.playwright ? null : getDefaultPayuniRateGuard());
  let returnBody = null;
  let returnPosts = 0;
  let appCallbackRequests = 0;
  let submittedAt = null;
  let nativeDialogAt = null;
  let payuniPostsAfterSubmit = 0;
  const externalHosts = [];
  const dialogs = [];
  const presubmit = createPayUniPresubmitDiagnostic();
  const diagnostic = () => ({
    dialogs: [...dialogs],
    externalHosts: [...externalHosts],
    payuniPostsAfterSubmit: submittedAt === null ? null : payuniPostsAfterSubmit,
    afterSubmitSeconds: submittedAt === null ? null : Math.max(0, Math.round((Date.now() - submittedAt) / 1_000)),
    presubmit: { ...presubmit, fields: { ...presubmit.fields } },
    // Filled in only by stopWithFields (a dialog stop or an unsettled page), after the result is fixed.
    formFields: null,
  });
  try {
    const context = await browser.newContext({ locale: "zh-TW" });
    const appOrigin = new URL(input.sinkReturnUrl).origin;
    await context.route("**/*", (route) => {
      const request = route.request();
      let url;
      try { url = new URL(request.url()); } catch { return route.abort(); }
      if (url.href === input.sinkReturnUrl) {
        if (request.method() === "POST") {
          returnPosts += 1;
          const body = request.postDataBuffer();
          if (returnPosts === 1 && Buffer.isBuffer(body)) returnBody = body;
        }
        return route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "Sandbox return withheld by the lost-callback drill." });
      }
      if (url.origin === appOrigin && url.pathname === APP_CALLBACK_PATH) {
        appCallbackRequests += 1;
        return route.abort();
      }
      if (url.protocol === "https:" && PAYUNI_HOSTS.has(url.hostname)) {
        if (submittedAt !== null && request.method() === "POST") payuniPostsAfterSubmit += 1;
        return route.continue();
      }
      if (url.origin !== appOrigin) recordPayUniExternalHost(externalHosts, url.hostname);
      return route.abort();
    });
    const page = await context.newPage();
    // A 403/429 from a PayUni host records the cooldown and closes the context, so the drill stops and never retries.
    const guardWatch = watchPayuniResponses(page, guard, () => { void context.close().catch(() => {}); });
    const rateLimited = (beforeSubmit) => ({
      code: PAYUNI_LOCAL_RATE_LIMIT_CODE, appCallbackRequests, beforeSubmit, diagnostic: diagnostic(),
    });
    const payuniTraffic = trackPayUniRequests(page, Date.now, timing.staleRequestMs);
    // One native-dialog handler for the whole page, registered before anything is filled: it only
    // dismisses (never accepts) and records. Dialogs before the submit are counted on their own and
    // stop the pre-submit gate; only a dialog after the submit starts the Return grace period.
    let dialogsBeforeSubmit = 0;
    try {
      page.on("dialog", (dialog) => {
        // Dismiss first (never accept), then record; a failed record never blocks the dismissal.
        try { void Promise.resolve(dialog.dismiss()).catch(() => {}); } catch { /* Already closed. */ }
        if (submittedAt === null) dialogsBeforeSubmit += 1;
        else if (nativeDialogAt === null) nativeDialogAt = Date.now();
        try { recordPayUniDialogCapture(dialogs, nativePayUniDialogCapture(dialog)); } catch { /* Diagnostics only. */ }
      });
    } catch { /* A page without dialog events keeps Playwright's default dismissal. */ }
    /**
     * Stop with a fixed code. The result (code, callback count, seconds) is fixed before the read-only
     * field list is collected; the collection only fills in `formFields`, so its time never changes the
     * result. The list always ends with a status: a capture that throws becomes CAPTURE_FAILED, never null.
     */
    const stopWithFields = async (code) => {
      const result = { code, appCallbackRequests, diagnostic: diagnostic() };
      try {
        result.diagnostic.formFields = await capturePayUniFormFieldDiagnostic(page, dialogs, dependencies.formFieldBudget);
      } catch {
        result.diagnostic.formFields = payUniFormFieldFailure("CAPTURE_FAILED", dialogs);
      }
      return result;
    };
    const stopOnDialog = () => stopWithFields("PAYMENT_CONFIRMATION_DIALOG");
    // Same document handling as the WP4 runner: post the UPP form once through
    // the isolated request context, then serve that exact response to the page.
    let document;
    try {
      await guard?.beforeRequest("upp-post");
      document = await context.request.post(PAYUNI_UPP_URL, {
        form: input.formPayload, failOnStatusCode: false, maxRedirects: 0, timeout: REQUEST_TIMEOUT_MS,
      });
      guard?.recordResponse(document.status(), "upp-post");
    } catch (error) {
      if (isPayuniRateLimitError(error)) return rateLimited(true);
      throw error;
    }
    // The bare HTTP status (a number, never the body or headers) is kept so a rejection can be
    // told apart: 5xx/429 at PayUni versus 3xx/4xx for the form (run 47449813192 had no status).
    if (!document.ok()) return { code: "PAYMENT_PROVIDER_HTTP_REJECTED", appCallbackRequests, uppHttpStatus: uppHttpStatusOf(document) };
    await page.route(PAYUNI_UPP_URL, (route) => route.fulfill({ response: document }), { times: 1 });
    await page.goto(PAYUNI_UPP_URL, { waitUntil: "commit", timeout: REQUEST_TIMEOUT_MS });
    try {
      await waitForPayUniPageReady(page, presubmit, timing.pageLoadMs);
      await selectPayUniOneTimeCredit(page);
      // Only the four known fields, by their exact placeholders (shared with the WP4 runner).
      const filled = await fillPayUniCardFields(page, input, SYNTHETIC_PAYER_EMAIL, undefined, timing.typeDelayMs);
      const submit = page.getByRole("button", { name: "確認送出", exact: true });
      const settled = await settlePayUniBeforeSubmit({
        filled, submit, tracker: payuniTraffic, dialogs: { count: () => dialogsBeforeSubmit },
        confirmation: page.getByRole("button", { name: "確定", exact: true }), presubmit, timing,
      });
      // Not settled (a dialog before the submit included): stop before the only submission. The field
      // list is read after the stop is fixed, read-only; nothing reached PayUni's payment endpoint.
      if (settled !== "SETTLED") return await stopWithFields("PAYMENT_FIELDS_UNSETTLED");
      // The one card submission counts as one PayUni hit; a refused budget stops before the click.
      await guard?.beforeRequest("card-submit");
      submittedAt = Date.now();
      // The one and only submit click; it is never repeated, whatever happens next.
      await submit.click({ timeout: 20_000 });
    } catch (error) {
      if (isPayuniRateLimitError(error) || guardWatch.tripped()) return rateLimited(submittedAt === null);
      return { code: "PAYMENT_PAGE_REJECTED", appCallbackRequests, diagnostic: diagnostic() };
    }
    const deadline = Date.now() + (Number.isSafeInteger(dependencies.returnWaitMs) ? dependencies.returnWaitMs : RETURN_WAIT_MS);
    const confirmation = page.getByRole("button", { name: "確定", exact: true });
    const nativeGraceMs = Number.isSafeInteger(dependencies.nativeDialogGraceMs) ? dependencies.nativeDialogGraceMs : NATIVE_DIALOG_RETURN_GRACE_MS;
    while (returnPosts === 0 && Date.now() < deadline) {
      if (guardWatch.tripped()) return rateLimited(false);
      if (nativeDialogAt !== null && Date.now() - nativeDialogAt >= nativeGraceMs) return stopOnDialog();
      // A second confirmation is never clicked (same rule as the WP4 runner); only its text is read.
      if (await confirmation.isVisible().catch(() => false)) {
        recordPayUniDialogCapture(dialogs, await capturePayUniConfirmationDialog(confirmation));
        return stopOnDialog();
      }
      await page.waitForTimeout(1_000);
    }
    if (guardWatch.tripped()) return rateLimited(false);
    if (returnPosts === 0 || !returnBody) {
      if (nativeDialogAt !== null) return stopOnDialog();
      return { code: "PAYMENT_RETURN_UNOBSERVED", appCallbackRequests, diagnostic: diagnostic() };
    }
    // A Return is still verified as PAID or not; the diagnostic (pre-submit state, any dismissed dialog) is printed too.
    return { code: "RETURN_CAPTURED", returnBody, returnPosts, appCallbackRequests, diagnostic: diagnostic() };
  } finally {
    await browser.close();
  }
}

/**
 * Phase `pay`. One fixed synthetic checkout and at most one card submission
 * for the attested source SHA; the WP4 reservation refuses a second one.
 */
export async function runLostCallbackPayment(input, dependencies = {}) {
  const invocation = validateInvocation(input);
  const receipt = createPayReceipt(invocation.ok ? invocation.sourceSha : null);
  if (!invocation.ok) return fail(receipt, "INPUT_REJECTED");
  let crypto;
  try {
    crypto = payUniSandboxCrypto(dependencies.keys ?? {});
  } catch {
    return fail(receipt, "KEYS_REJECTED");
  }
  const merchantId = dependencies.keys?.merchantId;
  if (typeof merchantId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(merchantId)) return fail(receipt, "KEYS_REJECTED");
  const request = dependencies.request ?? defaultRequest;
  const wait = dependencies.wait ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));

  try {
    const attestation = await (dependencies.attest ?? attestOperationHost)(
      { sourceSha: invocation.sourceSha, previewHost: invocation.previewHost }, dependencies.attestDependencies ?? {});
    if (attestation?.ok !== true || attestation.operationHost !== STAGING_ALIAS_HOST) return fail(receipt, "ALIAS_ATTESTATION_FAILED");
    receipt.checks.aliasAttested = true;
    const appOrigin = `https://${STAGING_ALIAS_HOST}`;

    let prepared;
    try {
      prepared = await (dependencies.prepareCheckout ?? prepareIssuedRecoveryCheckout)(input, { request, operationHost: STAGING_ALIAS_HOST });
    } catch {
      // The preparation may have created the checkout and reserved the one submission.
      Object.assign(receipt.sideEffects, { fixturePosts: 1, admissionPosts: 1, checkoutPosts: 1, paymentAttemptPosts: 1 });
      return fail(receipt, "CHECKOUT_PREPARATION_REJECTED");
    }
    Object.assign(receipt.sideEffects, prepared.sideEffects);
    receipt.checks.checkoutCreated = true;
    receipt.checks.paymentAttemptReserved = true;
    const checkout = prepared.checkout;
    if (checkout?.formAction !== PAYUNI_UPP_URL || checkout.formMethod !== "POST" || checkout.amountCents !== FIXED_AMOUNT_CENTS
      || checkout.currency !== "TWD") return fail(receipt, "CHECKOUT_SHAPE_REJECTED");
    const expected = { merchantId, orderNumber: checkout.orderNumber, amountCents: checkout.amountCents, appOrigin };

    let withheld;
    try {
      withheld = withheldCallbackForm({ formPayload: checkout.formPayload, expected, crypto });
    } catch (error) {
      return fail(receipt, error instanceof DrillError ? error.code : "INTERNAL_REJECTED");
    }
    receipt.checks.callbackTargetsWithheld = true;

    receipt.sideEffects.paymentSubmissions = 1;
    let browserResult;
    try {
      const browser = dependencies.browser
        ?? ((browserInput) => defaultLostCallbackBrowser(browserInput, { rateGuard: dependencies.rateGuard }));
      browserResult = await browser({
        formPayload: withheld.formPayload,
        sinkReturnUrl: withheld.sinkReturnUrl,
        cardNumber: invocation.cardNumber,
        cardExpiry: invocation.cardExpiry,
        cardCvv: invocation.cardCvv,
      });
    } catch (error) {
      return fail(receipt, isPayuniRateLimitError(error) ? PAYUNI_LOCAL_RATE_LIMIT_CODE : "PAYMENT_PAGE_REJECTED");
    }
    // The pre-submit gate stopped before the click: no card submission happened.
    if (browserResult?.code === "PAYMENT_FIELDS_UNSETTLED") receipt.sideEffects.paymentSubmissions = 0;
    // The local rate guard refused before the submit click: nothing was submitted either.
    if (browserResult?.code === PAYUNI_LOCAL_RATE_LIMIT_CODE && browserResult.beforeSubmit === true) receipt.sideEffects.paymentSubmissions = 0;
    if (browserResult?.diagnostic && typeof dependencies.onBrowserDiagnostic === "function") {
      // Printed by the CLI only; the receipt keeps its fixed shape.
      try { dependencies.onBrowserDiagnostic(browserResult.diagnostic); } catch { /* Diagnostics never change the result. */ }
    }
    if (browserResult?.code === "PAYMENT_PROVIDER_HTTP_REJECTED" && typeof dependencies.onProviderHttpStatus === "function") {
      // Printed by the CLI only; the receipt keeps its fixed shape.
      try { dependencies.onProviderHttpStatus(uppHttpStatusOf({ status: () => browserResult.uppHttpStatus })); } catch { /* Diagnostics only. */ }
    }
    const blocked = Number.isSafeInteger(browserResult?.appCallbackRequests) ? Math.min(browserResult.appCallbackRequests, 99) : 0;
    receipt.checks.appCallbacksBlockedInBrowser = blocked;
    if (blocked !== 0) return fail(receipt, "APP_CALLBACK_ATTEMPTED");
    if (browserResult?.code !== "RETURN_CAPTURED") {
      return fail(receipt, FAILURES.has(browserResult?.code) ? browserResult.code : "PAYMENT_PAGE_REJECTED");
    }
    const signedReturn = classifySignedReturn(browserResult.returnBody, expected, crypto);
    if (signedReturn === "NOT_PAID") return fail(receipt, "PAYMENT_NOT_PAID");
    if (signedReturn !== "PAID") return fail(receipt, "PAYMENT_RETURN_REJECTED");
    receipt.checks.providerReturnedPaid = true;

    // Every real trade query goes through the local rate guard; injected fakes only when a guard is injected too.
    const queryGuard = dependencies.rateGuard
      ?? (dependencies.queryProvider || dependencies.fetchImpl ? null : getDefaultPayuniRateGuard());
    let queryGuardError = null;
    const baseFetch = dependencies.fetchImpl ?? fetch;
    const guardedFetch = queryGuard
      ? async (...args) => {
        const response = await baseFetch(...args);
        try { queryGuard.recordResponse(response.status, "trade-query"); } catch (error) { queryGuardError = error; throw error; }
        return response;
      }
      : baseFetch;
    const query = dependencies.queryProvider
      ?? ((orderNumber) => queryProviderSettlement(orderNumber, { crypto, merchantId, fetchImpl: guardedFetch }));
    let snapshot = null;
    for (let attempt = 1; attempt <= PROVIDER_QUERY_ATTEMPTS; attempt += 1) {
      receipt.provider.queryAttempts = attempt;
      await queryGuard?.beforeRequest("trade-query");
      snapshot = await query(checkout.orderNumber);
      // queryProviderSettlement folds a thrown error into QUERY_FAILED; a 403/429 must still stop the loop.
      if (queryGuardError) throw queryGuardError;
      if (providerReportsPaid(snapshot)) break;
      if (attempt < PROVIDER_QUERY_ATTEMPTS) await wait(PROVIDER_QUERY_INTERVAL_MS);
    }
    receipt.provider.afterPayment = snapshot ? afterPaymentEvidence(snapshot) : null;
    if (!providerReportsPaid(snapshot)) return fail(receipt, "PROVIDER_QUERY_UNCONFIRMED");
    receipt.checks.providerQueryPaid = true;
    receipt.result = "PAID_CALLBACK_WITHHELD";
    receipt.failure = "NONE";
    return receipt;
  } catch (error) {
    return fail(receipt, isPayuniRateLimitError(error) ? PAYUNI_LOCAL_RATE_LIMIT_CODE : "INTERNAL_REJECTED");
  }
}

const RECEIPT_TOP_KEYS = ["schemaVersion", "sourceSha", "environment", "result", "failure", "checks", "provider", "sideEffects", "safety"];

/** The receipt may hold only the fixed shape; a stray identifier or URL fails validation. */
export function validatePayReceipt(receipt) {
  if (!exactKeys(receipt, RECEIPT_TOP_KEYS) || receipt.schemaVersion !== LOST_CALLBACK_PAY_SCHEMA) return false;
  if (!FAILURES.has(receipt.failure) || !["BLOCKED", "PAID_CALLBACK_WITHHELD"].includes(receipt.result)) return false;
  if ((receipt.result === "PAID_CALLBACK_WITHHELD") !== (receipt.failure === "NONE")) return false;
  const text = JSON.stringify(receipt);
  if (/https?:|@|EncryptInfo|HashInfo/iu.test(text)) return false;
  const afterPayment = receipt.provider?.afterPayment;
  if (afterPayment !== null && afterPayment !== undefined) {
    if (!exactKeys(afterPayment, ["status", "resultShape", "rowCheck", "settlement"]) || typeof afterPayment.status !== "string"
      || !QUERY_STATUS.test(afterPayment.status) || !QUERY_RESULT_SHAPES.includes(afterPayment.resultShape)
      || !QUERY_ROW_CHECKS.includes(afterPayment.rowCheck)) return false;
  }
  const settlement = afterPayment?.settlement;
  if (settlement && !exactKeys(settlement, [...SETTLEMENT_CODE_FIELDS, ...SETTLEMENT_AMOUNT_FIELDS])) return false;
  // A paid receipt must be backed by its own matched, found query row.
  if (receipt.result === "PAID_CALLBACK_WITHHELD" && (afterPayment?.status !== "FOUND" || afterPayment.rowCheck !== "MATCHED"
    || receipt.checks?.providerQueryPaid !== true)) return false;
  return receipt.sideEffects.paymentSubmissions <= 1 && receipt.sideEffects.refundSubmissions === 0
    && receipt.safety.productionOperations === false && receipt.safety.secretsPersisted === false;
}

export async function writePayReceipt(receipt, runnerTemp) {
  if (typeof runnerTemp !== "string" || !path.isAbsolute(runnerTemp)) throw new Error("RECEIPT_PATH_REJECTED");
  if (!validatePayReceipt(receipt)) throw new Error("RECEIPT_REJECTED");
  const directory = path.join(runnerTemp, RECEIPT_DIRECTORY);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, PAY_RECEIPT_FILENAME);
  await writeFile(file, `${JSON.stringify(receipt)}\n`, { encoding: "utf8", mode: 0o600 });
  return file;
}

const RUN_ID = /^[1-9]\d{0,19}$/u;
const WORKFLOW_PATH = ".github/workflows/staging-payuni-lost-callback.yml";

/**
 * Verify phase gate (before any secret): the pay run must be a successful
 * protected-master run of this workflow, and its downloaded `pay.json` must be
 * a valid PAID_CALLBACK_WITHHELD receipt for the same source SHA. Returns a
 * fixed code; never throws.
 */
export async function verifyPayRunReceipt({ sourceSha, runId, repository, token, receiptText }, fetchImpl = fetch) {
  if (typeof sourceSha !== "string" || !/^[a-f0-9]{40}$/u.test(sourceSha) || typeof runId !== "string" || !RUN_ID.test(runId)
    || typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) || typeof token !== "string" || !token) {
    return "PAY_RUN_INPUT_REJECTED";
  }
  let receipt;
  try {
    if (typeof receiptText !== "string" || receiptText.length > 16_384) return "PAY_RECEIPT_MISSING";
    receipt = JSON.parse(receiptText);
  } catch {
    return "PAY_RECEIPT_MISSING";
  }
  if (!validatePayReceipt(receipt)) return "PAY_RECEIPT_REJECTED";
  if (receipt.result !== "PAID_CALLBACK_WITHHELD" || receipt.failure !== "NONE") return "PAY_RECEIPT_NOT_PAID";
  if (receipt.sourceSha !== sourceSha) return "PAY_RECEIPT_SOURCE_MISMATCH";
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/runs/${runId}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) return "PAY_RUN_UNAVAILABLE";
    const run = await response.json();
    if (run?.path !== WORKFLOW_PATH || run.head_branch !== "master" || run.event !== "workflow_dispatch"
      || run.status !== "completed" || run.conclusion !== "success") return "PAY_RUN_REJECTED";
  } catch {
    return "PAY_RUN_UNAVAILABLE";
  }
  return "VERIFIED";
}

async function verifyPayRunMain() {
  const protectedCi = process.argv.length === 3 && process.env.GITHUB_ACTIONS === "true"
    && process.env.GITHUB_REF === "refs/heads/master" && process.env.GITHUB_REF_PROTECTED === "true";
  let receiptText;
  try {
    receiptText = await readFile(path.join(process.env.RUNNER_TEMP ?? "", "payuni-lost-callback-pay-input", PAY_RECEIPT_FILENAME), "utf8");
  } catch {
    receiptText = undefined;
  }
  const code = protectedCi
    ? await verifyPayRunReceipt({
      sourceSha: process.env.CELEBRATEDEAL_SOURCE_SHA?.trim().toLowerCase(),
      runId: process.env.PAY_RUN_ID?.trim(),
      repository: process.env.GITHUB_REPOSITORY,
      token: process.env.GITHUB_TOKEN,
      receiptText,
    })
    : "PAY_RUN_INPUT_REJECTED";
  console.log(`payuni_lost_callback_pay_run=${code}`);
  if (code !== "VERIFIED") process.exitCode = 2;
}

/**
 * De-identified lines for the browser step. Each line is formatted on its own: a formatter that
 * throws prints `{"status":"FORMAT_FAILED"}` for that line and never hides the others (the pay phase
 * swallows printer errors, which is how a missing line could go unnoticed).
 */
export function printBrowserDiagnostic(diagnostic, write = (line) => console.log(line)) {
  const emit = (name, format) => {
    let line;
    try { line = format(); } catch { line = JSON.stringify({ status: "FORMAT_FAILED" }); }
    if (line) write(`payuni_lost_callback_${name}=${line}`);
  };
  emit("presubmit", () => formatPayUniPresubmitDiagnostic(diagnostic?.presubmit));
  emit("dialog", () => formatPayUniDialogDiagnostic(diagnostic));
  // Present whenever the drill stopped on a dialog (formFields is then never null).
  emit("form_fields", () => formatPayUniFormFieldDiagnostic(diagnostic?.formFields));
}

async function main() {
  const protectedCi = process.argv.length === 2 && process.env.GITHUB_ACTIONS === "true"
    && process.env.GITHUB_REF === "refs/heads/master" && process.env.GITHUB_REF_PROTECTED === "true"
    && process.env.PAYUNI_ENV === "sandbox";
  const input = readFixedInputs();
  const receipt = protectedCi
    ? await runLostCallbackPayment(input, {
      keys: readSandboxKeyInputs(),
      onBrowserDiagnostic: printBrowserDiagnostic,
      onProviderHttpStatus: (status) => console.log(`payuni_lost_callback_upp_http=${status ?? "UNKNOWN"}`),
    })
    : fail(createPayReceipt(null), "INPUT_REJECTED");
  const safe = validatePayReceipt(receipt) ? receipt : fail(createPayReceipt(null), "INTERNAL_REJECTED");
  if (process.env.RUNNER_TEMP) await writePayReceipt(safe, process.env.RUNNER_TEMP);
  console.log(`payuni_lost_callback_pay=${safe.result}; failure=${safe.failure}`);
  console.log(JSON.stringify(safe));
  if (safe.failure === PAYUNI_LOCAL_RATE_LIMIT_CODE) {
    console.log("payuni_lost_callback_note=本機 PayUni 頻率保護已停止這次執行（沒有繼續連 PayUni）；請等冷卻時間過後再跑，不要重試。");
  }
  if (safe.result !== "PAID_CALLBACK_WITHHELD") process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2] === "--verify-pay-run") await verifyPayRunMain();
  else await main();
}
