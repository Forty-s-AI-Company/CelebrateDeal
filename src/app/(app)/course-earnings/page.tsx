import { CourseEarningsView } from "@/components/course-earnings-view";
import { PageHeader } from "@/components/ui";
import { requireVendorContext } from "@/lib/auth";
import { readCourseEarnings } from "@/lib/course-earnings";
import { getDb } from "@/lib/db";
import { requireFeatureOrNotFound } from "@/lib/feature-gates";

export const metadata = { title: "課程分潤累積 | CelebrateDeal" };

/** Every back-office role may open it: it only ever shows the signed-in member's own shares. */
export default async function CourseEarningsPage({ searchParams }: { searchParams?: Promise<{ page?: string | string[] }> }) {
  const { auth, vendor } = await requireVendorContext("/course-earnings");
  requireFeatureOrNotFound(vendor, "courses");
  const query = await searchParams;
  const earnings = await readCourseEarnings(getDb(), { vendorId: vendor.id, vendorMemberId: auth.member!.id, page: Number(query?.page) });
  return (
    <>
      <PageHeader title="課程分潤累積" />
      <CourseEarningsView earnings={earnings} basePath="/course-earnings" />
    </>
  );
}
