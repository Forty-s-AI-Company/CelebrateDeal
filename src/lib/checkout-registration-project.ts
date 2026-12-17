import type { Prisma } from "@prisma/client";

type RegistrationProjectDb = Pick<Prisma.TransactionClient, "salesProjectProduct">;

/**
 * The sales project a non-Funnel checkout order is booked under, from the
 * buyer's verified live registration.
 *
 * A registration cookie lasts 30 days and is not an offer: the buyer may later
 * buy any product of the same vendor (a product outside the project, a
 * post-purchase upsell target, a team funnel slot). The registration's project
 * is therefore only the order's project when every product in the order is
 * linked to that project; otherwise the order has no project and checkout goes
 * on as for any other buyer. It never turns into a product filter (F1,
 * money-audit 2026-12-16).
 *
 * `projectId` comes from the vendor-bound registration and the product ids
 * from the vendor-bound product rows the checkout resolved; the link lookup is
 * bound to the same vendor. Run it in the order transaction so the answer and
 * the order use the same snapshot.
 */
export async function registrationProjectForCheckoutProducts(
  db: RegistrationProjectDb,
  input: { vendorId: string; projectId: string | null | undefined; productIds: readonly string[] },
): Promise<string | undefined> {
  if (!input.projectId) return undefined;
  const productIds = [...new Set(input.productIds)];
  if (productIds.length === 0) return undefined;
  const linked = await db.salesProjectProduct.count({
    where: { vendorId: input.vendorId, projectId: input.projectId, productId: { in: productIds } },
  });
  return linked === productIds.length ? input.projectId : undefined;
}
