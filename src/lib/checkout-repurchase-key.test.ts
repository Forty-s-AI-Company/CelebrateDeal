import { describe, expect, it } from "vitest";
import { z } from "zod";

import { isCheckoutIdempotencyKey } from "@/lib/checkout-idempotency";
import { repurchaseIdempotencyKey } from "@/lib/checkout-repurchase-key";

const order = { vendorId: "vendor-1", productId: "product-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174000" };

describe("repurchaseIdempotencyKey (A21-06 M7)", () => {
  it("is the same for every tab, and an identity that browser and APIs accept", () => {
    const key = repurchaseIdempotencyKey(order);
    expect(repurchaseIdempotencyKey({ ...order })).toBe(key);
    let next = key;
    for (let index = 0; index < 50; index += 1) {
      expect(isCheckoutIdempotencyKey(next)).toBe(true);
      expect(z.string().uuid().safeParse(next).success).toBe(true);
      next = repurchaseIdempotencyKey({ ...order, idempotencyKey: next });
    }
  });

  it("differs per replaced order, product and tenant", () => {
    const keys = [order, { ...order, vendorId: "vendor-2" }, { ...order, productId: "product-2" }, { ...order, idempotencyKey: repurchaseIdempotencyKey(order) },
      { ...order, vendorId: "vendor-1product", productId: "-1" }].map(repurchaseIdempotencyKey);
    expect(new Set([...keys, order.idempotencyKey]).size).toBe(6);
  });
});
