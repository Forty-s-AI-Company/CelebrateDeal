"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requestAuditMeta } from "@/lib/audit";
import { applyBetaPlan, endBetaPlan, normalizeBetaPlanEndReason } from "@/lib/beta-plan-admin";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";

const ADMIN_PATH = "/admin/vendor-features";

function formText(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/** Only an id the database just returned is echoed into the URL, never the raw input. */
function resultPath(key: "plan" | "planError", status: string, vendorId?: string) {
  const query = new URLSearchParams({ [key]: status, ...(vendorId ? { vendor: vendorId } : {}) });
  return `${ADMIN_PATH}?${query}${vendorId ? `#vendor-plan-${vendorId}` : ""}`;
}

/**
 * Platform admin only (O-22): gives one vendor the free closed-beta plan. The
 * form carries nothing but the vendor id; plan, limits and prices come from
 * the server. The plan, the limits and the audit row commit together.
 */
export async function applyBetaPlanAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { user } = await requireFinanceAdminStepUp(ADMIN_PATH);
  const meta = await requestAuditMeta();
  const result = await applyBetaPlan(getDb(), { vendorId: formText(formData, "vendorId"), actorUserId: user.id, ...meta });
  // The merchant's shell shows the plan name on every page.
  revalidatePath("/", "layout");
  const vendorId = "vendorId" in result ? result.vendorId : undefined;
  const succeeded = result.status === "applied" || result.status === "already_applied";
  redirect(resultPath(succeeded ? "plan" : "planError", result.status, vendorId));
}

/** Platform admin only: ends the beta plan, so the vendor has no minute limit again. Refuses any other plan. */
export async function endBetaPlanAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { user } = await requireFinanceAdminStepUp(ADMIN_PATH);
  const reason = normalizeBetaPlanEndReason(formData.get("reason"));
  if (!reason) redirect(resultPath("planError", "reason_required"));
  const meta = await requestAuditMeta();
  const result = await endBetaPlan(getDb(), { vendorId: formText(formData, "vendorId"), reason, actorUserId: user.id, ...meta });
  revalidatePath("/", "layout");
  const vendorId = "vendorId" in result ? result.vendorId : undefined;
  redirect(resultPath(result.status === "ended" ? "plan" : "planError", result.status, vendorId));
}
