import type { ReactNode } from "react";
import { FullPageLink } from "@/components/full-page-link";
import { PAYMENT_CONFIRMING_MESSAGE, PAYMENT_CONFIRMING_TITLE, PAYMENT_UNPROVEN_MESSAGE, PAYMENT_UNPROVEN_TITLE } from "@/lib/buyer-repay-copy";

/**
 * PAY-09: shown wherever another payment would be offered while the buyer may
 * already have paid. Pass `repurchase` only when the server allows a buyer who
 * has not paid to buy again (buyer-repay-guard.ts `repurchaseHref`). The
 * support page itself passes `supportLink={false}`.
 */
export function PaymentConfirmingNotice({ className = "", repurchase, supportLink = true }: {
  className?: string; repurchase?: ReactNode; supportLink?: boolean;
}) {
  return (
    <div className={`rounded-lg border border-orange-200 bg-orange-50 p-4 text-sm leading-6 text-orange-950 ${className}`}>
      {/* Only the text is announced; the link and button stay outside the live region. */}
      <div role="status">
        <p className="font-semibold">{repurchase ? PAYMENT_UNPROVEN_TITLE : PAYMENT_CONFIRMING_TITLE}</p>
        <p className="mt-1">{repurchase ? PAYMENT_UNPROVEN_MESSAGE : PAYMENT_CONFIRMING_MESSAGE}</p>
      </div>
      {supportLink || repurchase ? <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1">
        {supportLink ? <FullPageLink href="/support/requests" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2">聯絡客服 →</FullPageLink> : null}
        {repurchase}
      </div> : null}
    </div>
  );
}
