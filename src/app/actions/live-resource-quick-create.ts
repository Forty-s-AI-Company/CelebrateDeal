"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { requireVendorManager, requireVendorManagerContext } from "@/lib/auth";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { toSlug } from "@/lib/format";
import { SUPPORTED_CHECKOUT_CURRENCY } from "@/lib/checkout-currency";
import {
  isLiveQuickTemplateTrigger,
  LIVE_QUICK_FORM_LIMITS,
  LIVE_QUICK_PRODUCT_LIMITS,
  LIVE_QUICK_SERVICE_DELIVERY_TITLE,
  LIVE_QUICK_TEMPLATE_LIMITS,
  LIVE_QUICK_VIDEO_LIMITS,
  liveQuickTemplateFieldErrors,
  liveQuickVideoFieldErrors,
  parseLiveQuickProductDraft,
  type LiveQuickFormField,
  type LiveQuickFormResult,
  type LiveQuickProductField,
  type LiveQuickProductInput,
  type LiveQuickProductResult,
  type LiveQuickTemplateResult,
  type LiveQuickVideoResult,
} from "@/lib/live-resource-quick-create";
import {
  hasUsableMessageTemplateContent,
  initialMessageTemplateActionState,
  normalizeMessageTemplateDraft,
} from "@/lib/message-template";
import { saveMessageTemplate } from "@/lib/message-template-save";
import { initialProductActionState, type ProductActionError } from "@/lib/product-action-state";
import { mutateProduct } from "@/lib/product-save";
import { defaultRegistrationFormBuilderFields, REGISTRATION_FORM_DEFAULT_COPY } from "@/lib/registration-form-builder";
import { saveRegistrationForm } from "@/lib/registration-form-save";
import { saveVideo } from "@/lib/video-save";

const SECURITY_EXPIRED = "安全驗證已失效，請重新整理頁面後再送出。";
/** The base address plus three random suffixes before giving up. */
const MAX_SLUG_ATTEMPTS = 4;
const SLUG_SUFFIX_LENGTH = 6;

/** One text value bounded to `maximum + 1`, so the validator still sees an over-long value. */
function boundedText(formData: FormData, key: string, maximum: number) {
  const values = formData.getAll(key);
  if (values.length !== 1 || typeof values[0] !== "string") return "";
  return values[0].slice(0, maximum + 1);
}

/**
 * Like `boundedText` for a pasted address: trimmed first, so surrounding
 * whitespace never counts against (or hides) the length, and an over-long
 * address stays over-long for the validator instead of being cut to fit.
 */
function boundedTrimmedText(formData: FormData, key: string, maximum: number) {
  const values = formData.getAll(key);
  if (values.length !== 1 || typeof values[0] !== "string") return "";
  return values[0].trim().slice(0, maximum + 1);
}

function randomSlugSuffix() {
  return randomBytes(8).toString("hex").slice(0, SLUG_SUFFIX_LENGTH);
}

/**
 * Registration form addresses are unique across every merchant. The quick
 * create derives one from the name and, when it is taken (or the name has no
 * usable characters), appends a random suffix instead of asking for another
 * address; the full editor keeps its own address field.
 */
function registrationFormSlugCandidate(name: string, attempt: number) {
  const base = toSlug(name).slice(0, 80 - SLUG_SUFFIX_LENGTH - 1);
  if (base && attempt === 0) return base;
  return `${base || "form"}-${randomSlugSuffix()}`;
}

/**
 * Product addresses are unique per merchant. Like the form's, the quick create
 * derives one from the name and appends a random suffix when it is taken (or
 * the name has no usable characters).
 */
function productSlugCandidate(name: string, attempt: number) {
  const base = toSlug(name).slice(0, 80 - SLUG_SUFFIX_LENGTH - 1);
  if (base && attempt === 0) return base;
  return `${base || "product"}-${randomSlugSuffix()}`;
}

/** The single submitted project id, "" when none, or null when the value is malformed. */
function singleProjectId(formData: FormData, key = "projectId") {
  const projectValues = formData.getAll(key);
  if (projectValues.length > 1 || (projectValues[0] !== undefined && typeof projectValues[0] !== "string")) return null;
  return typeof projectValues[0] === "string" ? projectValues[0] : "";
}

function quickFormError(message: string, fieldErrors: Partial<Record<LiveQuickFormField, string>>): LiveQuickFormResult {
  return { status: "error", message, fieldErrors };
}

/**
 * 「就地建立報名表」 from the live studio: name and public headline only, with
 * the default name／Email／phone fields and default copy. Creates through the
 * same core as the form builder (vendor from the session, project bound in
 * the same transaction) and returns the studio's option instead of
 * redirecting.
 */
export async function createRegistrationFormQuickAction(formData: FormData): Promise<LiveQuickFormResult> {
  try {
    await assertServerActionSecurity(formData);
  } catch {
    return quickFormError(SECURITY_EXPIRED, { root: "本頁的安全驗證已過期。" });
  }

  const vendor = await requireVendorManager();
  const name = boundedText(formData, "name", LIVE_QUICK_FORM_LIMITS.name).trim();
  const headline = boundedText(formData, "headline", LIVE_QUICK_FORM_LIMITS.headline).trim();
  const postedProjectId = singleProjectId(formData);
  if (postedProjectId === null) {
    return quickFormError("找不到目前商家可用的專案，未儲存本次變更。", { root: "請重新整理頁面後再建立。" });
  }
  // The form joins the live's own project. For an existing live the server reads that
  // project itself and ignores the posted one; only a legacy live without a project
  // keeps the old unbound behaviour (public as soon as it exists). A vendor with no project
  // at all is allowed unbound by the core itself.
  const liveId = singleProjectId(formData, "liveId");
  let projectId = postedProjectId;
  let allowUnboundProject = false;
  if (liveId === null) {
    return quickFormError("找不到這場直播，未儲存本次變更。", { root: "請重新整理頁面後再建立。" });
  }
  if (liveId) {
    const live = await getDb().live.findFirst({ where: { id: liveId, vendorId: vendor.id }, select: { projectId: true } });
    if (!live) return quickFormError("找不到這場直播，未儲存本次變更。", { root: "請重新整理頁面後再建立。" });
    projectId = live.projectId ?? "";
    allowUnboundProject = !live.projectId;
  }
  // Without a project and without a legacy live, the core decides: it only accepts an
  // unbound form when this vendor has no selectable project at all.

  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
    const data = new FormData();
    data.set("name", name);
    data.set("slug", registrationFormSlugCandidate(name, attempt));
    data.set("headline", headline);
    data.set("description", "");
    data.set("fields", JSON.stringify(defaultRegistrationFormBuilderFields()));
    data.set("submitLabel", REGISTRATION_FORM_DEFAULT_COPY.submitLabel);
    data.set("successMessage", REGISTRATION_FORM_DEFAULT_COPY.successMessage);
    data.set("maxVisibleSessions", "0");
    data.set("hideExpiredSessions", "on");
    data.set("isActive", "on");
    // Never trusted: the core binds it to this vendor inside the create transaction.
    if (projectId) data.set("projectId", projectId);

    const result = await saveRegistrationForm(vendor.id, data, { allowUnboundProject });
    if (result.ok) {
      // Same refresh as the form builder (project task counts).
      revalidatePath("/(app)", "layout");
      return { status: "success", option: { id: result.form.id, name: result.form.name } };
    }
    if (result.reason === "slug_taken") continue;

    const errors = result.state.fieldErrors ?? {};
    const fieldErrors: Partial<Record<LiveQuickFormField, string>> = {};
    if (errors.name) fieldErrors.name = errors.name;
    if (errors.headline) fieldErrors.headline = errors.headline;
    const other = errors.root ?? Object.entries(errors).find(([key]) => key !== "name" && key !== "headline")?.[1];
    if (other) fieldErrors.root = other;
    return quickFormError(result.state.message, fieldErrors);
  }

  return quickFormError("暫時無法產生可用的公開網址；請稍後再試，或改用完整編輯器建立。", { root: "公開網址產生失敗。" });
}

/**
 * 「就地建立 Email 模板」 from the live studio: only Email templates for the
 * three triggers the studio binds. The template must be sendable (subject,
 * body and only supported variables) before it is written; it is created
 * through the template editor's core (vendor from the session, audit log).
 */
export async function createMessageTemplateQuickAction(formData: FormData): Promise<LiveQuickTemplateResult> {
  try {
    await assertServerActionSecurity(formData);
  } catch {
    return { status: "error", message: SECURITY_EXPIRED, fieldErrors: { root: "本頁的安全驗證已過期。" } };
  }

  const { auth, vendor } = await requireVendorManagerContext();
  const trigger = boundedText(formData, "trigger", 64);
  if (!isLiveQuickTemplateTrigger(trigger)) {
    return {
      status: "error",
      message: "這裡只能建立報名成功、開播提醒或課後 Email 模板。",
      fieldErrors: { trigger: "不支援的模板用途。" },
    };
  }
  const draft = {
    name: boundedText(formData, "name", LIVE_QUICK_TEMPLATE_LIMITS.name),
    channel: "email",
    trigger,
    subject: boundedText(formData, "subject", LIVE_QUICK_TEMPLATE_LIMITS.subject),
    body: boundedText(formData, "body", LIVE_QUICK_TEMPLATE_LIMITS.body),
    isActive: true,
  };
  const fieldErrors = liveQuickTemplateFieldErrors(draft);
  if (Object.keys(fieldErrors).length > 0) {
    return { status: "error", message: "有幾個欄位需要調整；內容仍保留在抽屜中。", fieldErrors };
  }
  const normalized = normalizeMessageTemplateDraft(draft);
  if (!normalized.success || !hasUsableMessageTemplateContent(normalized.data)) {
    return {
      status: "error",
      message: "模板內容無法寄送；請檢查主旨、內容與可用變數後再建立。",
      fieldErrors: { root: "模板內容無法寄送。" },
    };
  }

  const data = new FormData();
  data.set("name", draft.name);
  data.set("channel", "email");
  data.set("trigger", trigger);
  data.set("subject", draft.subject);
  data.set("body", draft.body);
  data.set("isActive", "on");
  const result = await saveMessageTemplate({
    vendorId: vendor.id,
    auditActor: { actorId: auth.user.id, actorLabel: auth.member?.role ?? "vendor_manager" },
    previousState: initialMessageTemplateActionState,
    formData: data,
  });
  if (!result.ok) {
    return {
      status: "error",
      message: "模板資料無效，內容仍保留在抽屜中。請檢查主旨、內容與可用變數後再建立。",
      fieldErrors: { root: "模板沒有建立。" },
    };
  }
  // No post-write usability check: the same content was already verified as
  // sendable before the write, and answering "error" here would leave an
  // orphan template behind while the drawer keeps asking to create it again.
  // No revalidation: the template editor does not refresh other pages either,
  // and the studio adds the returned option to its own list.
  return {
    status: "success",
    option: { id: result.template.id, name: result.template.name, channel: result.template.channel, trigger: result.template.trigger },
  };
}

/**
 * 「貼上影片網址」 from the live studio's video drawer: a title and an
 * external HTTP(S) URL, created through the video editor's core (vendor from
 * the session; always a new external-URL video, never an update). Uploaded
 * files do not come through here: the upload routes create the provider row
 * and the studio waits for Cloudflare to finish processing.
 */
export async function createUrlVideoQuickAction(formData: FormData): Promise<LiveQuickVideoResult> {
  try {
    await assertServerActionSecurity(formData);
  } catch {
    return { status: "error", message: SECURITY_EXPIRED, fieldErrors: { root: "本頁的安全驗證已過期。" } };
  }

  const vendor = await requireVendorManager();
  const draft = {
    title: boundedText(formData, "title", LIVE_QUICK_VIDEO_LIMITS.title),
    videoUrl: boundedTrimmedText(formData, "videoUrl", LIVE_QUICK_VIDEO_LIMITS.videoUrl),
  };
  const fieldErrors = liveQuickVideoFieldErrors(draft);
  if (Object.keys(fieldErrors).length > 0) {
    return { status: "error", message: "有幾個欄位需要調整；內容仍保留在抽屜中。", fieldErrors };
  }

  // Only these fields reach the core; without an id it can only create.
  const data = new FormData();
  data.set("title", draft.title.trim());
  data.set("videoUrl", draft.videoUrl.trim());
  data.set("durationSec", "0");
  data.set("estimatedMinutes", "0");
  const result = await saveVideo(vendor.id, data);
  if (!result.ok || !result.video.created) {
    return {
      status: "error",
      message: "影片沒有建立；請確認網址是有效的 HTTP 或 HTTPS 完整網址後再試。",
      fieldErrors: { videoUrl: "影片網址無法使用。" },
    };
  }
  // No revalidation, like the video editor: the studio adds the returned option itself.
  return { status: "success", option: { id: result.video.id, title: result.video.title }, ready: result.video.liveReady };
}

const PRODUCT_FIELD_KEYS: readonly LiveQuickProductField[] = ["name", "price", "inventory"];

/** What the drawer says for a product core refusal it cannot point at a drawer field for. */
function quickProductRootMessage(error: ProductActionError | undefined) {
  if (error === "not_found") {
    return { message: "找不到目前商家可用的專案，未儲存本次變更。", root: "請重新整理頁面後再建立。" };
  }
  if (error === "invalid_product") {
    return { message: "有幾個欄位需要調整；內容仍保留在抽屜中。", root: "商品資料無效。" };
  }
  if (error === "invalid_delivery") {
    return { message: "有幾個欄位需要調整；內容仍保留在抽屜中。", root: "交付說明無效，請檢查後再試。" };
  }
  return { message: "商品沒有建立；內容仍保留在抽屜中，請稍後再試，或改用完整商品頁建立。", root: "商品暫時無法建立。" };
}

/**
 * The only fields that reach the product core: the parsed name, whole-dollar
 * price and stock, the fixed type, and the product editor's defaults for
 * everything else (TWD, no compare-at price, image, description, external
 * checkout, custom checkout fields or post-purchase offers). The price goes
 * through the core's own major-unit parser; no client cents value is
 * forwarded, and without an id the core can only create.
 */
function quickProductFormData(input: LiveQuickProductInput, slug: string, projectId: string) {
  const data = new FormData();
  data.set("name", input.name);
  data.set("slug", slug);
  data.set("price", String(input.priceTwd));
  data.set("compareAt", "");
  data.set("currency", SUPPORTED_CHECKOUT_CURRENCY);
  data.set("inventory", String(input.inventory));
  data.set("fulfillmentType", input.fulfillmentType);
  // A service product is listed with a buyer-instructions delivery row (the
  // core requires it for an active one); a physical product has none.
  if (input.fulfillmentType === "service" && input.deliveryInstructions) {
    data.set("deliveryTitle", LIVE_QUICK_SERVICE_DELIVERY_TITLE);
    data.set("deliveryInstructions", input.deliveryInstructions);
  }
  data.set("description", "");
  data.set("imageUrl", "");
  data.set("imageAssetId", "");
  data.set("checkoutUrl", "");
  data.set("customCheckoutFields", "[]");
  data.set("upsellProductId", "");
  data.set("downsellProductId", "");
  data.set("upsellDiscount", "0");
  data.set("isActive", "on");
  // Never trusted: the core binds it to this vendor inside the create transaction.
  if (projectId) data.set("projectId", projectId);
  return data;
}

/**
 * 「新增商品」 from the live studio's 成交 step: a listed physical product, or a
 * service product with one-line buyer instructions, with a name, a whole-dollar TWD price and stock. Same permission as the product
 * editor (an active owner or admin of the session vendor) and the same core
 * (`mutateProduct`: validation, project binding in the create transaction);
 * returns the studio's option instead of redirecting.
 */
export async function createProductQuickAction(formData: FormData): Promise<LiveQuickProductResult> {
  try {
    await assertServerActionSecurity(formData);
  } catch {
    return { status: "error", message: SECURITY_EXPIRED, fieldErrors: { root: "本頁的安全驗證已過期。" } };
  }

  const vendor = await requireVendorManager();
  const parsed = parseLiveQuickProductDraft({
    name: boundedText(formData, "name", LIVE_QUICK_PRODUCT_LIMITS.name),
    price: boundedTrimmedText(formData, "price", 32),
    inventory: boundedTrimmedText(formData, "inventory", 32),
    fulfillmentType: boundedText(formData, "fulfillmentType", 32),
    deliveryInstructions: boundedText(formData, "deliveryInstructions", LIVE_QUICK_PRODUCT_LIMITS.deliveryInstructions),
  });
  if (!parsed.success) {
    return { status: "error", message: "有幾個欄位需要調整；內容仍保留在抽屜中。", fieldErrors: parsed.errors };
  }
  const projectId = singleProjectId(formData);
  if (projectId === null) {
    return { status: "error", message: "找不到目前商家可用的專案，未儲存本次變更。", fieldErrors: { root: "請重新整理頁面後再建立。" } };
  }

  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
    let result: Awaited<ReturnType<typeof mutateProduct>>;
    try {
      result = await mutateProduct(vendor.id, initialProductActionState, quickProductFormData(parsed.data, productSlugCandidate(parsed.data.name, attempt), projectId));
    } catch {
      // The create transaction rolled back; nothing was written.
      const { message, root } = quickProductRootMessage("unavailable");
      return { status: "error", message, fieldErrors: { root } };
    }
    if (result.ok) {
      // Same refresh as the product editor (project task counts).
      revalidatePath("/(app)", "layout");
      return { status: "success", option: { id: result.product.id, name: result.product.name, inventory: parsed.data.inventory } };
    }
    if (result.state.error === "duplicate_slug") continue;

    const coreErrors = result.state.fieldErrors ?? {};
    const fieldErrors: Partial<Record<LiveQuickProductField, string>> = {};
    for (const key of PRODUCT_FIELD_KEYS) {
      const message = coreErrors[key as keyof typeof coreErrors];
      if (message) fieldErrors[key] = message;
    }
    const { message, root } = quickProductRootMessage(result.state.error);
    if (Object.keys(fieldErrors).length === 0) fieldErrors.root = root;
    return { status: "error", message, fieldErrors };
  }

  return { status: "error", message: "暫時無法產生可用的商品網址；請稍後再試，或改用完整商品頁建立。", fieldErrors: { root: "商品網址產生失敗。" } };
}
