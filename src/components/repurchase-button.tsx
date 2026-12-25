"use client";

import { ConfirmActionButton } from "@/components/confirm-action-button";
import { saveRepurchaseConfirmation, type CheckoutRecoveryRecord } from "@/lib/checkout-idempotency";
import { REPURCHASE_CONFIRM_LABEL, REPURCHASE_CONFIRM_MESSAGE, REPURCHASE_CONFIRM_TITLE, REPURCHASE_LABEL } from "@/lib/buyer-repay-copy";

/**
 * PAY-09: the secondary action of a buyer who left without paying. It acts
 * only after the buyer confirms that they have not paid. Render it only when
 * the server allowed it (buyer-repay-guard.ts `repurchaseHref`). With `href`
 * it opens the checkout page and hands it the confirmation of this `order`, so
 * that page does not ask the same question again (A21-06 M7).
 */
export function RepurchaseButton({ href, order, onConfirm }: { href: string; order?: CheckoutRecoveryRecord; onConfirm?: never } | { href?: never; order?: never; onConfirm: () => void }) {
  function confirmed() {
    if (onConfirm) return onConfirm();
    try {
      if (order) saveRepurchaseConfirmation(window.sessionStorage, order, Date.now());
    } catch {
      // Without browser storage the checkout page has no saved order to ask about either.
    }
    window.location.assign(href);
  }
  return (
    <ConfirmActionButton
      message={REPURCHASE_CONFIRM_TITLE}
      description={REPURCHASE_CONFIRM_MESSAGE}
      confirmLabel={REPURCHASE_CONFIRM_LABEL}
      cancelLabel="先不要"
      onConfirm={confirmed}
      className="inline-flex min-h-11 cursor-pointer items-center text-left text-slate-700 underline underline-offset-2 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
    >
      {REPURCHASE_LABEL}
    </ConfirmActionButton>
  );
}
