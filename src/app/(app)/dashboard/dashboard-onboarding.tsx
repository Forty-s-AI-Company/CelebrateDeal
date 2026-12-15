import { CheckCircle2, ChevronDown, Plus } from "lucide-react";
import Link from "next/link";
import { ButtonLink, Card } from "@/components/ui";
import { isDashboardManagerRole } from "@/lib/dashboard-checklist";
import { onboardingChecklistItems, type OnboardingChecklist } from "@/lib/merchant-onboarding";
import { getOnboardingChecklist } from "@/lib/merchant-onboarding-data";
import { captureOperationalError } from "@/lib/monitoring";

/**
 * What the dashboard needs to read the 上線任務 list. Plain values so React
 * `cache()` in `getOnboardingChecklist` matches the app layout's own call and
 * the list is loaded once per request, never per component.
 */
export type DashboardOnboardingProps = {
  vendorId: string;
  userId: string;
  memberRole: string | null;
  supportEmailConfigured: boolean;
  trackingConfigured: boolean;
  cardBindingRequired: boolean;
  /** `Vendor.onboardingCompletedAt` is already set (activation milestone recorded). */
  onboardingCompletionRecorded: boolean;
};

/**
 * Only owners and admins see setup steps. A failed read hides the guide
 * instead of failing the dashboard; the error carries no tenant data.
 */
async function loadManagerChecklist(props: DashboardOnboardingProps): Promise<OnboardingChecklist | null> {
  if (!isDashboardManagerRole(props.memberRole)) return null;
  try {
    return await getOnboardingChecklist(props.vendorId, props.userId, props.supportEmailConfigured, props.trackingConfigured, props.cardBindingRequired, props.onboardingCompletionRecorded);
  } catch (error) {
    captureOperationalError(error, { source: "dashboard", operation: "onboarding-checklist" }, { level: "warning" });
    return null;
  }
}

/** 頁首只有一個實心主要按鈕（主色藍）；`--cta` 橘紅保留給買家端的轉換動作。 */
export function CreateLiveButton({ secondary = false }: { secondary?: boolean }) {
  return <ButtonLink href="/lives/new" tone={secondary ? "secondary" : "primary"}><Plus size={16} />建立直播</ButtonLink>;
}

/**
 * The header's main action. While the 上線任務 list is unfinished it is
 * 「繼續：下一步」, the same label and link as /onboarding, and 建立直播 moves
 * to a secondary button. Once everything is done it is 建立直播 again.
 */
export async function DashboardPrimaryAction(props: DashboardOnboardingProps) {
  const checklist = await loadManagerChecklist(props);
  const next = checklist && !checklist.complete ? checklist.nextStep : null;
  if (!next) return <CreateLiveButton />;
  return (
    <div className="flex flex-wrap gap-2">
      <ButtonLink href={next.href} tone="primary">繼續：{next.actionLabel}</ButtonLink>
      <CreateLiveButton secondary />
    </div>
  );
}

/**
 * The 上線導引 card, a compact view of /onboarding. `when` picks the slot:
 * above the key figures while the list is unfinished, at the end of the page
 * once it is complete. Exactly one slot renders for a given list.
 */
export async function DashboardOnboardingCard({ when, ...props }: DashboardOnboardingProps & { when: "incomplete" | "complete" }) {
  const checklist = await loadManagerChecklist(props);
  if (!checklist || checklist.complete !== (when === "complete")) return null;
  const items = onboardingChecklistItems(checklist);
  if (items.length === 0) return null;
  return (
    // 未完成時：桌機在數字磚上方；手機（< md）以 order 排到數字磚下方，讓數字磚留在首屏（頁面以 flex 欄排列）。
    <Card className={`group/onb ${when === "incomplete" ? "order-last mt-6 md:order-none md:mb-6 md:mt-0" : "mt-6"}`}>
      {/* 手機（< md）預設收合：純 CSS（隱藏的核取方塊 + group-has），伺服器與瀏覽器輸出一致，不會有 hydration 閃爍；桌面維持展開。 */}
      <input id="dashboard-onboarding-toggle" type="checkbox" className="sr-only md:hidden" aria-label="展開或收合上線導引清單" />
      <div className="flex items-center justify-between gap-3 md:mb-2">
        <h2 className="text-lg font-semibold text-slate-950">上線導引</h2>
        <span className="text-sm text-slate-600">{checklist.completedSteps} / {checklist.totalSteps} 已完成</span>
        <label htmlFor="dashboard-onboarding-toggle" className="-my-2 ml-auto grid size-11 shrink-0 cursor-pointer place-items-center rounded-md text-slate-500 hover:bg-slate-50 group-has-[:focus-visible]/onb:ring-2 group-has-[:focus-visible]/onb:ring-blue-600 md:hidden [&>svg]:transition-transform group-has-[:checked]/onb:[&>svg]:rotate-180">
          <ChevronDown size={20} aria-hidden="true" />
          <span className="sr-only">展開或收合清單</span>
        </label>
      </div>
      <div className="mt-4 hidden group-has-[:checked]/onb:block md:mt-0 md:block">
        <ol className="grid gap-x-2 gap-y-1 md:grid-cols-3 xl:grid-cols-5">
          {items.map((item) => (
            <li key={item.key}>
              <Link href={item.href} className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm hover:bg-slate-50">
                <CheckCircle2 size={18} aria-hidden="true" className={item.status === "completed" ? "text-emerald-600" : "text-slate-300"} />
                <span className={item.status === "completed" ? "text-slate-700" : "font-medium text-primary"}>{item.title}</span>
                <span className="sr-only">{item.status === "completed" ? "已完成" : "尚未完成，前往設定"}</span>
              </Link>
            </li>
          ))}
        </ol>
        <Link href="/onboarding" className="mt-1 inline-flex min-h-11 items-center px-2 text-sm font-semibold text-primary hover:underline">查看完整清單</Link>
      </div>
    </Card>
  );
}
