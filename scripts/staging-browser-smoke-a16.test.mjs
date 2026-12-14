import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classifyFinalPath, runBrowserSmoke, validateBrowserSmokeBinding } from "./staging-browser-smoke.mjs";
import {
  CHECKS_MERCHANT_A16,
  closeExportInPage,
  EXPORT_CANDIDATES,
  EXPORT_PATH,
  EXPORT_REQUEST_BUDGET,
  exportSlotCheckAcceptable,
  merchantA16SummaryMarkdown,
  EXPORT_SLOT_OUTCOMES,
  EXPORT_SLOT_OUTCOME_MESSAGES,
  mobileChecksPass,
  openExportInPage,
  PROJECT_NAME_SAMPLE,
  PROJECT_SLUG_PATTERN,
  runMerchantA16MobileChecks,
  runPersonalDataExportSlotCheck,
} from "./staging-browser-smoke-a16.mjs";
import { CHECKS_CORE, isValidBrowserChecks, MOBILE_CHECK_VIEWPORT, parseBrowserChecks } from "./staging-browser-smoke-merchant.mjs";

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

test("merchant_a16 is a valid selector and unknown values still fail closed", () => {
  assert.equal(parseBrowserChecks("merchant_a16"), CHECKS_MERCHANT_A16);
  assert.equal(isValidBrowserChecks("merchant_a16"), true);
  assert.equal(parseBrowserChecks("merchant_a17"), CHECKS_CORE);
  assert.equal(validateBrowserSmokeBinding({ ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "merchant_a16" }), true);
});

test("workflow lists merchant_a16 and keeps core as the default", () => {
  const workflow = readFileSync(new URL("../.github/workflows/staging-browser-smoke.yml", import.meta.url), "utf8");
  assert.match(workflow, /default: core\r?\n\s*type: choice\r?\n\s*options:\r?\n\s*- core\r?\n\s*- merchant_a10\r?\n\s*- merchant_a16/u);
  assert.match(workflow, /merchant_a16 adds only/u);
});

test("the checked UI and export contracts still exist in the source", () => {
  const onboarding = readFileSync(new URL("../src/app/(app)/dashboard/dashboard-onboarding.tsx", import.meta.url), "utf8");
  assert.ok(onboarding.includes('id="dashboard-onboarding-toggle"'));
  const fields = readFileSync(new URL("../src/components/project-create-fields.tsx", import.meta.url), "utf8");
  assert.ok(fields.includes('name="name"') && fields.includes('name="slug"'));
  // Every candidate export exists, holds a slot, and needs no query parameter.
  const routeFiles = { customers: "customers/export", orders: "orders/export", electronic_invoices: "billing/electronic-invoices/export" };
  assert.deepEqual(EXPORT_CANDIDATES.map((candidate) => candidate.id), ["customers", "orders", "electronic_invoices"]);
  for (const candidate of EXPORT_CANDIDATES) {
    assert.equal(candidate.path, `/${routeFiles[candidate.id]}`);
    assert.ok(!candidate.path.includes("?"));
    const source = readFileSync(new URL(`../src/app/(app)/${routeFiles[candidate.id]}/route.ts`, import.meta.url), "utf8");
    assert.ok(source.includes("withPersonalDataExportSlot"), candidate.id);
  }
  assert.equal(EXPORT_PATH, "/customers/export");
  const lib = readFileSync(new URL("../src/lib/personal-data-export.ts", import.meta.url), "utf8");
  // The refusal text the page code tells apart from the per-minute limit.
  assert.ok(lib.includes("個匯出正在進行") && lib.includes("匯出太頻繁了"));
  assert.ok(lib.includes("PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR = 2"));
  assert.ok(readFileSync(new URL("../src/lib/account-rate-limit.ts", import.meta.url), "utf8").includes("personal_data_export: { limit: 5, windowMs: 60_000 }"));
  assert.ok(EXPORT_REQUEST_BUDGET <= 5);
});

test("the slug pattern matches what the app generates for the sample name", () => {
  assert.ok(PROJECT_SLUG_PATTERN.test("smoke-check-project-k3x9p"));
  assert.equal(PROJECT_SLUG_PATTERN.test("smoke-check-project"), false);
  assert.equal(PROJECT_SLUG_PATTERN.test("project-k3x9p"), false);
  assert.equal(PROJECT_NAME_SAMPLE, "Smoke Check Project");
});

/** A phone page: onboarding card state, project form and overflow are configurable. */
function mobilePage({ card = true, checked = false, listVisible = false, overflow = 0, slug = "smoke-check-project-k3x9p", hydrated = true, tapWorks = true } = {}) {
  let current = ORIGIN;
  const calls = { viewports: [], visited: [], filled: [], clicked: [] };
  let expanded = false;
  const page = {
    calls,
    setViewportSize: async (size) => { calls.viewports.push(size); },
    goto: async (url) => { current = url; calls.visited.push(new URL(url).pathname); return { status: () => 200 }; },
    url: () => current,
    evaluate: async () => overflow,
    waitForFunction: async (fn) => {
      if (!hydrated && fn.name === "elementHydratedInPage") throw new Error("not hydrated");
      return true;
    },
    locator: (selector) => {
      if (selector === "#main-content") return { first: () => ({ waitFor: async () => {} }) };
      if (selector === "#dashboard-onboarding-toggle") {
        return {
          count: async () => (card ? 1 : 0),
          isChecked: async () => checked || expanded,
          locator: () => ({ locator: () => ({ first: () => ({ isVisible: async () => listVisible || expanded, waitFor: async () => { if (!tapWorks) throw new Error("never visible"); } }) }) }),
        };
      }
      if (selector === 'label[for="dashboard-onboarding-toggle"]') return { click: async () => { calls.clicked.push("toggle"); if (tapWorks) expanded = true; } };
      if (selector === 'input[name="name"]') return { fill: async (value) => { calls.filled.push(value); } };
      if (selector === 'input[name="slug"]') return { inputValue: async () => slug };
      throw new Error(`unexpected selector ${selector}`);
    },
  };
  return page;
}

test("375px checks pass when the card is collapsed, the slug follows the name and nothing overflows", async () => {
  const page = mobilePage();
  const hooks = [];
  const item = await runMerchantA16MobileChecks(page, {
    origin: ORIGIN, targetHost: ALIAS, classifyFinalPath,
    hooks: { onRoute: (id) => hooks.push(id), afterNavigation: () => hooks.push("nav"), beforeLeave: async () => { hooks.push("leave"); } },
  });
  assert.deepEqual(page.calls.viewports, [MOBILE_CHECK_VIEWPORT]);
  assert.equal(MOBILE_CHECK_VIEWPORT.width, 375);
  assert.deepEqual(page.calls.visited, ["/dashboard", "/projects/new"]);
  assert.deepEqual(page.calls.filled, [PROJECT_NAME_SAMPLE]);
  assert.equal(item.pass, true);
  assert.deepEqual(hooks, ["a16_dashboard", "nav", "leave", "a16_project_form", "nav", "leave"]);
  // Fixed vocabulary only: no slug value, no page text.
  assert.deepEqual(Object.keys(item).sort(), ["dashboard", "pass", "projectForm", "viewport", "width"]);
  assert.doesNotMatch(JSON.stringify(item), /k3x9p/u);
});

test("375px checks fail on an open card, a slug that does not follow, an unhydrated form or overflow", async () => {
  const run = (options) => runMerchantA16MobileChecks(mobilePage(options), { origin: ORIGIN, targetHost: ALIAS, classifyFinalPath });
  assert.equal((await run({ checked: true })).dashboard.collapsedByDefault, false);
  assert.equal((await run({ listVisible: true })).pass, false);
  assert.equal((await run({ card: false })).pass, false);
  assert.equal((await run({ tapWorks: false })).dashboard.expandsOnTap, false);
  assert.equal((await run({ slug: "" })).projectForm.slugFollowsName, false);
  assert.equal((await run({ slug: "other-name-k3x9p" })).pass, false);
  const unhydrated = await run({ hydrated: false });
  assert.equal(unhydrated.projectForm.formHydrated, false);
  assert.equal(unhydrated.pass, false);
  assert.equal((await run({ overflow: 40 })).pass, false);
  assert.equal((await run({ overflow: 1 })).pass, true, "1px is sub-pixel rounding");
  assert.equal(mobileChecksPass({ dashboard: { finalPath: "AUTH_REDIRECT" }, projectForm: {} }), false);
});

/**
 * A page whose evaluate() plays a server with `slots` export slots: opened streams hold one until
 * closed. `releaseOnAbort` false models a platform that never delivers the abort. `heldStreams` false
 * models a fixture too small to hold a slot (every stream ends at once).
 */
function exportPage({ slots = 2, releaseOnAbort = true, heldStreams = true, refusal = "SLOT_BUSY", answers = null } = {}) {
  const open = new Set();
  const log = [];
  const paths = [];
  let calls = 0;
  return {
    log,
    open,
    paths,
    evaluate: async (fn, arg) => {
      if (fn === openExportInPage) {
        calls += 1;
        log.push(`open:${arg.id}`);
        paths.push(arg.path);
        if (answers) return answers[calls - 1] ?? { status: 429, kind: "SLOT_BUSY", retryAfterSeconds: 3 };
        if (open.size >= slots) return { status: 429, kind: refusal, retryAfterSeconds: 3 };
        if (heldStreams) open.add(arg.id);
        return { status: 200, kind: "STREAM", retryAfterSeconds: null };
      }
      if (fn === closeExportInPage) {
        log.push(`${arg.how}:${arg.id}`);
        if (arg.how === "abort" && !releaseOnAbort) return true;
        open.delete(arg.id);
        return true;
      }
      throw new Error("unexpected evaluate");
    },
  };
}

const noWait = async () => {};
const STREAM = { status: 200, kind: "STREAM", retryAfterSeconds: null };
const BUSY = { status: 429, kind: "SLOT_BUSY", retryAfterSeconds: 3 };

test("export slots: third request is refused, abort frees a slot, everything is closed at the end", async () => {
  const page = exportPage();
  const waits = [];
  const result = await runPersonalDataExportSlotCheck(page, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(result.outcome, "PASS");
  assert.deepEqual(result.statuses, [200, 200, 429, 200]);
  assert.equal(result.requests, 4);
  assert.equal(result.aborted, true);
  assert.deepEqual(page.log, ["open:A", "open:B", "open:C", "abort:A", "open:D", "cancel:B", "cancel:D"]);
  assert.equal(page.open.size, 0, "every stream is given back");
  assert.deepEqual(waits, [1_500]);
});

test("export slots: an abort that never frees the slot fails with the abort message, never skips", async () => {
  const page = exportPage({ releaseOnAbort: false });
  const result = await runPersonalDataExportSlotCheck(page, { wait: noWait });
  assert.equal(result.outcome, "ABORT_NOT_RELEASED");
  assert.ok(result.requests <= EXPORT_REQUEST_BUDGET);
  assert.match(EXPORT_SLOT_OUTCOME_MESSAGES.ABORT_NOT_RELEASED, /中斷沒有釋放名額（Vercel 可能沒傳遞 abort）/u);
  // Open streams are still cancelled on the way out.
  assert.ok(page.log.includes("cancel:B"));
});

test("export slots: a slot freed a little late is found by the single retry", async () => {
  const page = exportPage({ answers: [STREAM, STREAM, BUSY, BUSY, STREAM] });
  const waits = [];
  const result = await runPersonalDataExportSlotCheck(page, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(result.outcome, "PASS");
  assert.equal(result.requests, 5);
  assert.deepEqual(waits, [1_500, 5_000]);
});

test("export slots: a fixture too small to hold slots is reported as not verifiable, and is not a pass", async () => {
  const result = await runPersonalDataExportSlotCheck(exportPage({ heldStreams: false }), { wait: noWait });
  assert.equal(result.outcome, "SLOTS_NOT_HELD");
  assert.equal(result.requests, 3);
  assert.ok(EXPORT_SLOT_OUTCOMES.has(result.outcome));
  assert.match(EXPORT_SLOT_OUTCOME_MESSAGES.SLOTS_NOT_HELD, /匯出資料太少，無法驗證同時上限/u);
  assert.match(EXPORT_SLOT_OUTCOME_MESSAGES.RATE_LIMITED, /每分鐘下載次數上限/u);
});

test("export slots: only PASS and the two unverified outcomes keep merchant_a16 acceptable", () => {
  for (const outcome of ["PASS", "SLOTS_NOT_HELD", "RATE_LIMITED"]) assert.equal(exportSlotCheckAcceptable({ outcome }), true, outcome);
  for (const outcome of ["ABORT_NOT_RELEASED", "SETUP_FAILED", "REQUEST_FAILED", "NOPE"]) assert.equal(exportSlotCheckAcceptable({ outcome }), false, outcome);
  assert.equal(exportSlotCheckAcceptable(null), false);
});

test("export slots: uses the largest export first and moves on only when it is not available to the account", async () => {
  const first = exportPage();
  const picked = await runPersonalDataExportSlotCheck(first, { wait: noWait });
  assert.equal(picked.path, "customers");
  assert.ok(first.paths.every((path) => path === "/customers/export"));

  const OTHER = { status: 403, kind: "OTHER", retryAfterSeconds: null };
  const fallback = exportPage({ answers: [OTHER, STREAM, STREAM, BUSY, STREAM] });
  const result = await runPersonalDataExportSlotCheck(fallback, { wait: noWait });
  assert.equal(result.path, "orders");
  assert.equal(result.outcome, "PASS");
  assert.deepEqual(fallback.paths, ["/customers/export", "/orders/export", "/orders/export", "/orders/export", "/orders/export"]);

  // Two unavailable exports leave too little of the 5-request budget: a failure, never a silent pass.
  const exhausted = await runPersonalDataExportSlotCheck(exportPage({ answers: [OTHER, OTHER, STREAM, STREAM, BUSY, STREAM] }), { wait: noWait });
  assert.equal(exhausted.path, "electronic_invoices");
  assert.equal(exhausted.requests, 5);
  assert.equal(exhausted.outcome, "SETUP_FAILED");
});

test("summary names what was not verified in plain words", () => {
  const text = merchantA16SummaryMarkdown({ mobile: { pass: true }, exportSlot: { outcome: "SLOTS_NOT_HELD", path: "customers", requests: 3, message: EXPORT_SLOT_OUTCOME_MESSAGES.SLOTS_NOT_HELD } });
  assert.match(text, /手機 375px：通過/u);
  assert.match(text, /匯出同時上限：未能驗證/u);
  assert.match(text, /匯出資料太少，無法驗證同時上限/u);
  assert.match(merchantA16SummaryMarkdown({ mobile: { pass: false }, exportSlot: { outcome: "ABORT_NOT_RELEASED", path: "orders", requests: 5, message: EXPORT_SLOT_OUTCOME_MESSAGES.ABORT_NOT_RELEASED } }), /手機 375px：失敗[\s\S]*匯出同時上限：失敗/u);
});

test("export slots: leftover slot is waited for once; the per-minute limit and failures are told apart", async () => {
  const leftover = await runPersonalDataExportSlotCheck(exportPage({ answers: [BUSY, STREAM, STREAM, BUSY, STREAM] }), { wait: noWait });
  assert.equal(leftover.outcome, "PASS");
  assert.equal(leftover.requests, 5);

  assert.equal((await runPersonalDataExportSlotCheck(exportPage({ slots: 0, refusal: "RATE_LIMITED" }), { wait: noWait })).outcome, "RATE_LIMITED");
  assert.equal((await runPersonalDataExportSlotCheck(exportPage({ answers: [{ status: 500, kind: "OTHER", retryAfterSeconds: null }] }), { wait: noWait })).outcome, "SETUP_FAILED");
  assert.equal((await runPersonalDataExportSlotCheck(exportPage({ answers: [{ status: 0, kind: "NETWORK_ERROR", retryAfterSeconds: null }] }), { wait: noWait })).outcome, "REQUEST_FAILED");
  const thrown = { evaluate: async () => { throw new Error("page closed"); } };
  assert.equal((await runPersonalDataExportSlotCheck(thrown, { wait: noWait })).outcome, "REQUEST_FAILED");
  for (const outcome of EXPORT_SLOT_OUTCOMES) assert.ok(EXPORT_SLOT_OUTCOME_MESSAGES[outcome], outcome);
});

test("in-page helpers keep streams open until closed and return only fixed fields", async () => {
  const cancelled = [];
  const aborted = [];
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = {};
  let status = 200;
  globalThis.fetch = async (path, init) => {
    assert.equal(path, EXPORT_PATH);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    init.signal.addEventListener("abort", () => aborted.push(true));
    return {
      status,
      headers: { get: (name) => (name === "retry-after" ? "7" : null) },
      body: { getReader: () => ({ cancel: async () => { cancelled.push(true); } }) },
      text: async () => "目前已有 2 個匯出正在進行，請等其中一個下載完成後再試。",
    };
  };
  try {
    assert.deepEqual(await openExportInPage({ id: "A", path: EXPORT_PATH }), STREAM);
    assert.equal(cancelled.length + aborted.length, 0, "the body is not read or cancelled by opening");
    assert.equal(closeExportInPage({ id: "A", how: "abort" }), true);
    assert.equal(aborted.length, 1);
    assert.equal(closeExportInPage({ id: "A", how: "abort" }), false);
    await openExportInPage({ id: "B", path: EXPORT_PATH });
    closeExportInPage({ id: "B", how: "cancel" });
    assert.equal(cancelled.length, 1);
    status = 429;
    assert.deepEqual(await openExportInPage({ id: "C", path: EXPORT_PATH }), { status: 429, kind: "SLOT_BUSY", retryAfterSeconds: 7 });
    globalThis.fetch = async () => { throw new Error("net::ERR_FAILED"); };
    assert.deepEqual(await openExportInPage({ id: "D", path: EXPORT_PATH }), { status: 0, kind: "NETWORK_ERROR", retryAfterSeconds: null });
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

/** Minimal Playwright stand-in; see staging-browser-smoke-merchant.test.mjs. */
function fakeBrowser() {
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
          goto: async (url) => { current = url; return { status: () => 200 }; },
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

test("runner runs the A16 checks once (mobile), keeps core and a10 receipts unchanged, and blocks on a failed check", async () => {
  const run = async (env, deps = {}) => runBrowserSmoke(env, {
    verifyLineage: async () => true,
    verifyAlias: async () => true,
    playwright: { chromium: { launch: async () => fakeBrowser() } },
    merchantA10Checks: async () => { throw new Error("a10 pages must not run for merchant_a16"); },
    ...deps,
  });
  const core = await run(INPUT, { merchantA16Mobile: async () => { throw new Error("must not run"); }, merchantA16Export: async () => { throw new Error("must not run"); } });
  assert.equal(core.result, "PASS");
  assert.equal(core.merchantA16, undefined);

  const env = { ...INPUT, CELEBRATEDEAL_BROWSER_CHECKS: "merchant_a16" };
  const mobileCalls = [];
  const exportCalls = [];
  const good = await run(env, {
    merchantA16Mobile: async (page, options) => { mobileCalls.push(Object.keys(options.hooks).sort().join()); return { pass: true }; },
    merchantA16Export: async () => { exportCalls.push(1); return { outcome: "PASS", requests: 4 }; },
  });
  assert.equal(good.result, "PASS");
  assert.equal(mobileCalls.length, 1);
  assert.equal(exportCalls.length, 1);
  assert.equal(good.merchantA16.passed, true);
  assert.equal(good.merchantA16.exportSlot.message, EXPORT_SLOT_OUTCOME_MESSAGES.PASS);
  assert.equal(good.merchantA10, undefined);

  const abortFail = await run(env, {
    merchantA16Mobile: async () => ({ pass: true }),
    merchantA16Export: async () => ({ outcome: "ABORT_NOT_RELEASED", requests: 5 }),
  });
  assert.equal(abortFail.result, "BLOCKED");
  assert.equal(abortFail.reason, "BROWSER_JOURNEY_FAILED");
  assert.equal(abortFail.merchantA16.passed, false);
  assert.match(abortFail.merchantA16.exportSlot.message, /中斷沒有釋放名額/u);

  const mobileFail = await run(env, {
    merchantA16Mobile: async () => ({ pass: false }),
    merchantA16Export: async () => ({ outcome: "PASS", requests: 4 }),
  });
  assert.equal(mobileFail.result, "BLOCKED");

  // "Could not verify" outcomes stay visible in the receipt but do not block.
  for (const outcome of ["SLOTS_NOT_HELD", "RATE_LIMITED"]) {
    const unverified = await run(env, {
      merchantA16Mobile: async () => ({ pass: true }),
      merchantA16Export: async () => ({ outcome, requests: 3 }),
    });
    assert.equal(unverified.result, "PASS", outcome);
    assert.equal(unverified.merchantA16.passed, true);
    assert.equal(unverified.merchantA16.exportSlot.unverified, true);
    assert.equal(unverified.merchantA16.exportSlot.verified, false);
    assert.equal(unverified.merchantA16.exportSlot.message, EXPORT_SLOT_OUTCOME_MESSAGES[outcome]);
  }
  assert.equal(good.merchantA16.exportSlot.verified, true);
  // A failing phone check still blocks even when the export was only unverified.
  const mixed = await run(env, {
    merchantA16Mobile: async () => ({ pass: false }),
    merchantA16Export: async () => ({ outcome: "SLOTS_NOT_HELD", requests: 3 }),
  });
  assert.equal(mixed.result, "BLOCKED");
  const setupFail = await run(env, {
    merchantA16Mobile: async () => ({ pass: true }),
    merchantA16Export: async () => ({ outcome: "SETUP_FAILED", requests: 3 }),
  });
  assert.equal(setupFail.result, "BLOCKED");
  assert.doesNotMatch(JSON.stringify(mobileFail), new RegExp(INPUT.JOB_SECRET, "u"));
});
