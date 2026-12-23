import { createPlatformReferralPayoutBatchAction, recordPlatformReferralPayoutOutcomeAction, setPlatformReferralCodeActiveAction } from "@/app/actions/platform-referral-payout-actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";

/** Newest self-serve codes shown on this page; older ones are still enforced, just not listed. */
const SELF_SERVE_CODE_LIST_LIMIT = 200;

async function loadSelfServeReferralCodes() {
  return getDb().platformReferralCode.findMany({
    where: { selfServeOwnerUserId: { not: null } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: SELF_SERVE_CODE_LIST_LIMIT,
    select: {
      id: true,
      code: true,
      isActive: true,
      createdAt: true,
      owner: { select: { email: true, status: true } },
      _count: { select: { attributions: true } },
    },
  });
}

type SelfServeReferralCodeRow = Awaited<ReturnType<typeof loadSelfServeReferralCodes>>[number];

function SelfServeReferralCodes({ codes }: { codes: SelfServeReferralCodeRow[] }) {
  return (
    <Card className="mb-6 overflow-x-auto p-0">
      <div className="px-5 pt-5">
        <h2 className="font-semibold text-slate-950">自助推薦碼</h2>
        <p className="mt-1 text-sm text-slate-500">
          使用者自己在「推薦朋友」頁取得的推薦碼（最新 {SELF_SERVE_CODE_LIST_LIMIT} 組）。停用後不再記錄新點擊與新歸因，被推薦商家之後付的月費也不再產生佣金；擁有者帳號停用時也一樣，且不再產生任何新佣金。已記帳的佣金不會變動，撥款前仍要人工核對。
        </p>
      </div>
      {codes.length === 0 ? (
        <p className="px-5 py-5 text-sm text-slate-500">還沒有使用者取得自助推薦碼。</p>
      ) : (
        <table className="mt-4 w-full min-w-[880px] text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-5 py-3">推薦碼</th><th className="px-5 py-3">擁有者 Email</th><th className="px-5 py-3">建立時間</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">歸因數</th><th className="px-5 py-3">操作</th></tr></thead>
          <tbody className="divide-y divide-border">
            {codes.map((code) => (
              <tr key={code.id} className="align-top">
                <td className="px-5 py-4 font-mono font-semibold text-slate-950">{code.code}</td>
                <td className="px-5 py-4 text-slate-700">{code.owner.email}</td>
                <td className="px-5 py-4 text-slate-500">{formatDateTime(code.createdAt)}</td>
                <td className="px-5 py-4">
                  <span className="flex flex-wrap gap-1">
                    <Badge tone={code.isActive ? "green" : "gray"}>{code.isActive ? "啟用中" : "已停用"}</Badge>
                    {code.owner.status !== "active" ? <Badge tone="orange">擁有者帳號已停用</Badge> : null}
                  </span>
                </td>
                <td className="px-5 py-4 tabular-nums text-slate-700">{code._count.attributions}</td>
                <td className="px-5 py-4">
                  <form action={setPlatformReferralCodeActiveAction}>
                    <CsrfField />
                    <input type="hidden" name="id" value={code.id} />
                    <input type="hidden" name="active" value={code.isActive ? "false" : "true"} />
                    {code.isActive ? (
                      <FormSubmitButton pendingChildren="停用中…" pendingMessage="正在停用這組自助推薦碼，請勿重複送出。" confirmDestructive confirmMessage={`確認停用推薦碼 ${code.code}？停用後朋友點連結不會再記錄推薦，被推薦商家之後的月費也不再產生佣金；已記帳的佣金不受影響。`} className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">停用</FormSubmitButton>
                    ) : (
                      <FormSubmitButton pendingChildren="啟用中…" pendingMessage="正在重新啟用這組自助推薦碼，請勿重複送出。" confirmMessage={`確認重新啟用推薦碼 ${code.code}？`} className="h-9 rounded-md bg-primary px-3 text-xs font-semibold text-white hover:bg-primary-dark">重新啟用</FormSubmitButton>
                    )}
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function statusTone(status: string) {
  if (status === "paid") return "green" as const;
  if (status === "void") return "orange" as const;
  if (status === "batched") return "blue" as const;
  return "gray" as const;
}

export default async function AdminPlatformReferralPayoutsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  await requireFinanceAdmin();
  const { error } = await searchParams;
  const [payouts, selfServeCodes] = await Promise.all([
    getDb().platformReferralPayout.findMany({
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      include: { owner: true, payoutBatch: true },
    }),
    loadSelfServeReferralCodes(),
  ]);
  const open = payouts.filter((payout) => payout.status === "pending" || payout.status === "batched");
  const openAmount = open.reduce((sum, payout) => sum + payout.finalAmountCents, 0);

  return (
    <>
      <PageHeader
        title="平台推薦應付款"
        description="按只增不改的平台推薦帳目彙整推薦人應付金額；批次／已付款只代表本機人工結果，不代表銀行、KYC、稅務或外部轉帳已完成。"
      />
      {error ? <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">平台推薦出款操作未完成，請重新整理後依目前狀態處理。</p> : null}
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card><p className="text-sm font-medium text-slate-500">待處理筆數</p><p className="mt-2 text-3xl font-bold text-slate-950">{open.length}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">待處理金額</p><p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(openAmount)}</p></Card>
        <Card><p className="text-sm font-medium text-slate-500">資料邊界</p><p className="mt-2 text-sm text-slate-600">人工覆核／出款編號；不讀取或保存銀行 credential。</p></Card>
      </div>

      <Card className="mb-6">
        <h2 className="font-semibold text-slate-950">建立本機出款批次</h2>
        <p className="mt-1 text-sm text-slate-500">只同步只增不改的帳目與建立人工覆核批次，不會呼叫銀行或付款服務。</p>
        <form action={createPlatformReferralPayoutBatchAction} className="mt-4 flex flex-wrap gap-2">
          <CsrfField />
          <input name="monthKey" required pattern="[0-9]{4}-(0[1-9]|1[0-2])" placeholder="2026-07" className="h-10 rounded-md border border-border px-3 text-sm" />
          <input name="batchNumber" required maxLength={120} placeholder="PRP-202607-001" className="h-10 w-48 rounded-md border border-border px-3 text-sm" />
          <FormSubmitButton pendingChildren="建立中…" pendingMessage="正在同步平台推薦帳目並建立出款批次，請勿重複送出。" className="h-10 rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">建立批次</FormSubmitButton>
        </form>
      </Card>

      <SelfServeReferralCodes codes={selfServeCodes} />

      {payouts.length === 0 ? (
        <EmptyState title="尚無平台推薦應付款" description="先同步平台推薦佣金帳目，系統才會建立 推薦人與月份的彙總資料。" />
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr><th className="px-5 py-3">月份</th><th className="px-5 py-3">推薦人</th><th className="px-5 py-3">金額</th><th className="px-5 py-3">批次</th><th className="px-5 py-3">狀態</th><th className="px-5 py-3">出款結果</th><th className="px-5 py-3">操作</th></tr></thead>
            <tbody className="divide-y divide-border">
              {payouts.map((payout) => (
                <tr key={payout.id} className="align-top hover:bg-slate-50/70">
                  <td className="px-5 py-4"><p className="font-semibold text-slate-950">{payout.monthKey}</p><p className="mt-1 text-xs text-slate-500">{formatDateTime(payout.createdAt)}</p></td>
                  <td className="px-5 py-4"><p className="font-semibold text-slate-950">{payout.owner.name}</p><p className="mt-1 text-xs text-slate-500">{payout.owner.email}</p></td>
                  <td className="px-5 py-4 font-bold text-slate-950">{formatCurrency(payout.finalAmountCents)}</td>
                  <td className="px-5 py-4 text-slate-500">{payout.payoutBatch?.batchNumber ?? "-"}</td>
                  <td className="px-5 py-4"><Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge></td>
                  <td className="px-5 py-4 text-slate-500">{payout.outcomeReference ?? payout.outcomeReason ?? "-"}</td>
                  <td className="px-5 py-4">
                    {payout.status === "batched" ? (
                      <div className="grid gap-2">
                        <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="paid" /><input name="outcomeReference" required maxLength={200} placeholder="人工出款編號" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="記錄中…" pendingMessage="正在記錄平台推薦出款已付款結果，請勿重複送出。" confirmMessage="確認人工出款已完成，並將這筆平台推薦出款標記為已付款？" className="h-9 rounded-md bg-emerald-700 px-3 text-xs font-semibold text-white hover:bg-emerald-800">記錄已付款</FormSubmitButton></form>
                        <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="void" /><input name="outcomeReason" required maxLength={500} placeholder="作廢原因" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢平台推薦出款並寫入沖回紀錄，請勿重複送出。" confirmDestructive confirmMessage="確認作廢這筆平台推薦出款？系統會依只增不改的帳目寫入沖回紀錄。" className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">記錄作廢</FormSubmitButton></form>
                      </div>
                    ) : payout.status === "pending" ? (
                      <form action={recordPlatformReferralPayoutOutcomeAction} className="flex flex-wrap gap-2"><CsrfField /><input type="hidden" name="id" value={payout.id} /><input type="hidden" name="status" value="void" /><input name="outcomeReason" required maxLength={500} placeholder="作廢原因" className="h-9 w-40 rounded-md border border-border px-2 text-xs" /><FormSubmitButton pendingChildren="作廢中…" pendingMessage="正在作廢待批次的平台推薦出款，請勿重複送出。" confirmDestructive confirmMessage="確認作廢這筆尚未批次的平台推薦出款？" className="h-9 rounded-md bg-cta px-3 text-xs font-semibold text-white hover:bg-cta-dark">記錄作廢</FormSubmitButton></form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </>
  );
}
