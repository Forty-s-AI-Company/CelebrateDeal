import { Ban, CheckCircle2, Clock3, Coins, Gift, RotateCcw, Store, Users } from "lucide-react";
import { claimPlatformReferralCodeAction } from "@/app/actions/platform-referral-actions";
import { CopyLinkButton } from "@/components/copy-link-button";
import { CsrfField } from "@/components/csrf-field";
import { Badge, type BadgeTone } from "@/components/ds/badge";
import { EmptyState } from "@/components/ds/empty-state";
import { SectionCard } from "@/components/ds/section-card";
import { StatTile, StatTileGrid } from "@/components/ds/stat-tile";
import { PageHeader, SubmitButton } from "@/components/ui";
import { formatCurrency, formatTwd } from "@/lib/format";
import { formatReferralCommissionRate } from "@/lib/platform-referral-program";
import {
  PLATFORM_REFERRAL_DETAIL_LIMIT,
  PLATFORM_REFERRAL_TOTALS_CURRENCY,
  type PlatformReferralCommissionDisplayStatus,
  type PlatformReferralDashboard,
} from "@/lib/platform-referral-self-serve";

const STATUS_LABELS: Record<PlatformReferralCommissionDisplayStatus, string> = {
  recorded: "已記帳，尚未撥款",
  processing: "撥款處理中",
  paid: "已撥款",
  reversed: "已沖回",
};

const STATUS_TONES: Record<PlatformReferralCommissionDisplayStatus, BadgeTone> = {
  recorded: "blue",
  processing: "orange",
  paid: "green",
  reversed: "gray",
};

function monthLabel(monthKey: string) {
  const [year, month] = monthKey.split("-");
  return year && month ? `${year} 年 ${Number(month)} 月` : monthKey;
}

/** The referral link the user shares; /r/<code> records a click and opens the plan page. */
export function platformReferralLink(appUrl: string, code: string) {
  return new URL(`/r/${encodeURIComponent(code)}`, appUrl).toString();
}

function ReferralLinkSection({ dashboard, appUrl }: { dashboard: PlatformReferralDashboard; appUrl: string }) {
  const code = dashboard.code;
  if (!code) {
    return (
      <SectionCard title="我的推薦連結" description="每個帳號有一組專屬推薦連結，取得後會一直是同一組。">
        <form action={claimPlatformReferralCodeAction} className="grid gap-3">
          <CsrfField />
          <p className="text-sm leading-6 text-slate-700">按下按鈕後，系統會為你建立推薦連結。連結裡只有隨機代碼，不含你的姓名或 Email；朋友在方案頁只會看到推薦碼，看不到你的姓名。</p>
          <div>
            <SubmitButton pendingChildren="建立中…" pendingMessage="正在建立你的推薦連結，請勿重複送出。">取得我的推薦連結</SubmitButton>
          </div>
        </form>
      </SectionCard>
    );
  }

  if (!code.isActive) {
    return (
      <SectionCard title="我的推薦連結">
        <p className="flex items-start gap-2 text-sm leading-6 text-slate-700">
          <Ban className="mt-0.5 size-4 shrink-0 text-slate-500" aria-hidden="true" />
          你的推薦連結已停用，朋友點擊後不會記錄推薦。若有疑問，請聯絡客服。
        </p>
      </SectionCard>
    );
  }

  const link = platformReferralLink(appUrl, code.code);
  const rate = formatReferralCommissionRate(code.commissionRateBps);
  return (
    <SectionCard title="我的推薦連結" description="把這個連結傳給朋友。朋友點擊後 30 天內，在同一個瀏覽器註冊或登入，並為自己的商家第一次選購付費方案，就會記錄你是推薦人。">
      <div className="grid gap-4">
        <div className="grid gap-2">
          <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 font-mono text-sm text-slate-900 [overflow-wrap:anywhere]" data-testid="platform-referral-link">{link}</p>
          <div><CopyLinkButton value={link} successMessage="已複製推薦連結到剪貼簿。" /></div>
        </div>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-600">推薦碼</dt>
            <dd className="mt-0.5 font-mono font-semibold text-slate-950">{code.code}</dd>
          </div>
          <div>
            <dt className="text-slate-600">目前佣金比例</dt>
            <dd className="mt-0.5 font-semibold tabular-nums text-slate-950">{rate}</dd>
          </div>
        </dl>
        <p className="text-sm leading-6 text-slate-600">
          朋友第一次成功付款時，佣金＝方案費用 × {rate}。之後朋友每個月付月費，你每個月都會再拿到一筆佣金（月費 × {rate}），只要朋友持續付月費就持續計算；超量使用費、服務費與稅金不計入。已經付費過的商家、之後換方案不算新的推薦。朋友退款或信用卡拒付時，那一筆佣金會跟著扣回。你自己，或你在對方商家擔任擁有者、管理員、會計時購買，都不算推薦。
        </p>
      </div>
    </SectionCard>
  );
}

function CommissionDetails({ dashboard }: { dashboard: PlatformReferralDashboard }) {
  if (dashboard.rows.length === 0) {
    return (
      <SectionCard title="佣金明細">
        <EmptyState variant="plain" icon={Coins} headingLevel={3} title="還沒有佣金" description="朋友透過你的連結完成第一次付款後，這裡會列出每一筆佣金。" />
      </SectionCard>
    );
  }
  const truncated = dashboard.commissionCount > dashboard.rows.length;
  return (
    <SectionCard
      title="佣金明細"
      description={truncated ? `顯示最近 ${PLATFORM_REFERRAL_DETAIL_LIMIT} 筆，共 ${dashboard.commissionCount} 筆；上方累計包含全部。` : "依付款時間由新到舊排列。"}
      contentClassName="-mx-5 -mb-5"
    >
      <table className="w-full text-sm">
        <caption className="sr-only">佣金明細：月份、金額與狀態</caption>
        <thead className="bg-slate-50 text-left text-xs text-slate-600">
          <tr>
            <th scope="col" className="px-5 py-3 font-semibold">月份</th>
            <th scope="col" className="px-5 py-3 text-right font-semibold">金額</th>
            <th scope="col" className="px-5 py-3 font-semibold">狀態</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {dashboard.rows.map((row) => (
            <tr key={row.id}>
              <td className="px-5 py-3 text-slate-900">
                {/* The month whose fee earned it: January's fee is paid in February (review NIT-1). */}
                {monthLabel(row.serviceMonthKey)}
                <span className="block text-xs text-slate-600">{row.kind === "renewal" ? "這個月的月費" : "第一次付款"}</span>
              </td>
              <td className="px-5 py-3 text-right tabular-nums">
                <span className="font-semibold text-slate-950">{formatCurrency(row.status === "reversed" ? row.originalCents : row.netCents, row.currency)}</span>
                {row.currency !== PLATFORM_REFERRAL_TOTALS_CURRENCY ? <span className="block text-xs text-slate-600">非台幣，未計入上方累計</span> : null}
                {row.partiallyReversed ? (
                  <span className="block text-xs text-slate-600">原 {formatCurrency(row.originalCents, row.currency)}，已扣回 {formatCurrency(row.reversedCents, row.currency)}</span>
                ) : null}
              </td>
              <td className="px-5 py-3">
                <span className="flex flex-wrap gap-1">
                  <Badge tone={STATUS_TONES[row.status]} size="sm">{STATUS_LABELS[row.status]}</Badge>
                  {row.disputeOpen ? <Badge tone="orange" size="sm">拒付處理中</Badge> : null}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </SectionCard>
  );
}

export function PlatformReferralProgramView({
  dashboard,
  appUrl,
  status,
}: {
  dashboard: PlatformReferralDashboard;
  appUrl: string;
  status?: string;
}) {
  const { totals } = dashboard;
  return (
    <div className="mx-auto grid max-w-5xl gap-5">
      <PageHeader
        title="推薦朋友"
        description="把 CelebrateDeal 推薦給需要直播或網路研討會銷售的朋友。朋友透過你的連結第一次購買付費方案並完成付款，系統會記下你的推薦佣金；之後朋友每月付月費，你也都有佣金。"
      />
      {status === "code_ready" && dashboard.code?.isActive ? (
        <p role="status" className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-800">
          <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />你的推薦連結已準備好，可以複製分享了。
        </p>
      ) : null}
      <p className="flex items-start gap-2 rounded-lg border border-blue-200 bg-primary-soft px-4 py-3 text-sm leading-6 text-blue-900">
        <Gift className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          目前佣金只記帳。是否撥款與撥款方式，平台確認後會另行公告，正式撥款前會請你同意推薦條款。
          朋友每個月付月費，你每個月都會拿到一筆佣金。
        </span>
      </p>
      <ReferralLinkSection dashboard={dashboard} appUrl={appUrl} />
      <section aria-labelledby="platform-referral-results-title" className="grid gap-3">
        <h2 id="platform-referral-results-title" className="text-base font-semibold text-slate-950">推薦成績</h2>
        <StatTileGrid label="推薦人數" className="md:grid-cols-2 xl:grid-cols-2">
          <StatTile label="透過連結選方案的商家" value={String(dashboard.referredVendorCount)} icon={Users} tone="blue" hint="同一個商家只算一次" />
          <StatTile label="已付款的商家" value={String(dashboard.paidVendorCount)} icon={Store} tone="teal" hint="已付款且佣金沒有全數退款、拒付或作廢" />
        </StatTileGrid>
        <StatTileGrid label="佣金累計（台幣）" className="md:grid-cols-4 xl:grid-cols-4">
          <StatTile label="已記帳，尚未撥款" value={formatTwd(totals.recorded)} icon={Coins} tone="blue" />
          <StatTile label="撥款處理中" value={formatTwd(totals.processing)} icon={Clock3} tone="amber" />
          <StatTile label="已撥款" value={formatTwd(totals.paid)} icon={CheckCircle2} tone="teal" />
          <StatTile label="已沖回" value={formatTwd(totals.reversed)} icon={RotateCcw} tone="slate" hint="退款、拒付或作廢扣回的金額" />
        </StatTileGrid>
        {dashboard.otherCurrencyCommissionCount > 0 ? (
          <p className="text-xs leading-5 text-slate-600">累計只加總台幣佣金；另有 {dashboard.otherCurrencyCommissionCount} 筆其他幣別的佣金沒有計入，請看下方明細。</p>
        ) : null}
      </section>
      <CommissionDetails dashboard={dashboard} />
      <p className="text-xs leading-5 text-slate-600">
        為保護朋友的隱私，這裡不顯示被推薦人的姓名、Email 或電話。
      </p>
    </div>
  );
}
