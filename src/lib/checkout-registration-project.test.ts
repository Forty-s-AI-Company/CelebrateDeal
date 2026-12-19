import { describe, expect, it, vi } from "vitest";
import { registrationProjectForCheckoutProducts, registrationTeamLeadMatchesCourse } from "./checkout-registration-project";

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

describe("registrationTeamLeadMatchesCourse", () => {
  const course = { vendorId: "vendor-1", coursePolicySnapshot: { contentOwnerMembershipId: "f2" } };

  it("refuses a same-vendor team lead that names another content owner", () => {
    expect(registrationTeamLeadMatchesCourse({ vendorId: "vendor-1", contentOwnerMembershipId: "f1" }, course)).toBe(false);
  });

  it("keeps a team lead that names the course's content owner", () => {
    expect(registrationTeamLeadMatchesCourse({ vendorId: "vendor-1", contentOwnerMembershipId: "f2" }, course)).toBe(true);
  });

  it("keeps a registration without a team lead, or with another vendor's (the webhook cannot see it)", () => {
    expect(registrationTeamLeadMatchesCourse(null, course)).toBe(true);
    expect(registrationTeamLeadMatchesCourse(undefined, course)).toBe(true);
    expect(registrationTeamLeadMatchesCourse({ vendorId: "vendor-2", contentOwnerMembershipId: "f1" }, course)).toBe(true);
  });

  it("keeps any team lead for a product without a course split", () => {
    expect(registrationTeamLeadMatchesCourse({ vendorId: "vendor-1", contentOwnerMembershipId: "f1" },
      { vendorId: "vendor-1", coursePolicySnapshot: null })).toBe(true);
  });
});
