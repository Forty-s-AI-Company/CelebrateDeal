import Link from "next/link";
import { notFound } from "next/navigation";

import { CourseEarningsView } from "@/components/course-earnings-view";
import { PageHeader } from "@/components/ui";
import { requireAuth } from "@/lib/auth";
import { readCourseEarnings } from "@/lib/course-earnings";
import { listPartnerCourseAccounts } from "@/lib/course-earnings-access";
import { getDb } from "@/lib/db";
import { decodeRouteSlug } from "@/lib/format";

export const metadata = { title: "課程分潤累積 | CelebrateDeal" };

/** A partner's own shares in one merchant. The slug only picks among the session user's own partner memberships. */
export default async function PartnerCourseEarningsPage({ params, searchParams }: {
  params: Promise<{ vendorSlug: string }>;
  searchParams?: Promise<{ page?: string | string[] }>;
}) {
  const vendorSlug = decodeRouteSlug((await params).vendorSlug);
  const path = `/affiliate-portal/course-earnings/${encodeURIComponent(vendorSlug)}`;
  const auth = await requireAuth({ nextPath: path });
  const db = getDb();
  const [account] = await listPartnerCourseAccounts(db, { userId: auth.user.id, vendorSlug });
  if (!account) notFound();
  const query = await searchParams;
  const earnings = await readCourseEarnings(db, { vendorId: account.vendorId, vendorMemberId: account.vendorMemberId, page: Number(query?.page) });
  return (
    <main className="mx-auto max-w-3xl p-6">
      <Link className="mb-4 inline-flex min-h-11 items-center underline" href="/affiliate-portal">回到夥伴入口</Link>
      <PageHeader title="課程分潤累積" description={account.vendorName} />
      <CourseEarningsView earnings={earnings} basePath={path} />
    </main>
  );
}
