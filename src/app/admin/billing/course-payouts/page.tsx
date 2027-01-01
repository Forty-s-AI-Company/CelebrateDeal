import { recordCoursePayoutOutcomeAction } from "@/app/actions/course-payout-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { COURSE_PROMOTER_MIN_PAYOUT_CENTS, PLATFORM_PAID_PROMOTER, readPromoterBalances, type PromoterBalance, type PromoterPayoutState } from "@/lib/course-promoter-balance";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";

const MINIMUM = formatCurrency(COURSE_PROMOTER_MIN_PAYOUT_CENTS);
const RECORDED_ROWS_SHOWN = 100;
/**
 * The minimum applies to one team membership (readPromoterBalances), not to the person: a student
 * in two teams of the same merchant has two balances, two cards and two transfers.
 */
const PAYOUT_UNIT_RULE = `每位學生在每個推廣團隊分開累積，滿 ${MINIMUM} 才匯款；同一位學生參加兩個團隊，會分成兩張卡片、兩筆匯款。`;

const errorMessages: Record<string, string> = {
  invalid_outcome: "請填寫匯款編號或作廢原因，資料未儲存。",
  below_minimum: `累積中，未滿 ${MINIMUM}，沒有記錄付款。`,
  dispute_open: "這位學生有拒付還沒有結果，沒有記錄付款。",
  nothing_to_void: "扣掉退款後已經沒有可以作廢的金額，沒有變更。",
  sole_share: "有一筆銷售全部歸這位學生，不能作廢，沒有變更。",
  conflict: "資料已經更新，沒有變更。請依目前的金額再處理一次。",
};

const stateLabels: Record<PromoterPayoutState, { label: string; tone: "green" | "gray" | "orange" }> = {
  payable: { label: "可匯款", tone: "green" },
  accumulating: { label: `累積中，未滿 ${MINIMUM}`, tone: "gray" },
  dispute_open: { label: "拒付處理中", tone: "orange" },
};

const recipientInclude = {
  vendor: { select: { name: true } },
  recipient: { select: { vendorMember: { select: { user: { select: { name: true } } } } } },
} as const;

export default async function AdminCoursePayoutsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  await requireFinanceAdmin();
  const { error } = await searchParams;
  const db = getDb();
  const [balances, recorded] = await Promise.all([
    readPromoterBalances(db),
    db.coursePayout.findMany({
      where: { ...PLATFORM_PAID_PROMOTER, status: { in: ["paid", "void"] } },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: RECORDED_ROWS_SHOWN,
      include: recipientInclude,
    }),
  ]);
  const unpaid = balances.filter((balance) => balance.unpaidCents !== 0);
  const memberships = new Map((await db.teamMembership.findMany({
    where: { id: { in: unpaid.map((balance) => balance.membershipId) } },
    select: { id: true, team: { select: { name: true, vendor: { select: { name: true } } } }, vendorMember: { select: { user: { select: { name: true, email: true } } } } },
  })).map((membership) => [membership.id, membership]));
  const payable = unpaid.filter((balance) => balance.state === "payable");
  const total = (rows: PromoterBalance[]) => rows.reduce((sum, balance) => sum + balance.unpaidCents, 0);

  return (
    <>
      <PageHeader title="課程分潤應付" description={`學生推廣課程的分潤，已從商家月結扣下，由平台匯給學生。${PAYOUT_UNIT_RULE}`} />
      {error ? <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{errorMessages[error] ?? "課程出款操作未完成，請重新整理後依目前狀態處理。"}</p> : null}
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card><p className="text-sm font-medium text-slate-500">可匯款筆數</p><p className="mt-2 text-3xl font-bold text-slate-950">{payable.length}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">可匯款金額</p><p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(total(payable))}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">還不能匯款</p><p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(total(unpaid.filter((balance) => balance.state !== "payable")))}</p></Card>
      </div>

      {unpaid.length === 0 ? (
        <EmptyState title="目前沒有要付給學生的分潤" description="商家月結鎖定後，學生的分潤會列在這裡。" />
      ) : (
        <ul className="grid gap-4">
          {unpaid.map((balance) => {
            const membership = memberships.get(balance.membershipId);
            return (
              <li key={balance.membershipId} data-testid="course-promoter-balance">
                <Card className="grid gap-4 md:grid-cols-2">
                  <div className="min-w-0">
                    <p className="break-words font-semibold text-slate-950">{membership?.vendorMember.user.name}</p>
                    <p className="mt-1 break-words text-sm text-slate-600">{membership?.vendorMember.user.email}</p>
                    <p className="mt-1 break-words text-sm text-slate-600">{membership?.team.vendor.name} · {membership?.team.name}</p>
                    <dl className="mt-3 max-w-sm text-sm">
                      {balance.payouts.map((payout) => (
                        <div key={payout.id} className="flex items-baseline justify-between gap-4 py-1"><dt className="text-slate-600">{payout.monthKey}</dt><dd className="font-semibold tabular-nums">{formatCurrency(payout.finalAmountCents)}</dd></div>
                      ))}
                    </dl>
                  </div>
                  <div className="grid content-start gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-2xl font-bold tabular-nums text-slate-950">{formatCurrency(balance.unpaidCents)}</p>
                      <Badge tone={stateLabels[balance.state].tone}>{stateLabels[balance.state].label}</Badge>
                    </div>
                    {balance.openDeductionCents < 0 ? <p className="text-sm text-orange-900">之後要扣的退款 {formatCurrency(-balance.openDeductionCents)}</p> : null}
                    {balance.state === "payable" ? <OutcomeForm balance={balance} status="paid" /> : null}
                    {balance.unpaidCents > 0 && balance.unpaidCents + balance.openDeductionCents > 0 ? <OutcomeForm balance={balance} status="void" /> : null}
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      {recorded.length > 0 ? (
        <Card className="mt-6 overflow-x-auto p-0">
          <h2 className="px-5 pt-4 text-lg font-semibold text-slate-950">已處理</h2>
          <table className="mt-3 w-full min-w-[760px] text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-500"><tr><th className="px-5 py-3">月份</th><th className="px-5 py-3">商家</th><th className="px-5 py-3">學生</th><th className="px-5 py-3">金額</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">匯款編號／作廢原因</th></tr></thead>
            <tbody className="divide-y divide-border">
              {recorded.map((payout) => (
                <tr key={payout.id} className="align-top">
                  <td className="px-5 py-3 font-semibold text-slate-950">{payout.monthKey}</td>
                  <td className="px-5 py-3">{payout.vendor.name}</td>
                  <td className="px-5 py-3">{payout.recipient.vendorMember.user.name}</td>
                  <td className="px-5 py-3 font-semibold tabular-nums">{formatCurrency(payout.finalAmountCents)}</td>
                  <td className="px-5 py-3"><Badge tone={payout.status === "paid" ? "green" : "orange"}>{statusLabel("finance", payout.status)}</Badge></td>
                  <td className="break-words px-5 py-3 text-slate-600">{payout.outcomeReference ?? payout.outcomeReason ?? "-"}{payout.paidAt ? ` · ${formatDateTime(payout.paidAt)}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}
    </>
  );
}

function OutcomeForm({ balance, status }: { balance: PromoterBalance; status: "paid" | "void" }) {
  const paid = status === "paid";
  const amount = formatCurrency(balance.unpaidCents);
  return (
    <form action={recordCoursePayoutOutcomeAction} className="flex flex-wrap gap-2">
      <CsrfField />
      <input type="hidden" name="membershipId" value={balance.membershipId} />
      {balance.payouts.map((payout) => <input key={payout.id} type="hidden" name="payoutId" value={payout.id} />)}
      <input type="hidden" name="status" value={status} />
      <input
        name={paid ? "outcomeReference" : "outcomeReason"}
        required
        maxLength={paid ? 200 : 500}
        aria-label={paid ? "人工出款編號" : "作廢原因"}
        placeholder={paid ? "人工出款編號" : "作廢原因"}
        className="h-11 min-w-0 flex-1 basis-40 rounded-md border border-border-control px-2 text-sm"
      />
      {paid ? (
        <FormSubmitButton pendingChildren="記錄中…" pendingMessage="正在記錄已匯款，請勿重複送出。" confirmMessage={`確認已匯出 ${amount} 給這位學生？`} className="h-11 rounded-md bg-emerald-700 px-3 text-sm font-semibold text-white hover:bg-emerald-800">記錄已匯款</FormSubmitButton>
      ) : (
        <FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢，請勿重複送出。" confirmDestructive confirmMessage={`確認不付這位學生 ${amount}？這筆錢會在之後的月結還給商家。`} className="h-11 rounded-md bg-orange-700 px-3 text-sm font-semibold text-white hover:bg-orange-800">作廢</FormSubmitButton>
      )}
    </form>
  );
}
