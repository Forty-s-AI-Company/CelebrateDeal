import type { PrismaClient } from "@prisma/client";

import { ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE } from "@/lib/course-active-promoter";
import { readCourseEarnings, type CourseEarnings } from "@/lib/course-earnings";
import { isFeatureEnabled } from "@/lib/feature-gates";
import { isVendorPartnerRole } from "@/lib/vendor-roles";
import { ACTIVE_VENDOR_WHERE } from "@/lib/vendor-suspension-state";

/**
 * A22-07: who sees the course earnings summary card, and which merchants a
 * partner-portal account can open the detail page for. The member always comes
 * from the session, never from a request parameter.
 */

/**
 * The card's totals, or null when this member has no card: not in a sales team,
 * or neither an active promoter nor anyone who ever earned a course share. An
 * active promoter is the one the payment webhook may still pay (A22-04: a bound
 * promoter account that is switched off earns nothing more). The merchant's
 * owner is put into every team they create, so for the owner only an earned
 * share counts.
 */
export async function readCourseEarningsCardTotals(
  db: Parameters<typeof readCourseEarnings>[0],
  { vendorId, vendorMemberId, role }: { vendorId: string; vendorMemberId: string; role: string },
): Promise<CourseEarnings["totals"] | null> {
  const memberships = await db.teamMembership.findMany({ where: { vendorId, vendorMemberId }, select: { id: true } });
  if (!memberships.length) return null;
  const activePromoter = role !== "owner"
    && await db.teamMembership.count({ where: { vendorId, vendorMemberId, ...ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE } }) > 0;
  if (!activePromoter) {
    const earned = await db.courseCommissionAllocation.count({
      where: { vendorId, recipientMembershipId: { in: memberships.map((membership) => membership.id) }, recipientRole: "promoter" },
    });
    if (!earned) return null;
  }
  return (await readCourseEarnings(db, { vendorId, vendorMemberId, pageSize: 1 })).totals;
}

export type PartnerCourseAccount = { vendorId: string; vendorMemberId: string; vendorSlug: string; vendorName: string; role: string };

/**
 * The session user's active partner memberships in merchants whose courses
 * module is open. Other roles use the dashboard card instead.
 */
export async function listPartnerCourseAccounts(
  db: Pick<PrismaClient, "vendorMember">,
  { userId, vendorSlug }: { userId: string; vendorSlug?: string },
): Promise<PartnerCourseAccount[]> {
  const members = await db.vendorMember.findMany({
    where: {
      userId,
      status: "active",
      user: { status: "active" },
      vendor: { is: { ...ACTIVE_VENDOR_WHERE, ...(vendorSlug === undefined ? {} : { slug: vendorSlug }) } },
    },
    select: { id: true, role: true, vendorId: true, vendor: { select: { slug: true, name: true, enabledFeatureModules: true, betaFeatureGrants: true, suspendedAt: true } } },
    orderBy: { vendorId: "asc" },
  });
  return members
    .filter((member) => isVendorPartnerRole(member.role) && isFeatureEnabled(member.vendor, "courses"))
    .map((member) => ({ vendorId: member.vendorId, vendorMemberId: member.id, vendorSlug: member.vendor.slug, vendorName: member.vendor.name, role: member.role }));
}
