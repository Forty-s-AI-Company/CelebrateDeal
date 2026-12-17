import type { Prisma } from "@prisma/client";
import type { CoursePolicySnapshot } from "@/lib/course-policy-snapshot";

/**
 * Whether a verified registration may be carried into a checkout as its team
 * lead (`formSubmissionId` in the trusted checkout metadata).
 *
 * The paid webhook turns that registration's `TeamLeadAttribution` into the
 * order's team conversion, and refuses to split a course whose content owner
 * (F) differs from the attribution's F (`upsertCourseCommissionAllocations`).
 * That refusal happens after the buyer was charged and rolls the whole paid
 * event back, so the checkout must not hand the webhook that combination
 * (money-fix F1 review M1). It mirrors the webhook exactly: only the main
 * product's course policy snapshot is split (an order bump is not), and the
 * lead is looked up with the checkout's vendor.
 *
 * `TeamLeadAttribution` is written once when the registration is created
 * (`upsert` with an empty update) and never changed, so reading it with the
 * registration before the order transaction is the same snapshot the webhook
 * reads later.
 */
export function registrationTeamLeadMatchesCourse(
  teamLead: { vendorId: string; contentOwnerMembershipId: string } | null | undefined,
  input: { vendorId: string; coursePolicySnapshot: Pick<CoursePolicySnapshot, "contentOwnerMembershipId"> | null },
) {
  if (!teamLead || teamLead.vendorId !== input.vendorId || !input.coursePolicySnapshot) return true;
  return teamLead.contentOwnerMembershipId === input.coursePolicySnapshot.contentOwnerMembershipId;
}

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
