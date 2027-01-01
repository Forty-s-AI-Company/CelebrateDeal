import Link from "next/link";
import { countCommissionVoidNotices } from "@/lib/affiliate-commission-void-notices";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";

/**
 * A22-05: one line to the notices on the commission page. Rendered for finance
 * roles only. A failed read hides the line instead of failing the dashboard;
 * the notices themselves stay on the commission page.
 */
async function openNoticeCount(vendorId: string) {
  try {
    return await countCommissionVoidNotices(getDb(), vendorId);
  } catch (error) {
    captureOperationalError(error, { source: "dashboard", operation: "commission-void-notices" }, { level: "warning" });
    return 0;
  }
}

export default async function DashboardCommissionVoidNotice({ vendorId }: { vendorId: string }) {
  const count = await openNoticeCount(vendorId);
  if (count === 0) return null;
  return (
    <p className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-1 text-sm text-amber-900">
      <Link href="/affiliates/commissions" className="inline-flex min-h-11 items-center font-semibold hover:underline">平台已作廢 {count} 筆你付過的佣金，查看</Link>
    </p>
  );
}
