"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { cancelFailedPayoutItem, PAYOUT_CANCEL_REASON_MAX_LENGTH } from "@/lib/payout-reissue";

const PAYOUTS_PATH = "/admin/billing/payouts";
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,191}$/u;

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * A21-04: cancels one payout item the bank returned, so its settlement can be
 * paid again to the merchant's current account. The form sends only the item
 * id, a reason and the operator's statement that the bank really returned the
 * money; amount, merchant and settlement come from server records.
 */
export async function cancelFailedPayoutItemAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp(PAYOUTS_PATH);
  const itemId = text(formData, "id");
  const reason = text(formData, "reason");
  if (!OPAQUE_ID.test(itemId) || !reason || reason.length > PAYOUT_CANCEL_REASON_MAX_LENGTH || formData.get("bankReturnConfirmed") !== "on") {
    redirect(`${PAYOUTS_PATH}?error=cancel_input`);
  }

  const result = await cancelFailedPayoutItem(getDb(), { itemId, reason, actor: member });
  if (result.status !== "cancelled") redirect(`${PAYOUTS_PATH}?error=cancel_${result.status}`);

  revalidatePath(PAYOUTS_PATH);
  revalidatePath("/admin/billing/settlements");
  revalidatePath("/admin/billing/dashboard");
  revalidatePath("/billing/payouts");
  redirect(`${PAYOUTS_PATH}?result=item_cancelled`);
}
