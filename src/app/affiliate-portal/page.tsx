import Link from "next/link";
import {notFound} from "next/navigation";
import {requireAuth} from "@/lib/auth";
import {getDb} from "@/lib/db";
import {listAffiliatePortalAccess} from "@/lib/affiliate-portal";
import {CourseEarningsCard} from "@/components/course-earnings-view";
import {captureOperationalError} from "@/lib/monitoring";
import {listPartnerCourseAccounts,readCourseEarningsCardTotals} from "@/lib/course-earnings-access";
import {FormSubmitButton} from "@/components/form-submit-button";
import { logoutAction } from "@/app/actions/auth-security-actions";
import {CSRF_FIELD_NAME,getCsrfToken} from "@/lib/csrf";
import {platformReferralPagePath} from "@/lib/platform-referral-paths";
/** A failed read hides the cards instead of failing the portal home. */
async function partnerCourseCards(userId:string){
 try{
  const cards=await Promise.all((await listPartnerCourseAccounts(getDb(),{userId})).map(async account=>({account,totals:await readCourseEarningsCardTotals(getDb(),account)})));
  return cards.flatMap(({account,totals})=>totals?[{account,totals}]:[]);
 }catch(error){captureOperationalError(error,{source:"affiliate-portal",operation:"course-earnings-card"},{level:"warning"});return [];}
}
export default async function AffiliatePortalIndex({searchParams}:{searchParams:Promise<{cursor?:string}>}){
 const auth=await requireAuth({nextPath:"/affiliate-portal"});const query=await searchParams;
 const access=await listAffiliatePortalAccess(getDb(),{userId:auth.user.id},query.cursor);if(!access)notFound();
 // A partner has no merchant back office to return to; offer sign-out instead.
 const logoutCsrf=auth.partnerPortalOnly?await getCsrfToken():null;
 // A22-07: a partner has no dashboard, so the course share card is here.
 const courseCards=await partnerCourseCards(auth.user.id);
 // A student with only course earnings has nothing missing: the ledger note is for partners who see nothing at all.
 const hasLedgers=access.entries.length>0;
 return <main className="mx-auto max-w-3xl p-6"><h1 className="text-2xl font-bold">夥伴入口</h1>{courseCards.length?<div className="mt-4 grid gap-3">{courseCards.map(({account,totals})=><CourseEarningsCard key={account.vendorId} href={`/affiliate-portal/course-earnings/${encodeURIComponent(account.vendorSlug)}`} vendorName={account.vendorName} totals={totals}/>)}</div>:null}{hasLedgers||!courseCards.length?<p className="mt-3">查看已獲授權的推廣夥伴帳本與分享連結。</p>:null}{!hasLedgers?(courseCards.length?null:<p className="mt-6">尚未取得入口授權，請聯絡商家管理員。</p>):<ul className="mt-6 grid gap-3">{access.entries.map(item=><li key={`${item.vendorSlug}-${item.affiliateId}`}><Link className="block min-h-11 rounded-xl border bg-white p-4" href={`/affiliate-portal/${encodeURIComponent(item.vendorSlug)}/${encodeURIComponent(item.affiliateId)}`}>{item.vendorName} · {item.affiliateName}</Link></li>)}</ul>}{access.nextCursor?<Link className="mt-5 inline-block min-h-11 underline" href={`/affiliate-portal?cursor=${encodeURIComponent(access.nextCursor)}`}>下一頁夥伴</Link>:null}<p className="mt-6"><Link className="inline-flex min-h-11 items-center font-semibold text-primary underline" href={platformReferralPagePath(auth)}>推薦 CelebrateDeal 給朋友</Link></p>{logoutCsrf
  ?<form action={logoutAction} className="mt-6 ml-5 inline-block"><input type="hidden" name={CSRF_FIELD_NAME} value={logoutCsrf}/><FormSubmitButton pendingChildren="登出中…" pendingMessage="正在登出，請稍候。" className="min-h-11 underline">登出</FormSubmitButton></form>
  :<Link className="mt-6 ml-5 inline-block min-h-11 underline" href="/dashboard">回到帳號</Link>}</main>;
}
