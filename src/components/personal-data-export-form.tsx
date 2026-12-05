import type { ReactNode } from "react";
import { Download } from "lucide-react";
import { StepUpMfaNotice } from "@/components/step-up-mfa-notice";
import { PERSONAL_DATA_EXPORT_NOTICE } from "@/lib/personal-data-export-notice";
import type { RecentMfaStatus } from "@/lib/recent-mfa";

export const exportControlClass = "min-h-11 rounded-md border border-slate-500 bg-white px-3 text-sm text-slate-900";

/**
 * WO-D1: the "匯出 CSV" control of a list page. A plain GET form, so the
 * browser downloads the attachment and stays on the page; refusals (too many
 * rows, rate limit) come back as a short plain-text explanation. The step-up
 * notice is only advance warning: the export route enforces it.
 */
export function PersonalDataExportForm({
  action,
  mfaStatus,
  nextPath,
  description,
  hiddenFields = {},
  showDateRange = true,
  children,
  className = "",
}: {
  action: string;
  mfaStatus: RecentMfaStatus;
  nextPath: string;
  description: string;
  hiddenFields?: Record<string, string>;
  showDateRange?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section aria-label="匯出 CSV" className={`rounded-lg border border-border bg-white p-4 shadow-sm ${className}`}>
      <h2 className="text-base font-semibold text-slate-950">匯出 CSV</h2>
      <p className="mt-1 text-sm text-slate-700">{description}</p>
      <p className="mt-1 text-sm font-medium text-slate-700">{PERSONAL_DATA_EXPORT_NOTICE}</p>
      {mfaStatus === "verified" ? null : (
        <div className="mt-3">
          <StepUpMfaNotice status={mfaStatus} nextPath={nextPath} operation="匯出含個人資料的 CSV" />
        </div>
      )}
      <form method="get" action={action} className="mt-3 flex flex-wrap items-end gap-3">
        {Object.entries(hiddenFields)
          .filter(([, value]) => value)
          .map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
        {children}
        {showDateRange ? (
          <>
            <label className="grid gap-1 text-sm font-medium text-slate-700">開始日期
              <input type="date" name="from" className={exportControlClass} />
            </label>
            <label className="grid gap-1 text-sm font-medium text-slate-700">結束日期
              <input type="date" name="to" className={exportControlClass} />
            </label>
          </>
        ) : null}
        <button type="submit" className="inline-flex min-h-11 items-center gap-2 rounded-md border border-slate-500 bg-white px-4 text-sm font-semibold text-slate-900 hover:bg-slate-50">
          <Download size={16} aria-hidden="true" />匯出 CSV
        </button>
      </form>
    </section>
  );
}
