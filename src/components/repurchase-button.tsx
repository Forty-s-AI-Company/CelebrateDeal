"use client";

import { ConfirmActionButton } from "@/components/confirm-action-button";
import { REPURCHASE_CONFIRM_LABEL, REPURCHASE_CONFIRM_MESSAGE, REPURCHASE_CONFIRM_TITLE, REPURCHASE_LABEL } from "@/lib/buyer-repay-copy";

/**
 * PAY-09: the secondary action of a buyer who left without paying. It acts
 * only after the buyer confirms that they have not paid. Render it only when
 * the server allowed it (buyer-repay-guard.ts `repurchaseHref`).
 */
export function RepurchaseButton({ href, onConfirm }: { href: string; onConfirm?: never } | { href?: never; onConfirm: () => void }) {
  return (
    <ConfirmActionButton
      message={REPURCHASE_CONFIRM_TITLE}
      description={REPURCHASE_CONFIRM_MESSAGE}
      confirmLabel={REPURCHASE_CONFIRM_LABEL}
      cancelLabel="先不要"
      onConfirm={() => { if (onConfirm) onConfirm(); else window.location.assign(href); }}
      className="inline-flex min-h-11 cursor-pointer items-center text-left text-slate-700 underline underline-offset-2 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
    >
      {REPURCHASE_LABEL}
    </ConfirmActionButton>
  );
}
