"use client";

import { useSyncExternalStore } from "react";
import { FormSubmitButton } from "@/components/form-submit-button";

const subscribeNever = () => () => {};

/**
 * The confirmation needs JavaScript: a click before the page is hydrated would
 * post the form at once, and a void cannot be undone. Until then the button is
 * disabled, which also stops Enter in the reason field.
 */
export function VoidCommissionSubmitButton({ confirmMessage }: { confirmMessage: string }) {
  const hydrated = useSyncExternalStore(subscribeNever, () => true, () => false);
  return (
    <FormSubmitButton disabled={!hydrated} pendingChildren="作廢中…" pendingMessage="正在作廢聯盟佣金並寫入沖回紀錄，請勿重複送出。" confirmDestructive confirmMessage={confirmMessage} className="h-11 rounded-md border border-orange-200 px-3 text-xs font-semibold text-orange-700 hover:bg-orange-50">作廢佣金</FormSubmitButton>
  );
}
