"use server";

import { revalidatePath } from "next/cache";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { requireVendorManagerMember } from "@/lib/auth";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { applyFollowupTrio, loadFollowupTrioState, parseFollowupTrioEmails, type FollowupTrioApplyOutcome } from "@/lib/automation-followup-trio";
import {
  FOLLOWUP_TRIO_EDITABLE_KINDS,
  followupTrioEmailFieldName,
  type FollowupTrioEditableKind,
  type FollowupTrioKind,
  type FollowupTrioRuleState,
} from "@/lib/automation-followup-trio-content";
import { GENERIC_EMAIL_BODY_MAX, GENERIC_EMAIL_SUBJECT_MAX } from "@/lib/automation-generic-email";

export type FollowupTrioActionResult =
  | { status: "success"; rules: FollowupTrioRuleState[]; outcomes: Array<{ kind: FollowupTrioKind; outcome: FollowupTrioApplyOutcome }> }
  | { status: "error"; message: string; invalid?: FollowupTrioEditableKind[] };

const SECURITY_EXPIRED = "安全驗證已失效，請重新整理頁面後再試一次。";
const AUTOMATIONS_PATH = "/settings/automations";

/** One text value bounded a little past its limit, so the validator still sees an over-long value. */
function boundedText(formData: FormData, key: string, maximum: number) {
  const values = formData.getAll(key);
  if (values.length !== 1 || typeof values[0] !== "string") return undefined;
  return values[0].slice(0, maximum * 2 + 1);
}

/**
 * WO-B5「一鍵套用追單三件套」from the live studio. Owner and admin only (the
 * same roles as /settings/automations), CSRF-checked. The request carries no
 * id: only the two edited e-mail texts; the vendor is the session's and every
 * rule is created switched off for it (src/lib/automation-followup-trio.ts).
 * Returns the rules' state for the studio instead of redirecting, so the
 * studio keeps its unsaved draft.
 */
export async function applyFollowupTrioAction(formData: FormData): Promise<FollowupTrioActionResult> {
  try {
    await assertServerActionSecurity(formData);
  } catch {
    return { status: "error", message: SECURITY_EXPIRED };
  }
  const { user, vendor, member } = await requireVendorManagerMember(AUTOMATIONS_PATH);
  const raw = Object.fromEntries(FOLLOWUP_TRIO_EDITABLE_KINDS.map((kind) => [kind, {
    subject: boundedText(formData, followupTrioEmailFieldName(kind, "subject"), GENERIC_EMAIL_SUBJECT_MAX),
    body: boundedText(formData, followupTrioEmailFieldName(kind, "body"), GENERIC_EMAIL_BODY_MAX),
  }]));
  const emails = parseFollowupTrioEmails(raw);
  if (!emails.ok) {
    return {
      status: "error",
      message: "信件主旨或內容不符規則：不能含連結或網址、主旨只能一行，也只能使用列出的變數。",
      invalid: emails.invalid,
    };
  }
  const db = getDb();
  const { outcomes, created } = await applyFollowupTrio(db, { vendor, emails: emails.emails });
  for (const rule of created) {
    await writeAuditLog({
      vendorId: vendor.id,
      actorId: user.id,
      actorLabel: member.role,
      action: "create_automation_followup_trio",
      targetType: "AutomationRule",
      targetId: rule.id,
      after: auditSnapshot({ kind: rule.kind, ...rule.snapshot }),
    });
  }
  if (created.length > 0) revalidatePath(AUTOMATIONS_PATH);
  return { status: "success", rules: await loadFollowupTrioState(db, vendor), outcomes };
}
