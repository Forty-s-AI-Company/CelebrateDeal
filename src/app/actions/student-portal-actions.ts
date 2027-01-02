"use server";
import {normalizeStudentPortalLocale} from "@/lib/student-portal-locale";
import {portalText} from "@/lib/student-portal-translations";

import type { StudentPortalActionState } from "@/lib/student-portal-action-state";
export type { StudentPortalActionState } from "@/lib/student-portal-action-state";

import { createHash, randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getCanonicalAppUrl } from "@/lib/app-url";
import { getDb } from "@/lib/db";
import { assertPreSessionFormSecurity } from "@/lib/pre-session-form-security";
import { StudentPortalSlugInput } from "@/lib/student-portal-slug";
import { studentPortalLogoutConfirmPath } from "@/lib/logout-confirm";
import { paymentReturnOutcome } from "@/lib/payment-return-outcome";
import { protectEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { scheduleImmediateEmailDispatch } from "@/lib/email-delivery-immediate";
import { checkRateLimit } from "@/lib/rate-limit";
import { copyTrustedClientIpHeaders } from "@/lib/request-client-ip";
import { checkAccountRateLimit } from "@/lib/account-rate-limit";
import { automationCustomerKeyHash } from "@/lib/automation-workflow";
import { resolveBuyerSupportGrant } from "@/lib/buyer-support-access";
import { isEmailBlacklistedForVendor } from "@/lib/email-blacklist";
import { ACTIVE_VENDOR_WHERE } from "@/lib/vendor-suspension-state";
import {
  clearStudentPortalSessionCookie,
  createStudentPortalAccessToken,
} from "@/lib/student-portal-auth";

const EmailInput = z.string().trim().toLowerCase().email().max(254);
const SlugInput = StudentPortalSlugInput;

function value(formData: FormData, key: string) {
  const entry = formData.get(key);
  return typeof entry === "string" ? entry : "";
}

async function sourceRequest() {
  const incoming = await headers();
  const forwarded = copyTrustedClientIpHeaders(incoming);
  const userAgent = incoming.get("user-agent");
  if (userAgent) forwarded.set("user-agent", userAgent);
  return new Request(getCanonicalAppUrl(), { headers: forwarded });
}

const genericSentMessage = "如果這個 Email 有可存取的內容，我們已寄出 15 分鐘有效的安全連結。";

export async function requestMagicLinkAction(
  _previous: StudentPortalActionState,
  formData: FormData,
): Promise<StudentPortalActionState> {
  // A sign-in form left open past its CSRF token reloads its own page (which
  // issues a fresh token); a returned state would keep the stale token in the
  // form. Only the validated slug goes into the path, never the email.
  const staleSlug = SlugInput.safeParse(value(formData, "vendorSlug"));
  await assertPreSessionFormSecurity(
    formData,
    staleSlug.success ? `/portal/${encodeURIComponent(staleSlug.data)}/login?error=form_expired` : "/portal",
    "/portal/[vendorSlug]/login",
  );
  const locale=normalizeStudentPortalLocale(value(formData,"locale"));
  const t=(text:string)=>portalText(locale,text);
  const email = EmailInput.safeParse(value(formData, "email"));
  const vendorSlug = SlugInput.safeParse(value(formData, "vendorSlug"));
  if (!email.success || !vendorSlug.success) {
    return { status: "invalid", message: t("請確認 Email 格式後再試一次。") };
  }

  const limited = await checkRateLimit(await sourceRequest(), "student-portal-magic-link", 10, 15 * 60 * 1000);
  if (limited) return { status: "rate_limited", message: t("申請次數較多，請稍後再試。") };

  const db = getDb();
  // F-036: a suspended vendor issues no learner links; the answer stays the generic one.
  const vendor = await db.vendor.findFirst({
    where: { slug: vendorSlug.data, ...ACTIVE_VENDOR_WHERE },
    select: { id: true, slug: true, name: true, senderName: true, supportEmail: true, contactUrl: true },
  });
  if (!vendor) return { status: "sent", message: t(genericSentMessage) };

  const customerKeyHash = automationCustomerKeyHash(vendor.id, email.data);
  // Account layer (F-028): one tenant/student identity is bounded in
  // PostgreSQL whatever the source IP or RATE_LIMIT_PROVIDER.
  const recipientLimited = await checkAccountRateLimit("student_portal_magic_link", `${vendor.id}:${customerKeyHash}`);
  if (recipientLimited) return { status: "rate_limited", message: t("申請次數較多，請稍後再試。") };
  // Owner policy 2026-11-10: an email on this vendor's blacklist gets no
  // learner link. The blacklist lookup runs alongside the eligibility counts
  // on every request, so blocked, unknown and eligible addresses do the same
  // reads, and a blocked one gets the "unknown" answer: neither the reply nor
  // its timing tells whether an address is listed or has any purchase.
  const [orderCount, bookingCount, voucherCount, blacklisted] = await Promise.all([
    db.commerceOrder.count({ where: { vendorId: vendor.id, automationCustomerKeyHash: customerKeyHash, status: { in: ["paid", "partially_refunded", "refunded"] } } }),
    db.consultationBooking.count({ where: { vendorId: vendor.id, customerKeyHash } }),
    db.automationVoucherGrant.count({ where: { vendorId: vendor.id, customerKeyHash } }),
    isEmailBlacklistedForVendor(db, vendor.id, email.data),
  ]);
  if (blacklisted || orderCount + bookingCount + voucherCount === 0) return { status: "sent", message: t(genericSentMessage) };

  const token = await createStudentPortalAccessToken(db, { vendorId: vendor.id, email: email.data, purpose: "magic_link" });
  const accessUrl = new URL(`/portal/${encodeURIComponent(vendor.slug)}/access`, getCanonicalAppUrl());
  accessUrl.searchParams.set("token", token);

  const deliveryId = `student_portal_${randomBytes(16).toString("hex")}`;
  const protectedPayload = protectEmailDeliveryPayload({
    recipientEmail: email.data,
    subject: locale==="en"?`${vendor.name} | Learner sign-in link`:`${vendor.name}｜學員中心登入連結`,
    body: locale==="en"?`Open this link within 15 minutes to enter your learner centre:\n${accessUrl.toString()}\n\nIf you did not request it, ignore this message.`:`請在 15 分鐘內開啟以下連結進入學員中心：\n${accessUrl.toString()}\n\n若不是你本人申請，請直接忽略。`,
    brand: vendor,
  }, { vendorId: vendor.id, deliveryId });
  await db.emailDelivery.create({ data: {
    id: deliveryId,
    vendorId: vendor.id,
    sourceTemplateId: "student_portal_magic_link_v1",
    trigger: "student_portal_magic_link",
    ...protectedPayload,
    idempotencyKey: `student-portal:${createHash("sha256").update(token).digest("hex")}`,
    status: "queued",
    nextAttemptAt: new Date(),
  } });
  // The link expires in 15 minutes, so it cannot wait for the email job. The
  // send runs after the generic response and keeps its send-time token check.
  scheduleImmediateEmailDispatch([deliveryId]);
  return { status: "sent", message: t(genericSentMessage) };
}

export async function logoutStudentPortalAction(formData: FormData) {
  const vendorSlug = SlugInput.safeParse(value(formData, "vendorSlug"));
  // A stale token never signs the learner out; the portal's confirmation page
  // issues a fresh token and asks once more (follow-up review MINOR-1).
  await assertPreSessionFormSecurity(
    formData,
    vendorSlug.success ? studentPortalLogoutConfirmPath(vendorSlug.data) : "/portal",
    "/portal/[vendorSlug]/logout",
  );
  await clearStudentPortalSessionCookie();
  redirect(vendorSlug.success ? `/portal/${encodeURIComponent(vendorSlug.data)}/login` : "/portal");
}

/** An order grant identifies this checkout, but never proves ownership of its email address. */
export async function enterStudentPortalFromCheckoutAction(formData: FormData) {
  // A result page left open past its CSRF token goes back to itself with a
  // plain notice. The order stays out of the URL: the page reads it from the
  // buyer's grant cookie. Only the page's own whitelisted `payment` value is kept.
  const payment = paymentReturnOutcome(value(formData, "payment"));
  await assertPreSessionFormSecurity(formData, `/checkout/result?${payment === "unknown" ? "" : `payment=${payment}&`}error=form_expired`);
  const grantId = value(formData, "grantId");
  if (!grantId || grantId.length > 200) redirect("/checkout/result");
  const db = getDb();
  const grant = await resolveBuyerSupportGrant(db, await cookies(), grantId);
  if (!grant || !["paid", "partially_refunded", "refunded"].includes(grant.order.status)) redirect("/checkout/result");
  const vendor = await db.vendor.findUnique({ where: { id: grant.vendorId }, select: { slug: true } });
  if (!vendor) redirect("/checkout/result");
  // Account-wide access is granted only after the student consumes the emailed capability.
  redirect(`/portal/${encodeURIComponent(vendor.slug)}/login`);
}
