"use client";

import type { FunnelCheckoutReference } from "@/lib/funnel-commerce";

import { LoaderCircle, LockKeyhole, PackageCheck } from "lucide-react";
import { FullPageLink } from "@/components/full-page-link";
import { policyCenterPublication, resolvePolicyStatus } from "@/lib/policy-publication";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { CHECKOUT_ADMISSION_EXPIRED_CODE, REPLACED_ORDER_CHANGED_CODE } from "@/lib/buyer-repay-copy";
import {
  CHECKOUT_ADMISSION_REFUSED_AGAIN_MESSAGE,
  CommerceCheckoutAdmissionResponseSchema,
  checkoutErrorMessage,
  readCheckoutErrorCode,
  checkoutRequiresPhone,
  checkoutRequiresShipping,
  type CommerceCheckoutFulfillmentType,
  CommerceCheckoutResponseSchema,
  isAllowedCheckoutDestination,
  recoveryErrorMessage,
  shouldDiscardCheckoutAdmission,
  shouldDiscardCheckoutIdentity,
  isDiscountCodeErrorCode,
  type CheckoutPrice,
  type CommerceCheckoutAdmissionResponse,
  type DiscountCodePreview,
} from "@/lib/commerce-checkout";
import type { CustomCheckoutFields } from "@/lib/commerce-custom-checkout";
import { CheckoutInvoiceFields } from "@/components/checkout-invoice-fields";
import { CheckoutDiscountCodeField, DISCOUNT_CODE_INPUT_NAME } from "@/components/checkout-discount-code-field";
import {
  checkoutIdempotencyStorageKey,
  clearCheckoutIdempotencyKey,
  clearCheckoutRecoveryRecord,
  getOrCreateCheckoutIdempotencyKey,
  readCheckoutIdempotencyKey,
  readReplacedCheckoutKey,
  saveCheckoutRecoveryRecord,
} from "@/lib/checkout-idempotency";
import { formatCurrency } from "@/lib/format";

type CheckoutPhase = "idle" | "submitting" | "redirecting" | "success" | "error";

export type CommerceCheckoutFormProps = {
  flashSaleRunId?: string;
  postPurchaseToken?: string;
  funnel?: FunnelCheckoutReference;
  agreementLabel?: string;
  formMode?: "single" | "two_step";
  vendorId: string;
  productId: string;
  productName: string;
  fulfillmentType: CommerceCheckoutFulfillmentType;
  customCheckoutFields?: CustomCheckoutFields;
  recoveryOnly?: boolean;
  initialOrderBumpSelected?: boolean;
  priceCents?: number;
  currency?: string;
  orderBump?: {
    title: string;
    description: string;
    priceCents: number;
    productId?: string;
    sku?: string;
    badge?: string;
  };
  /** A4-01: show the discount-code input; `prefillCode` comes from the editor's coupon element. */
  discountCodeEntry?: { prefillCode?: string };
};

function formatCheckoutPrice(priceCents: number, currency: string) {
  return formatCurrency(priceCents, currency);
}

function submitProviderForm(action: string, payload: Record<string, string>) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = action;
  form.hidden = true;

  for (const [name, value] of Object.entries(payload)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }

  document.body.append(form);
  form.submit();
}

function fieldClassName() {
  return "mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base text-slate-950 shadow-sm placeholder:text-slate-500 focus:border-blue-500";
}

function CheckoutCustomFields({ fields, disabled }: { fields: CustomCheckoutFields; disabled: boolean }) {
  if (fields.length === 0) return null;
  return (
    <fieldset className="grid gap-4 rounded-xl border border-violet-200 bg-violet-50 p-4" disabled={disabled}>
      <legend className="px-1 text-lg font-bold text-slate-950">商品自訂資料</legend>
      <p className="text-sm leading-6 text-slate-700">這些資料只用於完成此商品；訂單成立後會以加密方式保存。</p>
      {fields.map((field) => {
        const name = `custom_${field.key}`;
        if (field.type === "textarea") return <label key={field.key} className="text-sm font-semibold text-slate-800">{field.label}{field.required ? "" : "（選填）"}<textarea name={name} required={field.required} maxLength={4_000} rows={4} className={fieldClassName()} /></label>;
        if (field.type === "select") return <label key={field.key} className="text-sm font-semibold text-slate-800">{field.label}{field.required ? "" : "（選填）"}<select name={name} required={field.required} defaultValue="" className={fieldClassName()}><option value="" disabled>請選擇</option>{field.options.map((option) => <option key={option} value={option}>{option}</option>)}</select></label>;
        if (field.type === "checkbox") return <label key={field.key} className="flex items-start gap-3 text-sm font-semibold text-slate-800"><input name={name} type="checkbox" required className="mt-1 h-4 w-4 accent-violet-700" /><span>{field.label}</span></label>;
        return <label key={field.key} className="text-sm font-semibold text-slate-800">{field.label}{field.required ? "" : "（選填）"}<input name={name} required={field.required} maxLength={500} className={fieldClassName()} /></label>;
      })}
    </fieldset>
  );
}

type BuyerContact = { name: string; phone: string };

function CheckoutContactFields({ requiresPhone, disabled, onContactChange }: {
  requiresPhone: boolean; disabled: boolean; onContactChange: (field: keyof BuyerContact, value: string) => void;
}) {
  return (
    <fieldset className="grid gap-4" disabled={disabled}>
      <legend className="text-lg font-bold text-slate-950">聯絡資料</legend>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-semibold text-slate-800">姓名<input name="buyerName" autoComplete="name" required maxLength={120} onChange={(event) => onContactChange("name", event.currentTarget.value)} className={fieldClassName()} /></label>
        <label className="text-sm font-semibold text-slate-800">Email<input name="buyerEmail" type="email" inputMode="email" autoComplete="email" required maxLength={320} className={fieldClassName()} /></label>
      </div>
      <label className="text-sm font-semibold text-slate-800">電話{requiresPhone ? "" : "（選填）"}<input name="buyerPhone" type="tel" inputMode="tel" autoComplete="tel" required={requiresPhone} maxLength={32} onChange={(event) => onContactChange("phone", event.currentTarget.value)} className={fieldClassName()} /></label>
    </fieldset>
  );
}

function CheckoutShippingFields({ disabled, buyer }: { disabled: boolean; buyer: BuyerContact }) {
  // 預設寄給購買人：勾選期間收件人／收件電話跟著聯絡資料；手動修改即取消勾選，之後不再覆寫。
  const [sameAsBuyer, setSameAsBuyer] = useState(true);
  const [recipient, setRecipient] = useState<BuyerContact>({ name: "", phone: "" });
  const shownRecipient = sameAsBuyer ? buyer : recipient;
  function editRecipient(field: keyof BuyerContact, value: string) {
    setRecipient({ ...shownRecipient, [field]: value });
    setSameAsBuyer(false);
  }
  function toggleSameAsBuyer(checked: boolean) {
    // 取消勾選時保留畫面上的值，讓買家從目前內容繼續修改。
    if (!checked) setRecipient(shownRecipient);
    setSameAsBuyer(checked);
  }
  return (
        <fieldset className="grid gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4" disabled={disabled}>
          <legend className="px-1 text-lg font-bold text-slate-950">收件資料</legend>
          <div>
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold text-slate-800">
              <input type="checkbox" checked={sameAsBuyer} onChange={(event) => toggleSameAsBuyer(event.currentTarget.checked)} aria-describedby="shipping-same-as-buyer-help" className="h-5 w-5 shrink-0 accent-blue-600" />
              <span>收件資料同購買人</span>
            </label>
            <p id="shipping-same-as-buyer-help" className="text-xs leading-5 text-slate-600">勾選時帶入上方聯絡資料的姓名與電話；修改收件人或收件電話會自動取消勾選。</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-semibold text-slate-800">
              收件人
              <input name="recipientName" autoComplete="shipping name" required maxLength={120} value={shownRecipient.name} onChange={(event) => editRecipient("name", event.currentTarget.value)} className={fieldClassName()} />
            </label>
            <label className="text-sm font-semibold text-slate-800">
              收件電話
              <input name="shippingPhone" type="tel" inputMode="tel" autoComplete="shipping tel" required maxLength={32} value={shownRecipient.phone} onChange={(event) => editRecipient("phone", event.currentTarget.value)} className={fieldClassName()} />
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-[120px_1fr_1fr]">
            <label className="text-sm font-semibold text-slate-800">
              國家
              <select name="countryCode" autoComplete="shipping country" defaultValue="TW" required className={fieldClassName()}>
                <option value="TW">台灣</option>
              </select>
            </label>
            <label className="text-sm font-semibold text-slate-800">
              縣市
              <input name="administrativeArea" autoComplete="shipping address-level1" required maxLength={120} className={fieldClassName()} />
            </label>
            <label className="text-sm font-semibold text-slate-800">
              鄉鎮市區
              <input name="locality" autoComplete="shipping address-level2" required maxLength={120} className={fieldClassName()} />
            </label>
          </div>
          <label className="text-sm font-semibold text-slate-800">
            郵遞區號（選填）
            <input name="postalCode" inputMode="numeric" autoComplete="shipping postal-code" maxLength={24} className={fieldClassName()} />
          </label>
          <label className="text-sm font-semibold text-slate-800">
            地址
            <input name="addressLine1" autoComplete="shipping address-line1" required maxLength={240} className={fieldClassName()} />
          </label>
          <label className="text-sm font-semibold text-slate-800">
            樓層、公司或其他補充（選填）
            <input name="addressLine2" autoComplete="shipping address-line2" maxLength={240} className={fieldClassName()} />
          </label>
        </fieldset>
  );
}

function CheckoutProgress({ mode, step, disabled, onBack }: { mode: "single" | "two_step"; step: 1 | 2; disabled: boolean; onBack: () => void }) {
  if (mode !== "two_step") return null;
  return <nav aria-label="結帳進度" className="flex items-center justify-between gap-3 text-sm font-semibold"><span aria-current={step === 1 ? "step" : undefined}>1. 聯絡資料</span><span aria-current={step === 2 ? "step" : undefined}>2. 訂單確認</span>{step === 2 ? <button type="button" disabled={disabled} className="text-blue-700 underline" onClick={onBack}>返回聯絡資料</button> : null}</nav>;
}

function CheckoutOrderBump({ offer, selected, disabled, currency, onChange }: { offer?: CommerceCheckoutFormProps["orderBump"]; selected: boolean; disabled: boolean; currency: string; onChange: (selected: boolean) => void }) {
  if (!offer) return null;
  return <label className="relative flex cursor-pointer items-start gap-4 overflow-hidden rounded-2xl border-2 border-amber-300 bg-gradient-to-br from-amber-50 via-white to-orange-50 p-5 shadow-[0_0_28px_rgba(251,191,36,0.24)]">
    <span className="absolute right-3 top-3 rounded-full bg-red-600 px-3 py-1 text-xs font-black text-white">{offer.badge ?? "加購商品"}</span>
    <input type="checkbox" name="orderBumpSelected" checked={selected} onChange={(event) => onChange(event.currentTarget.checked)} disabled={disabled} className="mt-1 h-5 w-5 shrink-0 accent-orange-600" />
    <span className="min-w-0 pr-20"><span className="block text-base font-black text-slate-950">加購推薦：{offer.title}</span><span className="mt-1 block text-sm leading-6 text-slate-700">{offer.description}</span><span className="mt-2 block font-black text-orange-700">只要 {formatCheckoutPrice(offer.priceCents, currency)}</span></span>
  </label>;
}

function checkoutFunnelFields(funnel: FunnelCheckoutReference | undefined, agreementLabel: string | undefined, formData: FormData) {
  return funnel ? { funnel, agreementAccepted: agreementLabel ? formData.get("funnelAgreement") === "on" : false } : {};
}

function checkoutInvoice(formData: FormData) {
  const text = (name: string) => String(formData.get(name) ?? "").trim();
  const type = text("invoiceType");
  if (type === "company") return { type, businessId: text("invoiceBusinessId"), companyName: text("invoiceCompanyName") };
  if (type === "donation") return { type, donationCode: text("invoiceDonationCode") };
  return { type: "personal", carrier: text("invoiceCarrier"), ...(text("invoiceCarrierNumber") ? { carrierNumber: text("invoiceCarrierNumber") } : {}) };
}

function CheckoutTotal({ price, bumpPrice, discount }: { price?: CheckoutPrice; bumpPrice: number; discount: DiscountCodePreview | null }) {
  if (!price) return null;
  return <div className="grid gap-1 rounded-xl bg-slate-950 px-5 py-4 text-white" aria-live="polite">
    {discount ? <p className="flex items-center justify-between text-sm text-slate-200"><span>折扣碼 {discount.code}</span><span>−{formatCheckoutPrice(discount.discountAmountCents, discount.currency)}</span></p> : null}
    <p className="flex items-center justify-between">
      <span className="font-semibold">本次結帳總額</span>
      <strong className="text-xl">{formatCheckoutPrice(price.priceCents + bumpPrice - (discount?.discountAmountCents ?? 0), price.currency)}</strong>
    </p>
  </div>;
}

/** The applied code, or an error when the buyer typed a code without applying it. */
function checkoutDiscountPayload(formData: FormData, applied: DiscountCodePreview | null) {
  const typed = String(formData.get(DISCOUNT_CODE_INPUT_NAME) ?? "").trim();
  if (typed && typed.toUpperCase() !== applied?.code.toUpperCase()) return { ok: false as const, error: "請先按「套用」確認折扣碼，或清空折扣碼欄位後再付款。" };
  return { ok: true as const, payload: applied ? { discountCode: applied.code, expectedDiscountAmountCents: applied.discountAmountCents, discountCodeToken: applied.token } : {} };
}

function checkoutSubmitLabel(phase: CheckoutPhase, hasOffer: boolean, priceUpdated: boolean, productName: string) {
  if (phase === "submitting") return "正在建立訂單…";
  if (phase === "redirecting") return "正在前往付款…";
  if (phase === "success") return "訂單已建立";
  if (hasOffer) return "確認優惠並前往付款";
  return priceUpdated ? "確認新價格並前往付款" : `購買「${productName}」`;
}

function checkoutCustomAnswersPayload(answers: Record<string, string | boolean>) {
  return Object.keys(answers).length > 0 ? { customCheckoutAnswers: answers } : {};
}

function flashOfferConfirmedMessage(removedDiscountCode: boolean) {
  return removedDiscountCode
    ? "已套用快閃優惠，折扣碼不能同時使用，已移除折扣碼。請核對上方結帳總額，再按確認優惠並前往付款。"
    : "已確認快閃優惠，請核對上方結帳總額，再按確認優惠並前往付款。";
}

/**
 * A21-06 p-1: the product price this form shows. It is the one the page was
 * loaded with until the server names another. `change` takes the current price
 * and returns what it replaced, or null when nothing changed.
 */
function useCheckoutPrice(priceCents: number | undefined, currency: string, onPriceChange?: (price: CheckoutPrice) => void) {
  const [updated, setUpdated] = useState<CheckoutPrice | null>(null);
  const shown = updated ?? (priceCents !== undefined ? { priceCents, currency } : undefined);
  return {
    shown,
    isUpdated: updated !== null,
    change(current: CheckoutPrice | undefined) {
      if (!shown || !current || (shown.priceCents === current.priceCents && shown.currency === current.currency)) return null;
      setUpdated(current);
      onPriceChange?.(current);
      return { from: shown, to: current };
    },
  };
}

function priceChangedMessage({ from, to }: { from: CheckoutPrice; to: CheckoutPrice }, removedDiscountCode: boolean) {
  return `商品價格已從 ${formatCheckoutPrice(from.priceCents, from.currency)} 改為 ${formatCheckoutPrice(to.priceCents, to.currency)}，還沒有建立訂單。${removedDiscountCode ? "折扣碼請重新套用。" : ""}請核對上方結帳總額，再按確認新價格並前往付款。`;
}

function checkoutShipping(text: (name: string) => string) {
  return {
    recipientName: text("recipientName"),
    phone: text("shippingPhone"),
    countryCode: text("countryCode"),
    postalCode: text("postalCode"),
    administrativeArea: text("administrativeArea"),
    locality: text("locality"),
    addressLine1: text("addressLine1"),
    ...(text("addressLine2") ? { addressLine2: text("addressLine2") } : {}),
  };
}

/** What the checkout and admission routes answer (400) to a body their schema refuses. */
const SCHEMA_REFUSALS: readonly unknown[] = ["Invalid checkout request", "Invalid checkout admission request"];

async function refusedBySchema(response: Response) {
  if (response.status !== 400) return false;
  try {
    const body: unknown = await response.clone().json();
    return body !== null && typeof body === "object" && "error" in body && SCHEMA_REFUSALS.includes(body.error);
  } catch {
    return false;
  }
}

/**
 * Sends a request with one field that a server deployed before this page does
 * not know and refuses as a bad request (400, before it reads or writes
 * anything). It is then sent once more without the field, which is what the
 * page of that server did (A21-06 review n-1). Any other 400 is the answer:
 * the field, which names the replaced order, is never dropped for it.
 */
async function postWithNewField(url: string, body: Record<string, unknown>, field: string, signal: AbortSignal) {
  const send = (payload: Record<string, unknown>) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-celebratedeal-client": "web" },
    body: JSON.stringify(payload),
    signal,
  });
  const response = await send(body);
  return body[field] !== undefined && await refusedBySchema(response) ? send({ ...body, [field]: undefined }) : response;
}

type AdmissionAnswer = { refusal?: { status: number; code: string | undefined }; data?: CommerceCheckoutAdmissionResponse };

/** Asks for a signed admission of this checkout identity. Without `refusal` and `data` the answer was not usable. */
async function requestAdmission(body: { idempotencyKey: string } & Record<string, unknown>, signal: AbortSignal): Promise<AdmissionAnswer> {
  const response = await postWithNewField("/api/payments/checkout/admission", body, "displayedPrice", signal);
  if (!response.ok) return { refusal: { status: response.status, code: await readCheckoutErrorCode(response) } };
  const parsed = CommerceCheckoutAdmissionResponseSchema.safeParse(await response.json());
  return { data: parsed.success && parsed.data.idempotencyKey === body.idempotencyKey ? parsed.data : undefined };
}

/** How long the server accepts an admission (checkout-admission.ts `CHECKOUT_ADMISSION_TTL_MS`). */
const ADMISSION_LIFETIME_MS = 30 * 60_000;

function admissionStillInTime(admittedAt: number) {
  return Date.now() - admittedAt < ADMISSION_LIFETIME_MS;
}

/** Two refusals in a row mean that the browser drops our cookie, unless the second admission was simply left to expire too. */
function admissionRefusedMessage(refusedBefore: boolean, admittedAt: number, status: number, errorCode: string) {
  return refusedBefore && admissionStillInTime(admittedAt) ? CHECKOUT_ADMISSION_REFUSED_AGAIN_MESSAGE : checkoutErrorMessage(status, errorCode);
}

function checkoutIdempotencyKey(vendorId: string, productId: string) {
  try {
    return getOrCreateCheckoutIdempotencyKey(
      window.sessionStorage,
      vendorId,
      productId,
      () => window.crypto.randomUUID(),
    );
  } catch {
    // Storage can be unavailable in hardened browser modes. The in-memory
    // admission still protects retries within this mounted page.
    return window.crypto.randomUUID();
  }
}

function clearPersistedCheckoutIdentity(vendorId: string, productId: string) {
  try {
    clearCheckoutIdempotencyKey(window.sessionStorage, vendorId, productId);
    clearCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname);
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.delete("resume");
    window.history.replaceState(window.history.state, "", currentUrl);
  } catch {
    // A storage cleanup failure must not block a known checkout response.
  }
}

/** The order this purchase replaces, if the buyer came from one (A21-06 review m-2). */
function replacedIdempotencyKey(idempotencyKey: string) {
  try {
    return readReplacedCheckoutKey(window.sessionStorage, idempotencyKey) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Goes back to the replaced order, so that a reload or another click asks about it instead of starting a new one. */
function returnToReplacedOrder(vendorId: string, productId: string, idempotencyKey: string) {
  const replaced = replacedIdempotencyKey(idempotencyKey);
  if (!replaced) return idempotencyKey;
  try {
    window.sessionStorage.setItem(checkoutIdempotencyStorageKey(vendorId, productId), replaced);
  } catch {
    // Kept in memory by the caller.
  }
  rememberCheckoutAttempt(vendorId, productId, replaced);
  return replaced;
}

function rememberCheckoutAttempt(vendorId: string, productId: string, idempotencyKey: string) {
  try {
    // This path locator contains no buyer, shipping, invoice or custom answers.
    saveCheckoutRecoveryRecord(window.sessionStorage, window.location.pathname, { vendorId, productId, idempotencyKey });
    const resumeUrl = new URL(window.location.href);
    resumeUrl.searchParams.set("resume", "1");
    window.history.replaceState(window.history.state, "", resumeUrl);
  } catch {
    // In-memory retries still work when browser storage is unavailable.
  }
}

/**
 * A4-01: the discount-code input. Hidden while any other promotion or a
 * recovery applies (`blockers`: flash sale, post-purchase credit, confirmed
 * offer, recovery-only), since one order takes one promotion.
 */
function CheckoutDiscountSection({ entry, blockers, vendorId, productId, orderBump, disabled, applied, onAppliedChange }: {
  entry: CommerceCheckoutFormProps["discountCodeEntry"];
  blockers: readonly unknown[];
  vendorId: string;
  productId: string;
  orderBump?: CommerceCheckoutFormProps["orderBump"];
  disabled: boolean;
  applied: DiscountCodePreview | null;
  onAppliedChange: (preview: DiscountCodePreview | null) => void;
}) {
  if (!entry || blockers.some(Boolean)) return null;
  return <CheckoutDiscountCodeField vendorId={vendorId} productId={productId} prefillCode={entry.prefillCode} disabled={disabled}
    orderBumpProductId={orderBump?.productId} applied={applied} onAppliedChange={onAppliedChange} />;
}

function CheckoutPaymentNotice() {
  return <div className="rounded-xl border border-blue-100 bg-blue-50 p-4 text-sm leading-6 text-blue-950">
    <p id="checkout-payment-notice" className="flex items-start gap-2 font-semibold">
      <LockKeyhole className="mt-0.5 shrink-0" size={18} aria-hidden="true" />
      CelebrateDeal 不會在這裡要求或保存卡號、有效期限與安全碼；下一步才會前往金流商的安全付款頁。
    </p>
  </div>;
}

export function CommerceCheckoutForm({
  vendorId,
  productId,
  productName,
  fulfillmentType,
  customCheckoutFields = [],
  recoveryOnly = false,
  initialOrderBumpSelected = false,
  priceCents, currency = "TWD",
  orderBump, funnel, agreementLabel, flashSaleRunId, postPurchaseToken,
  formMode = "single", discountCodeEntry, onPriceChange,
}: CommerceCheckoutFormProps & {
  /** Told when the product's price is no longer the one the page was loaded with. */
  onPriceChange?: (price: CheckoutPrice) => void;
}) {
  const [appliedDiscount, setAppliedDiscount] = useState<DiscountCodePreview | null>(null);
  const [phase, setPhase] = useState<CheckoutPhase>("idle");
  const [message, setMessage] = useState("");
  const [canCheckout, setCanCheckout] = useState(!recoveryOnly);
  const [orderBumpSelected, setOrderBumpSelected] = useState(initialOrderBumpSelected);
  const [checkoutStep, setCheckoutStep] = useState<1 | 2>(1);
  const [confirmedOffer, setConfirmedOffer] = useState<{ priceCents: number; currency: string } | null>(null);
  const price = useCheckoutPrice(priceCents, currency, onPriceChange);
  const [buyerContact, setBuyerContact] = useState<BuyerContact>({ name: "", phone: "" });
  const contactStep = formMode === "two_step" && checkoutStep === 1;
  const admission = useRef<{ admissionToken: string; idempotencyKey: string } | null>(null);
  // The identity of an admission that was given up, for the next one. In memory
  // as well: without browser storage it would be lost with the admission.
  const keptIdentity = useRef<string | null>(null);
  const lastAdmissionExpired = useRef(false);
  const admittedAt = useRef(0);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const requiresShipping = checkoutRequiresShipping(fulfillmentType);
  const requiresPhone = checkoutRequiresPhone(fulfillmentType);
  const isPending = phase === "submitting" || phase === "redirecting";
  const fieldsDisabled = isPending || phase === "success";
  useEffect(() => {
    if (phase === "error" || phase === "success") statusRef.current?.focus();
  }, [phase]);
  useEffect(() => {
    if (!recoveryOnly) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        setCanCheckout(Boolean(readCheckoutIdempotencyKey(window.sessionStorage, vendorId, productId)));
      } catch {
        setCanCheckout(false);
      }
    });
    return () => { cancelled = true; };
  }, [productId, recoveryOnly, vendorId]);
  /** Gives up what the refusal made useless, and returns what to tell the buyer. */
  function resetAfterRefusal(status: number, errorCode: string | undefined) {
    const expired = errorCode === CHECKOUT_ADMISSION_EXPIRED_CODE;
    const refusal = expired ? admissionRefusedMessage(lastAdmissionExpired.current, admittedAt.current, status, errorCode) : refusalMessage(status, errorCode);
    lastAdmissionExpired.current = expired;
    // The server refused the code; show the undiscounted total until it is applied again.
    if (isDiscountCodeErrorCode(errorCode)) setAppliedDiscount(null);
    if (!expired && !shouldDiscardCheckoutAdmission(status, errorCode)) return refusal;
    // The admission and the price it signed are over. The identity is not: an
    // earlier answer may have been lost, or another tab may use the same one.
    const used = admission.current?.idempotencyKey ?? null;
    keptIdentity.current = shouldDiscardCheckoutIdentity(status, errorCode) ? null : used;
    if (used && errorCode === REPLACED_ORDER_CHANGED_CODE) keptIdentity.current = returnToReplacedOrder(vendorId, productId, used);
    admission.current = null;
    setConfirmedOffer(null);
    // A recovery mismatch can be corrected by the buyer. Keep the saved
    // key so the next submission still targets the original order.
    if (!recoveryOnly && !keptIdentity.current) clearPersistedCheckoutIdentity(vendorId, productId);
    return refusal;
  }
  const refusalMessage = recoveryOnly ? recoveryErrorMessage : checkoutErrorMessage;
  /**
   * Shows terms the buyer has not seen: a signed sale price, or a product price
   * that went up or down since the page was loaded. True when the buyer must
   * confirm them first; no order is made with a changed price on its own.
   */
  function showNewTerms({ offer, currentPrice }: CommerceCheckoutAdmissionResponse) {
    // 先顯示伺服器簽署的優惠價；第二次確認才建立訂單，不自動改價送出。
    const priceChange = offer ? null : price.change(currentPrice);
    if (!offer && !priceChange) return false;
    if (offer) setConfirmedOffer(offer);
    // 快閃優惠與折扣碼不疊加；改價後折扣金額也要重算。
    setAppliedDiscount(null);
    setPhase("idle");
    setMessage(priceChange ? priceChangedMessage(priceChange, Boolean(appliedDiscount)) : flashOfferConfirmedMessage(Boolean(appliedDiscount)));
    return true;
  }
  function markInputChanged() {
    if (phase === "error") {
      setPhase("idle");
      setMessage("");
    }
  }
  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending || phase === "success") return;

    const form = event.currentTarget;
    // Step one is local UI only: no admission, order or inventory reservation.
    if (contactStep) {
      if (form.reportValidity()) setCheckoutStep(2);
      return;
    }
    const formData = new FormData(form);
    const text = (name: string) => String(formData.get(name) ?? "").trim();
    const buyer = {
      name: text("buyerName"),
      email: text("buyerEmail"),
      ...(text("buyerPhone") ? { phone: text("buyerPhone") } : {}),
    };
    const shipping = requiresShipping ? checkoutShipping(text) : null;
    const customCheckoutAnswers = Object.fromEntries(customCheckoutFields.map((field) => [
      field.key,
      field.type === "checkbox" ? formData.get(`custom_${field.key}`) === "on" : text(`custom_${field.key}`),
    ]));
    const invoice = checkoutInvoice(formData);
    const discount = checkoutDiscountPayload(formData, appliedDiscount);
    if (!discount.ok) {
      setPhase("error");
      setMessage(discount.error);
      return;
    }

    setPhase("submitting");
    setMessage("正在確認商品與安全結帳資格，接著會建立訂單並保留庫存。");
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30_000);

    try {
      const idempotencyKey = admission.current?.idempotencyKey ?? keptIdentity.current ?? checkoutIdempotencyKey(vendorId, productId);
      rememberCheckoutAttempt(vendorId, productId, idempotencyKey);
      if (!admission.current) {
        const admitted = await requestAdmission({ vendorId, productId, idempotencyKey, flashSaleRunId, postPurchaseToken,
          // A sales page compares its whole published version at checkout instead of this price.
          displayedPrice: funnel || recoveryOnly ? undefined : price.shown }, controller.signal);
        if (admitted.refusal) {
          setPhase("error");
          setMessage(refusalMessage(admitted.refusal.status, admitted.refusal.code));
          return;
        }
        if (!admitted.data) {
          clearPersistedCheckoutIdentity(vendorId, productId);
          setPhase("error");
          setMessage("無法取得安全結帳憑證；尚未建立訂單，請稍後重試。");
          return;
        }
        admission.current = { admissionToken: admitted.data.admissionToken, idempotencyKey: admitted.data.idempotencyKey };
        admittedAt.current = Date.now();
        if (showNewTerms(admitted.data)) return;
      }

      const response = await postWithNewField("/api/payments/checkout", {
        vendorId,
        productId,
        idempotencyKey: admission.current.idempotencyKey,
        replacedIdempotencyKey: replacedIdempotencyKey(admission.current.idempotencyKey),
        admissionToken: admission.current.admissionToken,
        postPurchaseToken,
        buyer,
        shipping,
        invoice,
        ...checkoutCustomAnswersPayload(customCheckoutAnswers),
        ...(orderBumpSelected && orderBump ? {
          orderBump: {
            ...(orderBump.productId ? { productId: orderBump.productId } : {}),
            ...(orderBump.sku ? { sku: orderBump.sku } : {}),
          },
        } : {}),
        ...checkoutFunnelFields(funnel, agreementLabel, formData),
        // Empty once a flash offer is confirmed: that clears the code and hides its input.
        ...discount.payload,
      }, "replacedIdempotencyKey", controller.signal);

      if (!response.ok) {
        const errorCode = await readCheckoutErrorCode(response);
        const refusal = resetAfterRefusal(response.status, errorCode);
        setPhase("error");
        setMessage(refusal);
        return;
      }

      const parsed = CommerceCheckoutResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setPhase("error");
        setMessage("付款服務回應不完整；請先查看訂單狀態，避免重複付款。");
        return;
      }

      const checkout = parsed.data;
      if (checkout.formAction && checkout.formMethod === "POST" && checkout.formPayload) {
        if (!isAllowedCheckoutDestination(checkout.formAction, window.location.origin, checkout.provider)) {
          setPhase("error");
          setMessage("付款服務目的地不安全；請先查看訂單狀態並聯絡客服，避免重複付款。");
          return;
        }
        setPhase("redirecting");
        setMessage("訂單已建立，正在前往安全付款頁面。");
        admission.current = null;
        // Keep the pending identity until payment actually finishes. Back/reload
        // can then recover this same provider form instead of opening a new order.
        submitProviderForm(checkout.formAction, checkout.formPayload);
        return;
      }

      if (checkout.checkoutUrl) {
        if (!isAllowedCheckoutDestination(checkout.checkoutUrl, window.location.origin, checkout.provider)) {
          setPhase("error");
          setMessage("付款服務目的地不安全；請先查看訂單狀態並聯絡客服，避免重複付款。");
          return;
        }
        setPhase("redirecting");
        setMessage("訂單已建立，正在前往安全付款頁面。");
        admission.current = null;
        // Provider navigation is not payment completion; retain recovery state.
        window.location.assign(checkout.checkoutUrl);
        return;
      }

      admission.current = null;
      // 沒有付款跳轉不代表交易已完成；保留原訂單，供重新整理與重送恢復。
      setPhase("success");
      setMessage(`訂單 ${checkout.orderNumber} 已建立；目前付款服務尚未要求進一步操作。`);
    } catch {
      setPhase("error");
      setMessage("連線逾時或暫時中斷；請先查看訂單狀態。重試會沿用同一筆訂單，不會重複扣庫存。");
    } finally {
      window.clearTimeout(timeout);
    }
  }

  if (!canCheckout) {
    return (
      <div role="status" aria-live="polite" className="rounded-xl border border-orange-200 bg-orange-50 p-5 text-sm leading-6 text-orange-900">
        <p className="font-bold">目前無法建立新訂單</p>
        <p className="mt-1">若先前已開始付款，請在原本的瀏覽器分頁重新整理以恢復訂單；否則請回到活動頁查看其他商品。</p>
      </div>
    );
  }

  return (
    <form
      className="grid gap-6"
      onSubmit={handleSubmit}
      onInput={markInputChanged}
      aria-busy={isPending}
      aria-describedby="checkout-payment-notice checkout-live-status"
    >
      <CheckoutProgress mode={formMode} step={checkoutStep} disabled={fieldsDisabled} onBack={() => setCheckoutStep(1)} />
      <div hidden={formMode === "two_step" && checkoutStep === 2}>
        <CheckoutContactFields requiresPhone={requiresPhone} disabled={fieldsDisabled} onContactChange={(field, value) => setBuyerContact((current) => ({ ...current, [field]: value }))} />
      </div>
      {contactStep ? <button type="submit" className="min-h-12 rounded-xl bg-blue-700 px-5 py-3 font-bold text-white">下一步：確認訂單</button> : null}
      <fieldset disabled={contactStep} hidden={contactStep} className={contactStep ? "hidden" : "grid gap-6"}>

      <CheckoutInvoiceFields disabled={fieldsDisabled} />

      {requiresShipping ? (
        <CheckoutShippingFields disabled={fieldsDisabled} buyer={buyerContact} />
      ) : null}

      <CheckoutCustomFields fields={customCheckoutFields} disabled={fieldsDisabled} />

      <CheckoutOrderBump offer={orderBump} selected={orderBumpSelected} disabled={fieldsDisabled} currency={currency} onChange={setOrderBumpSelected} />

      <CheckoutDiscountSection entry={discountCodeEntry} blockers={[flashSaleRunId, postPurchaseToken, confirmedOffer, recoveryOnly]} vendorId={vendorId} productId={productId}
        orderBump={orderBumpSelected ? orderBump : undefined} disabled={fieldsDisabled} applied={appliedDiscount} onAppliedChange={setAppliedDiscount} />

      <CheckoutTotal price={confirmedOffer ?? price.shown} bumpPrice={orderBumpSelected ? orderBump?.priceCents ?? 0 : 0} discount={appliedDiscount} />

      <CheckoutPaymentNotice />

      <label className="flex items-start gap-3 text-sm leading-6 text-slate-700">
        <input type="checkbox" name="policyAcknowledgement" required className="mt-1 h-4 w-4 accent-blue-600" disabled={fieldsDisabled} />
        <span>
          我已閱讀目前的 <FullPageLink href="/policies/terms" className="font-semibold text-blue-700 underline">使用條款</FullPageLink>、
          <FullPageLink href="/policies/privacy" className="font-semibold text-blue-700 underline">隱私通知</FullPageLink> 與
          <FullPageLink href="/policies/refunds" className="font-semibold text-blue-700 underline">退款政策</FullPageLink>（{resolvePolicyStatus(policyCenterPublication.effectiveDate) === "published" ? "自" : "將自"} {policyCenterPublication.effectiveDateLabel} 起生效）。
        </span>
      </label>

      {agreementLabel ? <label className="flex items-start gap-3 text-sm leading-6"><input type="checkbox" name="funnelAgreement" required disabled={fieldsDisabled} className="mt-1 h-4 w-4" /><span>{agreementLabel}</span></label> : null}

      <button
        type="submit"
        disabled={fieldsDisabled}
        aria-disabled={fieldsDisabled}
        aria-busy={isPending}
        className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 py-3 text-base font-bold text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isPending ? <LoaderCircle className="animate-spin" size={20} aria-hidden="true" /> : <PackageCheck size={20} aria-hidden="true" />}
        {checkoutSubmitLabel(phase, Boolean(confirmedOffer), price.isUpdated, productName)}
      </button>
      </fieldset>

      <p
        ref={statusRef}
        id="checkout-live-status"
        role={phase === "error" ? "alert" : "status"}
        aria-live={phase === "error" ? "assertive" : "polite"}
        tabIndex={-1}
        className={`min-h-6 rounded-lg px-3 py-2 text-sm font-semibold outline-none ${
          phase === "error"
            ? "bg-red-50 text-red-800"
            : phase === "success"
              ? "bg-emerald-50 text-emerald-800"
              : message
                ? "bg-slate-100 text-slate-700"
                : "bg-transparent text-transparent"
        }`}
      >
        {message || "尚未送出"}
      </p>
      <FullPageLink href="/support/orders" className="text-sm font-semibold text-blue-700 underline">查看這個瀏覽器的訂單與付款狀態</FullPageLink>
    </form>
  );
}
