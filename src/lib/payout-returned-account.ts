import type { PaymentAccount, PayoutItem, PrismaClient } from "@prisma/client";
import { maskBankAccount, resolveStoredBankAccount, type BankAccountDetails } from "@/lib/bank-account";
import { VENDOR_PAYOUT_ACCOUNT_MODE } from "@/lib/vendor-payout-account";
import { PAYOUT_ACCOUNT_PENDING_STATUS } from "@/lib/payout-account";
import { PAYOUT_CANCELLED_STATUS, parseCancelledPayoutNote } from "@/lib/payout-state";

/** The form field that confirms one warning; its value is the cancelled item's id. */
export const RETURNED_ACCOUNT_CONFIRMED_FIELD = "returnedAccountConfirmed";

type StoredAccount = { vendorId: string; encrypted: string | null; details: BankAccountDetails };

const ofItem = (item: PayoutItem): StoredAccount => ({
  vendorId: item.vendorId, encrypted: item.bankAccountEncrypted,
  details: { accountName: item.bankAccountDisplayName, bankCode: item.bankCodeDisplay, accountNumber: item.bankAccountDisplayNumber },
});
const ofAccount = (account: PaymentAccount): StoredAccount => ({
  vendorId: account.vendorId, encrypted: account.bankAccountEncrypted,
  details: { accountName: account.bankAccountLegacyName ?? "", bankCode: account.bankCodeLegacy ?? "", accountNumber: account.bankAccountLegacyNumber ?? "" },
});

/**
 * Whether both would send money to the same place. Two encrypted accounts are
 * compared in full; otherwise only what both sides still have, the masked
 * values, so a wrong "same" costs one confirmation. An unreadable account
 * counts as the same.
 */
function sameAccount(left: StoredAccount, right: StoredAccount) {
  const read = (stored: StoredAccount) => (left.encrypted && right.encrypted
    ? resolveStoredBankAccount({ vendorId: stored.vendorId, bankAccountEncrypted: stored.encrypted, legacyAccountName: null, legacyBankCode: null, legacyAccountNumber: null })
    : maskBankAccount(stored.details));
  try {
    const [a, b] = [read(left), read(right)];
    return a.accountName === b.accountName && a.bankCode === b.bankCode && a.accountNumber === b.accountNumber;
  } catch {
    return true;
  }
}

/**
 * A21-04 review MINOR-1: the merchants whose current payout account is the one
 * the bank last returned a payout from. A new batch would very likely be
 * returned too, so it needs a confirmation. A payout paid to that account since
 * ends the warning. Read-only; keyed by vendor.
 */
export async function returnedPayoutAccounts(db: Pick<PrismaClient, "payoutItem" | "paymentAccount">, vendorIds: string[]) {
  const warnings = new Map<string, { itemId: string; monthKey: string | null; bankReason: string | null }>();
  if (vendorIds.length === 0) return warnings;
  const items = await db.payoutItem.findMany({ where: { vendorId: { in: vendorIds }, status: { in: [PAYOUT_CANCELLED_STATUS, "paid"] } }, orderBy: { updatedAt: "desc" } });
  const affected = [...new Set(items.filter((item) => item.status === PAYOUT_CANCELLED_STATUS).map((item) => item.vendorId))];
  if (affected.length === 0) return warnings;
  const accounts = await db.paymentAccount.findMany({ where: { vendorId: { in: affected }, mode: VENDOR_PAYOUT_ACCOUNT_MODE, status: { in: ["active", PAYOUT_ACCOUNT_PENDING_STATUS] } } });
  for (const vendorId of affected) {
    const current = accounts.filter((account) => account.vendorId === vendorId).map(ofAccount);
    const last = items.find((item) => item.vendorId === vendorId && current.some((account) => sameAccount(account, ofItem(item))));
    if (last?.status !== PAYOUT_CANCELLED_STATUS) continue;
    const note = parseCancelledPayoutNote(last);
    warnings.set(vendorId, { itemId: last.id, monthKey: note?.monthKey ?? null, bankReason: note?.bankReason ?? null });
  }
  return warnings;
}

/** The confirmed item ids when the form confirms every warning; null when one is missing. */
export function confirmedReturnedAccounts(warnings: Awaited<ReturnType<typeof returnedPayoutAccounts>>, formData: FormData) {
  const confirmed = formData.getAll(RETURNED_ACCOUNT_CONFIRMED_FIELD);
  const required = [...warnings.values()].map((warning) => warning.itemId);
  return required.every((itemId) => confirmed.includes(itemId)) ? required : null;
}
