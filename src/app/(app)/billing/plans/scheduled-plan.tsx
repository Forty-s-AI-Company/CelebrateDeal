import type { BillingPlan } from "@prisma/client";
import { FormSubmitButton } from "@/components/form-submit-button";
import { formatCurrency } from "@/lib/format";
import { planStartLabel, SHOWN_MONTHLY_PRICE_FIELD, SHOWN_START_FIELD } from "@/lib/plan-downgrade";
import { cancelScheduledPlanAction, scheduleCheaperPlanAction } from "./actions";

type ShownPlan = Pick<BillingPlan, "id" | "name" | "monthlyPriceCents" | "includedStreamMinutes">;

function watchHours(minutes: number) {
  return minutes > 0 ? `觀看時數改為 ${Math.round(minutes / 60).toLocaleString()} 小時` : "觀看時數不限";
}

/** A22-03: a cheaper plan starts next month. It asks first, and starts no payment. */
export function CheaperPlanForm({ csrfToken, plan, currentPlanName, startsAt }: {
  csrfToken: string;
  plan: ShownPlan;
  currentPlanName: string;
  startsAt: Date;
}) {
  return (
    <form action={scheduleCheaperPlanAction}>
      <input type="hidden" name="_csrf" value={csrfToken} />
      <input type="hidden" name="planId" value={plan.id} />
      <input type="hidden" name={SHOWN_MONTHLY_PRICE_FIELD} value={plan.monthlyPriceCents} />
      <input type="hidden" name={SHOWN_START_FIELD} value={startsAt.toISOString()} />
      <FormSubmitButton
        confirmMessage={[
          `${planStartLabel(startsAt)}起改成 ${plan.name}`,
          `這個月照 ${currentPlanName} 收費和使用。`,
          `下個月起每月 ${formatCurrency(plan.monthlyPriceCents)}，${watchHours(plan.includedStreamMinutes)}。`,
        ].join("\n")}
        confirmLabel="確認更換"
        pendingChildren="更換中…"
        pendingMessage="正在更換方案，請勿重複送出。"
        className="inline-flex h-10 w-full items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-white transition-colors hover:bg-primary-dark"
      >
        變更方案
      </FormSubmitButton>
    </form>
  );
}

/** Next to the current plan: what it changes to, and the way back. */
export function ScheduledPlanNotice({ csrfToken, scheduled, canCancel }: {
  csrfToken: string;
  scheduled: { startedAt: Date; plan: { name: string } } | null;
  canCancel: boolean;
}) {
  if (!scheduled) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="text-sm font-medium text-slate-700">{planStartLabel(scheduled.startedAt)}起改成 <span data-user-content>{scheduled.plan.name}</span></p>
      {canCancel ? (
        <form action={cancelScheduledPlanAction}>
          <input type="hidden" name="_csrf" value={csrfToken} />
          <FormSubmitButton
            pendingChildren="取消中…"
            pendingMessage="正在取消更換，請勿重複送出。"
            className="inline-flex min-h-10 items-center rounded-md border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            取消更換
          </FormSubmitButton>
        </form>
      ) : null}
    </div>
  );
}
