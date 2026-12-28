import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptBankAccount } from "@/lib/bank-account";
import { confirmedReturnedAccounts, RETURNED_ACCOUNT_CONFIRMED_FIELD, returnedPayoutAccounts } from "@/lib/payout-returned-account";

const vendorId = "vendor-1";
const returned = { accountName: "王小明", bankCode: "812", accountNumber: "11112222333344" };
const changed = { accountName: "林小華", bankCode: "013", accountNumber: "99998888777766" };

function useKeyring() {
  vi.stubEnv("BANK_ACCOUNT_KEYRING_JSON", JSON.stringify({ activeKeyId: "test-1", keys: { "test-1": randomBytes(32).toString("base64url") } }));
}

/** The bank returned a payout to `returned`; the merchant's current account is `current`. */
function database(sent: string, current: string) {
  const items = [{ id: "item-1", vendorId, status: "cancelled", failReason: null, bankAccountEncrypted: sent, bankAccountDisplayName: "王小明", bankCodeDisplay: "812", bankAccountDisplayNumber: "11112222333344" }];
  const accounts = [{ vendorId, bankAccountEncrypted: current, bankAccountLegacyName: null, bankCodeLegacy: null, bankAccountLegacyNumber: null }];
  return { payoutItem: { findMany: async () => items }, paymentAccount: { findMany: async () => accounts } } as unknown as Parameters<typeof returnedPayoutAccounts>[0];
}

afterEach(() => vi.unstubAllEnvs());

describe("returnedPayoutAccounts with stored accounts that cannot be decrypted (A21-04)", () => {
  it("does not warn when both accounts are readable and different", async () => {
    useKeyring();
    const warnings = await returnedPayoutAccounts(database(encryptBankAccount(returned, vendorId), encryptBankAccount(changed, vendorId)), [vendorId]);
    expect(warnings.size).toBe(0);
  });

  it.each(["sent", "current"] as const)("treats the accounts as the same when the %s one cannot be read, so a confirmation is required", async (unreadable) => {
    useKeyring();
    // Sealed for another merchant: authentication fails for this one.
    const broken = encryptBankAccount(changed, "vendor-2");
    const db = unreadable === "sent"
      ? database(broken, encryptBankAccount(changed, vendorId))
      : database(encryptBankAccount(returned, vendorId), broken);

    const warnings = await returnedPayoutAccounts(db, [vendorId]);

    expect(warnings.get(vendorId)?.itemId).toBe("item-1");
    expect(confirmedReturnedAccounts(warnings, new FormData())).toBeNull();
    const confirmed = new FormData();
    confirmed.set(RETURNED_ACCOUNT_CONFIRMED_FIELD, "item-1");
    expect(confirmedReturnedAccounts(warnings, confirmed)).toEqual(["item-1"]);
  });
});
