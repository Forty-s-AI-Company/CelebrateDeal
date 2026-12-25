const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function isCheckoutIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

type CheckoutKeyStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type CheckoutRecoveryRecord = {
  vendorId: string;
  productId: string;
  idempotencyKey: string;
};

function recoveryStorageKey(pathname: string) {
  return `celebratedeal:checkout-recovery:${encodeURIComponent(pathname)}`;
}

export function readCheckoutRecoveryRecord(storage: Pick<CheckoutKeyStorage, "getItem">, pathname: string) {
  const raw = storage.getItem(recoveryStorageKey(pathname));
  return parseCheckoutRecord(raw);
}

function parseCheckoutRecord(raw: string | null) {
  if (!raw || raw.length > 1024) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.vendorId !== "string" || record.vendorId.length < 1 || record.vendorId.length > 128
      || typeof record.productId !== "string" || record.productId.length < 1 || record.productId.length > 128
      || typeof record.idempotencyKey !== "string" || !UUID_PATTERN.test(record.idempotencyKey)
    ) return null;
    return record as CheckoutRecoveryRecord;
  } catch {
    return null;
  }
}

export function saveCheckoutRecoveryRecord(storage: CheckoutKeyStorage, pathname: string, record: CheckoutRecoveryRecord) {
  if (!UUID_PATTERN.test(record.idempotencyKey)) throw new Error("Invalid checkout recovery key.");
  storage.setItem(recoveryStorageKey(pathname), JSON.stringify(record));
}

export function clearCheckoutRecoveryRecord(storage: CheckoutKeyStorage, pathname: string) {
  storage.removeItem(recoveryStorageKey(pathname));
}

export function checkoutIdempotencyStorageKey(vendorId: string, productId: string) {
  return `celebratedeal:checkout:${encodeURIComponent(vendorId)}:${encodeURIComponent(productId)}`;
}

export function readCheckoutIdempotencyKey(
  storage: Pick<CheckoutKeyStorage, "getItem">,
  vendorId: string,
  productId: string,
) {
  const existing = storage.getItem(checkoutIdempotencyStorageKey(vendorId, productId));
  return existing && UUID_PATTERN.test(existing) ? existing : null;
}

export function getOrCreateCheckoutIdempotencyKey(
  storage: CheckoutKeyStorage,
  vendorId: string,
  productId: string,
  create: () => string,
) {
  const key = checkoutIdempotencyStorageKey(vendorId, productId);
  const existing = readCheckoutIdempotencyKey(storage, vendorId, productId);
  if (existing) return existing;

  const created = create();
  if (!UUID_PATTERN.test(created)) throw new Error("Checkout idempotency key generator returned an invalid value.");
  storage.setItem(key, created);
  return created;
}

export function clearCheckoutIdempotencyKey(
  storage: CheckoutKeyStorage,
  vendorId: string,
  productId: string,
) {
  storage.removeItem(checkoutIdempotencyStorageKey(vendorId, productId));
}

function replacedCheckoutKey(idempotencyKey: string) {
  return `celebratedeal:checkout-replaces:${idempotencyKey}`;
}

/** Remembers which order the purchase with this identity replaces, so that it is still named after a reload (A21-06 review m-2). */
export function saveReplacedCheckoutKey(storage: Pick<Storage, "setItem">, idempotencyKey: string, replacedIdempotencyKey: string) {
  if (!UUID_PATTERN.test(idempotencyKey) || !UUID_PATTERN.test(replacedIdempotencyKey)) throw new Error("Invalid checkout recovery key.");
  storage.setItem(replacedCheckoutKey(idempotencyKey), replacedIdempotencyKey);
}

export function readReplacedCheckoutKey(storage: Pick<Storage, "getItem">, idempotencyKey: string) {
  const replaced = storage.getItem(replacedCheckoutKey(idempotencyKey));
  return isCheckoutIdempotencyKey(replaced) ? replaced : null;
}

/** The buyer said on another page that this very order is unpaid (A21-06 M7). */
export type RepurchaseConfirmation = CheckoutRecoveryRecord & { confirmedAt: number };

/** How long such a confirmation counts: long enough to open the checkout page, not to come back to it later. */
export const REPURCHASE_CONFIRMATION_TTL_MS = 5 * 60_000;

function repurchaseConfirmationKey(vendorId: string, productId: string) {
  return `celebratedeal:checkout-repurchase:${encodeURIComponent(vendorId)}:${encodeURIComponent(productId)}`;
}

export function repurchaseConfirmationIsFresh({ confirmedAt }: RepurchaseConfirmation, now: number) {
  return confirmedAt <= now && now - confirmedAt < REPURCHASE_CONFIRMATION_TTL_MS;
}

/**
 * Hands the confirmation over to the product's checkout page, in this tab only
 * and never through the URL. It permits nothing by itself: the checkout page
 * asks the server about the named order again.
 */
export function saveRepurchaseConfirmation(storage: CheckoutKeyStorage, { vendorId, productId, idempotencyKey }: CheckoutRecoveryRecord, now: number) {
  if (!UUID_PATTERN.test(idempotencyKey)) throw new Error("Invalid checkout recovery key.");
  storage.setItem(repurchaseConfirmationKey(vendorId, productId), JSON.stringify({ vendorId, productId, idempotencyKey, confirmedAt: now }));
}

/** Reads and removes it: one confirmation answers one question. */
export function takeRepurchaseConfirmation(storage: CheckoutKeyStorage, vendorId: string, productId: string, now: number): RepurchaseConfirmation | null {
  const key = repurchaseConfirmationKey(vendorId, productId);
  const record = parseCheckoutRecord(storage.getItem(key));
  storage.removeItem(key);
  if (!record || record.vendorId !== vendorId || record.productId !== productId) return null;
  const confirmedAt = "confirmedAt" in record ? record.confirmedAt : undefined;
  if (typeof confirmedAt !== "number") return null;
  const confirmation = { ...record, confirmedAt };
  return repurchaseConfirmationIsFresh(confirmation, now) ? confirmation : null;
}
