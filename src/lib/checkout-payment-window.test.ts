import { describe, expect, it } from "vitest";
import {
  assertCheckoutPaymentWindow,
  INVENTORY_RESERVATION_TTL_MS,
  PAYMENT_NOTIFY_GRACE_MS,
  PAYUNI_TRADE_EXPIRE_SEC,
  PAYUNI_TRADE_EXPIRE_SEC_MAX,
  PAYUNI_TRADE_EXPIRE_SEC_MIN,
} from "@/lib/checkout-payment-window";
import { INVENTORY_RESERVATION_TTL_MS as RESERVATION_TTL_FROM_INVENTORY } from "@/lib/inventory-reservations";

const current = {
  reservationTtlMs: INVENTORY_RESERVATION_TTL_MS,
  tradeExpireSec: PAYUNI_TRADE_EXPIRE_SEC,
  notifyGraceMs: PAYMENT_NOTIFY_GRACE_MS,
};

describe("checkout payment window (A7 PR ①)", () => {
  it("sends 600 seconds and keeps the 30-minute stock reservation", () => {
    expect(PAYUNI_TRADE_EXPIRE_SEC).toBe(600);
    expect(INVENTORY_RESERVATION_TTL_MS).toBe(30 * 60 * 1000);
    // inventory-reservations re-exports the same value; there is one source.
    expect(RESERVATION_TTL_FROM_INVENTORY).toBe(INVENTORY_RESERVATION_TTL_MS);
  });

  it("stays inside PayUni's TradeLExpireSec range (docs.payuni.com.tw/web/#/7/34: 60-600)", () => {
    expect(PAYUNI_TRADE_EXPIRE_SEC_MIN).toBe(60);
    expect(PAYUNI_TRADE_EXPIRE_SEC_MAX).toBe(600);
    expect(Number.isInteger(PAYUNI_TRADE_EXPIRE_SEC)).toBe(true);
    expect(PAYUNI_TRADE_EXPIRE_SEC).toBeGreaterThanOrEqual(PAYUNI_TRADE_EXPIRE_SEC_MIN);
    expect(PAYUNI_TRADE_EXPIRE_SEC).toBeLessThanOrEqual(PAYUNI_TRADE_EXPIRE_SEC_MAX);
  });

  it("ends the payment deadline plus the notify grace no later than the reservation expiry", () => {
    expect(PAYMENT_NOTIFY_GRACE_MS).toBeGreaterThan(0);
    expect(PAYUNI_TRADE_EXPIRE_SEC * 1000 + PAYMENT_NOTIFY_GRACE_MS).toBeLessThanOrEqual(INVENTORY_RESERVATION_TTL_MS);
    expect(() => assertCheckoutPaymentWindow(current)).not.toThrow();
  });

  it("refuses a window that would outlive the reservation", () => {
    // Exactly at the TTL is allowed; one millisecond more is not.
    expect(() => assertCheckoutPaymentWindow({ ...current, notifyGraceMs: INVENTORY_RESERVATION_TTL_MS - 600_000 })).not.toThrow();
    expect(() => assertCheckoutPaymentWindow({ ...current, notifyGraceMs: INVENTORY_RESERVATION_TTL_MS - 600_000 + 1 }))
      .toThrow(/must not exceed the inventory reservation TTL/);
    expect(() => assertCheckoutPaymentWindow({ ...current, reservationTtlMs: 15 * 60 * 1000 }))
      .toThrow(/must not exceed the inventory reservation TTL/);
    expect(() => assertCheckoutPaymentWindow({ ...current, reservationTtlMs: 10 * 60 * 1000, notifyGraceMs: 0 })).not.toThrow();
  });

  it("refuses values PayUni would reject on the UPP page", () => {
    for (const tradeExpireSec of [0, 59, 601, 1800, 600.5, Number.NaN]) {
      expect(() => assertCheckoutPaymentWindow({ ...current, tradeExpireSec }), String(tradeExpireSec))
        .toThrow(/TradeLExpireSec must be an integer from 60 to 600/);
    }
    for (const tradeExpireSec of [60, 300, 600]) {
      expect(() => assertCheckoutPaymentWindow({ ...current, tradeExpireSec })).not.toThrow();
    }
  });

  it("refuses a negative or non-finite grace", () => {
    for (const notifyGraceMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertCheckoutPaymentWindow({ ...current, notifyGraceMs }), String(notifyGraceMs)).toThrow();
    }
  });

  it("matches the value the lost-callback drill accepts in the UPP form", async () => {
    const { UPP_ENCRYPTED_FIELDS, UPP_TRADE_EXPIRE_SEC } = await import("../../scripts/payuni-lost-callback-drill.mjs");
    expect(UPP_TRADE_EXPIRE_SEC).toBe(PAYUNI_TRADE_EXPIRE_SEC);
    expect(UPP_ENCRYPTED_FIELDS).toContain("TradeLExpireSec");
  });
});
