import { elementHydratedInPage, HYDRATION_TIMEOUT_MS } from "./staging-browser-hydration.mjs";
import { CHECKS_MERCHANT_A16, MOBILE_CHECK_VIEWPORT, OVERFLOW_TOLERANCE_PX, pageContentLoadedInPage } from "./staging-browser-smoke-merchant.mjs";

export { CHECKS_MERCHANT_A16 };

/**
 * A16-01: the two things the A14/A15 batches could only be checked by hand, selected by the workflow
 * input `checks=merchant_a16` (env CELEBRATEDEAL_BROWSER_CHECKS). This selector runs only these new
 * checks (not the merchant_a10 page checks), and only in the mobile pass:
 *
 * 1. 375px screen (A14-07, #860): the dashboard 上線導引 card starts collapsed, the project name
 *    fills the 網址代稱 field by itself, and neither page scrolls sideways. The project form is
 *    typed into but never submitted.
 * 2. Personal-data export slots (A15-03, #867): one vendor may run 2 export streams at once; the
 *    third is answered 429; an aborted request gives its slot back at once. Uses the export with the
 *    most staging data (EXPORT_CANDIDATES). When the data is too small to keep a stream open, or the
 *    per-minute download limit answers, the result is "not verified" (shown, but not a failure).
 *
 * Results are fixed vocabulary: booleans, small integers and codes. Page text, URLs and response
 * bodies never leave this module.
 */
export const ONBOARDING_TOGGLE_SELECTOR = "#dashboard-onboarding-toggle";
export const ONBOARDING_TOGGLE_LABEL_SELECTOR = 'label[for="dashboard-onboarding-toggle"]';
export const PROJECT_NAME_SELECTOR = 'input[name="name"]';
export const PROJECT_SLUG_SELECTOR = 'input[name="slug"]';
/** ASCII-only on purpose: the slug is the lower-cased name plus a 5-character random suffix (src/lib/live-slug.ts). */
export const PROJECT_NAME_SAMPLE = "Smoke Check Project";
export const PROJECT_SLUG_PATTERN = /^smoke-check-project-[a-z0-9]{5}$/u;

/**
 * Candidates, largest data first. The load test leaves many registrations (customers export) and
 * checkouts (orders export) on the staging vendor, so those can keep a stream open; the electronic
 * invoice export is the small fallback. None takes a parameter. Only an "OTHER" answer (403/404:
 * not allowed or missing for this account) moves on to the next candidate.
 */
export const EXPORT_CANDIDATES = [
  { id: "customers", path: "/customers/export" },
  { id: "orders", path: "/orders/export" },
  { id: "electronic_invoices", path: "/billing/electronic-invoices/export" },
];
export const EXPORT_PATH = EXPORT_CANDIDATES[0].path;
/** WO-D1 / A15-03: the shared limit is 5 downloads a minute per account, counted before the slot check. */
export const EXPORT_REQUEST_BUDGET = 5;
export const EXPORT_RELEASE_FIRST_WAIT_MS = 1_500;
export const EXPORT_RELEASE_RETRY_WAIT_MS = 5_000;
export const EXPORT_LEFTOVER_WAIT_MS = 8_000;

/** Distinct fixed results of the export check; only PASS is a pass. */
export const EXPORT_SLOT_OUTCOMES = new Set([
  "PASS",
  "ABORT_NOT_RELEASED", // D stayed 429: the abort did not free the slot (Vercel may not deliver request.signal)
  "SLOTS_NOT_HELD", // C was not refused: A and B had already finished, so the fixture export is too small to hold a slot
  "SETUP_FAILED", // A or B was not answered 200
  "RATE_LIMITED", // the per-minute download limit answered, not the slot limit
  "REQUEST_FAILED", // the browser could not complete a request
]);

function boundedPixels(value) {
  return Number.isSafeInteger(value) ? Math.max(-9999, Math.min(value, 9999)) : null;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function pageOverflowPx(page) {
  return boundedPixels(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth));
}

async function waitContentLoaded(page) {
  try {
    await page.locator("#main-content").first().waitFor({ state: "visible", timeout: 8_000 });
    await page.waitForFunction(pageContentLoadedInPage, undefined, { timeout: 20_000 });
    return true;
  } catch { return false; }
}

export function mobileChecksPass(item) {
  const fits = (px) => px !== null && px <= OVERFLOW_TOLERANCE_PX;
  return item.dashboard.finalPath === "EXPECTED" && item.dashboard.contentVisible
    && item.dashboard.onboardingCardPresent && item.dashboard.collapsedByDefault && item.dashboard.expandsOnTap
    && fits(item.dashboard.overflowPx)
    && item.projectForm.finalPath === "EXPECTED" && item.projectForm.formHydrated
    && item.projectForm.slugAutoFilled && item.projectForm.slugFollowsName
    && fits(item.projectForm.overflowPx);
}

/**
 * 375px checks. `hooks` are the runner's own (settle aborted chunk requests, wait for the page's
 * scripts) exactly as for the merchant_a10 checks. Nothing is submitted.
 */
export async function runMerchantA16MobileChecks(page, { origin, targetHost, classifyFinalPath, hooks = {}, navigationTimeoutMs = 20_000 }) {
  await page.setViewportSize(MOBILE_CHECK_VIEWPORT);

  hooks.onRoute?.("a16_dashboard");
  await page.goto(`${origin}/dashboard`, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
  hooks.afterNavigation?.();
  const dashboard = {
    finalPath: classifyFinalPath(page.url(), "/dashboard", targetHost),
    contentVisible: await waitContentLoaded(page),
    onboardingCardPresent: false, collapsedByDefault: false, expandsOnTap: false, overflowPx: null,
  };
  // Measured first, with the card collapsed (the state a phone user sees).
  dashboard.overflowPx = await pageOverflowPx(page);
  const toggle = page.locator(ONBOARDING_TOGGLE_SELECTOR);
  dashboard.onboardingCardPresent = (await toggle.count()) === 1;
  if (dashboard.onboardingCardPresent) {
    const card = toggle.locator("xpath=..");
    const list = card.locator("ol");
    const checkedAtStart = await toggle.isChecked();
    const listVisibleAtStart = await list.first().isVisible();
    dashboard.collapsedByDefault = !checkedAtStart && !listVisibleAtStart;
    // The toggle is a CSS-only checkbox behind a label: tap the label as a phone user does.
    try {
      await page.locator(ONBOARDING_TOGGLE_LABEL_SELECTOR).click({ timeout: 8_000 });
      await list.first().waitFor({ state: "visible", timeout: 5_000 });
      dashboard.expandsOnTap = true;
    } catch { /* reported as false */ }
  }
  await hooks.beforeLeave?.();

  hooks.onRoute?.("a16_project_form");
  await page.goto(`${origin}/projects/new`, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
  hooks.afterNavigation?.();
  const projectForm = {
    finalPath: classifyFinalPath(page.url(), "/projects/new", targetHost),
    formHydrated: false, slugAutoFilled: false, slugFollowsName: false, overflowPx: null,
  };
  try {
    // React state drives the auto-fill: typing before hydration would only fill server HTML.
    await page.waitForFunction(elementHydratedInPage, PROJECT_NAME_SELECTOR, { timeout: HYDRATION_TIMEOUT_MS });
    projectForm.formHydrated = true;
    await page.locator(PROJECT_NAME_SELECTOR).fill(PROJECT_NAME_SAMPLE, { timeout: 8_000 });
    await page.waitForFunction((selector) => (document.querySelector(selector)?.value ?? "") !== "", PROJECT_SLUG_SELECTOR, { timeout: 5_000 });
    projectForm.slugAutoFilled = true;
    // The pattern is tested here; the value itself (it holds the random suffix) is not returned.
    projectForm.slugFollowsName = PROJECT_SLUG_PATTERN.test(await page.locator(PROJECT_SLUG_SELECTOR).inputValue());
  } catch { /* reported as booleans */ }
  projectForm.overflowPx = await pageOverflowPx(page);
  // The page is left without submitting: nothing was created.
  await hooks.beforeLeave?.();

  const item = { viewport: "mobile", width: MOBILE_CHECK_VIEWPORT.width, dashboard, projectForm };
  item.pass = mobileChecksPass(item);
  return item;
}

/* ------------------------------------------------------------------------------------------ */
/* Export slots                                                                                */
/* ------------------------------------------------------------------------------------------ */

/**
 * Runs in the page. Opens a same-origin GET (so the session cookie and same-site headers are the
 * browser's own) and resolves with the headers only: the body is never read, so the stream stays
 * open on the server until it is cancelled or aborted. A refusal body is small and is read to tell
 * the slot limit from the per-minute limit. Only a fixed kind and the numbers leave the page.
 */
export async function openExportInPage({ id, path }) {
  const store = (window.__a16Exports ??= {});
  const controller = new AbortController();
  try {
    const response = await fetch(path, { method: "GET", credentials: "same-origin", cache: "no-store", signal: controller.signal });
    const retryAfter = Number(response.headers.get("retry-after"));
    if (response.status === 200) {
      store[id] = { controller, reader: response.body?.getReader() ?? null };
      return { status: 200, kind: "STREAM", retryAfterSeconds: null };
    }
    const text = await response.text();
    const kind = response.status === 429
      ? (text.includes("個匯出正在進行") ? "SLOT_BUSY" : text.includes("太頻繁") ? "RATE_LIMITED" : "OTHER_429")
      : "OTHER";
    return { status: response.status, kind, retryAfterSeconds: Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 0), 600) : null };
  } catch {
    return { status: 0, kind: "NETWORK_ERROR", retryAfterSeconds: null };
  }
}

/** Runs in the page: abort (the client leaves) or cancel (the reader gives up) one open stream. */
export function closeExportInPage({ id, how }) {
  const entry = window.__a16Exports?.[id];
  if (!entry) return false;
  delete window.__a16Exports[id];
  if (how === "abort") { entry.controller.abort(); return true; }
  entry.reader?.cancel().catch(() => undefined);
  entry.controller.abort();
  return true;
}

/**
 * A, B hold both slots; C must be refused 429; aborting A must free a slot so D is served. At most
 * `EXPORT_REQUEST_BUDGET` requests are made in total (the download limit is 5 a minute), so a
 * retry of D is spent from the same budget. Every open stream is closed on the way out.
 * `wait` is injectable for tests.
 */
export async function runPersonalDataExportSlotCheck(page, { wait = sleep, candidates = EXPORT_CANDIDATES } = {}) {
  const result = { path: "NONE", outcome: "REQUEST_FAILED", requests: 0, statuses: [], aborted: false };
  const opened = [];
  let path = candidates[0].path;
  const open = async (id) => {
    if (result.requests >= EXPORT_REQUEST_BUDGET) return { status: 0, kind: "BUDGET_EXHAUSTED", retryAfterSeconds: null };
    result.requests += 1;
    const answer = await page.evaluate(openExportInPage, { id, path });
    result.statuses.push(answer.status);
    if (answer.kind === "STREAM") opened.push(id);
    return answer;
  };
  const close = async (id, how) => {
    if (!opened.includes(id)) return;
    opened.splice(opened.indexOf(id), 1);
    await page.evaluate(closeExportInPage, { id, how });
  };
  try {
    let a = { kind: "OTHER" };
    let waitedForLeftover = false;
    for (const candidate of candidates) {
      path = candidate.path;
      result.path = candidate.id;
      a = await open("A");
      if (a.kind === "SLOT_BUSY" && !waitedForLeftover) {
        // An export of the same vendor (another run, a person) was still going: wait once for its slot.
        waitedForLeftover = true;
        await wait(EXPORT_LEFTOVER_WAIT_MS);
        a = await open("A");
      }
      // Only a refusal that says "not for this account" (403/404/...) moves on to the next, smaller export.
      if (a.kind !== "OTHER") break;
    }
    if (a.kind === "RATE_LIMITED") { result.outcome = "RATE_LIMITED"; return result; }
    if (a.kind !== "STREAM") { result.outcome = a.kind === "NETWORK_ERROR" ? "REQUEST_FAILED" : "SETUP_FAILED"; return result; }
    const b = await open("B");
    if (b.kind === "RATE_LIMITED") { result.outcome = "RATE_LIMITED"; return result; }
    if (b.kind !== "STREAM") { result.outcome = b.kind === "NETWORK_ERROR" ? "REQUEST_FAILED" : "SETUP_FAILED"; return result; }

    const c = await open("C");
    if (c.kind === "STREAM") { result.outcome = "SLOTS_NOT_HELD"; return result; }
    if (c.kind === "RATE_LIMITED") { result.outcome = "RATE_LIMITED"; return result; }
    if (c.kind !== "SLOT_BUSY") { result.outcome = c.kind === "NETWORK_ERROR" ? "REQUEST_FAILED" : "SETUP_FAILED"; return result; }

    await close("A", "abort");
    result.aborted = true;
    await wait(EXPORT_RELEASE_FIRST_WAIT_MS);
    let d = await open("D");
    if (d.kind === "SLOT_BUSY") {
      await wait(EXPORT_RELEASE_RETRY_WAIT_MS);
      d = await open("D");
    }
    if (d.kind === "STREAM") result.outcome = "PASS";
    else if (d.kind === "SLOT_BUSY") result.outcome = "ABORT_NOT_RELEASED";
    else if (d.kind === "RATE_LIMITED") result.outcome = "RATE_LIMITED";
    else result.outcome = d.kind === "NETWORK_ERROR" ? "REQUEST_FAILED" : "SETUP_FAILED";
    return result;
  } catch {
    result.outcome = "REQUEST_FAILED";
    return result;
  } finally {
    // Give every slot back, whatever happened above (cancel reads nothing; the server sees the reader leave).
    for (const id of [...opened]) {
      try { await close(id, "cancel"); } catch { /* the page may already be gone */ }
    }
  }
}

/** Plain-words failure for the log line and the workflow summary (no secrets, no page text). */
export const EXPORT_SLOT_OUTCOME_MESSAGES = {
  PASS: "匯出同時上限與中斷釋放名額都正常",
  ABORT_NOT_RELEASED: "中斷沒有釋放名額（Vercel 可能沒傳遞 abort）：第 3 個請求被擋後，中斷第 1 個並等待，新的請求仍回 429",
  SLOTS_NOT_HELD: "未能驗證：匯出資料太少，無法驗證同時上限（前兩個匯出在第 3 個請求前就已結束，撐不住兩個同時進行的名額）",
  SETUP_FAILED: "失敗：前兩個匯出沒有都回 200，或第 3 個請求回了 429 以外的錯誤",
  RATE_LIMITED: "未能驗證：撞到每分鐘下載次數上限（每帳號每分鐘 5 次），不是同時上限；稍後重跑即可",
  REQUEST_FAILED: "失敗：瀏覽器請求失敗",
};

/** Outcomes that say nothing about the feature (not a failure, not a pass); shown plainly in receipt and summary. */
export const EXPORT_SLOT_UNVERIFIED_OUTCOMES = new Set(["SLOTS_NOT_HELD", "RATE_LIMITED"]);

export function exportSlotCheckPasses(result) {
  return result?.outcome === "PASS";
}

/** Only PASS and the two "could not verify" outcomes keep merchant_a16 green; every other outcome fails it. */
export function exportSlotCheckAcceptable(result) {
  return exportSlotCheckPasses(result) || EXPORT_SLOT_UNVERIFIED_OUTCOMES.has(result?.outcome);
}

/** Markdown for the workflow summary; fixed text only. */
export function merchantA16SummaryMarkdown(merchantA16) {
  const lines = ["## merchant_a16", ""];
  const mobile = merchantA16?.mobile;
  lines.push(`- 手機 375px：${mobile?.pass === true ? "通過" : "失敗"}`);
  const slot = merchantA16?.exportSlot;
  const label = slot?.outcome === "PASS" ? "通過" : EXPORT_SLOT_UNVERIFIED_OUTCOMES.has(slot?.outcome) ? "未能驗證" : "失敗";
  lines.push(`- 匯出同時上限：${label}（${slot?.outcome ?? "NOT_RUN"}，使用 ${slot?.path ?? "NONE"}，共 ${slot?.requests ?? 0} 個請求）`);
  if (slot?.message) lines.push(`  - ${slot.message}`);
  return `${lines.join("\n")}\n`;
}
