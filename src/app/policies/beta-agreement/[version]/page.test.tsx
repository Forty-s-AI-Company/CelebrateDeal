import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import BetaAgreementVersionPage, { generateMetadata, generateStaticParams } from "./page";
import { betaAgreementTextSha256 } from "@/lib/beta-agreement";
import { BETA_AGREEMENT_VERSION, betaAgreement } from "@/lib/beta-agreement-content";

describe("/policies/beta-agreement/[version] route", () => {
  it("pre-renders every archived version", () => {
    expect(generateStaticParams()).toContainEqual({ version: BETA_AGREEMENT_VERSION });
  });

  it("shows the full text and hash of the requested version without sign-in", async () => {
    const html = renderToStaticMarkup(await BetaAgreementVersionPage({ params: Promise.resolve({ version: BETA_AGREEMENT_VERSION }) }));
    const metadata = await generateMetadata({ params: Promise.resolve({ version: BETA_AGREEMENT_VERSION }) });

    expect(html).toContain(betaAgreement.title);
    expect(html).toContain(BETA_AGREEMENT_VERSION);
    expect(html).toContain(betaAgreementTextSha256());
    for (const section of betaAgreement.sections) {
      for (const item of section.items) expect(html).toContain(item.replace(/&/gu, "&amp;"));
    }
    expect(metadata.title).toContain(BETA_AGREEMENT_VERSION);
  });

  it("names the platform support mailbox in the current version and no personal address", async () => {
    const html = renderToStaticMarkup(await BetaAgreementVersionPage({ params: Promise.resolve({ version: BETA_AGREEMENT_VERSION }) }));
    expect(html).toContain("support@carry-digital-nomad.in.net");
    expect(html).not.toContain("@gmail.com");
  });

  it("answers 404 for an unknown version", async () => {
    await expect(BetaAgreementVersionPage({ params: Promise.resolve({ version: "beta-1999.01.01" }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/u);
    await expect(generateMetadata({ params: Promise.resolve({ version: "beta-1999.01.01" }) })).resolves.toEqual({});
  });
});
