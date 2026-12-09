"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  approveSupportLoginEmailChange,
  cancelSupportLoginEmailChange,
  lookupAccountForLoginEmailChange,
  requestSupportLoginEmailChange,
} from "@/lib/account-login-email-support";
import { ACCOUNT_SECURITY_HOLDS_PATH } from "@/lib/account-security-hold";
import { requestAuditMeta } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";

const ID = /^[A-Za-z0-9_-]{1,64}$/u;
const SECTION = "#login-email-change";

function sectionPath(params: Record<string, string>) {
  return `${ACCOUNT_SECURITY_HOLDS_PATH}?${new URLSearchParams(params).toString()}${SECTION}`;
}

/** CSRF, then a platform admin with a recent MFA step-up, before any form field is read. */
async function guard(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requireFinanceAdminStepUp(ACCOUNT_SECURITY_HOLDS_PATH);
  const meta = await requestAuditMeta();
  return { actorId: auth.user.id, ipAddress: meta.ipAddress ?? null, userAgent: meta.userAgent ?? null };
}

/**
 * A9-02 客服變更登入 Email, step 0: find the account by its current login
 * email. The address travels only in this POST body; the page URL carries the
 * account id and the page shows the masked address. Every lookup is audited
 * (admin and account found, never the address).
 */
export async function lookupAccountForLoginEmailChangeAction(formData: FormData) {
  const actor = await guard(formData);
  const userId = await lookupAccountForLoginEmailChange({ email: formData.get("email"), ...actor });
  redirect(userId ? sectionPath({ emailUser: userId }) : sectionPath({ emailError: "not_found" }));
}

/**
 * Step 1: store a change for a second platform admin to approve. The acting
 * admin comes from the session, never the form; the form names the account,
 * the masked current address retyped, the new address typed twice, a reason
 * and a ticket / identity-check note, all checked again by
 * `requestSupportLoginEmailChange` under the user's row lock. The redirect
 * never carries an address, code or hash.
 */
export async function requestSupportLoginEmailChangeAction(formData: FormData) {
  const actor = await guard(formData);
  const userId = formData.get("userId");
  if (typeof userId !== "string" || !ID.test(userId)) redirect(sectionPath({ emailError: "not_found" }));
  if (userId === actor.actorId) redirect(sectionPath({ emailUser: userId, emailError: "self" }));
  const result = await requestSupportLoginEmailChange({
    userId,
    confirmation: formData.get("confirmation"),
    newEmail: formData.get("newEmail"),
    newEmailRepeat: formData.get("newEmailRepeat"),
    reason: formData.get("reason"),
    verificationNote: formData.get("verificationNote"),
    ...actor,
  });
  revalidatePath(ACCOUNT_SECURITY_HOLDS_PATH);
  redirect(result.status === "requested" ? sectionPath({ emailRequested: "1" }) : sectionPath({ emailUser: userId, emailError: result.status }));
}

/**
 * Step 2: a DIFFERENT platform admin approves a stored request (retyping the
 * masked new address) at least 30 minutes after it was stored, which applies
 * the change. Every condition is checked
 * again by `approveSupportLoginEmailChange` under the locks.
 */
export async function approveSupportLoginEmailChangeAction(formData: FormData) {
  const actor = await guard(formData);
  const requestId = formData.get("requestId");
  if (typeof requestId !== "string" || !ID.test(requestId)) redirect(sectionPath({ emailError: "not_pending" }));
  const result = await approveSupportLoginEmailChange({ requestId, confirmation: formData.get("confirmation"), ...actor });
  revalidatePath(ACCOUNT_SECURITY_HOLDS_PATH);
  // Too early: the page says how many minutes are left (a number, nothing else).
  if (result.status === "too_early" && result.waitMinutes) redirect(sectionPath({ emailError: result.status, emailWait: String(result.waitMinutes) }));
  if (result.status !== "changed") redirect(sectionPath({ emailError: result.status }));
  redirect(sectionPath(result.vendorNotSynced ? { emailChanged: "1", vendorNotSynced: "1" } : { emailChanged: "1" }));
}

/** Any platform admin (the requester included) cancels a stored request. */
export async function cancelSupportLoginEmailChangeAction(formData: FormData) {
  const actor = await guard(formData);
  const requestId = formData.get("requestId");
  if (typeof requestId !== "string" || !ID.test(requestId)) redirect(sectionPath({ emailError: "not_pending" }));
  const result = await cancelSupportLoginEmailChange({ requestId, ...actor });
  revalidatePath(ACCOUNT_SECURITY_HOLDS_PATH);
  redirect(result.status === "cancelled" ? sectionPath({ emailCancelled: "1" }) : sectionPath({ emailError: result.status }));
}
