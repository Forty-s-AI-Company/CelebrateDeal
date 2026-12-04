"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import {
  closeManualReconciliationEvent,
  validateManualReconciliationCloseInput,
} from "@/lib/payment-webhook-manual-reconciliation-close";

const WEBHOOKS_PATH = "/admin/billing/webhooks";
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,191}$/u;

/**
 * A8-b: closes one needs_manual_reconciliation WebhookEvent. Platform finance
 * administrators only, with the 15-minute MFA step-up (A9-a) before any input
 * or record is read. The event id is the only identifier taken from the form;
 * the vendor, payment and reservation all come from server records.
 */
export async function closeManualReconciliationAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { user } = await requireFinanceAdminStepUp(WEBHOOKS_PATH);

  const id = formData.get("id");
  if (typeof id !== "string" || !OPAQUE_ID.test(id)) {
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

  const result = await closeManualReconciliationEvent({
    webhookEventId: id,
    actorId: user.id,
    reason: input.reason,
    note: input.note,
  });
  if (result.status === "not_found") {
    redirect(`${WEBHOOKS_PATH}?error=reconciliation_not_found`);
  }

  revalidatePath(WEBHOOKS_PATH);
  revalidatePath(detailPath);
  revalidatePath("/admin/billing/dashboard");
  redirect(`${detailPath}?close=${result.status}`);
}
