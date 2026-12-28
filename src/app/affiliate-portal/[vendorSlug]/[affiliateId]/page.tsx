import {sellableLiveReadinessQuery,isSellableLiveReadinessCandidate} from "@/lib/sellable-live";
import {allowsLegacyAffiliateAttribution} from "@/lib/live-quota-policy";
import Link from "next/link";
import {getCanonicalAppUrl} from "@/lib/app-url";
import {ReferralShareControls} from "@/components/referral-share-controls";
import {notFound} from "next/navigation";
import {requireAuth} from "@/lib/auth";
import {getDb} from "@/lib/db";
import {formatCurrency,formatDateTime} from "@/lib/format";
import {getAffiliatePortalStatement} from "@/lib/affiliate-portal";
import {formatAffiliateCommissionSource} from "@/lib/affiliate-commission-source";

export default async function AffiliateStatement({params,searchParams}:{params:Promise<{vendorSlug:string;affiliateId:string}>;searchParams:Promise<{cursor?:string;liveCursor?:string}>}){
 const {vendorSlug,affiliateId}=await params;const query=await searchParams;
 const path=`/affiliate-portal/${encodeURIComponent(vendorSlug)}/${encodeURIComponent(affiliateId)}`;
 const auth=await requireAuth({nextPath:path});
 const vendor=await getDb().vendor.findUnique({where:{slug:vendorSlug},select:{id:true,enabledFeatureModules:true}});if(!vendor)notFound();
 const statement=await getAffiliatePortalStatement(getDb(),{userId:auth.user.id},vendor.id,affiliateId,query.cursor);if(!statement)notFound();
 // Offer only this tenant's existing public playback destinations. Each
 // destination retains the established merchant ?ref attribution flow.
 const liveCursor=query.liveCursor;
 if(liveCursor&&!/^[A-Za-z0-9_-]{1,160}$/u.test(liveCursor))notFound();
 const readiness=sellableLiveReadinessQuery(vendor.id);
 // Public playback rejects a live when any bound product is unavailable.
 const publicWhere={...readiness.where,products:{
   some:{vendorId:vendor.id,product:{is:{vendorId:vendor.id,isActive:true,fulfillmentTypeConfirmed:true}}},
   every:{vendorId:vendor.id,product:{is:{vendorId:vendor.id,isActive:true,fulfillmentTypeConfirmed:true}}},
 }};
 if(liveCursor&&!await getDb().live.findFirst({where:{...publicWhere,id:liveCursor},select:{id:true}}))notFound();
 const candidates=await getDb().live.findMany({...readiness,where:{...publicWhere,...(liveCursor?{id:{gt:liveCursor}}:{})},orderBy:{id:"asc"},take:21,select:{...readiness.select,id:true,slug:true,title:true,quotaPolicy:true}});
 const destinations=candidates.slice(0,20).filter(live=>isSellableLiveReadinessCandidate(live)&&allowsLegacyAffiliateAttribution(live.quotaPolicy));
 const nextLive=candidates.length>20?candidates[19]!.id:null;
 return <main className="mx-auto max-w-4xl p-6"><h1 className="text-2xl font-bold">{statement.affiliate.name}：佣金帳本</h1><p className="mt-3">佣金淨額包含退款與爭議回沖；實際出款仍由商家財務流程處理。</p>
 {vendor.enabledFeatureModules.includes("tax_remuneration") ? <Link className="mt-4 block min-h-11 underline" href={`${path}/remuneration`}>收款資料與佣金提領</Link> : null}
 {statement.requiresReconciliation?<p role="alert" className="mt-5">部分收入尚未完成帳本對帳，暫不顯示合計。</p>:<p className="mt-5 text-xl" aria-label="佣金帳本淨額">帳本淨額：{formatCurrency(statement.balanceCents??0)}</p>}
 {/* A partner who was switched off only comes back for unpaid commission; the links no longer earn. */}
 {statement.affiliate.isActive?<><p className="mt-4">推廣碼：{statement.affiliate.code}</p><section aria-label="商家推廣連結">{destinations.length?destinations.map(live=><div key={live.id}><Link className="block min-h-11 underline" href={`/live/${encodeURIComponent(live.slug)}?ref=${encodeURIComponent(statement.affiliate.code)}`} prefetch={false}>推廣：{live.title}</Link><ReferralShareControls title={live.title} referralUrl={`${getCanonicalAppUrl()}/live/${encodeURIComponent(live.slug)}?ref=${encodeURIComponent(statement.affiliate.code)}`}/></div>):<p>此頁沒有可推廣的公開場次。</p>}{nextLive?<Link className="block min-h-11 underline" href={`${path}?${new URLSearchParams({...query.cursor?{cursor:query.cursor}:{},liveCursor:nextLive})}`}>下一頁場次</Link>:null}</section></>:null}
 {/* Below md every row is a card, so no amount is cut off or needs sideways scrolling. */}
 <div className="mt-5 overflow-x-auto"><table className="block w-full text-left md:table">
  <caption className="block pb-2 text-left font-bold md:table-caption">佣金紀錄</caption>
  <thead className="hidden text-sm text-slate-600 md:table-header-group"><tr><th className="px-4 py-2 pl-0">月份</th><th className="px-4 py-2">來源</th><th className="px-4 py-2">狀態</th><th className="px-4 py-2">帳本淨額</th><th className="px-4 py-2 pr-0">歸因時間</th></tr></thead>
  <tbody className="grid gap-3 md:table-row-group">{statement.commissions.map(row=><tr key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 rounded-lg border border-border bg-white p-4 md:table-row md:rounded-none md:border-x-0 md:border-b-0 md:bg-transparent md:p-0">
   <td className="order-1 font-semibold md:border-t md:border-border md:px-4 md:py-3 md:pl-0 md:font-normal"><MobileLabel>月份</MobileLabel>{row.monthKey}{row.earnedMonthKey===row.monthKey?null:<span className="mt-1 block text-sm font-normal text-slate-600 md:min-w-40">付款月份 {row.earnedMonthKey}，入帳時該月已結算，併入 {row.monthKey}</span>}</td>
   <td className="order-3 [overflow-wrap:anywhere] md:min-w-40 md:border-t md:border-border md:px-4 md:py-3"><MobileLabel>來源</MobileLabel>{formatAffiliateCommissionSource(row.source)}</td>
   <td className="order-2 whitespace-nowrap text-right md:border-t md:border-border md:px-4 md:py-3 md:text-left"><MobileLabel>狀態</MobileLabel>{{pending:"待確認",approved:"已核准",locked:"結算中",paid:"已出款",void:"已作廢"}[row.status]}</td>
   <td className="order-4 whitespace-nowrap text-right font-semibold md:border-t md:border-border md:px-4 md:py-3 md:text-left md:font-normal"><MobileLabel>帳本淨額</MobileLabel>{row.balanceCents===null?"待對帳":formatCurrency(row.balanceCents)}</td>
   <td className="order-5 col-span-2 text-sm text-slate-600 md:border-t md:border-border md:px-4 md:py-3 md:pr-0 md:text-base md:text-inherit"><MobileLabel>歸因時間</MobileLabel>{formatDateTime(row.attributedAt)}</td>
  </tr>)}</tbody>
 </table></div>
 {statement.nextCursor?<Link className="mr-5 mt-5 inline-flex min-h-11 items-center underline" href={`${path}?cursor=${encodeURIComponent(statement.nextCursor)}`}>下一頁佣金</Link>:null}<Link className="mt-5 inline-flex min-h-11 items-center underline" href="/affiliate-portal">回到夥伴入口</Link></main>;
}

function MobileLabel({ children }: { children: string }) {
  return <span className="mr-2 text-xs font-normal text-slate-500 md:hidden">{children}</span>;
}
