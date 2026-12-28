import { formatAffiliateRemuneration } from "@/lib/affiliate-remuneration-format";
import Link from "next/link";
import { recordAffiliatePayoutOutcomeAction } from "@/app/actions";
import { CsrfField } from "@/components/csrf-field";
import { CommissionVoidNotices } from "@/components/billing/commission-void-notices";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { listCommissionVoidNotices } from "@/lib/affiliate-commission-void-notices";
import { requireVendorFinance } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { formatAffiliateCommissionLevel } from "@/lib/affiliate-commission-source";
import { commissionDeductionsAfterPayment, commissionRowBalances, commissionStatusBalance } from "@/lib/affiliate-commission-balances";
import { AFFILIATE_PAYOUTS_DISABLED_MESSAGE, affiliatePayoutsDisabled } from "@/lib/affiliate-payout-switch";
import { StepUpMfaNotice } from "@/components/step-up-mfa-notice";
import { recentMfaStatus } from "@/lib/recent-mfa";
import { isZeroAffiliatePayout, zeroAffiliatePayoutState, type ZeroAffiliatePayoutState } from "@/lib/affiliate-payout-accounting";

const COMMISSION_PAGE_SIZE = 50;

function commissionPageHref(page: number) {
  return `/affiliates/commissions?page=${page}#commission-list`;
}

function statusTone(status: string) {
  if (status === "paid" || status === "approved") return "green" as const;
  if (status === "pending") return "orange" as const;
  return "gray" as const;
}

const payoutErrorMessages: Record<string, string> = {
  conflict: "這筆聯盟月結已被其他操作更新，請重新整理後再試一次。",
  invalid_payout: "聯盟月結操作資料不完整，請重新整理後再試一次。",
  transfer_answer_required: "結案沒有執行：扣繳試算已匯出，請先選擇「沒有轉帳」或「已經轉帳」再結案。",
  reason_too_long: "結案沒有執行：結案說明太長，請縮短到 400 個字以內再送出。",
  payouts_disabled: AFFILIATE_PAYOUTS_DISABLED_MESSAGE,
};

const zeroPayoutBlockedMessages = {
  amount_unknown: "這期有佣金的金額尚待確認，目前不能結案，也請先不要轉帳。請聯絡平台客服確認這筆佣金；平台處理後會自動結案，或在這裡出現結案按鈕。",
  unsettled_commission: "這期已結算的佣金都已沖回，但同月份還有尚未結算的佣金，目前不能結案，也請先不要轉帳。那些佣金被作廢或全數沖回後，系統會自動結案，或在這裡出現結案按鈕；如需處理，請聯絡平台客服。",
} as const;

/** A19-03: a payout of 0 is never a transfer. The page and the action read the same state. */
function ZeroPayoutClose({ payoutId, state, exportedNetCents }: { payoutId: string; state: ZeroAffiliatePayoutState; exportedNetCents: number | null }) {
  if (state === "amount_unknown" || state === "unsettled_commission") {
    return <p role="status" className="text-sm text-amber-900 md:col-span-3">{zeroPayoutBlockedMessages[state]}</p>;
  }
  const exported = state === "exported_quote";
  return (
    <form action={recordAffiliatePayoutOutcomeAction} className="flex flex-wrap items-center gap-2 md:col-span-3">
      <CsrfField />
      <input type="hidden" name="id" value={payoutId} />
      <input type="hidden" name="status" value="void" />
      {exported ? (
        <fieldset className="grid w-full gap-2 text-sm text-slate-700">
          <legend className="font-semibold text-amber-900">扣繳試算已匯出後，這期佣金才全數沖回。請確認是否已經轉帳。</legend>
          <p><span className="font-semibold">還沒轉帳：</span>請不要再轉帳，直接結案。</p>
          <p><span className="font-semibold">已經轉帳{exportedNetCents === null ? "" : `（匯出的實領金額 ${formatAffiliateRemuneration(exportedNetCents)}）`}：</span>系統不會把已沖回的佣金記為已付款。</p>
          <p>請保留轉帳證明，自行與推廣者協調退回，再於說明填寫轉帳日期、金額與編號後結案。</p>
          <label className="flex min-h-11 items-center gap-2"><input type="radio" name="exportedTransfer" value="not_transferred" required /> 沒有轉帳</label>
          <label className="flex min-h-11 items-center gap-2"><input type="radio" name="exportedTransfer" value="transferred" required /> 已經轉帳</label>
          <input name="reason" required maxLength={400} placeholder="結案說明" aria-label="結案說明" className="h-11 w-full rounded-md border border-border px-2 text-sm" />
        </fieldset>
      ) : (
        <>
          <input type="hidden" name="reason" value="這期沒有應付款項，商家結案。" />
          <p className="text-sm text-slate-600">這期佣金已全數沖回，沒有應付款項，不需要轉帳。</p>
        </>
      )}
      <FormSubmitButton
        confirmMessage={exported ? "確認結案？結案後無法復原。請確認「沒有轉帳／已經轉帳」選得正確。" : "確認結案這期聯盟月結？結案後無法復原。"}
        pendingChildren="結案中…"
        pendingMessage="正在結案這期聯盟月結，請勿重複送出。"
        className="min-h-11 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
      >{exported ? "確認並結案" : "結案（無應付款項）"}</FormSubmitButton>
    </form>
  );
}

export default async function AffiliateCommissionsPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; page?: string; success?: string }>;
}) {
  const { vendor, user, session } = await requireVendorFinance("/affiliates/commissions");
  const query = await searchParams;
  // F-052: the platform switch is read on the server; the action re-checks it.
  const payoutsDisabled = affiliatePayoutsDisabled();
  const commissionCount = await getDb().affiliateCommission.count({ where: { vendorId: vendor.id } });
  const pageCount = Math.max(1, Math.ceil(commissionCount / COMMISSION_PAGE_SIZE));
  const page = Math.min(pageCount, Math.max(1, Number.parseInt(query?.page ?? "1", 10) || 1));
  const [commissions, payouts, payoutPolicy, snapshots, awaitingPayment, pending] = await Promise.all([
    getDb().affiliateCommission.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ attributedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * COMMISSION_PAGE_SIZE,
      take: COMMISSION_PAGE_SIZE,
      include: { affiliate: true },
    }),
    getDb().affiliatePayout.findMany({
      where: { vendorId: vendor.id },
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      include: { affiliate: true },
    }),
    getDb().merchantAffiliatePayoutPolicy.findUnique({ where: { vendorId: vendor.id }, select: { enabled: true } }),
    getDb().affiliateRemunerationSnapshot.findMany({
      where: { vendorId: vendor.id, payout: { status: "pending" } },
      orderBy: { revision: "desc" },
      select: { id: true, payoutId: true, status: true, netPayoutAmountCents: true },
    }),
    // Booked into a month and not yet paid: `locked` (settlement lock), plus legacy `approved` rows.
    commissionStatusBalance(getDb(), vendor.id, ["approved", "locked"]),
    commissionStatusBalance(getDb(), vendor.id, ["pending"]),
  ]);
  const balances = await commissionRowBalances(getDb(), vendor.id, commissions);
  const deductions = await commissionDeductionsAfterPayment(getDb(), vendor.id, commissions);
  const voidNotices = await listCommissionVoidNotices(getDb(), vendor.id);
  const unknownCount = awaitingPayment.missingCount + pending.missingCount;

  // Zero payouts left open: rare, so each one is checked on its own.
  const zeroStates = new Map<string, ZeroAffiliatePayoutState>();
  for (const payout of payouts) {
    if (payout.status !== "pending" || payout.vendorId !== vendor.id || payout.payoutItemId !== null || !isZeroAffiliatePayout(payout)) continue;
    zeroStates.set(payout.id, await zeroAffiliatePayoutState(getDb(), payout));
  }

  // The step-up hint only matters when there is a payout outcome to record.
  const hasPendingPayout = payouts.some((payout) => payout.status === "pending");
  // Withholding snapshots (and the payout policy) need both merchant modules.
  const enabledModules: readonly string[] = vendor.enabledFeatureModules ?? [];
  const remunerationModulesEnabled = ["affiliate_program", "tax_remuneration"].every((feature) => enabledModules.includes(feature));

  return (
    <>
      <PageHeader
        title="佣金結算"
        description="依活動、商品與推廣碼追蹤佣金，並與平台交易服務費分開列帳。"
      />

      <CommissionVoidNotices notices={voidNotices} />

      {payoutsDisabled ? (
        <p className="mb-6 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
          {AFFILIATE_PAYOUTS_DISABLED_MESSAGE}
        </p>
      ) : null}
      {hasPendingPayout ? (
        <div className="mb-6">
          <StepUpMfaNotice status={recentMfaStatus({ user, session })} nextPath="/affiliates/commissions" operation="記錄聯盟出款或作廢月結" />
        </div>
      ) : null}

      {query?.success === "saved" && !query.error ? (
        <p className="mb-6 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800" role="status">
          已儲存，這期聯盟月結的狀態已更新。
        </p>
      ) : null}
      {query?.error && payoutErrorMessages[query.error] ? (
        <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {payoutErrorMessages[query.error]}
        </p>
      ) : null}

      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Card className="bg-gradient-to-br from-white to-blue-50">
          <p className="text-sm font-medium text-slate-500">已進月結、待付款</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(awaitingPayment.balanceCents)}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-orange-50">
          <p className="text-sm font-medium text-slate-500">待審佣金</p>
          <p className="mt-2 text-3xl font-bold text-orange-700">{formatCurrency(pending.balanceCents)}</p>
        </Card>
        <Card>
          <p className="text-sm font-medium text-slate-500">月結筆數</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{payouts.length}</p>
        </Card>
      </div>
      <p className="-mt-3 mb-6 text-sm text-slate-600">
        佣金金額是扣除退款、拒付與作廢後的目前餘額。爭議處理中的金額仍算在內，處理完才會付款。
        {unknownCount > 0 ? <span className="text-amber-900"> 另有 {unknownCount} 筆佣金的金額尚待確認，沒有算進上面的合計，請聯絡平台客服。</span> : null}
      </p>

      {commissionCount === 0 ? (
        <EmptyState title="尚無分潤資料" description="當推廣連結帶來訂單後，系統會在這裡累積佣金並進入月結。" />
      ) : (
        <Card className="overflow-hidden p-0">
            <div id="commission-list" className="scroll-mt-6 border-b border-border px-5 py-4">
              <h2 className="text-lg font-semibold text-slate-950">佣金明細</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1160px] text-sm">
                <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-5 py-3">推廣者</th>
                    <th className="px-5 py-3">推廣碼</th>
                    <th className="px-5 py-3">層級</th>
                    <th className="px-5 py-3">訂單</th>
                    <th className="px-5 py-3">分潤基礎金額</th>
                    <th className="px-5 py-3">參考淨額</th>
                    <th className="px-5 py-3">比例</th>
                    <th className="px-5 py-3">佣金</th>
                    <th className="px-5 py-3">狀態</th>
                    <th className="px-5 py-3">歸因時間</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {commissions.map((commission) => {
                    const commissionBaseAmountCents = commission.commissionBaseAmountCents ?? commission.orderAmountCents;
                    const netReferenceAmountCents = commission.netReferenceAmountCents ?? 0;
                    const balanceCents = balances.get(commission.id) ?? null;
                    const deductedCents = deductions.get(commission.id);
                    return (
                      <tr key={commission.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-4">
                        {commission.affiliate ? (
                          <Link href={`/affiliates/${commission.affiliate.id}`} className="font-semibold text-primary hover:underline">
                            {commission.affiliate.name}
                          </Link>
                        ) : (
                          <span className="text-slate-500">未綁定</span>
                        )}
                      </td>
                      <td className="px-5 py-4 font-mono text-slate-700">{commission.referralCode ?? "-"}</td>
                      <td className="whitespace-nowrap px-5 py-4 text-slate-700" data-testid="commission-level">{formatAffiliateCommissionLevel(commission.merchantLevel)}</td>
                      <td className="px-5 py-4">{commission.orderNumber ?? "-"}</td>
                      <td className="px-5 py-4">{formatCurrency(commissionBaseAmountCents)}</td>
                      <td className="px-5 py-4">
                        <span>{formatCurrency(netReferenceAmountCents)}</span>
                        <span className="mt-1 block text-xs text-slate-500">扣服務費／退款後，僅供對照</span>
                      </td>
                      <td className="px-5 py-4">{commission.commissionRateBps / 100}%</td>
                      <td className="px-5 py-4 font-bold text-slate-950">
                        {balanceCents === null ? "尚待確認" : formatCurrency(balanceCents)}
                        {balanceCents !== commission.commissionAmountCents ? (
                          <span className="mt-1 block text-xs font-normal text-slate-500">原始 {formatCurrency(commission.commissionAmountCents)}</span>
                        ) : null}
                        {deductedCents ? (
                          <span className="mt-1 block text-xs font-normal text-amber-900">付款後扣回 {formatCurrency(deductedCents)}</span>
                        ) : null}
                      </td>
                      <td className="px-5 py-4"><Badge tone={statusTone(commission.status)}>{statusLabel("finance", commission.status)}</Badge></td>
                      <td className="px-5 py-4 text-slate-500">{formatDateTime(commission.attributedAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {pageCount > 1 ? (
              <nav aria-label="佣金明細分頁" className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 text-sm text-slate-600">
                <span>第 {page} / {pageCount} 頁，共 {commissionCount} 筆</span>
                <span className="flex gap-2">
                  {page > 1 ? <Link href={commissionPageHref(page - 1)} className="inline-flex min-h-11 items-center rounded-md border border-border px-4 font-semibold hover:bg-slate-50">上一頁</Link> : null}
                  {page < pageCount ? <Link href={commissionPageHref(page + 1)} className="inline-flex min-h-11 items-center rounded-md border border-border px-4 font-semibold hover:bg-slate-50">下一頁</Link> : null}
                </span>
              </nav>
            ) : null}
        </Card>
      )}

      {payouts.length === 0 ? (
        <div className="mt-6"><EmptyState title="尚無分潤月結" description="佣金進入鎖帳後，系統會依推廣者與月份建立可追蹤的出款。" /></div>
      ) : (
          <Card className="mt-6">
            <h2 className="text-lg font-semibold text-slate-950">分潤月結</h2>
            <div className="mt-4 grid gap-3">
              {payouts.map((payout) => {
                const snapshot = snapshots.find((item) => item.payoutId === payout.id);
                // F-052: paid always needs an enabled policy and an exported
                // withholding snapshot; there is no unenrolled manual path.
                const canRecordPayment = !payoutsDisabled && Boolean(payoutPolicy?.enabled && snapshot?.status === "exported");
                return (
                <div key={payout.id} className="grid gap-3 rounded-lg border border-border p-4 md:grid-cols-[1fr_auto_auto] md:items-center">
                  <div>
                    <p className="font-semibold text-slate-950">{payout.monthKey} · {payout.affiliate?.name ?? "未綁定推廣者"}</p>
                    <p className="mt-1 text-sm text-slate-500">調整 {formatCurrency(payout.adjustmentAmountCents)}</p>
                    {payout.paidNetAmountCents != null ? <p className="mt-1 text-sm">已記錄實領金額：{formatAffiliateRemuneration(payout.paidNetAmountCents)}</p> : null}
                    <p className="mt-1 text-xs text-slate-500">出款編號：{payout.outcomeReference ?? "未記錄"}</p>
                    <p className="mt-1 text-xs text-slate-500">付款備註／作廢原因：{payout.outcomeReason ?? "未記錄"}</p>
                    <Link href={`/affiliates/commissions/${encodeURIComponent(payout.id)}`} className="mt-1 inline-flex min-h-11 items-center text-sm font-semibold text-primary hover:underline">
                      查看帳目與出款明細
                    </Link>
                  </div>
                  <div className="flex items-center gap-3">
                    <Badge tone={statusTone(payout.status)}>{statusLabel("finance", payout.status)}</Badge>
                    {payout.heldAmountCents > 0 ? <p role="status">爭議暫扣：{formatCurrency(payout.heldAmountCents)}</p> : null}
                    <p className="text-lg font-bold text-slate-950">{formatCurrency(Math.max(0, payout.finalAmountCents - payout.heldAmountCents))}</p>
                  </div>
                  {payout.status === "pending"
                    && payout.vendorId === vendor.id
                    && payout.payoutItemId === null
                    && payout.heldAmountCents === 0
                    && payout.finalAmountCents > 0
                    && payout.finalAmountCents === payout.commissionAmountCents + payout.adjustmentAmountCents ? (
                    <div className="grid gap-2 md:col-span-3">
                      <p className="text-sm text-slate-600">商家完成自行付款後，請留下人工出款編號與付款備註；若作廢，系統會沖回尚未支付的佣金並同步更新聯盟月結狀態。</p>
                      <div className="flex flex-wrap gap-2">
                        {canRecordPayment ? <form action={recordAffiliatePayoutOutcomeAction} className="flex flex-wrap items-end gap-2">
                          <CsrfField />
                          <input type="hidden" name="id" value={payout.id} />
                          <input type="hidden" name="status" value="paid" />
                          {snapshot ? <>
                            <input type="hidden" name="remunerationSnapshotId" value={snapshot.id} />
                            <input type="hidden" name="paidNetAmountCents" value={snapshot.netPayoutAmountCents} />
                            <label className="text-sm"><input type="checkbox" name="paidNetConfirmed" required /> 確認已實際支付實領金額 {formatAffiliateRemuneration(snapshot.netPayoutAmountCents)}</label>
                          </> : null}
                          <input name="outcomeReference" required maxLength={200} placeholder="人工出款編號" aria-label="人工出款編號" className="h-11 w-40 rounded-md border border-border px-2 text-sm" />
                          <input name="reason" required maxLength={500} placeholder="付款備註" aria-label="付款備註" className="h-11 w-32 rounded-md border border-border px-2 text-sm" />
                          <FormSubmitButton
                            pendingChildren="記錄中…"
                            pendingMessage="正在記錄聯盟出款結果，請勿重複送出。"
                            confirmMessage="確認已經把這期佣金付給推廣者，並標記為已付款？標記後無法復原。如果還沒付款，請按取消。"
                            className="min-h-11 rounded-md bg-emerald-700 px-4 text-sm font-semibold text-white hover:bg-emerald-800"
                          >標記已付款</FormSubmitButton>
                        </form> : payoutsDisabled ? <p className="text-sm text-amber-900">平台暫停聯盟出款，無法標記已付款。</p>
                          : !remunerationModulesEnabled ? <p className="text-sm text-slate-700">記錄付款需要扣繳快照：請由商家 Owner 在<Link href="/settings/features" className="text-primary underline">功能模組</Link>開啟「團隊分銷與推廣夥伴」與「勞報單與稅務出款」，再設定提領政策。</p>
                          : !payoutPolicy?.enabled ? <Link href="/affiliates/payout-policy" className="text-sm text-primary">請先啟用提領政策，並完成扣繳快照簽署與匯出，再記錄付款</Link>
                          : <Link href={`/affiliates/${payout.affiliateId}/remuneration`} className="text-sm text-primary">請先完成報酬簽署與匯出，再記錄付款</Link>}
                        <form action={recordAffiliatePayoutOutcomeAction} className="flex flex-wrap items-end gap-2">
                          <CsrfField />
                          <input type="hidden" name="id" value={payout.id} />
                          <input type="hidden" name="status" value="void" />
                          <input name="reason" required maxLength={500} placeholder="作廢原因" aria-label="作廢原因" className="h-11 w-32 rounded-md border border-border px-2 text-sm" />
                          <FormSubmitButton
                            pendingChildren="沖回中…"
                            pendingMessage="正在作廢月結並沖回佣金，請勿重複送出。"
                            confirmDestructive
                            confirmMessage="確認作廢這期月結？推廣者這期佣金會歸零，無法復原。如果已經付款，請按取消。"
                            className="min-h-11 rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                          >標記作廢並沖回佣金</FormSubmitButton>
                          <p className="w-full text-xs text-red-700">作廢會讓推廣者這期佣金歸零，若已實際付款請勿作廢。</p>
                        </form>
                      </div>
                    </div>
                  ) : null}
                  {zeroStates.has(payout.id) ? (
                    <ZeroPayoutClose
                      payoutId={payout.id}
                      state={zeroStates.get(payout.id)!}
                      exportedNetCents={snapshots.find((item) => item.payoutId === payout.id && item.status === "exported")?.netPayoutAmountCents ?? null}
                    />
                  ) : null}
                </div>
              ); })}
            </div>
          </Card>
      )}
    </>
  );
}
