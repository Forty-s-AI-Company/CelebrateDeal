import { notFound } from "next/navigation";
import type { FormSubmissionSearchActionState } from "@/app/actions/form-submission-search-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmissionsWorkbench } from "@/components/form-submissions-workbench";
import { exportControlClass, PersonalDataExportForm } from "@/components/personal-data-export-form";
import { PageHeader } from "@/components/ui";
import { requireVendorManagerContext } from "@/lib/auth";
import { loadFormExportLives, loadFormSubmissionSearchResult } from "@/lib/form-submission-search";
import { recentMfaStatus } from "@/lib/recent-mfa";

export default async function FormSubmissionsPage({ params }: { params: Promise<{ id: string }> }) {
  const { auth, vendor } = await requireVendorManagerContext();
  const { id } = await params;
  const result = await loadFormSubmissionSearchResult(vendor.id, {
    formId: id,
    query: "",
    verification: "ALL",
    source: "ALL",
    page: 1,
  });
  if (!result) notFound();
  const lives = await loadFormExportLives(vendor.id, result.form.id);
  const listPath = `/forms/${encodeURIComponent(result.form.id)}/submissions`;

  const initialState: FormSubmissionSearchActionState = {
    status: "idle",
    message: "",
    result,
  };

  return (
    <>
      <PageHeader title={`${result.form.name} 名單`} description="查找、篩選並分頁管理報名資料；只有完成 Email 驗證的報名會進入正式 KPI。" />
      <PersonalDataExportForm
        className="mb-5"
        action={`${listPath}/export`}
        mfaStatus={recentMfaStatus(auth)}
        nextPath={listPath}
        description="匯出這份報名表的報名名單，可依驗證狀態、直播與日期縮小範圍。欄位：報名時間、姓名、Email、電話、驗證狀態、來源、直播名稱。"
      >
        <label className="grid gap-1 text-sm font-medium text-slate-700">驗證狀態
          <select name="verification" defaultValue="" className={exportControlClass}>
            <option value="">全部</option>
            <option value="VERIFIED">已驗證</option>
            <option value="UNVERIFIED">未驗證</option>
          </select>
        </label>
        {lives.length > 0 ? (
          <label className="grid gap-1 text-sm font-medium text-slate-700">直播
            <select name="liveId" defaultValue="" className={exportControlClass}>
              <option value="">全部直播</option>
              {lives.map((live) => <option key={live.id} value={live.id}>{live.title}</option>)}
            </select>
          </label>
        ) : null}
      </PersonalDataExportForm>
      <FormSubmissionsWorkbench initialState={initialState} csrfField={<CsrfField />} />
    </>
  );
}
