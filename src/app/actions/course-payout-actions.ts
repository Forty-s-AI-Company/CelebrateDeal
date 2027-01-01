"use server";

import { redirect } from "next/navigation";
import { requestAuditMeta } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { CoursePromoterPayoutError, payCoursePromoter, voidCoursePromoter } from "@/lib/course-promoter-payout";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

const PAGE = "/admin/billing/course-payouts";
const MAX_PAYOUTS = 500;

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function isRecordedElsewhere(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "P2002" || error.code === "P2025");
}

/**
 * Platform finance records that one transfer paid all unpaid course shares of
 * a student, or that they will not be paid (A22-06). The membership id and the
 * payout ids only say what the page showed: the merchant, the rows and the
 * amount are read again, and every write is bound to them.
 */
export async function recordCoursePayoutOutcomeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp(PAGE);
  const membershipId = text(formData, "membershipId");
  const payoutIds = [...new Set(formData.getAll("payoutId").filter((id): id is string => typeof id === "string" && id.length > 0))];
  const status = text(formData, "status");
  const reference = text(formData, "outcomeReference");
  const reason = text(formData, "outcomeReason");
  if (
    !membershipId
    || membershipId.length > 200
    || payoutIds.length === 0
    || payoutIds.length > MAX_PAYOUTS
    || payoutIds.some((id) => id.length > 200)
    || (status !== "paid" && status !== "void")
    || (status === "paid" && (reference.length < 1 || reference.length > 200))
    || (status === "void" && (reason.length < 1 || reason.length > 500))
  ) {
    redirect(`${PAGE}?error=invalid_outcome`);
  }

  const outcome = { membershipId, payoutIds, actor: { id: member.id, role: member.role }, request: await requestAuditMeta() };
  let refused: string | null = null;
  try {
    await runSerializable(
      getDb(),
      (tx) => (status === "paid" ? payCoursePromoter(tx, { ...outcome, reference }) : voidCoursePromoter(tx, { ...outcome, reason })),
      { attempts: 3, retryOn: isRetryableTransactionConflict },
    );
  } catch (error) {
    if (error instanceof CoursePromoterPayoutError) refused = error.code;
    else if (isRetryableTransactionConflict(error) || isRecordedElsewhere(error)) refused = "conflict";
    else throw error;
  }
  redirect(refused ? `${PAGE}?error=${refused}` : PAGE);
}
