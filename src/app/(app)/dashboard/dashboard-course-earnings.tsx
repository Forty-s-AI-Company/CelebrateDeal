import { CourseEarningsCard } from "@/components/course-earnings-view";
import { readCourseEarningsCardTotals } from "@/lib/course-earnings-access";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";

/** A failed read hides the card instead of failing the dashboard. */
export async function DashboardCourseEarnings(props: { vendorId: string; vendorMemberId: string; role: string }) {
  let totals;
  try {
    totals = await readCourseEarningsCardTotals(getDb(), props);
  } catch (error) {
    captureOperationalError(error, { source: "dashboard", operation: "course-earnings-card" }, { level: "warning" });
    return null;
  }
  return totals ? <div className="mb-6"><CourseEarningsCard href="/course-earnings" totals={totals} /></div> : null;
}
