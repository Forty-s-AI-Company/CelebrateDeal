/**
 * A12-03: merchant-visible checks for the A10/A11 batches, selected by the workflow input
 * `checks=merchant_a10` (env CELEBRATEDEAL_BROWSER_CHECKS). They only read pages with the
 * fixed synthetic owner session: no form is submitted, no data is changed, no mail is sent.
 *
 * Not covered on purpose (they need two platform admins or a real mailbox, which the staging
 * smoke fixture does not have): support login-email change (A10-01), consent copy mails
 * (A10-07) and every /admin page. Those stay local checks (docs/review-2026-12/a11-05-*).
 */
export const CHECKS_CORE = "core";
export const CHECKS_MERCHANT_A10 = "merchant_a10";
// A16-01: 375px mobile screen and personal-data export slots; see staging-browser-smoke-a16.mjs.
export const CHECKS_MERCHANT_A16 = "merchant_a16";

/** Unknown values fail closed to the core checks only; never to more checks. */
export function parseBrowserChecks(value) {
  return value === CHECKS_MERCHANT_A10 || value === CHECKS_MERCHANT_A16 ? value : CHECKS_CORE;
}

export function isValidBrowserChecks(value) {
  return value === undefined || value === "" || value === CHECKS_CORE || value === CHECKS_MERCHANT_A10 || value === CHECKS_MERCHANT_A16;
}

// Copies of the forbidden-term patterns in src/lib/ui-copy-glossary-scan.ts. This runner is plain
// ESM and cannot import that TypeScript file; scripts/staging-smoke-selectors.test.mjs fails when
// the two drift apart.
export const FORBIDDEN_INSENSITIVE = /(provider|ledger|session|slug|payload|webhook|admission|heartbeat|fail[- ]closed|immutable|basis points?|workspace|release gate|release owner|\bSLA\b|streamKey|ISO 4217|\bref\b|\btoken\b|append-only|\bVOD\b|Live Input|\bF\/G\b|\bpayables?\b|\bvoid(?:ed)?\b|\bpaid\b|\bpayouts?\b|read model)/i;
export const FORBIDDEN_CASE_SENSITIVE = /(\bCTA\b|\bStream\b|Webinar|Funnel|Studio|onboarding|stepper|\bStep(?:\s*\d|\s*$)|post_live_followup|live_reminder|Live Commerce OS)/;

/** Number of glossary-forbidden words in a text. Only the count leaves this function, never the text. */
export function countForbiddenTerms(text) {
  let count = 0;
  for (const pattern of [FORBIDDEN_INSENSITIVE, FORBIDDEN_CASE_SENSITIVE]) {
    count += (text.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? []).length;
  }
  return count;
}

const CJK = /[一-鿿]/u;

/** Headings with no Chinese character and at least three Latin letters (an untranslated title). */
export function countEnglishHeadings(headings) {
  return headings.filter((text) => {
    const trimmed = String(text).trim();
    return trimmed.length > 0 && !CJK.test(trimmed) && /[A-Za-z]{3}/u.test(trimmed);
  }).length;
}

/**
 * Elements holding text the merchant or the plan catalog supplies (a video title, a plan name) carry
 * this attribute. The page's own copy is still scanned in full; only that data is hidden before reading.
 */
export const USER_CONTENT_ATTRIBUTE = "data-user-content";
export const USER_CONTENT_HIDE_CSS = `[${USER_CONTENT_ATTRIBUTE}]{display:none !important}`;
export const SCANNED_HEADING_SELECTOR = ["h1", "h2", "h3"].map((tag) => `#main-content ${tag}:not([${USER_CONTENT_ATTRIBUTE}])`).join(", ");

/** Overflow of 1px or less is sub-pixel rounding, not a layout problem. */
export const OVERFLOW_TOLERANCE_PX = 1;
export const MOBILE_CHECK_VIEWPORT = { width: 375, height: 812 };

const GLOBAL_ERROR_HEADING = "系統暫時無法顯示這個頁面";
const MODULE_HIDDEN_TEXT = "這個模組目前保持隱藏";
// Verbatim copy of src/app/(app)/videos/page.tsx; contract-tested against that file.
export const VIDEO_RETRY_EXHAUSTED_TEXT = "這部影片自動刪除失敗，已停止自動重試。請按「重試永久刪除」，或聯絡我們。";

/**
 * `scanCopy` pages are scanned for glossary words and English headings. Dashboard and product
 * list pages show merchant-entered names, so they only take part in the 375px overflow check.
 */
export const MERCHANT_A10_PAGES = [
  { id: "dashboard", path: "/dashboard", scanCopy: false },
  { id: "products", path: "/products", scanCopy: false },
  { id: "videos", path: "/videos", scanCopy: true },
  { id: "billing_plans", path: "/billing/plans", scanCopy: true },
  { id: "billing_usage", path: "/billing/usage", scanCopy: true },
  { id: "billing_invoices", path: "/billing/invoices", scanCopy: true },
  { id: "billing_settlements", path: "/billing/settlements", scanCopy: true },
  { id: "billing_payouts", path: "/billing/payouts", scanCopy: true },
  { id: "billing_electronic_invoices", path: "/billing/electronic-invoices", scanCopy: true },
  { id: "billing_payment_methods", path: "/billing/payment-methods", scanCopy: true },
  { id: "billing_course_payouts", path: "/billing/course-payouts", scanCopy: true },
];

/** Runs in the page: the route's real heading is rendered, not a loading boundary's "正在載入…" title. */
export function pageContentLoadedInPage() {
  const heading = document.querySelector("#main-content h1");
  return Boolean(heading) && !/^正在載入/u.test(heading.textContent ?? "");
}

function boundedPixels(value) {
  return Number.isSafeInteger(value) ? Math.max(-9999, Math.min(value, 9999)) : null;
}

/** One page passes only when every fixed check holds. */
export function merchantA10PagePasses(item) {
  return item.status === 200 && item.finalPath === "EXPECTED" && item.contentVisible
    && !item.errorBoundaryVisible && item.forbiddenTermHits === 0 && item.englishHeadings === 0
    && (item.overflowPx === null || item.overflowPx <= OVERFLOW_TOLERANCE_PX);
}

/**
 * Visit each merchant page once at the current viewport (375px wide on the mobile pass) and return
 * fixed-vocabulary results: booleans, counts and a route id. Page text and URLs are never returned.
 * `classifyFinalPath` is the runner's own classifier (passed in to avoid an import cycle).
 * `hooks.afterNavigation` / `hooks.beforeLeave` let the caller settle aborted chunk requests and wait
 * for the page's scripts, exactly as it does for the core routes.
 */
export async function runMerchantA10PageChecks(page, { origin, targetHost, viewport, classifyFinalPath, hooks = {}, pages = MERCHANT_A10_PAGES, navigationTimeoutMs = 20_000 }) {
  if (viewport.id === "mobile") await page.setViewportSize(MOBILE_CHECK_VIEWPORT);
  const results = [];
  for (const entry of pages) {
    hooks.onRoute?.(`a10_${entry.id}`);
    const response = await page.goto(`${origin}${entry.path}`, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
    hooks.afterNavigation?.();
    const finalPath = classifyFinalPath(page.url(), entry.path, targetHost);
    const main = page.locator("#main-content");
    let contentVisible = false;
    try {
      await main.first().waitFor({ state: "visible", timeout: 8_000 });
      // The route streams: until its loading boundary is replaced, #main-content only holds the
      // skeleton ("正在載入…"). Reading it then would scan the wrong text.
      await page.waitForFunction(pageContentLoadedInPage, undefined, { timeout: 20_000 });
      contentVisible = true;
    } catch { /* reported as false */ }
    const errorBoundaryVisible = (await page.getByRole("heading", { name: GLOBAL_ERROR_HEADING, exact: true }).count()) > 0;
    const scanned = entry.scanCopy && contentVisible;
    // Measure overflow first: hiding user content below would change the layout.
    const overflowPx = viewport.id === "mobile"
      ? boundedPixels(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
      : null;
    // Scanned pages keep merchant-entered titles and catalog plan names out of the copy scan.
    if (scanned) await page.addStyleTag({ content: USER_CONTENT_HIDE_CSS });
    const text = contentVisible ? await main.first().innerText() : "";
    // innerText of a display:none element falls back to its textContent, so hiding alone does not keep
    // user-content headings out of this list; exclude them in the selector as well.
    const headings = scanned ? await page.locator(SCANNED_HEADING_SELECTOR).allInnerTexts() : [];
    const item = {
      viewport: viewport.id, route: entry.id, status: response?.status() ?? 0, finalPath, contentVisible, errorBoundaryVisible,
      scanned,
      forbiddenTermHits: scanned ? countForbiddenTerms(text) : 0,
      englishHeadings: scanned ? countEnglishHeadings(headings) : 0,
      moduleHidden: text.includes(MODULE_HIDDEN_TEXT),
      // Video deletion retries exhausted: only present when the fixture has such a video.
      videoRetryExhaustedNotices: entry.id === "videos" && contentVisible ? text.split(VIDEO_RETRY_EXHAUSTED_TEXT).length - 1 : null,
      overflowPx,
    };
    item.pass = merchantA10PagePasses(item);
    results.push(item);
    await hooks.beforeLeave?.();
  }
  return results;
}
