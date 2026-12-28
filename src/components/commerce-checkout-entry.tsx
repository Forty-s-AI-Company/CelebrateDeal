"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import { FullPageLink } from "@/components/full-page-link";
import { CommerceCheckoutForm, type CommerceCheckoutFormProps } from "@/components/commerce-checkout-form";
import { PaymentConfirmingNotice } from "@/components/payment-confirming-notice";
import { RepurchaseButton } from "@/components/repurchase-button";
import { PAYMENT_CONFIRMING_CODE, STOCK_HELD_MESSAGE } from "@/lib/buyer-repay-copy";
import { CommerceCheckoutRecoveryResponseSchema, type CheckoutPrice } from "@/lib/commerce-checkout";
import {
  clearCheckoutIdempotencyKey,
  clearCheckoutRecoveryRecord,
  readCheckoutIdempotencyKey,
  isCheckoutIdempotencyKey,
  readCheckoutRecoveryRecord,
  repurchaseConfirmationIsFresh,
  saveCheckoutRecoveryRecord,
  saveReplacedCheckoutKey,
  takeRepurchaseConfirmation,
  checkoutIdempotencyStorageKey,
  type CheckoutRecoveryRecord,
  type RepurchaseConfirmation,
} from "@/lib/checkout-idempotency";
import { formatCurrency, formatDateTime } from "@/lib/format";

type Recovery = typeof CommerceCheckoutRecoveryResponseSchema._output;
type Summary = { vendorName?: string; description?: string | null; imageUrl?: string | null };
const fulfillmentLabels = {
  physical: "實體商品 · 付款後由商家安排出貨",
  digital: "數位內容 · 付款後由商家提供存取權",
  service: "預約服務 · 付款後由商家聯繫排程",
  course: "課程 · 付款後由商家開通權益",
};

function formatPrice(priceCents: number, currency: string) {
  return formatCurrency(priceCents, currency);
}
/** `repurchaseKey`: the one identity the server gives the purchase that replaces this order (A21-06). */
type ConfirmingState = { kind: "confirming"; repurchaseAllowed: boolean; repurchaseKey?: string; record: CheckoutRecoveryRecord };
type State =
  | { kind: "loading" | "unavailable" | "finished" | "error" }
  | ConfirmingState
  | { kind: "current"; normalPurchase?: boolean }
  | { kind: "recovered"; terms: Recovery };

/**
 * A refused recovery: the original payment is still being confirmed (PAY-09),
 * or the request is over. A refusal without a readable reason says neither, so
 * it only offers to check again: starting a new order would drop the saved one
 * while it may already be paid (A20-06).
 */
async function refusedState(response: Response, record: CheckoutRecoveryRecord): Promise<State> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "code" in body && body.code === PAYMENT_CONFIRMING_CODE) {
      const repurchaseAllowed = "repurchaseAllowed" in body && body.repurchaseAllowed === true;
      const repurchaseKey = repurchaseAllowed && "repurchaseKey" in body && isCheckoutIdempotencyKey(body.repurchaseKey) ? body.repurchaseKey : undefined;
      return { kind: "confirming", repurchaseAllowed, repurchaseKey, record };
    }
    if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") return { kind: "finished" };
  } catch {
    // Not readable: the lookup has not answered.
  }
  return { kind: "error" };
}

/** A lookup that never answers counts as failed; it must not leave the buyer waiting. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** What the server says about the order this browser saved. */
async function askForSavedOrder(record: CheckoutRecoveryRecord, hasCurrent: boolean): Promise<State> {
  // Not AbortSignal.timeout(): older Safari and Chrome do not have it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetch("/api/payments/checkout/recovery", {
      method: "POST",
      headers: { "content-type": "application/json", "x-celebratedeal-client": "web" },
      body: JSON.stringify(record),
      signal: controller.signal,
    });
    if (response.status === 404) return { kind: hasCurrent ? "current" : "unavailable" };
    if (response.status === 409) return await refusedState(response, record);
    const parsed = response.ok ? CommerceCheckoutRecoveryResponseSchema.safeParse(await response.json()) : null;
    if (!parsed?.success || parsed.data.vendorId !== record.vendorId || parsed.data.productId !== record.productId) return { kind: "error" };
    return { kind: "recovered", terms: parsed.data };
  } catch {
    return { kind: "error" };
  } finally {
    clearTimeout(timer);
  }
}

/** Makes `record` the order this page and the form ask about. Best effort: without storage nothing is remembered anyway. */
function rememberIdentity(record: CheckoutRecoveryRecord) {
  try {
    window.sessionStorage.setItem(checkoutIdempotencyStorageKey(record.vendorId, record.productId), record.idempotencyKey);
    saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, record);
  } catch {
    // The state the server just gave is shown all the same.
  }
}

/**
 * A20-06 R-1: a buyer who mistyped the Email cannot match the original order
 * any more. It cannot be abandoned early (no local fact proves that nobody is
 * paying it right now), so this says what is possible instead. The saved
 * details are never shown, not even masked.
 */
function WrongDetailsHelp({ repurchaseAvailableAt, soldOut }: { repurchaseAvailableAt?: string; soldOut: boolean }) {
  // Rounded up to the minute that is shown, so that reloading then is not too early.
  const from = repurchaseAvailableAt ? formatDateTime(new Date(Math.ceil(Date.parse(repurchaseAvailableAt) / 60_000) * 60_000)) : null;
  return <div className="mb-5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm leading-6 text-slate-700">
    <p className="font-semibold text-slate-950">當時的 Email 或資料填錯了嗎？</p>
    <ul className="mt-2 list-disc space-y-1 pl-5">
      {from && !soldOut ? <li>想用正確的資料重買：先不要付款，等到{from}（台灣時間）之後重新整理此頁，就可以重新購買。</li> : null}
      {from && soldOut ? <li>想用正確的資料重買：先不要付款。{STOCK_HELD_MESSAGE}</li> : null}
      <li>想繼續原訂單：請用當時填的 Email 與資料送出；訂單通知會寄到那個 Email。</li>
      <li>已經付款、不確定或想不起來：請先<FullPageLink href="/support/requests" className="font-semibold text-blue-700 underline">聯絡客服</FullPageLink>，不要重複付款。</li>
    </ul>
  </div>;
}

/**
 * What a buyer may do after an order that is over (or may be). Without stock
 * the new form could not be sent, and the saved order would be gone: say to
 * come back instead (A20-06 m-1).
 */
function NextPurchase({ soldOut, children }: { soldOut: boolean; children?: ReactNode }) {
  return soldOut ? <p>{STOCK_HELD_MESSAGE}</p> : children;
}

function CheckoutContent({ state, current, externalCheckoutUrl, retry, startNewCheckout, repurchase, onPriceChange }: {
  onPriceChange: (price: CheckoutPrice) => void;
  repurchase: (record: CheckoutRecoveryRecord) => void;
  state: State;
  current?: CommerceCheckoutFormProps;
  externalCheckoutUrl?: string;
  retry: () => void;
  startNewCheckout: () => void;
}) {
  const soldOut = Boolean(current?.recoveryOnly);
  if (state.kind === "current" && current) return <CommerceCheckoutForm key="current" {...current} flashSaleRunId={state.normalPurchase ? undefined : current.flashSaleRunId} onPriceChange={onPriceChange} />;
  if (state.kind === "recovered") {
    const { repurchaseAvailableAt, ...terms } = state.terms;
    return <>
    <p className="mb-5 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm leading-6 text-blue-950">已找到原本的待付款訂單。請重新填入與原訂單相同的聯絡、收件、發票及自訂資料；系統會取回原付款方式，不會再建立新訂單。</p>
    <WrongDetailsHelp repurchaseAvailableAt={current ? repurchaseAvailableAt : undefined} soldOut={soldOut} />
    <CommerceCheckoutForm key="recovered" {...terms} recoveryOnly />
    </>;
  }
  if (state.kind === "loading") return <p role="status" className="text-sm text-slate-600">正在檢查是否有可恢復的訂單…</p>;
  if (state.kind === "error") return <div role="alert" className="space-y-3 text-sm text-slate-700"><p>暫時無法確認原訂單，請稍後再試。尚未建立新訂單；如果已經付款，請不要重複付款。</p><button type="button" className="font-semibold text-blue-700 underline" onClick={retry}>重新檢查付款狀態</button><FullPageLink href="/support/orders" className="block font-semibold text-blue-700 underline">查看原訂單與付款狀態</FullPageLink></div>;
  if (state.kind === "confirming") return <div className="space-y-3 text-sm text-slate-700"><PaymentConfirmingNotice repurchase={current && !soldOut && state.repurchaseAllowed ? <RepurchaseButton onConfirm={() => repurchase(state.record)} /> : null} />{state.repurchaseAllowed ? <NextPurchase soldOut={soldOut} /> : null}<FullPageLink href="/support/orders" className="block font-semibold text-blue-700 underline">查看原訂單與付款狀態</FullPageLink></div>;
  if (state.kind === "finished") return <div role="status" className="space-y-3 text-sm text-slate-700"><p>原結帳請求已結束。請先查看訂單狀態，避免重複付款。</p><p>這筆訂單可能已付款完成；如果已經付款，就不需要再購買一次。</p><FullPageLink href="/support/orders" className="block font-semibold text-blue-700 underline">查看原訂單與付款狀態</FullPageLink>{current ? <NextPurchase soldOut={soldOut}><button type="button" className="font-semibold text-blue-700 underline" onClick={startNewCheckout}>確認後開始新訂單</button></NextPurchase> : null}</div>;
  return <div role="status" className="space-y-3 text-sm text-slate-700"><p>目前無法建立新訂單，也找不到這個瀏覽器先前建立的待付款訂單。</p>{externalCheckoutUrl ? <a className="font-semibold text-blue-700 underline" href={externalCheckoutUrl}>前往商家指定的結帳頁</a> : null}</div>;
}

/** What the summary beside the form describes: the saved order, or the product at the price the form shows. */
function displayedTerms(state: State, current: CommerceCheckoutFormProps | undefined, updatedPrice: CheckoutPrice | null): Recovery | CommerceCheckoutFormProps | undefined {
  if (state.kind === "recovered") return state.terms;
  return state.kind === "current" && current ? { ...current, ...updatedPrice } : undefined;
}

export function CommerceCheckoutEntry({
  current,
  externalCheckoutUrl,
  summary,
  recoveryRecord,
}: {
  current?: CommerceCheckoutFormProps;
  externalCheckoutUrl?: string;
  summary?: Summary;
  recoveryRecord?: CheckoutRecoveryRecord;
}) {
  // Defer mutable catalog display until the pending-order lookup finishes.
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);
  const [repurchases, setRepurchases] = useState(0);
  // The confirmed button disappears with its notice: hand focus to what replaces it.
  useEffect(() => { if (repurchases > 0) contentRef.current?.focus(); }, [repurchases]);
  // The price the form last got from the server, when it differs from the loaded page.
  const [updatedPrice, setUpdatedPrice] = useState<CheckoutPrice | null>(null);
  // Kept outside storage until it is answered: a failed lookup may be tried again.
  const confirmedElsewhere = useRef<RepurchaseConfirmation | null>(null);

  /** `next`: the replacement's identity and the order it replaces, which the checkout API asks about once more. */
  function startNewCheckout(next?: { key: string; replaces: string }) {
    // Without stock the new form could not be sent: keep the saved order (A20-06 m-1).
    if (!current || current.recoveryOnly) return;
    try {
      if (next) {
        saveReplacedCheckoutKey(window.sessionStorage, next.key, next.replaces);
        window.sessionStorage.setItem(checkoutIdempotencyStorageKey(current.vendorId, current.productId), next.key);
      } else clearCheckoutIdempotencyKey(window.sessionStorage, current.vendorId, current.productId);
      clearCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname);
      const url = new URL(window.location.href);
      url.searchParams.delete("resume");
      url.searchParams.delete("flashSale");
      window.history.replaceState(window.history.state, "", url);
    } catch {
      // Storage cleanup is best effort; a new admission still validates scope.
    }
    // 僅在使用者明確確認另購後清除舊優惠意圖，保留原訂單核銷。
    setState({ kind: "current", normalPurchase: true });
  }

  /**
   * The server just said that the confirmed order may be bought again. Another
   * tab may have done so already: the replacement has one identity, so ask for
   * it first and show that order instead of an empty form.
   */
  async function openReplacement({ record, repurchaseKey }: ConfirmingState, cancelled: () => boolean) {
    if (!repurchaseKey || record.vendorId !== current?.vendorId || record.productId !== current.productId) return startNewCheckout();
    const next = { ...record, idempotencyKey: repurchaseKey };
    const found = await askForSavedOrder(next, true);
    if (cancelled()) return;
    if (found.kind === "current") return startNewCheckout({ key: repurchaseKey, replaces: record.idempotencyKey });
    // Not answered: keep the old order, so that checking again asks about it.
    if (found.kind !== "error") rememberIdentity(next);
    setState(found);
  }

  /**
   * The buyer confirmed they have not paid. This page may have been open for a
   * while, so ask again. Only the same explicit permission starts a new order;
   * anything else (paid meanwhile, unreadable, failed) is shown as it is and
   * keeps the saved order.
   */
  async function repurchase(record: CheckoutRecoveryRecord) {
    setState({ kind: "loading" });
    setRepurchases((value) => value + 1);
    const latest = await askForSavedOrder(record, Boolean(current));
    if (latest.kind === "confirming" && latest.repurchaseAllowed) await openReplacement(latest, () => false);
    else setState(latest);
  }

  /**
   * M7: the same question was already answered on the result page or the order
   * list, in this tab, for exactly the order asked about here. What the server
   * says now still decides; a confirmation of another order counts for nothing.
   */
  function alreadyConfirmed(saved: State): saved is ConfirmingState {
    const confirmation = confirmedElsewhere.current;
    if (saved.kind !== "error") confirmedElsewhere.current = null;
    return saved.kind === "confirming" && saved.repurchaseAllowed && Boolean(current && !current.recoveryOnly)
      && confirmation !== null && confirmation.idempotencyKey === saved.record.idempotencyKey
      && repurchaseConfirmationIsFresh(confirmation, Date.now());
  }

  useEffect(() => {
    let cancelled = false;
    async function load() {
      let record;
      try {
        if (recoveryRecord) {
          // The server has authorized this exact order using both browser
          // grants. Storage only carries its identity to the existing form.
          window.sessionStorage.setItem(checkoutIdempotencyStorageKey(recoveryRecord.vendorId, recoveryRecord.productId), recoveryRecord.idempotencyKey);
          saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, recoveryRecord);
          saveCheckoutRecoveryRecord(window.sessionStorage,
            `/checkout/${encodeURIComponent(recoveryRecord.vendorId)}/${encodeURIComponent(recoveryRecord.productId)}`, recoveryRecord);
        }
        record = recoveryRecord ?? readCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname);
        if (record && readCheckoutIdempotencyKey(window.sessionStorage, record.vendorId, record.productId) !== record.idempotencyKey) {
          record = null;
        }
        // The key is shared by every page of the product, the record only by
        // this path. An order made on another page (a funnel) would otherwise
        // show an empty form that the server refuses on submit.
        if (!record && current) {
          const idempotencyKey = readCheckoutIdempotencyKey(window.sessionStorage, current.vendorId, current.productId);
          if (idempotencyKey) record = { vendorId: current.vendorId, productId: current.productId, idempotencyKey };
        }
        if (current && !recoveryRecord) {
          confirmedElsewhere.current = takeRepurchaseConfirmation(window.sessionStorage, current.vendorId, current.productId, Date.now())
            ?? confirmedElsewhere.current;
          // Opened from the order list in a tab that never saw this order: it is still the order to ask about.
          if (!record && confirmedElsewhere.current) {
            const { vendorId, productId, idempotencyKey } = confirmedElsewhere.current;
            record = { vendorId, productId, idempotencyKey };
            window.sessionStorage.setItem(checkoutIdempotencyStorageKey(vendorId, productId), idempotencyKey);
          }
        }
      } catch {
        record = null;
      }
      if (!record) {
        if (!cancelled) setState({ kind: current ? "current" : "unavailable" });
        return;
      }
      const saved = await askForSavedOrder(record, Boolean(current));
      if (cancelled) return;
      if (alreadyConfirmed(saved)) await openReplacement(saved, () => cancelled);
      else setState(saved);
    }
    void load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers only read `current`, refs and state setters
  }, [attempt, current, recoveryRecord]);

  const terms = displayedTerms(state, current, updatedPrice);
  const form = <div ref={contentRef} tabIndex={-1} role="group" aria-label="結帳內容" className="focus:outline-none"><CheckoutContent state={state} current={current} externalCheckoutUrl={externalCheckoutUrl} retry={() => setAttempt((value) => value + 1)} startNewCheckout={() => startNewCheckout()} repurchase={(record) => void repurchase(record)} onPriceChange={setUpdatedPrice} /></div>;

  if (!summary) return form;
  const total = terms?.priceCents !== undefined && terms.currency
    ? formatPrice(terms.priceCents + (state.kind === "recovered" && terms.initialOrderBumpSelected ? terms.orderBump?.priceCents ?? 0 : 0), terms.currency)
    : undefined;
  return <div className="mx-auto grid w-full max-w-5xl gap-6 lg:grid-cols-[minmax(0,0.82fr)_minmax(0,1.18fr)] lg:items-start">
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" aria-labelledby="checkout-product-title">
      {state.kind === "current" && summary.imageUrl ? <div className="relative aspect-[4/3] bg-slate-100"><Image src={summary.imageUrl} alt={terms?.productName ?? "商品"} fill unoptimized className="object-cover" priority /></div> : null}
      <div className="p-5 sm:p-6">
        {state.kind === "current" && summary.vendorName ? <p className="text-sm font-semibold text-blue-700">{summary.vendorName}</p> : null}
        <h1 id="checkout-product-title" className="mt-2 text-2xl font-black tracking-tight text-slate-950 sm:text-3xl">{terms?.productName ?? "結帳訂單"}</h1>
        {total ? <p className="mt-3 text-2xl font-black text-slate-950">{state.kind === "current" ? <span className="mr-2 text-sm font-medium text-slate-600">商品原價</span> : null}{total}</p> : null}
        {terms ? <p className="mt-2 text-sm font-medium text-slate-600">{fulfillmentLabels[terms.fulfillmentType]}</p> : null}
        {state.kind === "current" && summary.description ? <p className="mt-5 whitespace-pre-line text-sm leading-7 text-slate-600">{summary.description}</p> : null}
        {terms && total ? <div className="mt-5 rounded-xl bg-slate-50 p-4 text-sm text-slate-700"><p className="font-semibold">{state.kind === "current" ? "商品原價（優惠與加購以結帳總額為準）" : "訂單摘要"}</p><div className="mt-2 flex items-center justify-between gap-4"><span>{terms.productName} × 1{state.kind === "recovered" && terms.initialOrderBumpSelected && terms.orderBump ? `＋${terms.orderBump.title}` : ""}</span><span className="font-bold">{total}</span></div></div> : null}
      </div>
    </section>
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7" aria-labelledby="checkout-form-title"><p className="text-xs font-bold uppercase tracking-[0.2em] text-blue-700">安全結帳</p><h2 id="checkout-form-title" className="mt-2 text-2xl font-black text-slate-950">確認購買資料</h2><p className="mt-2 mb-6 text-sm leading-6 text-slate-600">先建立可追蹤訂單，再前往金流商付款。重新送出相同請求不會重複建立訂單。</p>{form}</section>
  </div>;
}
