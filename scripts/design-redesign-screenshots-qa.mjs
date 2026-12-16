/**
 * 視覺改版前後截圖腳本（只對 loopback 可拋棄資料庫與本機 dev server 運作）。
 *
 * 用法（兩個步驟，需 tsx 載入 TypeScript 匯入）：
 *   DATABASE_URL=... DIRECT_URL=... node --import tsx scripts/design-redesign-screenshots-qa.mjs --seed
 *   DATABASE_URL=... DIRECT_URL=... CSRF_SECRET=... BANK_ACCOUNT_KEYRING_JSON=... \
 *     node --import tsx scripts/design-redesign-screenshots-qa.mjs --capture \
 *       --base-url http://127.0.0.1:31061 --out docs/design-2026-12/screenshots/before
 *
 * --seed    先跑 `prisma db seed`（會重置示範資料），再疊上合成的直播／報名／訂單／聊天資料。重跑安全。
 * --capture 登入後台並以已通過入場的觀眾身分，拍 1440x900 與 390x844 的首屏與整頁圖。
 * 所有非 loopback 請求都會被攔截：圖片回灰色佔位、其餘中止，不會對外發請求。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { assertLocalTestDatabase } from "./local-database-safety.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

// 這個合成帳號只存在於 prisma/seed.ts 建立的可拋棄資料庫。
const OWNER_EMAIL = "demo@celebratedeal.local";
const OWNER_PASSWORD = "demo1234";
const LIVE_SLUG = "design-live-now";
const SIZES = [
  { label: "1440", width: 1440, height: 900 },
  { label: "390", width: 390, height: 844 },
];

assertLocalTestDatabase("DATABASE_URL", process.env.DATABASE_URL);
assertLocalTestDatabase("DIRECT_URL", process.env.DIRECT_URL);
if (!flag("--seed") && !flag("--capture")) {
  console.error("請指定 --seed 或 --capture（可同時指定）。");
  process.exit(2);
}

function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

async function seed() {
  const result = spawnSync(process.execPath, ["--import", "tsx", "prisma/seed.ts"], {
    cwd: root, stdio: "inherit", env: process.env,
  });
  if (result.status !== 0) throw new Error("prisma seed failed");
  const { seedDesignData } = await import("./design-redesign-seed.ts");
  const summary = await seedDesignData();
  console.log(`合成資料完成：直播中場次 ${summary.liveNowSlug}，報名 ${summary.submissionIds.length} 筆。`);
}

const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><rect width="400" height="400" fill="#d4d4d8"/><path d="M120 280l60-80 40 50 30-36 50 66z" fill="#a1a1aa"/><circle cx="150" cy="140" r="26" fill="#a1a1aa"/></svg>`;

async function isolate(context) {
  // 隱藏 Next dev 模式的浮動標記，截圖只留產品畫面。
  await context.addInitScript(() => {
    const style = document.createElement("style");
    style.textContent = "nextjs-portal{display:none!important}";
    document.addEventListener("DOMContentLoaded", () => document.head.appendChild(style));
  });
  context.setDefaultNavigationTimeout(120_000);
  context.setDefaultTimeout(60_000);
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = request.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
    // /_next/image 會讓 dev server 代抓遠端圖；在瀏覽器端就回佔位，避免伺服器對外請求。
    if (isLoopbackUrl(url) && !new URL(url).pathname.startsWith("/_next/image")) return route.continue();
    if (request.resourceType() === "image" || new URL(url).pathname.startsWith("/_next/image")) {
      return route.fulfill({ status: 200, contentType: "image/svg+xml", body: PLACEHOLDER_SVG });
    }
    return route.abort();
  });
}

async function settle(page, ms = 2500) {
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

async function shoot(page, outDir, name, label) {
  await page.screenshot({ path: path.join(outDir, `${name}-${label}.png`) });
  await page.screenshot({ path: path.join(outDir, `${name}-${label}-full.png`), fullPage: true });
  console.log(`  ${name}-${label}.png / -full.png`);
}

/** 讓「本場近期購買」有資料：把三筆已付款訂單的付款時間移到最近 3／9／17 分鐘。 */
async function refreshRecentPurchases(db, liveId, vendorId) {
  const orders = await db.commerceOrder.findMany({
    where: { vendorId, status: "paid", primaryPaymentTransaction: { metadata: { path: ["sourceLiveId"], equals: liveId } } },
    select: { id: true, paidAt: true }, orderBy: { paidAt: "desc" },
  });
  const offsets = [3, 9, 17];
  for (const [index, order] of orders.slice(0, offsets.length).entries()) {
    await db.commerceOrder.update({ where: { id: order.id }, data: { paidAt: new Date(Date.now() - offsets[index] * 60_000) } });
  }
}

async function capture() {
  const baseURL = option("--base-url", "http://127.0.0.1:31061");
  if (!isLoopbackUrl(baseURL)) throw new Error("--base-url 必須是 loopback");
  const outDir = path.resolve(root, option("--out", "docs/design-2026-12/screenshots/before"));
  fs.mkdirSync(outDir, { recursive: true });
  const db = new PrismaClient({ log: [] });
  const { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } = await import("../src/lib/form-submission-chat-session.ts");
  const live = await db.live.findFirstOrThrow({ where: { slug: LIVE_SLUG }, select: { id: true, vendorId: true } });
  await refreshRecentPurchases(db, live.id, live.vendorId);
  const submission = await db.formSubmission.findFirstOrThrow({
    where: { liveId: live.id, verificationStatus: "VERIFIED" }, orderBy: { createdAt: "asc" }, select: { id: true },
  });
  const browser = await chromium.launch({ headless: true });
  try {
    // 後台：登入一次後沿用同一個 context，逐一換 viewport。
    for (const size of SIZES) {
      const context = await browser.newContext({ baseURL, viewport: { width: size.width, height: size.height } });
      await isolate(context);
      const page = await context.newPage();
      await page.goto("/login");
      await page.getByLabel("Email").fill(OWNER_EMAIL);
      await page.getByLabel("密碼").fill(OWNER_PASSWORD);
      await page.getByRole("button", { name: "登入", exact: true }).click();
      await page.waitForURL(/\/dashboard/, { timeout: 60_000 });
      console.log(`後台 ${size.label}`);
      await settle(page, 4000);
      await shoot(page, outDir, "dashboard", size.label);
      await page.goto(`/lives/${live.id}/presenter`);
      await settle(page, 3000);
      await shoot(page, outDir, "presenter", size.label);
      await page.goto(`/lives/${live.id}/chat`);
      await settle(page, 3000);
      await shoot(page, outDir, "chat", size.label);
      await context.close();
    }
    // 觀眾端：以已驗證報名者身分通過入場。第二輪先寫入「主持人推送大卡」狀態，用新的瀏覽器分頁重拍。
    // 下單通知約 7 秒後淡出，所以進場後「暱稱視窗」與「第一張通知卡」誰先出現就先處理，通知一出現就拍。
    const pushable = await db.liveProduct.findFirst({ where: { liveId: live.id, vendorId: live.vendorId, isVisible: true }, orderBy: { sortOrder: "asc" }, select: { id: true } });
    for (const pushed of pushable ? [false, true] : [false]) {
      await db.live.update({ where: { id: live.id }, data: pushed
        ? { pushedLiveProductId: pushable.id, productPushedAt: new Date(), productCardSize: "large" }
        : { pushedLiveProductId: null, productPushedAt: null, productCardSize: "small" } });
      for (const size of SIZES) {
        await refreshRecentPurchases(db, live.id, live.vendorId);
        const context = await browser.newContext({ baseURL, viewport: { width: size.width, height: size.height } });
        await isolate(context);
        await context.addCookies([{
          name: FORM_SUBMISSION_CHAT_SESSION_COOKIE,
          value: createFormSubmissionChatSessionToken({ submissionId: submission.id, now: new Date() }),
          url: baseURL, httpOnly: true, sameSite: "Lax",
        }]);
        const page = await context.newPage();
        await page.goto(`/live/${LIVE_SLUG}`);
        const dialog = page.getByRole("dialog", { name: "設定你在直播間的名稱" });
        const nickname = dialog.getByLabel("暱稱");
        const notice = page.getByRole("complementary", { name: "本場近期購買" }).locator("li").first();
        const first = await Promise.race([
          nickname.waitFor({ state: "visible", timeout: 120_000 }).then(() => "dialog"),
          notice.waitFor({ state: "visible", timeout: 120_000 }).then(() => "notice"),
        ]).catch(async (error) => {
          await page.screenshot({ path: path.join(outDir, `_debug-live-viewer-${size.label}.png`) });
          throw error;
        });
        if (first === "dialog") {
          // 暱稱在本場不可重複，重跑時用隨機尾碼避免 409。
          await nickname.fill(`截圖${size.label}${Math.random().toString(36).slice(2, 6)}`);
          await dialog.getByRole("button", { name: "進入直播間" }).click();
          await dialog.waitFor({ state: "hidden" });
        }
        const name = pushed ? "live-viewer-pushed" : "live-viewer";
        console.log(`觀眾端 ${name} ${size.label}`);
        const seen = await notice.waitFor({ state: "visible", timeout: 30_000 }).then(() => true, () => false);
        if (!seen) console.warn("  警告：下單通知沒有出現");
        await page.waitForTimeout(600);
        await shoot(page, outDir, name, size.label);
        await context.close();
      }
    }
    if (pushable) await db.live.update({ where: { id: live.id }, data: { pushedLiveProductId: null, productPushedAt: null, productCardSize: "small" } });
  } finally {
    await browser.close();
    await db.$disconnect();
  }
  console.log(`截圖輸出：${outDir}`);
}

if (flag("--seed")) await seed();
if (flag("--capture")) await capture();
