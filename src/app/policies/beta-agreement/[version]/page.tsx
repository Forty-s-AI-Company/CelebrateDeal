import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BetaAgreementText } from "@/components/beta-agreement-text";
import { PublicPolicyShell } from "@/components/public-policy";
import { archivedBetaAgreement, betaAgreementArchive, betaAgreementContentSha256 } from "@/lib/beta-agreement-archive";
import { BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";

export function generateStaticParams() {
  return Object.keys(betaAgreementArchive).map((version) => ({ version }));
}

export async function generateMetadata({ params }: { params: Promise<{ version: string }> }): Promise<Metadata> {
  const { version } = await params;
  const agreement = archivedBetaAgreement(version);
  return agreement ? { title: `${agreement.title}（${agreement.version}）| CelebrateDeal`, description: agreement.summary } : {};
}

/**
 * Public full text of one archived version of the 封測合作協議: the link in the
 * consent copy e-mail points here so the reader sees the version they agreed
 * to, not the current one. No sign-in; nothing here records consent. An
 * unknown version is a 404.
 */
export default async function BetaAgreementVersionPage({ params }: { params: Promise<{ version: string }> }) {
  const { version } = await params;
  const agreement = archivedBetaAgreement(version);
  if (!agreement) notFound();
  const isCurrent = agreement.version === BETA_AGREEMENT_VERSION;
  return (
    <PublicPolicyShell>
      <article className="mx-auto max-w-3xl" aria-labelledby="beta-agreement-title">
        <div className="mb-6">
          <p className="text-sm font-semibold text-primary">政策與協助中心</p>
          <h1 id="beta-agreement-title" className="mt-2 text-3xl font-bold tracking-tight text-slate-950">{agreement.title}</h1>
          <p className="mt-3 text-base leading-7 text-slate-600">{agreement.summary}</p>
        </div>
        <dl className="grid gap-3 rounded-lg border border-border bg-white p-4 text-sm text-slate-700 sm:grid-cols-2">
          <div><dt className="font-semibold">版本</dt><dd className="mt-1">{agreement.version}{isCurrent ? "（目前版本）" : "（舊版本）"}</dd></div>
          <div><dt className="font-semibold">簽署方式</dt><dd className="mt-1">商家 owner 在後台閱讀全文後勾選同意</dd></div>
          <div className="sm:col-span-2"><dt className="font-semibold">全文 SHA-256</dt><dd className="mt-1 break-all font-mono text-xs" data-beta-agreement-sha256>{betaAgreementContentSha256(agreement)}</dd></div>
        </dl>
        <div className="mt-8 rounded-lg border border-border bg-white p-6 shadow-sm">
          <BetaAgreementText agreement={agreement} party={{ vendorName: null, accountEmail: null }} headingLevel={2} />
        </div>
      </article>
    </PublicPolicyShell>
  );
}
