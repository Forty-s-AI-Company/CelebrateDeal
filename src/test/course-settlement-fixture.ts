import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

/** Synthetic tenant with one course taught by `teacher` and promoted by `student` (A22-06). */
export async function createCourseTenant(db: PrismaClient, { paymentMode = "platform", promoterShareBps = 1_000 }: { paymentMode?: string; promoterShareBps?: number }) {
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A2206 ${key}`, code: `a2206-${key}`, monthlyPriceCents: 0, transactionFeeRateBps: 0, isActive: false } });
  const vendor = await db.vendor.create({
    data: {
      name: `A2206 ${key}`, slug: `a2206-${key}`, email: `a2206-${key}@example.test`, betaFeatureGrants: ["billing", "courses"],
      subscriptions: { create: { planId: plan.id, paymentMode, status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } },
    },
  });
  const team = await db.salesTeam.create({ data: { vendorId: vendor.id, name: "合成團隊", slug: `a2206-${key}` } });
  const addMember = async (name: string, teamId = team.id) => {
    const user = await db.user.create({ data: { name, email: `a2206-${randomUUID()}@example.test`, passwordHash: "disposable-test-only" } });
    const member = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id, role: "member" } });
    return db.teamMembership.create({ data: { vendorId: vendor.id, teamId, vendorMemberId: member.id } });
  };
  const teacher = await addMember("合成講師"), student = await addMember("合成學生");
  const product = await db.product.create({
    data: {
      vendorId: vendor.id, name: "合成課程", slug: `a2206-course-${key}`, priceCents: 100_000, currency: "TWD", inventory: 500, isActive: true,
      commerceDomain: "course", fulfillmentType: "course", fulfillmentTypeConfirmed: true, courseContentOwnerMembershipId: teacher.id, coursePromoterShareBps: promoterShareBps,
    },
  });
  return { vendor, plan, team, teacher, student, product, addMember };
}
export type CourseTenant = Awaited<ReturnType<typeof createCourseTenant>>;

/** Checkout metadata of a course sale; with a promoter, also the click that credits the sale to that member. */
export async function courseSaleMetadata(db: PrismaClient, t: CourseTenant, promoterMembershipId: string | null) {
  const metadata = {
    productId: t.product.id,
    coursePolicySnapshot: { productId: t.product.id, contentOwnerMembershipId: t.teacher.id, promoterShareBps: t.product.coursePromoterShareBps!, policyVersion: t.product.coursePolicyVersion },
  };
  if (promoterMembershipId === null) return metadata;
  const click = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, visitorId: `visitor-${randomUUID()}`, landingPath: "/p/synthetic" } });
  await db.teamClickAttribution.create({
    data: { vendorId: t.vendor.id, affiliateClickId: click.id, source: "REFERRAL", teamId: t.team.id, leaderMembershipId: t.teacher.id, contentOwnerMembershipId: t.teacher.id, promoterMembershipId },
  });
  return { ...metadata, affiliateClickId: click.id };
}
