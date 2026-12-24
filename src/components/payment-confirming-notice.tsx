import { FullPageLink } from "@/components/full-page-link";
import { PAYMENT_CONFIRMING_MESSAGE, PAYMENT_CONFIRMING_TITLE } from "@/lib/buyer-repay-copy";

/** PAY-09: shown wherever another payment would be offered while the buyer may already have paid. */
export function PaymentConfirmingNotice({ className = "" }: { className?: string }) {
  return (
    <div role="status" className={`rounded-lg border border-orange-200 bg-orange-50 p-4 text-sm leading-6 text-orange-950 ${className}`}>
      <p className="font-semibold">{PAYMENT_CONFIRMING_TITLE}</p>
      <p className="mt-1">{PAYMENT_CONFIRMING_MESSAGE}</p>
      <FullPageLink href="/support/requests" className="mt-2 inline-flex min-h-11 items-center font-semibold underline underline-offset-2">聯絡客服 →</FullPageLink>
    </div>
  );
}
