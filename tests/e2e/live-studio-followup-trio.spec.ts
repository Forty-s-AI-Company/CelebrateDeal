import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { formatZonedDateTimeLocal } from "../../src/lib/zoned-date-time";
import {
  createLiveStudioFixture,
  deleteLiveStudioFixture,
  liveStudioStepButton,
  loginLiveStudioOwner,
  openLiveStudioAdvancedSettings,
  type LiveStudioFixture,
} from "../fixtures/live-studio";

// WO-B5「追單三件套」: synthetic loopback-only tenant. The rules are created
// switched off; switching one on sends nothing here (no registrant, order,
// e-mail provider, payment or LINE call is involved).
const db = new PrismaClient({ log: [] });
test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(180_000);
test.afterAll(async () => db.$disconnect());

const RULE_NAMES = ["追單三件套：報名後未出席", "追單三件套：看過沒買", "追單三件套：已購買"];

/**
 * The step navigation only moves forward once the current step's required
 * fields are filled, so the 內容 step is completed first and the studio is
 * walked with 「下一步」 (成交 is optional for a 內容／課程直播).
 */
async function openNotificationsStep(page: Page, fixture: LiveStudioFixture) {
  await page.goto("/lives/new");
  await page.getByRole("button", { name: /內容／課程直播/u }).click();
  await page.getByLabel("直播標題").fill("追單三件套合成直播");
  await page.locator("select[name=videoId]").selectOption(fixture.video.id);
  await page.locator("select[name=formId]").selectOption(fixture.form.id);
  // A week from now in the studio's Taipei time, so the schedule never becomes a past time.
  await page.getByLabel(/^開播時間/u).fill(formatZonedDateTimeLocal(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), "Asia/Taipei"));
  await openLiveStudioAdvancedSettings(page, "content");
  await page.getByLabel("直播網址").fill(`followup-trio-${fixture.id.slice(0, 8)}`);
  const next = page.getByRole("button", { name: "下一步", exact: true });
  await next.click();
  await expect(liveStudioStepButton(page, "sales")).toHaveAttribute("aria-current", "step");
  await next.click();
  await expect(liveStudioStepButton(page, "notifications")).toHaveAttribute("aria-current", "step");
}

test("the studio's 通知 step applies the three follow-up rules switched off, once, and the merchant switches one on in 自動化", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  let fixture: LiveStudioFixture | undefined;
  try {
    fixture = await createLiveStudioFixture(db);
    // The platform opened the closed-beta grants the three rules need (never the studio itself).
    await db.vendor.update({
      where: { id: fixture.vendor.id },
      data: { betaFeatureGrants: ["automation_form_no_show", "automation_watch_progress", "automation_delayed_steps"] },
    });
    await loginLiveStudioOwner(page, fixture);
    await openNotificationsStep(page, fixture);

    const trio = page.locator("[data-followup-trio]");
    await expect(trio.getByRole("heading", { name: "追單三件套" })).toBeVisible();
    await expect(trio.locator('[data-followup-trio-rule="no_show"]')).toContainText("在其他裝置或瀏覽器觀看的人，可能被誤算為未到場");
    for (const kind of ["no_show", "watched_not_bought", "purchased"]) {
      await expect(trio.locator(`[data-followup-trio-rule="${kind}"]`)).toContainText("尚未建立");
    }
    // The optional rules sit collapsed under their summary.
    const rules = page.locator("details[data-notification-rules]");
    await expect(rules).not.toHaveAttribute("open", "");
    await expect(rules.locator(":scope > summary")).toContainText("尚未設定");

    // Edit the thank-you text, then apply.
    await trio.locator("details[data-followup-trio-emails] > summary").click();
    const purchasedFields = trio.locator("fieldset").filter({ hasText: "已購買的感謝與入門信" });
    await purchasedFields.getByLabel("主旨").fill("謝謝你的支持");
    await trio.getByRole("button", { name: "一鍵套用（建立為停用）" }).click();
    await expect(trio.getByRole("status")).toContainText("已建立 3 條規則，全部是停用狀態");
    await expect(trio.getByRole("button", { name: "一鍵套用（建立為停用）" })).toHaveCount(0);
    for (const kind of ["no_show", "watched_not_bought", "purchased"]) {
      await expect(trio.locator(`[data-followup-trio-rule="${kind}"]`)).toContainText("已建立（停用中）");
    }

    const stored = await db.automationRule.findMany({ where: { vendorId: fixture.vendor.id }, select: { name: true, isActive: true, actions: true } });
    expect(stored.map((rule) => rule.name).sort()).toEqual([...RULE_NAMES].sort());
    expect(stored.every((rule) => !rule.isActive)).toBe(true);
    expect(stored.find((rule) => rule.name === "追單三件套：已購買")?.actions).toEqual([expect.objectContaining({ subject: "謝謝你的支持" })]);

    // Nothing is offered twice.
    await expect(trio.getByText("可以建立的規則都已建立。")).toBeVisible();

    await trio.getByRole("link", { name: "到自動化設定確認並啟用" }).click();
    await page.waitForURL(/\/settings\/automations$/u);
    const purchased = page.getByRole("article", { name: "追單三件套：已購買" });
    await expect(purchased).toContainText("已停用");
    await purchased.getByRole("button", { name: "啟用", exact: true }).click();
    await page.waitForURL(/updated=toggled/u);
    await expect(page.getByRole("article", { name: "追單三件套：已購買" })).toContainText("啟用中");
    await expect(page.getByRole("article", { name: "追單三件套：看過沒買" })).toContainText("報名這場直播後尚未在你的商店購買（購買即停止，退款不恢復）");
    await expect(db.automationRule.count({ where: { vendorId: fixture.vendor.id } })).resolves.toBe(3);
  } finally {
    await deleteLiveStudioFixture(db, fixture);
  }
});

test("a vendor without the closed-beta grants sees 需由平台開通 and gets only the 已購買 rule", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let fixture: LiveStudioFixture | undefined;
  try {
    fixture = await createLiveStudioFixture(db);
    await loginLiveStudioOwner(page, fixture);
    await openNotificationsStep(page, fixture);

    const trio = page.locator("[data-followup-trio]");
    await expect(trio.locator('[data-followup-trio-rule="no_show"]')).toContainText("需由平台開通：未出席追蹤");
    await expect(trio.locator('[data-followup-trio-rule="watched_not_bought"]')).toContainText("需由平台開通：觀看進度追蹤、延遲寄送");
    await trio.getByRole("button", { name: "一鍵套用（建立為停用）" }).click();
    await expect(trio.getByRole("status")).toContainText("已建立 1 條規則");
    await expect(trio.getByText("可以建立的規則都已建立。")).toBeVisible();
    await expect(db.automationRule.findMany({ where: { vendorId: fixture.vendor.id }, select: { name: true } })).resolves.toEqual([{ name: "追單三件套：已購買" }]);
    await expect(db.vendor.findUniqueOrThrow({ where: { id: fixture.vendor.id }, select: { betaFeatureGrants: true } })).resolves.toEqual({ betaFeatureGrants: [] });
  } finally {
    await deleteLiveStudioFixture(db, fixture);
  }
});
