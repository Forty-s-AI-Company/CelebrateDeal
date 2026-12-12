import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classifyFinalPath, runBrowserSmoke, validateBrowserSmokeBinding } from "./staging-browser-smoke.mjs";
import {
  CHECKS_CORE,
  CHECKS_MERCHANT_A10,
  countEnglishHeadings,
  countForbiddenTerms,
  FORBIDDEN_CASE_SENSITIVE,
  FORBIDDEN_INSENSITIVE,
  isValidBrowserChecks,
  MERCHANT_A10_PAGES,
  merchantA10PagePasses,
  MOBILE_CHECK_VIEWPORT,
  pageContentLoadedInPage,
  parseBrowserChecks,
  runMerchantA10PageChecks,
  USER_CONTENT_ATTRIBUTE,
  USER_CONTENT_HIDE_CSS,
  SCANNED_HEADING_SELECTOR,
  VIDEO_RETRY_EXHAUSTED_TEXT,
} from "./staging-browser-smoke-merchant.mjs";

const ALIAS = "celebrate-deal-staging.carry-digital-nomad.in.net";
const ORIGIN = `https://${ALIAS}`;
const INPUT = {
  CELEBRATEDEAL_SOURCE_SHA: "9193326824b8b6bf774bdfa28e4783a1a1b8f304",
  CELEBRATEDEAL_DEPLOYMENT_HOST: "celebrate-deal-staging-jtozttm8m-a25814740s-projects.vercel.app",
  JOB_SECRET: "synthetic-owner-session-secret",
  GITHUB_TOKEN: "synthetic-github-token",
  VERCEL_TOKEN: "synthetic-vercel-token",
  PATH: "synthetic-path",
};

test("checks selector fails closed to the core checks", () => {
  assert.equal(parseBrowserChecks(undefined), CHECKS_CORE);
  assert.equal(parseBrowserChecks(""), CHECKS_CORE);
  assert.equal(parseBrowserChecks("core"), CHECKS_CORE);
  assert.equal(parseBrowserChecks("merchant_a10"), CHECKS_MERCHANT_A10);
  assert.equal(parseBrowserChecks("everything"), CHECKS_CORE);
  assert.equal(isValidBrowserChecks("merchant_a10"), true);
  assert.equal(isValidBrowserChecks(undefined), true);
  assert.equal(isValidBrowserChecks("everything"), false);
  assert.equal(validateBrowserSmokeBinding(INPUT), true);
  assert.equal(validateBrowserSmokeBinding({ ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "merchant_a10" }), true);
  assert.equal(validateBrowserSmokeBinding({ ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "admin_everything" }), false);
});

test("workflow exposes the checks input with the old behavior as default", () => {
  const workflow = readFileSync(new URL("../.github/workflows/staging-browser-smoke.yml", import.meta.url), "utf8");
  assert.match(workflow, /checks:\s*\n\s*description:[^\n]*\n\s*required: false\n\s*default: core\n\s*type: choice\n\s*options:\n\s*- core\n\s*- merchant_a10/u);
  assert.match(workflow, /CELEBRATEDEAL_BROWSER_CHECKS: \$\{\{ inputs\.checks \}\}/u);
  // The new input never reaches the steps before secret injection as an extra secret or permission.
  assert.equal(workflow.slice(0, workflow.indexOf("Check authenticated staging pages with synthetic owner")).includes("secrets.JOB_SECRET"), false);
  assert.match(workflow, /default: fixed_alias/u);
});

test("forbidden-term patterns stay identical to src/lib/ui-copy-glossary-scan.ts", () => {
  const source = readFileSync(new URL("../src/lib/ui-copy-glossary-scan.ts", import.meta.url), "utf8");
  assert.ok(source.includes(`/${FORBIDDEN_INSENSITIVE.source}/${FORBIDDEN_INSENSITIVE.flags}`), "case-insensitive pattern drifted");
  assert.ok(source.includes(`/${FORBIDDEN_CASE_SENSITIVE.source}/;`), "case-sensitive pattern drifted");
});

test("glossary words are counted, never returned", () => {
  assert.equal(countForbiddenTerms("退款處理中，影片服務已暫停"), 0);
  assert.equal(countForbiddenTerms("Payment provider status: paid"), 2);
  assert.equal(countForbiddenTerms("OPEN Stream webhook"), 2);
  assert.equal(countForbiddenTerms("session token"), 2);
  assert.equal(countEnglishHeadings(["影片素材", " Platform referral payable ", "", "OK", "方案 Pro"]), 1);
});

const mainText = {
  videos: `影片素材\n${VIDEO_RETRY_EXHAUSTED_TEXT}`,
  clean: "帳單\n尚無帳單",
};

/** A fake page that serves one synthetic body per path and a configurable horizontal overflow. */
function fakePage({ texts = {}, headings = {}, overflow = 0, status = 200, finalUrl = null, errorBoundary = false, hidden = false, stuckLoading = false } = {}) {
  let current = ORIGIN;
  const viewports = [];
  const visited = [];
  const styles = [];
  const headingSelectors = [];
  const page = {
    viewports,
    visited,
    setViewportSize: async (size) => { viewports.push(size); },
    goto: async (url) => { current = finalUrl ?? url; visited.push(new URL(url).pathname); return { status: () => status }; },
    url: () => current,
    getByRole: () => ({ count: async () => (errorBoundary ? 1 : 0) }),
    locator: (selector) => {
      const path = new URL(current).pathname;
      if (selector === "#main-content") {
        return { first: () => ({ waitFor: async () => { if (hidden) throw new Error("not visible"); }, innerText: async () => texts[path] ?? mainText.clean }) };
      }
      headingSelectors.push(selector);
      return { allInnerTexts: async () => headings[path] ?? ["帳單"] };
    },
    styles,
    headingSelectors,
    addStyleTag: async ({ content }) => { styles.push(content); },
    evaluate: async () => overflow,
    waitForFunction: async (fn) => {
      assert.equal(fn, pageContentLoadedInPage);
      if (stuckLoading) throw new Error("loading boundary never replaced");
    },
  };
  return page;
}

test("merchant page checks pass on clean pages and sample every merchant route once", async () => {
  const page = fakePage();
  const hookLog = [];
  const results = await runMerchantA10PageChecks(page, {
    origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath,
    hooks: { onRoute: (id) => hookLog.push(`route:${id}`), afterNavigation: () => hookLog.push("nav"), beforeLeave: async () => { hookLog.push("leave"); } },
  });
  assert.deepEqual(page.visited, MERCHANT_A10_PAGES.map((entry) => entry.path));
  assert.equal(page.viewports.length, 0, "desktop keeps the runner viewport");
  assert.equal(results.length, MERCHANT_A10_PAGES.length);
  assert.ok(results.every((item) => item.pass === true && item.overflowPx === null));
  assert.equal(hookLog.filter((entry) => entry === "nav").length, results.length);
  assert.equal(hookLog.filter((entry) => entry === "leave").length, results.length);
  assert.equal(hookLog[0], "route:a10_dashboard");
  // Only the fixed vocabulary leaves the checker: no page text, no URL.
  for (const item of results) assert.deepEqual(Object.keys(item).sort(), ["contentVisible", "englishHeadings", "errorBoundaryVisible", "finalPath", "forbiddenTermHits", "moduleHidden", "overflowPx", "pass", "route", "scanned", "status", "videoRetryExhaustedNotices", "viewport"]);
});

test("video list counts the exhausted-retry notice and stays clean when the fixture has none", async () => {
  const withNotice = await runMerchantA10PageChecks(fakePage({ texts: { "/videos": mainText.videos } }), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES.find((entry) => entry.id === "videos")] });
  assert.equal(withNotice[0].videoRetryExhaustedNotices, 1);
  assert.equal(withNotice[0].pass, true);
  const none = await runMerchantA10PageChecks(fakePage(), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES.find((entry) => entry.id === "videos")] });
  assert.equal(none[0].videoRetryExhaustedNotices, 0);
  assert.equal(none[0].pass, true);
  // An untranslated status in the video list is caught by the glossary scan.
  const english = await runMerchantA10PageChecks(fakePage({ texts: { "/videos": "影片素材\nprovider error" } }), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES.find((entry) => entry.id === "videos")] });
  assert.equal(english[0].forbiddenTermHits, 1);
  assert.equal(english[0].pass, false);
});

test("billing copy scan flags English status words and English headings only on scanned pages", async () => {
  const dirty = fakePage({ texts: { "/billing/usage": "用量\nledger paid", "/dashboard": "provider session" }, headings: { "/billing/settlements": ["Platform referral payable"] } });
  const results = await runMerchantA10PageChecks(dirty, { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath });
  const by = Object.fromEntries(results.map((item) => [item.route, item]));
  assert.equal(by.billing_usage.forbiddenTermHits, 2);
  assert.equal(by.billing_usage.pass, false);
  assert.equal(by.billing_settlements.englishHeadings, 1);
  assert.equal(by.billing_settlements.pass, false);
  // Merchant-entered names on the dashboard and product list are not scanned.
  assert.equal(by.dashboard.scanned, false);
  assert.equal(by.dashboard.forbiddenTermHits, 0);
  assert.equal(by.dashboard.pass, true);
});

test("scanned pages hide merchant-entered titles and plan names before reading; other pages are untouched", async () => {
  const page = fakePage();
  const results = await runMerchantA10PageChecks(page, { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath });
  const scannedCount = results.filter((item) => item.scanned).length;
  assert.equal(scannedCount, MERCHANT_A10_PAGES.filter((entry) => entry.scanCopy).length);
  assert.equal(page.styles.length, scannedCount, "one style injection per scanned page, none for dashboard/products");
  assert.ok(page.styles.every((css) => css === USER_CONTENT_HIDE_CSS));
  assert.equal(USER_CONTENT_HIDE_CSS, `[${USER_CONTENT_ATTRIBUTE}]{display:none !important}`);
  // The page's own copy is still scanned in full: an English word outside user content keeps failing.
  const dirty = await runMerchantA10PageChecks(fakePage({ texts: { "/videos": "影片素材\n來源：Cloudflare Stream" } }), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES.find((entry) => entry.id === "videos")] });
  assert.equal(dirty[0].forbiddenTermHits, 1);
  assert.equal(dirty[0].pass, false);
});

test("video titles and plan names are marked as user content; the video source label is Chinese", () => {
  const videos = readFileSync(new URL("../src/app/(app)/videos/page.tsx", import.meta.url), "utf8");
  assert.match(videos, /<h2 data-user-content [^>]*>\{video\.title\}<\/h2>/u);
  assert.ok(videos.includes('"Cloudflare 影片服務"') && !videos.includes('"Cloudflare Stream"'));
  const plans = readFileSync(new URL("../src/app/(app)/billing/plans/page.tsx", import.meta.url), "utf8");
  assert.match(plans, /<h2 data-user-content [^>]*>\{plan\.name\}<\/h2>/u);
  // Only those two elements carry the attribute, or the scan would be blind to page copy.
  assert.equal((videos.match(/data-user-content/gu) ?? []).length, 1);
  assert.equal((plans.match(/data-user-content/gu) ?? []).length, 1);
});

test("mobile pass uses 375px and fails on horizontal overflow beyond rounding", async () => {
  const ok = fakePage({ overflow: 1 });
  const passResults = await runMerchantA10PageChecks(ok, { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "mobile" }, classifyFinalPath });
  assert.deepEqual(ok.viewports, [MOBILE_CHECK_VIEWPORT]);
  assert.equal(MOBILE_CHECK_VIEWPORT.width, 375);
  assert.ok(passResults.every((item) => item.overflowPx === 1 && item.pass));
  const wide = fakePage({ overflow: 34 });
  const failResults = await runMerchantA10PageChecks(wide, { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "mobile" }, classifyFinalPath });
  assert.ok(failResults.every((item) => item.overflowPx === 34 && !item.pass));
});

test("redirects, errors and invisible content fail a page", async () => {
  const run = (options) => runMerchantA10PageChecks(fakePage(options), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES[2]] });
  assert.equal((await run({ finalUrl: `${ORIGIN}/login?next=/private` }))[0].finalPath, "AUTH_REDIRECT");
  assert.equal((await run({ finalUrl: `${ORIGIN}/beta-agreement` }))[0].pass, false);
  assert.equal((await run({ status: 500 }))[0].pass, false);
  assert.equal((await run({ errorBoundary: true }))[0].pass, false);
  const invisible = (await run({ hidden: true }))[0];
  assert.equal(invisible.contentVisible, false);
  assert.equal(invisible.pass, false);
  assert.equal(merchantA10PagePasses({ status: 200, finalPath: "EXPECTED", contentVisible: true, errorBoundaryVisible: false, forbiddenTermHits: 0, englishHeadings: 0, overflowPx: null }), true);
  // A module the owner cannot see shows a fixed hidden notice; it is recorded, not treated as English copy.
  const hidden = await run({ texts: { "/videos": "這個模組目前保持隱藏" } });
  assert.equal(hidden[0].moduleHidden, true);
  assert.equal(hidden[0].pass, true);
});

test("a page still showing its loading boundary is not scanned as if it were the real page", async () => {
  const stuck = await runMerchantA10PageChecks(fakePage({ stuckLoading: true }), { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath, pages: [MERCHANT_A10_PAGES[2]] });
  assert.equal(stuck[0].contentVisible, false);
  assert.equal(stuck[0].scanned, false);
  assert.equal(stuck[0].pass, false);
  // The in-page predicate: a real heading passes, the "正在載入…" skeleton heading and a missing one do not.
  const original = globalThis.document;
  try {
    const withHeading = (text) => ({ querySelector: () => (text === null ? null : { textContent: text }) });
    globalThis.document = withHeading("影片素材");
    assert.equal(pageContentLoadedInPage(), true);
    globalThis.document = withHeading("正在載入影片庫");
    assert.equal(pageContentLoadedInPage(), false);
    globalThis.document = withHeading(null);
    assert.equal(pageContentLoadedInPage(), false);
  } finally { globalThis.document = original; }
  // Every loading boundary these routes can show starts with 「正在載入」.
  for (const file of ["src/app/(app)/loading.tsx", "src/app/(app)/videos/loading.tsx", "src/app/(app)/billing/loading.tsx"]) {
    assert.match(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), /正在載入/u, file);
  }
});

test("video page keeps the exhausted-retry notice that the staging check counts", () => {
  const page = readFileSync(new URL("../src/app/(app)/videos/page.tsx", import.meta.url), "utf8");
  assert.ok(page.includes(VIDEO_RETRY_EXHAUSTED_TEXT), "exhausted-retry copy changed; update VIDEO_RETRY_EXHAUSTED_TEXT");
  assert.ok(page.includes('<p role="status"'), "retry notice is a status region");
  for (const entry of MERCHANT_A10_PAGES) {
    assert.ok(readFileSync(new URL(`../src/app/(app)${entry.path}/page.tsx`, import.meta.url), "utf8").length > 0, `${entry.path} page exists`);
  }
});

/** Minimal Playwright stand-in: every goto commits, nothing fails, the runner only needs the shapes it reads. */
function fakeBrowser(state) {
  return {
    newContext: async () => ({
      route: async () => {},
      routeWebSocket: async () => {},
      request: {
        post: async () => ({ status: () => 204, dispose: async () => {} }),
        delete: async () => ({ status: () => 204, dispose: async () => {} }),
      },
      newPage: async () => {
        let current = ORIGIN;
        const locator = { first: () => locator, waitFor: async () => {}, count: async () => 0, getAttribute: async () => "6", selectOption: async () => {}, click: async () => { current = `${ORIGIN}/products`; } };
        return {
          mainFrame: () => ({}),
          waitForLoadState: async () => {},
          on: () => {},
          evaluate: async () => null,
          goto: async (url) => { current = url; state.core.push(new URL(url).pathname); return { status: () => 200 }; },
          getByRole: () => locator,
          getByLabel: () => ({ selectOption: async () => {} }),
          getByText: () => locator,
          locator: () => locator,
          waitForURL: async () => {},
          waitForFunction: async () => true,
          url: () => current,
        };
      },
      close: async () => {},
    }),
    close: async () => {},
  };
}

test("runner leaves the receipt unchanged without the extra checks and blocks when a merchant page fails", async () => {
  const run = async (env, merchantA10Checks) => {
    const state = { core: [] };
    const report = await runBrowserSmoke(env, {
      verifyLineage: async () => true,
      verifyAlias: async () => true,
      playwright: { chromium: { launch: async () => fakeBrowser(state) } },
      ...(merchantA10Checks ? { merchantA10Checks } : {}),
    });
    return { report, state };
  };
  const core = await run(INPUT, () => { throw new Error("must not run for the core checks"); });
  assert.equal(core.report.result, "PASS");
  assert.equal(core.report.merchantA10, undefined);
  assert.equal(core.report.journeys.length, 10);

  const calls = [];
  const good = async (page, options) => {
    calls.push({ viewport: options.viewport.id, origin: options.origin, host: options.targetHost, hooks: Object.keys(options.hooks).sort() });
    return [{ viewport: options.viewport.id, route: "videos", pass: true }];
  };
  const env = { ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "merchant_a10" };
  const extra = await run(env, good);
  assert.equal(extra.report.result, "PASS");
  assert.equal(extra.report.journeys.length, 10);
  assert.deepEqual(calls.map((call) => call.viewport), ["desktop", "mobile"]);
  assert.ok(calls.every((call) => call.origin === ORIGIN && call.host === ALIAS && call.hooks.join() === "afterNavigation,beforeLeave,onRoute"));
  assert.equal(extra.report.merchantA10.passed, true);
  assert.equal(extra.report.merchantA10.pages.length, 2);

  const bad = await run(env, async (page, options) => [{ viewport: options.viewport.id, route: "videos", pass: options.viewport.id !== "mobile" }]);
  assert.equal(bad.report.result, "BLOCKED");
  assert.equal(bad.report.reason, "BROWSER_JOURNEY_FAILED");
  assert.equal(bad.report.merchantA10.passed, false);
  assert.doesNotMatch(JSON.stringify(bad.report), new RegExp(INPUT.JOB_SECRET, "u"));

  // An invalid selector never starts a browser.
  const invalid = await run({ ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "nope" }, good);
  assert.equal(invalid.report.reason, "INVALID_BINDING");
  assert.equal(invalid.state.core.length, 0);
});

test("heading scan skips user-content headings in the selector, since hidden elements still report textContent", async () => {
  assert.equal(
    SCANNED_HEADING_SELECTOR,
    "#main-content h1:not([data-user-content]), #main-content h2:not([data-user-content]), #main-content h3:not([data-user-content])",
  );
  const page = fakePage();
  await runMerchantA10PageChecks(page, { origin: ORIGIN, targetHost: ALIAS, viewport: { id: "desktop" }, classifyFinalPath });
  assert.ok(page.headingSelectors.length > 0);
  assert.ok(page.headingSelectors.every((selector) => selector === SCANNED_HEADING_SELECTOR));
});
