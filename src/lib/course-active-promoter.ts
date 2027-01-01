import type { Prisma } from "@prisma/client";

/**
 * A22-04: a team member who can still earn a course student's share: an ACTIVE
 * member who has not left, whose promoter account, when one is bound, is not
 * switched off. The payment webhook's allocation (payment-webhooks.ts) and the
 * course earnings card (course-earnings-access.ts, A22-07) read this one rule.
 */
export const ACTIVE_COURSE_PROMOTER_MEMBERSHIP_WHERE = {
  status: "ACTIVE",
  leftAt: null,
  OR: [{ affiliateId: null }, { affiliate: { is: { isActive: true } } }],
} satisfies Prisma.TeamMembershipWhereInput;
