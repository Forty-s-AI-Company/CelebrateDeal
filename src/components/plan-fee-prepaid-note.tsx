/** A21-01: why a month's invoice or settlement has no monthly fee although the merchant was on a paid plan. */
export function PlanFeePrepaidNote({ inline = false }: { inline?: boolean }) {
  return <p className={inline ? "mt-1 min-w-32 text-xs text-slate-600" : "mt-3 text-sm text-slate-700"} data-testid="plan-fee-prepaid">本月月費已在選方案時付清。</p>;
}
