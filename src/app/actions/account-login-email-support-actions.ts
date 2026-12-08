"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  changeAccountLoginEmailBySupport,
  lookupAccountForLoginEmailChange,
} from "@/lib/account-login-email-support";
import { ACCOUNT_SECURITY_HOLDS_PATH } from "@/lib/account-security-hold";
import { requestAuditMeta } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";

const USER_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const SECTION = "#login-email-change";

function sectionPath(params: Record<string, string>) {
  return `${ACCOUNT_SECURITY_HOLDS_PATH}?${new URLSearchParams(params).toString()}${SECTION}`;
}

/**
 * A9-02 step 1 of 客服變更登入 Email: find the account by its current login
 * email. Platform admin with a recent MFA step-up. The address travels only in
 * this POST body; the page URL carries the account id and the page shows the
 * masked address. Every lookup is audited (admin and account found, never the
 * address).
 */
export async function lookupAccountForLoginEmailChangeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requireFinanceAdminStepUp(ACCOUNT_SECURITY_HOLDS_PATH);
  const meta = await requestAuditMeta();
  const userId = await lookupAccountForLoginEmailChange({
    email: formData.get("email"),
    actorId: auth.user.id,
    ipAddress: meta.ipAddress ?? null,
    userAgent: meta.userAgent ?? null,
  });
  redirect(userId ? sectionPath({ emailUser: userId }) : sectionPath({ emailError: "not_found" }));
}

/**
 * A9-02 step 2: change the login email of an active account without MFA.
 * Platform admin with a recent MFA step-up, never on the admin's own account
 * (the acting admin comes from the session, never the form). The form names
 * the account, the masked current address retyped, the new address typed
 * twice, a reason and a ticket / identity-check note; every one of them is
 * checked again by `changeAccountLoginEmailBySupport` under the user's row
 * lock. The redirect never carries an address, code or hash.
 */
export async function changeAccountLoginEmailBySupportAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const auth = await requireFinanceAdminStepUp(ACCOUNT_SECURITY_HOLDS_PATH);
  const userId = formData.get("userId");
  if (typeof userId !== "string" || !USER_ID.test(userId)) redirect(sectionPath({ emailError: "not_found" }));
  if (userId === auth.user.id) redirect(sectionPath({ emailUser: userId, emailError: "self" }));
  const confirmation = formData.get("confirmation");
  if (typeof confirmation !== "string" || !confirmation.trim()) redirect(sectionPath({ emailUser: userId, emailError: "confirmation_mismatch" }));

  const meta = await requestAuditMeta();
  const result = await changeAccountLoginEmailBySupport({
    userId,
    actorId: auth.user.id,
    confirmation,
    newEmail: formData.get("newEmail"),
    newEmailRepeat: formData.get("newEmailRepeat"),
    reason: formData.get("reason"),
    verificationNote: formData.get("verificationNote"),
    ipAddress: meta.ipAddress ?? null,
    userAgent: meta.userAgent ?? null,
  });
  revalidatePath(ACCOUNT_SECURITY_HOLDS_PATH);
  redirect(result.status === "changed" ? sectionPath({ emailChanged: "1" }) : sectionPath({ emailUser: userId, emailError: result.status }));
}
