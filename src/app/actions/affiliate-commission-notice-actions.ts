"use server";

import { Prisma } from "@prisma/client";
import { redirect } from "next/navigation";
import { dismissCommissionVoidNotice } from "@/lib/affiliate-commission-void-notices";
import { requireVendorFinance } from "@/lib/auth";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

/**
 * "知道了" on a voided paid commission (A22-05). The form sends the commission
 * id only; the vendor comes from the session and is bound in every read and in
 * the row written. A notice that is not this vendor's, or is already closed,
 * returns to the page like a closed one.
 */
export async function dismissAffiliateCommissionVoidNoticeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { vendor, member } = await requireVendorFinance("/affiliates/commissions");
  const commissionId = formData.get("commissionId");
  if (typeof commissionId === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(commissionId)) {
    await runSerializable(
      getDb(),
      (tx: Prisma.TransactionClient) => dismissCommissionVoidNotice(tx, { vendorId: vendor.id, commissionId, actor: { id: member.id, role: member.role } }),
      { attempts: 3, retryOn: isRetryableTransactionConflict },
    );
  }
  redirect("/affiliates/commissions");
}
