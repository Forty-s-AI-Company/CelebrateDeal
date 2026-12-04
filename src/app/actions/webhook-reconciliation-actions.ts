"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import {
  closeManualReconciliationEvent,
  ManualReconciliationCloseConflictError,
  type ManualReconciliationCloseResult,
  validateManualReconciliationCloseInput,
} from "@/lib/payment-webhook-manual-reconciliation-close";
import { isTransientTransactionConflict } from "@/lib/serializable-retry";

const WEBHOOKS_PATH = "/admin/billing/webhooks";
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,191}$/u;

/**
 * A8-b: closes one needs_manual_reconciliation WebhookEvent. Platform finance
 * administrators only, with the 15-minute MFA step-up (A9-a) before any record
 * is read. The event id is the only identifier taken from the form; only its
 * shape is checked before the guard, to return the operator to the same
 * detail page after verifying (`withMfaReturnPath` accepts internal paths
 * only). The vendor and the payment come from server records.
 */
export async function closeManualReconciliationAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const rawId = formData.get("id");
  const id = typeof rawId === "string" && OPAQUE_ID.test(rawId) ? rawId : null;
  const { user } = await requireFinanceAdminStepUp(id ? `${WEBHOOKS_PATH}/${id}` : WEBHOOKS_PATH);
  if (!id) {
    redirect(`${WEBHOOKS_PATH}?error=reconciliation_not_found`);
  }
  const detailPath = `${WEBHOOKS_PATH}/${id}`;
  const input = validateManualReconciliationCloseInput({
    reason: formData.get("reason"),
    note: formData.get("note"),
    confirmed: formData.get("confirm"),
  });
  if (!input.ok) {
    redirect(`${detailPath}?closeError=${input.error}`);
  }

  let result: ManualReconciliationCloseResult;
  try {
    result = await closeManualReconciliationEvent({
      webhookEventId: id,
      actorId: user.id,
      reason: input.reason,
      note: input.note,
    });
  } catch (error) {
    // A concurrent callback or close won the race and the retries ran out:
    // nothing was written; the operator reloads and tries again.
    if (error instanceof ManualReconciliationCloseConflictError || isTransientTransactionConflict(error)) {
      redirect(`${detailPath}?closeError=conflict`);
    }
    throw error;
  }
  if (result.status === "not_found") {
    redirect(`${WEBHOOKS_PATH}?error=reconciliation_not_found`);
  }
  // A7: an oversold refund work item accepts only the reasons that fit a
  // verified collection; nothing was written.
  if (result.status === "reason_not_allowed") {
    redirect(`${detailPath}?closeError=reason_not_allowed`);
  }

  revalidatePath(WEBHOOKS_PATH);
  revalidatePath(detailPath);
  revalidatePath("/admin/billing/dashboard");
  redirect(result.status === "closed" ? `${detailPath}?close=closed&hold=${result.hold}` : `${detailPath}?close=${result.status}`);
}
