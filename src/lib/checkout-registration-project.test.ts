import { describe, expect, it, vi } from "vitest";
import { registrationProjectForCheckoutProducts } from "./checkout-registration-project";

function database(linked: number) {
  const count = vi.fn(async () => linked);
  return { db: { salesProjectProduct: { count } } as unknown as Parameters<typeof registrationProjectForCheckoutProducts>[0], count };
}

describe("registrationProjectForCheckoutProducts", () => {
  it("returns the project when every distinct product is linked to it, bound to the vendor", async () => {
    const { db, count } = database(2);
    await expect(registrationProjectForCheckoutProducts(db, { vendorId: "vendor-1", projectId: "project-1", productIds: ["a", "b", "a"] }))
      .resolves.toBe("project-1");
    expect(count).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", projectId: "project-1", productId: { in: ["a", "b"] } } });
  });

  it("returns no project when any product is outside it", async () => {
    const { db } = database(1);
    await expect(registrationProjectForCheckoutProducts(db, { vendorId: "vendor-1", projectId: "project-1", productIds: ["a", "b"] }))
      .resolves.toBeUndefined();
  });

  it.each([null, undefined, ""])("does not query without a registration project (%s)", async (projectId) => {
    const { db, count } = database(1);
    await expect(registrationProjectForCheckoutProducts(db, { vendorId: "vendor-1", projectId, productIds: ["a"] })).resolves.toBeUndefined();
    expect(count).not.toHaveBeenCalled();
  });

  it("does not query without products", async () => {
    const { db, count } = database(0);
    await expect(registrationProjectForCheckoutProducts(db, { vendorId: "vendor-1", projectId: "project-1", productIds: [] })).resolves.toBeUndefined();
    expect(count).not.toHaveBeenCalled();
  });
});
