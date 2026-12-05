import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../../src/lib/password";
import { seedBetaAgreementForLogin } from "./helpers/beta-agreement";

// WO-D1: an owner downloads the registrant CSV from the list page after a
// fresh MFA verification. Synthetic tenant and registrants only.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(120_000);

test("owner downloads the registrant CSV with the expected header and an audit row", async ({ page, baseURL }) => {
  const db = new PrismaClient();
  const suffix = randomUUID();
  const password = "SyntheticCsvExport!";
  const vendor = await db.vendor.create({ data: { name: "合成匯出商家", slug: `csv-export-${suffix}`, email: `${suffix}@example.test`, passwordHash: hashPassword(password), tracking: { create: {} } } });
  const owner = await db.user.create({ data: { email: `owner-${suffix}@example.test`, name: "合成管理員", passwordHash: hashPassword(password), memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } } } });
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "合成報名表", slug: `csv-form-${suffix}`, headline: "報名", fields: [{ key: "name", label: "姓名", type: "text", required: true }] },
  });
  await db.formSubmission.create({ data: { formId: form.id, name: "=合成學員", email: `learner-${suffix}@example.test`, phone: "0900000000", verificationStatus: "VERIFIED" } });

  try {
    await page.context().route((url) => url.origin !== new URL(baseURL!).origin, (route) => route.abort());
    await page.goto(`${baseURL}/login`);
    await seedBetaAgreementForLogin(db, owner.email);
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("密碼").fill(password);
    await page.getByRole("button", { name: "登入", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard$/u);
    // Password-only synthetic owner: give the session a factor and a fresh
    // verification stamp, as the step-up guard requires (F-027).
    await db.userMfaFactor.upsert({ where: { userId: owner.id }, create: { userId: owner.id, secretEncrypted: "synthetic-not-decrypted" }, update: {} });
    await db.userSession.updateMany({ where: { userId: owner.id, revokedAt: null }, data: { mfaVerifiedAt: new Date() } });

    await page.goto(`${baseURL}/forms/${form.id}/submissions`);
    const exportSection = page.getByRole("region", { name: "匯出 CSV" });
    await expect(exportSection.getByText("匯出內容含個人資料，請妥善保管；此動作會被記錄。")).toBeVisible();
    const downloadPromise = page.waitForEvent("download");
    await exportSection.getByRole("button", { name: "匯出 CSV" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`registrations-${form.id}.csv`);
    const file = await download.path();
    expect(file).not.toBeNull();
    const csv = fs.readFileSync(file!, "utf8").replace(/^\uFEFF/u, "");
    const [header, row] = csv.split("\r\n");
    expect(header).toBe('"報名時間（台灣時間）","姓名","Email","電話","Email 驗證狀態","來源","直播名稱"');
    expect(row).toContain("\"'=合成學員\"");
    expect(row).toContain(`learner-${suffix}@example.test`);

    const audit = await db.auditLog.findFirst({ where: { vendorId: vendor.id, action: "download_registrations_csv" } });
    expect(audit?.after).toMatchObject({ rowCount: 1 });
    expect(JSON.stringify(audit)).not.toContain(`learner-${suffix}`);
  } finally {
    // The e2e database is disposable; fixtures stay with it, as in the other specs.
    await db.$disconnect();
  }
});
