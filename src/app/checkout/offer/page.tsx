import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { getDb } from "@/lib/db";
import { getCsrfToken } from "@/lib/csrf";
import { ADD_ON_ENDED_MESSAGE, ADD_ON_ENDED_TITLE, ADD_ON_PAYMENT_CONFIRMING_MESSAGE } from "@/lib/buyer-repay-copy";
import { sourceOrderAddOnHolds } from "@/lib/buyer-repay-guard";
import { resolveBuyerSupportGrant } from "@/lib/buyer-support-access";
import { resolvePaidOrderPostPurchaseOffer } from "@/lib/post-purchase-upsell-access";
import { UpsellOffer } from "@/app/checkout/upsell/upsell-offer";

export default async function CheckoutUpsellPage({ searchParams }: {
  searchParams: Promise<{ grant?: string | string[]; offer?: string | string[] }>;
}) {
  const query = await searchParams;
  if (typeof query.grant !== "string" || !/^[A-Za-z0-9_-]{1,191}$/u.test(query.grant)
    || (query.offer !== undefined && query.offer !== "upsell" && query.offer !== "downsell")) notFound();
  const grant = await resolveBuyerSupportGrant(getDb(), await cookies(), query.grant);
  if (!grant || grant.order.status !== "paid") notFound();
  // PAY-09: an earlier add-on for this order may have been paid; do not offer it again yet.
  const hold = (await sourceOrderAddOnHolds(getDb(), [{ vendorId: grant.vendorId, id: grant.orderId }], new Date())).get(grant.orderId);
  if (hold) return <main className="mx-auto max-w-xl px-4 py-12"><h1 className="text-2xl font-bold">{hold === "ended" ? ADD_ON_ENDED_TITLE : "加購付款結果確認中"}</h1><p className="mt-4 leading-7 text-slate-700">{hold === "ended" ? ADD_ON_ENDED_MESSAGE : ADD_ON_PAYMENT_CONFIRMING_MESSAGE}</p><Link className="mt-6 inline-block underline" href="/checkout/result">查看訂單與付款狀態</Link></main>;
  const kind = query.offer === "downsell" ? "downsell" : "upsell";
  const resolved = await resolvePaidOrderPostPurchaseOffer(getDb(), { vendorId: grant.vendorId, orderId: grant.orderId, kind });
  if (!resolved) return <main className="mx-auto max-w-xl px-4 py-12"><h1 className="text-2xl font-bold">目前沒有可用的加購方案</h1><Link className="mt-6 inline-block underline" href="/checkout/result">查看原訂單</Link></main>;
  return <UpsellOffer key={`${grant.id}:${kind}`} grantId={grant.id} vendorId={grant.vendorId}
    initialOffer={resolved.offer} csrfToken={await getCsrfToken()} />;
}
