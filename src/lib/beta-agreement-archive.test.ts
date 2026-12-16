import { describe, expect, it } from "vitest";
import { archivedBetaAgreement, betaAgreementArchive, betaAgreementContentSha256 } from "@/lib/beta-agreement-archive";
import { betaAgreementTextSha256 } from "@/lib/beta-agreement";
import { BETA_AGREEMENT_VERSION, betaAgreement } from "@/lib/beta-agreement-content";

describe("封測合作協議 version archive", () => {
  it("holds the current version, word for word", () => {
    // When BETA_AGREEMENT_VERSION changes: copy the OLD text into the archive as a
    // new frozen object first, then add the new version; this test fails otherwise.
    const archived = archivedBetaAgreement(BETA_AGREEMENT_VERSION);
    expect(archived).not.toBeNull();
    expect(archived).toEqual(JSON.parse(JSON.stringify(betaAgreement)));
    expect(betaAgreementContentSha256(archived!)).toBe(betaAgreementTextSha256());
  });

  it("keeps every archived entry under its own version string", () => {
    for (const [key, agreement] of Object.entries(betaAgreementArchive)) {
      expect(agreement.version).toBe(key);
      expect(key).toMatch(/^[0-9A-Za-z._-]{1,32}$/u);
    }
  });

  it("knows no other version, including inherited object keys", () => {
    for (const version of ["beta-2026.11.24", "", "constructor", "__proto__", "toString", ` ${BETA_AGREEMENT_VERSION}`]) {
      expect(archivedBetaAgreement(version)).toBeNull();
    }
  });
});
