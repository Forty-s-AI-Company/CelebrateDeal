import { appendFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { verifyMvpPayUniLineage } from "./mvp-payuni-sandbox-e2e.mjs";
import { STAGING_ALIAS_HOST, verifyAliasAttestation, verifyShaOnProtectedMaster } from "./secure-staging-runner.mjs";
import {
  elementHydratedInPage,
  HYDRATION_TIMEOUT_MS,
  MOBILE_NAV_MORE_BUTTON,
  MOBILE_NAV_PRODUCTS_LINK,
  waitForMobileNavHydration,
} from "./staging-browser-hydration.mjs";
import { CHECKS_MERCHANT_A10, CHECKS_MERCHANT_A16, isValidBrowserChecks, parseBrowserChecks, runMerchantA10PageChecks } from "./staging-browser-smoke-merchant.mjs";
import { EXPORT_SLOT_OUTCOME_MESSAGES, EXPORT_SLOT_UNVERIFIED_OUTCOMES, exportSlotCheckAcceptable, merchantA16SummaryMarkdown, runMerchantA16MobileChecks, runPersonalDataExportSlotCheck } from "./staging-browser-smoke-a16.mjs";

export { elementHydratedInPage, MOBILE_NAV_MORE_BUTTON, MOBILE_NAV_PRODUCTS_LINK, waitForMobileNavHydration };

const SOURCE_SHA = /^[a-f0-9]{40}$/u;
const PREVIEW_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/u;
const STAGING_ALIAS = STAGING_ALIAS_HOST;
const VERCEL_SCOPE = "a25814740s-projects";
const VERCEL_PROJECT = "celebrate-deal-staging";
const PRODUCT_ID = "wp4_synthetic_product_v1";
// Headings follow the merged UI copy (PageHeader titles); scripts/staging-smoke-selectors.test.mjs
// fails when a page renames them, so the staging run cannot silently go stale again.
export const ROUTES = [
  { id: "dashboard", path: "/dashboard", heading: "營運總覽" },
  { id: "products", path: "/products", heading: "商品" },
  { id: "product_preview", path: `/products/${PRODUCT_ID}/preview`, heading: "商品預覽" },
  { id: "product_edit", path: `/products/${PRODUCT_ID}/edit`, heading: "編輯商品" },
  { id: "billing_plans", path: "/billing/plans", heading: "方案" },
];

// The app-shell navigation lands on the product list; same PageHeader title as ROUTES.products.
export const PRODUCTS_HEADING = ROUTES.find((route) => route.id === "products").heading;
export const FULFILLMENT_SELECT = 'select[name="fulfillmentType"]';
export const DELIVERY_GROUP_NAME = "付款後交付設定";
const GLOBAL_ERROR_HEADING = "系統暫時無法顯示這個頁面";
const BROWSER_FAILURE_STEPS = new Set([
  "NONE", "FULFILLMENT_HYDRATED", "FULFILLMENT_SELECT_DIGITAL", "DELIVERY_GROUP_VISIBLE", "FULFILLMENT_SELECT_PHYSICAL", "DELIVERY_GROUP_HIDDEN",
  "NAV_MORE_HYDRATED", "NAV_MORE_OPEN", "NAV_MORE_PRODUCTS_LINK", "NAV_PRODUCTS_LINK", "NAV_PRODUCTS_URL",
]);
const FULFILLMENT_VALUES = new Set(["physical", "digital", "service", "course"]);
const READY_STATES = new Set(["loading", "interactive", "complete"]);

/**
 * 2026-11-05 run 42064913257: the select already showed "digital" but the delivery fieldset
 * never rendered. `page.goto` only waits for DOMContentLoaded, so on staging the option was
 * chosen on server HTML before React hydrated the form; the change event never reached React
 * state. Wait for React to own the select before interacting.
 */
export async function waitForFulfillmentHydration(page, timeout = HYDRATION_TIMEOUT_MS) {
  await page.waitForFunction(elementHydratedInPage, FULFILLMENT_SELECT, { timeout });
}

export function browserFailureStep(step) {
  return BROWSER_FAILURE_STEPS.has(step) ? step : "UNKNOWN";
}

/** Path class of the page when the browser stopped; ROUTES ids only, never the URL. */
export function classifyFailurePath(url, targetHost = STAGING_ALIAS) {
  try {
    const parsed = new URL(url);
    if (parsed.href === "about:blank") return "BLANK";
    if (parsed.hostname !== targetHost) return "OFF_HOST";
    const route = ROUTES.find((item) => item.path === parsed.pathname);
    if (route) return route.id.toUpperCase();
    if (/^\/(?:login|mfa)(?:\/|$)/u.test(parsed.pathname)) return "AUTH_REDIRECT";
    if (parsed.pathname === "/beta-agreement") return "BETA_AGREEMENT_GATE";
    return "OTHER_SAME_HOST";
  } catch { return "INVALID_URL"; }
}

/**
 * DOM counts for the product-edit interaction after a failure: is the select there, which
 * fixed option is selected, is the delivery group rendered, did the root error boundary
 * replace the page. Counts are bounded to 0-9; the option value is a fixed enum.
 */
export async function captureFailureDom(page) {
  const bounded = (value) => (Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 9) : null);
  const within = (promise) => Promise.race([promise, new Promise((resolve) => { setTimeout(() => resolve(null), 1_500); })]);
  try {
    const select = page.locator(FULFILLMENT_SELECT);
    const selectCount = bounded(await within(select.count()));
    const selected = selectCount === 1 ? await within(select.inputValue({ timeout: 1_000 }).catch(() => null)) : null;
    // Booleans and a fixed enum only; the page function never returns DOM text.
    const hydrated = typeof page.evaluate === "function"
      ? await within(page.evaluate(elementHydratedInPage, FULFILLMENT_SELECT).catch(() => null)) : null;
    const readyState = typeof page.evaluate === "function"
      ? await within(page.evaluate(() => document.readyState).catch(() => null)) : null;
    return {
      fulfillmentSelects: selectCount,
      fulfillmentValue: FULFILLMENT_VALUES.has(selected) ? selected : selectCount === 1 ? "OTHER" : "NONE",
      fulfillmentHydrated: typeof hydrated === "boolean" ? hydrated : null,
      documentReadyState: READY_STATES.has(readyState) ? readyState : "UNKNOWN",
      deliveryGroups: bounded(await within(page.getByRole("group", { name: DELIVERY_GROUP_NAME }).count())),
      globalErrorVisible: (await within(page.getByRole("heading", { name: GLOBAL_ERROR_HEADING, exact: true }).count())) > 0,
      mainContent: bounded(await within(page.locator("#main-content").count())),
    };
  } catch { return null; }
}

/** Match only the fixed read-only Dashboard details endpoint; never persist the URL. */
export function isDashboardDetailsGet(request, targetHost = STAGING_ALIAS) {
  try {
    const url = new URL(request.url());
    return request.method() === "GET" && url.hostname === targetHost
      && url.pathname === "/api/dashboard/details";
  } catch { return false; }
}

function emptyReport(reason = "NOT_RUN", sourceSha = null) {
  return {
    schemaVersion: "celebratedeal-staging-browser-smoke/v2",
    sourceSha: SOURCE_SHA.test(sourceSha ?? "") ? sourceSha : null,
    deploymentHost: null,
    result: "BLOCKED",
    reason,
    lineage: "NOT_VERIFIED",
    aliasBinding: "NOT_VERIFIED",
    session: "NOT_RUN",
    journeys: [],
    browser: {
      pageErrors: 0, sameHost5xx: 0, criticalResourceFailures: 0, navigationInteractionsPassed: 0,
      criticalResourceFailureCategories: { http4xxScript: 0, http4xxStylesheet: 0, http5xxScript: 0, http5xxStylesheet: 0, abortedScript: 0, abortedStylesheet: 0, networkScript: 0, networkStylesheet: 0, pendingScript: 0, pendingStylesheet: 0 },
      firstCriticalResourceFailure: null,
      firstCriticalResourceFailureKind: null,
      // Diagnostic only: requests of a document that a committed navigation replaced.
      supersededDocumentAborts: { script: 0, stylesheet: 0 },
      firstSupersededDocumentAbort: null,
      navigationFailure: null,
      hydrationInteractionsPassed: 0,
      externalRequestsBlocked: 0, unsafeRequestsBlocked: 0,
      safeAttributionResets: 0,
      observabilitySuppressed: { sentryTunnel: 0, cspReportApi: 0 },
      unsafeRequestCategories: { next: 0, api: 0, page: 0, other: 0 }, webSocketsBlocked: 0,
      unsafeRequestDetails: { vercelTelemetry: 0, sentryTunnel: 0, cspReportApi: 0, analyticsApi: 0, authApi: 0, otherApi: 0, other: 0 },
      executionPhase: "NOT_STARTED", failureCategory: "NONE",
      activeViewport: "NONE", activeRoute: "NONE",
      // Fixed name of the wait that threw, the route class the page was on, and DOM counts
      // for the product-edit interaction. Never a URL, selector text from the page, or value.
      failureStep: "NONE", failurePath: "NONE", failureDom: null,
    },
    sideEffects: { syntheticSessionCreated: 0, syntheticSessionRevoked: 0, checkoutPosts: 0, paymentSubmissions: 0, uploads: 0, emails: 0 },
  };
}

/** `secretName` selects the owner bearer the runner sends (F-016: Stream smoke uses OPS_SMOKE_SECRET). */
export function validateBrowserSmokeBinding(env, secretName = "JOB_SECRET") {
  const secret = env[secretName];
  return ["fixed_alias", "immutable_preview"].includes(env.CELEBRATEDEAL_BROWSER_SURFACE ?? "fixed_alias")
    && isValidBrowserChecks(env.CELEBRATEDEAL_BROWSER_CHECKS)
    && SOURCE_SHA.test(env.CELEBRATEDEAL_SOURCE_SHA ?? "")
    && PREVIEW_HOST.test(env.CELEBRATEDEAL_DEPLOYMENT_HOST ?? "")
    && typeof env.GITHUB_TOKEN === "string" && env.GITHUB_TOKEN.length > 0
    && typeof env.VERCEL_TOKEN === "string" && env.VERCEL_TOKEN.length > 0
    && typeof secret === "string"
    && secret.length >= (secretName === "OPS_SMOKE_SECRET" ? 32 : 16);
}

function vercelApiFailure(response, resource) {
  if (response.status === 401) return `${resource}_AUTH_REJECTED`;
  if (response.status === 403) return `${resource}_PERMISSION_DENIED`;
  if (response.status === 404) return `${resource}_NOT_FOUND`;
  return `${resource}_API_ERROR`;
}

/**
 * Vercel API view of the alias. Returns a fixed reason code plus, once the alias record was
 * read, its deployment id (a non-secret `dpl_` identifier kept for audit). Never includes the
 * token or any other provider response field.
 */
async function inspectStagingAliasBinding(env, fetchImpl) {
  if (!SOURCE_SHA.test(env.CELEBRATEDEAL_SOURCE_SHA ?? "")
    || !PREVIEW_HOST.test(env.CELEBRATEDEAL_DEPLOYMENT_HOST ?? "")) return { reason: "SOURCE_BINDING_INVALID", aliasDeploymentId: null };
  if (typeof env.VERCEL_TOKEN !== "string" || env.VERCEL_TOKEN.length === 0) return { reason: "VERCEL_TOKEN_MISSING", aliasDeploymentId: null };
  const headers = { Authorization: `Bearer ${env.VERCEL_TOKEN}` };
  const options = { headers, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10_000) };
  let aliasDeploymentId = null;
  try {
    const aliasResponse = await fetchImpl(`https://api.vercel.com/v4/aliases/${STAGING_ALIAS}?slug=${VERCEL_SCOPE}`, options);
    if (aliasResponse.status !== 200) return { reason: vercelApiFailure(aliasResponse, "ALIAS"), aliasDeploymentId };
    const alias = await aliasResponse.json();
    if (alias.alias !== STAGING_ALIAS || alias.redirect || alias.deletedAt || !/^dpl_[a-zA-Z0-9]{1,64}$/u.test(alias.deploymentId)) return { reason: "ALIAS_METADATA_INVALID", aliasDeploymentId };
    aliasDeploymentId = alias.deploymentId;
    const deploymentResponse = await fetchImpl(`https://api.vercel.com/v13/deployments/${env.CELEBRATEDEAL_DEPLOYMENT_HOST}?slug=${VERCEL_SCOPE}`, options);
    if (deploymentResponse.status !== 200) return { reason: vercelApiFailure(deploymentResponse, "DEPLOYMENT"), aliasDeploymentId };
    const deployment = await deploymentResponse.json();
    if (alias.deploymentId !== deployment.id) return { reason: "ALIAS_DEPLOYMENT_MISMATCH", aliasDeploymentId };
    if (alias.projectId !== deployment.projectId) return { reason: "ALIAS_PROJECT_MISMATCH", aliasDeploymentId };
    if (deployment.url !== env.CELEBRATEDEAL_DEPLOYMENT_HOST
      || deployment.name !== VERCEL_PROJECT || deployment.target !== null || deployment.readyState !== "READY") return { reason: "DEPLOYMENT_METADATA_INVALID", aliasDeploymentId };
    return { reason: "VERIFIED", aliasDeploymentId };
  } catch {
    return { reason: "VERCEL_API_EXCEPTION", aliasDeploymentId };
  }
}

/** Return only a fixed reason code; never include the token or provider response. */
export async function diagnoseStagingAliasBinding(env, fetchImpl = fetch) {
  return (await inspectStagingAliasBinding(env, fetchImpl)).reason;
}

// Only answers that mean "this token cannot read the alias" fall back. A definitive
// negative from Vercel (mismatch, invalid metadata, 404, API error) stays NOT_VERIFIED.
const ALIAS_API_CREDENTIAL_FAILURES = new Set([
  "VERCEL_TOKEN_MISSING",
  "ALIAS_AUTH_REJECTED",
  "ALIAS_PERMISSION_DENIED",
  "DEPLOYMENT_AUTH_REJECTED",
  "DEPLOYMENT_PERMISSION_DENIED",
]);

// When the token could read the alias record but not the deployment, the alias's deployment
// id is kept in the output so the self-attested deployment can be audited afterwards.
const DEPLOYMENT_CREDENTIAL_FAILURES = new Set(["DEPLOYMENT_AUTH_REJECTED", "DEPLOYMENT_PERMISSION_DENIED"]);

/**
 * Alias binding proof:
 *  1. VERCEL_API: Vercel's alias record names the exact Preview deployment. This is the
 *     primary, independent proof; it is preferred whenever the token can read the record.
 *  2. SELF_ATTESTATION, only when the token cannot read that record. This is the SAME proof
 *     the --verify-lineage step already made (protected-master SHA + alias /api/health
 *     identity), not a second independent one. It stops an honest but unreviewed deployment;
 *     it cannot stop a deployment whose own code forges VERCEL_GIT_COMMIT_SHA/VERCEL_URL.
 * Returns fixed codes, plus the alias deployment id when it was read.
 */
export async function diagnoseStagingAliasBindingWithFallback(env, fetchImpl = fetch, dependencies = {}) {
  const inspected = dependencies.diagnoseAlias
    ? { reason: await dependencies.diagnoseAlias(env, fetchImpl), aliasDeploymentId: null }
    : await inspectStagingAliasBinding(env, fetchImpl);
  const vercelApi = inspected.reason;
  const audit = DEPLOYMENT_CREDENTIAL_FAILURES.has(vercelApi) && inspected.aliasDeploymentId
    ? { aliasDeploymentId: inspected.aliasDeploymentId }
    : {};
  if (vercelApi === "VERIFIED") return { reason: "VERIFIED", method: "VERCEL_API", vercelApi };
  if (!ALIAS_API_CREDENTIAL_FAILURES.has(vercelApi)) return { reason: vercelApi, method: "NONE", vercelApi };
  try {
    await (dependencies.verifyShaOnProtectedMasterImpl ?? verifyShaOnProtectedMaster)(env.CELEBRATEDEAL_SOURCE_SHA, env.GITHUB_TOKEN, fetchImpl);
    const attested = await (dependencies.verifyAliasAttestationImpl ?? verifyAliasAttestation)({
      sourceSha: env.CELEBRATEDEAL_SOURCE_SHA,
      previewHost: env.CELEBRATEDEAL_DEPLOYMENT_HOST,
    }, fetchImpl);
    if (attested?.host === STAGING_ALIAS && attested.commitShaMatched === true && attested.vercelUrlMatched === true) {
      return { reason: "VERIFIED", method: "SELF_ATTESTATION", vercelApi, ...audit };
    }
    return { reason: "ALIAS_ATTESTATION_FAILED", method: "NONE", vercelApi, ...audit };
  } catch (error) {
    const code = typeof error?.message === "string"
      && /^(?:ALIAS_ATTESTATION_[A-Z_]+|SOURCE_NOT_ON_PROTECTED_MASTER|PROTECTED_MASTER_CHECK_FAILED)$/u.test(error.message)
      ? error.message
      : "ALIAS_ATTESTATION_FAILED";
    return { reason: code, method: "NONE", vercelApi, ...audit };
  }
}

/** Compare trusted Vercel alias metadata (or, without API access, the alias self-attestation) with the exact Preview. */
export async function verifyStagingAliasBinding(env, fetchImpl = fetch) {
  return (await diagnoseStagingAliasBindingWithFallback(env, fetchImpl)).reason === "VERIFIED";
}

/** Attest only this staging project's immutable Preview before sending an owner credential. */
export async function diagnoseStagingPreviewBinding(env, fetchImpl = fetch) {
  if (!SOURCE_SHA.test(env.CELEBRATEDEAL_SOURCE_SHA ?? "")
    || !PREVIEW_HOST.test(env.CELEBRATEDEAL_DEPLOYMENT_HOST ?? "")) return "SOURCE_BINDING_INVALID";
  if (typeof env.VERCEL_TOKEN !== "string" || env.VERCEL_TOKEN.length === 0) return "VERCEL_TOKEN_MISSING";
  try {
    const response = await fetchImpl(`https://api.vercel.com/v13/deployments/${env.CELEBRATEDEAL_DEPLOYMENT_HOST}?slug=${VERCEL_SCOPE}`, {
      headers: { Authorization: `Bearer ${env.VERCEL_TOKEN}` }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) return vercelApiFailure(response, "DEPLOYMENT");
    const deployment = await response.json();
    if (!/^dpl_[a-zA-Z0-9]+$/u.test(deployment.id ?? "")
      || deployment.url !== env.CELEBRATEDEAL_DEPLOYMENT_HOST || deployment.name !== VERCEL_PROJECT
      || deployment.target !== null || deployment.readyState !== "READY"
      || deployment.meta?.githubCommitSha !== env.CELEBRATEDEAL_SOURCE_SHA) return "DEPLOYMENT_METADATA_INVALID";
    return "VERIFIED";
  } catch { return "VERCEL_API_EXCEPTION"; }
}

/** Emit only a fixed category; the failing resource URL and network error stay private. */
export function classifyCriticalResourceResponse(response, targetHost = STAGING_ALIAS) {
  try {
    const url = new URL(response.url());
    const type = response.request().resourceType();
    if (url.hostname !== targetHost || response.status() < 400 || !["script", "stylesheet"].includes(type)) return null;
    return `http${response.status() < 500 ? "4xx" : "5xx"}${type === "script" ? "Script" : "Stylesheet"}`;
  } catch { return null; }
}

export function classifyCriticalResourceRequestFailure(request, targetHost = STAGING_ALIAS) {
  try {
    const type = request.resourceType();
    if (new URL(request.url()).hostname !== targetHost || !["script", "stylesheet"].includes(type)) return null;
    const aborted = classifyCriticalResourceFailureKind(request) === "ABORTED";
    return `${aborted ? "aborted" : "network"}${type === "script" ? "Script" : "Stylesheet"}`;
  } catch { return null; }
}

/** Playwright returns { errorText }; persist only a fixed network-error class. */
export function classifyCriticalResourceFailureKind(request) {
  const failure = request.failure?.();
  const errorText = typeof failure === "string" ? failure : failure?.errorText;
  if (typeof errorText !== "string") return "UNKNOWN";
  if (errorText.includes("net::ERR_ABORTED")) return "ABORTED";
  if (errorText.includes("net::ERR_TIMED_OUT")) return "TIMEOUT";
  if (errorText.includes("net::ERR_CONNECTION_RESET")) return "CONNECTION_RESET";
  if (errorText.includes("net::ERR_NAME_NOT_RESOLVED")) return "DNS";
  return "OTHER_NETWORK";
}

// Upper bound for one document's same-host scripts and stylesheets to finish before the
// runner leaves it. Staging chunks normally finish well under a second.
export const CRITICAL_RESOURCE_SETTLE_TIMEOUT_MS = 10_000;

/** Same-host JavaScript or stylesheet: the resources whose loss breaks a page. */
export function isCriticalResourceRequest(request, targetHost = STAGING_ALIAS) {
  try {
    return ["script", "stylesheet"].includes(request.resourceType()) && new URL(request.url()).hostname === targetHost;
  } catch { return false; }
}

/** Fixed category for a critical request that never finished within the settle bound. */
export function classifyPendingCriticalResource(request) {
  try { return request.resourceType() === "stylesheet" ? "pendingStylesheet" : "pendingScript"; } catch { return "pendingScript"; }
}

/**
 * 2026-11-18 runs 44256624407 and 44257523657: the only failure was one `abortedScript` in
 * PAGE_NAVIGATION. The runner left each page after DOMContentLoaded and the SSR assertions
 * while that page's own async chunks were still downloading; `page.goto` replaced the
 * document and Chromium cancelled them with net::ERR_ABORTED. The next page does not
 * request the previous page's route chunks again, so forgiving such an abort would also
 * hide a chunk that hung. The runner therefore waits (bounded) for every in-flight
 * critical request of a page before it leaves it; one still running at the bound is a
 * critical `pending*` failure (see waitForCriticalResources).
 *
 * This tracker is the narrow remainder. It records the critical requests in flight and
 * main-frame document navigations, and decides an ERR_ABORTED:
 *  - SUPERSEDED (diagnostic only) only when the request was already in flight when the
 *    navigation request was sent AND that navigation then committed (main frame navigated
 *    to the navigation's final URL, so pushState/replaceState/hash changes never count).
 *    Chromium reports these aborts before `framenavigated`, so they wait for `settle`.
 *  - CRITICAL in every other case: no navigation pending, a request started after the
 *    navigation began, a navigation that failed or never committed, or any abort after the
 *    final settle (the tracker is then closed).
 * Non-abort failures and 4xx/5xx responses never come here; they are critical at once.
 */
function withoutFragment(url) {
  const index = url.indexOf("#");
  return index === -1 ? url : url.slice(0, index);
}

export function createDocumentAbortTracker(page, isTracked = () => true) {
  const mainFrame = () => (typeof page.mainFrame === "function" ? page.mainFrame() : null);
  const isMainDocumentNavigation = (request) => {
    try {
      return typeof request.isNavigationRequest === "function" && request.isNavigationRequest() === true
        && typeof request.frame === "function" && request.frame() === mainFrame() && mainFrame() !== null;
    } catch { return false; }
  };
  const inflight = new Set();
  const reported = new WeakSet();
  let started = 0;
  let committed = 0;
  let pending = false;
  let pendingUrl = null;
  let inflightAtNavigation = new Set();
  let deferred = [];
  let closed = false;
  return {
    onRequest(request) {
      if (isMainDocumentNavigation(request)) {
        // A redirect hop keeps the first hop's snapshot; only its final URL can commit.
        if (!pending) inflightAtNavigation = new Set(inflight);
        started += 1;
        pending = true;
        try { pendingUrl = request.url(); } catch { pendingUrl = null; }
        return;
      }
      if (isTracked(request)) inflight.add(request);
    },
    onRequestFinished(request) { inflight.delete(request); },
    onRequestFailed(request) {
      inflight.delete(request);
      if (isMainDocumentNavigation(request)) pending = false;
    },
    onFrameNavigated(frame) {
      let url = null;
      try { url = frame.url(); } catch { /* fail closed: no commit */ }
      if (!pending || frame !== mainFrame() || url === null || pendingUrl === null
        || withoutFragment(url) !== withoutFragment(pendingUrl)) return;
      committed = started;
      pending = false;
    },
    /** Critical requests still running, in request order. */
    inflight() { return [...inflight]; },
    /** A request already reported as pending is not reported again when it is cancelled. */
    markReported(request) { reported.add(request); inflight.delete(request); },
    /** True for a request already counted as pending: however it ends, it is not counted again. */
    isReported(request) { return reported.has(request); },
    /** "REPORTED", "CRITICAL" now, or "DEFERRED" until the pending navigation is decided. */
    classifyAbort(request, entry) {
      if (reported.has(request)) return "REPORTED";
      if (closed || !pending || !inflightAtNavigation.has(request)) return "CRITICAL";
      deferred.push({ ...entry, navigation: started });
      return "DEFERRED";
    },
    /**
     * Call only once the navigation has resolved (after `goto`/`waitForURL`, or at the end).
     * An entry whose navigation did not commit is CRITICAL; `final` closes the tracker.
     */
    settle({ final = false } = {}) {
      const decided = deferred.map((entry) => ({ entry, outcome: committed >= entry.navigation ? "SUPERSEDED" : "CRITICAL" }));
      deferred = [];
      pending = false;
      inflightAtNavigation = new Set();
      if (final) closed = true;
      return decided;
    },
  };
}

// After load, the page must stay this long with no critical request in flight, so a lazy
// chunk requested shortly after load is waited for too (#658 review MINOR-1).
export const CRITICAL_RESOURCE_QUIET_WINDOW_MS = 500;

/**
 * Wait (bounded) for the page's load event, then until no critical request has been in
 * flight for `quietWindowMs` in a row. Returns the requests still running at the bound;
 * the caller reports them as critical. A slow chunk that finishes in time passes; a hung
 * one (including one requested after load) blocks.
 */
export async function waitForCriticalResources(page, tracker, timeoutMs = CRITICAL_RESOURCE_SETTLE_TIMEOUT_MS,
  quietWindowMs = CRITICAL_RESOURCE_QUIET_WINDOW_MS) {
  const deadline = Date.now() + timeoutMs;
  if (typeof page.waitForLoadState === "function") {
    await page.waitForLoadState("load", { timeout: timeoutMs }).catch(() => {});
  }
  let quietSince = null;
  while (Date.now() < deadline) {
    if (tracker.inflight().length > 0) quietSince = null;
    else {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietWindowMs) break;
    }
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  return tracker.inflight();
}

/** A failed same-host JavaScript or stylesheet request invalidates SSR-only success. */
export function isCriticalResourceFailure(response) {
  return classifyCriticalResourceResponse(response) !== null;
}

export function isFailedCriticalResourceRequest(request) {
  return classifyCriticalResourceRequestFailure(request) !== null;
}

/** Permit only known same-host browser telemetry and the mount-time attribution reset as local no-ops. */
export function classifyBrowserRequest(request, targetHost = STAGING_ALIAS) {
  let url;
  try { url = new URL(request.url()); } catch { return "EXTERNAL"; }
  if (url.protocol !== "https:" || url.hostname !== targetHost || url.port || url.username || url.password) return "EXTERNAL";
  if (["GET", "HEAD"].includes(request.method())) return "READ";
  if (request.method() === "POST" && url.pathname === "/monitoring") return "SENTRY_TUNNEL";
  if (request.method() === "POST" && url.search === "" && url.pathname === "/api/security/csp-report") return "CSP_REPORT";
  if (request.method() === "POST"
    && url.pathname === "/api/affiliate-attribution/direct-entry"
    && url.search === ""
    && request.headers()["x-celebratedeal-client"] === "web"
    && request.headers()["content-type"]?.startsWith("application/json")
    && !request.postData()) return "ATTRIBUTION_RESET";
  return "UNSAFE";
}

export function classifySessionStatus(status) {
  if (status === 204) return "ISSUED";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 404) return "FIXTURE_UNAVAILABLE";
  if (status === 503) return "SERVICE_UNAVAILABLE";
  return "HTTP_REJECTED";
}

/** The app shell renders separate navigation landmarks at mobile width. */
export function appNavigationSelectorForViewport(viewportId) {
  return viewportId === "mobile"
    ? 'nav[aria-label="行動版主要導覽"]:visible'
    : 'nav[aria-label="主要導覽"]:visible';
}

/** Persist only a fixed category; redirected URLs may contain private query data. */
export function classifyFinalPath(url, expectedPath, targetHost = STAGING_ALIAS) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== targetHost || parsed.port || parsed.username || parsed.password) return "OFF_HOST";
    if (parsed.pathname === expectedPath) return "EXPECTED";
    if (/^\/(?:login|mfa)(?:\/|$)/u.test(parsed.pathname)) return "AUTH_REDIRECT";
    // O-11: the fixture vendor has not accepted the current 封測合作協議 (re-run the WP4 fixture ensure).
    if (parsed.pathname === "/beta-agreement") return "BETA_AGREEMENT_GATE";
    return "OTHER_SAME_HOST";
  } catch {
    return "INVALID_URL";
  }
}

/** Record only fixed DOM milestones after a timed-out document navigation. */
async function capturePartialNavigation(page) {
  try {
    const snapshot = await Promise.race([
      page.evaluate(() => ({
        readyState: document.readyState,
        bodyPresent: Boolean(document.body),
        dashboardShellPresent: Boolean(document.querySelector('[data-dashboard-region="kpis"]')),
        kpisReady: Boolean(document.querySelector('[data-dashboard-scope="kpis"]')),
        detailsReady: Boolean(document.querySelector('[data-dashboard-scope="details"]')),
      })),
      new Promise((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    if (!snapshot) return null;
    return {
      readyState: ["loading", "interactive", "complete"].includes(snapshot.readyState) ? snapshot.readyState : "OTHER",
      bodyPresent: snapshot.bodyPresent === true,
      dashboardShellPresent: snapshot.dashboardShellPresent === true,
      kpisReady: snapshot.kpisReady === true,
      detailsReady: snapshot.detailsReady === true,
    };
  } catch { return null; }
}

/** Group blocked requests without logging paths, bodies, headers, or cookies. */
export function classifyUnsafeRequestPath(pathname) {
  if (pathname.startsWith("/_next/")) return "next";
  if (pathname.startsWith("/api/")) return "api";
  if (pathname === "/" || ROUTES.some((route) => pathname === route.path)) return "page";
  return "other";
}

/** Only fixed route families are reported; never serialize a request URL. */
export function classifyUnsafeRequestDetail(pathname) {
  if (/^\/_+vercel\//u.test(pathname)) return "vercelTelemetry";
  if (pathname === "/monitoring") return "sentryTunnel";
  if (pathname === "/api/security/csp-report") return "cspReportApi";
  if (pathname === "/api/analytics") return "analyticsApi";
  if (pathname.startsWith("/api/auth/")) return "authApi";
  if (pathname.startsWith("/api/")) return "otherApi";
  return "other";
}

function boundedDashboardReadCount(value, maxCount) {
  const count = Number(value);
  return value !== null && Number.isSafeInteger(count) && count >= 0 && count <= maxCount ? count : null;
}

/** Next's shadow-DOM route announcer is an accessibility alert, not a Dashboard error. */
export function hasActionableDashboardAlert(totalAlerts, frameworkAlerts) {
  if (!Number.isSafeInteger(totalAlerts) || !Number.isSafeInteger(frameworkAlerts)
    || totalAlerts < 0 || frameworkAlerts < 0 || frameworkAlerts > totalAlerts) return true;
  return totalAlerts > frameworkAlerts;
}

/** Keep browser errors in a fixed vocabulary; exception messages can contain URLs. */
export function classifyBrowserExecutionFailure(error) {
  if (!(error instanceof Error)) return "OTHER";
  if (error.name === "TimeoutError" || /Timeout .*exceeded/iu.test(error.message)) return "TIMEOUT";
  if (/net::ERR_ABORTED/iu.test(error.message)) return "NAVIGATION_ABORTED";
  if (/net::ERR_FAILED/iu.test(error.message)) return "NETWORK_FAILED";
  if (/TargetClosedError|Target page, context or browser has been closed/iu.test(error.message)) return "TARGET_CLOSED";
  return "OTHER";
}

function browserEnvironment() {
  return process.platform === "win32"
    ? { PATH: "C:\\Windows\\System32;C:\\Windows", SystemRoot: "C:\\Windows", TEMP: "C:\\Windows\\Temp", TMP: "C:\\Windows\\Temp" }
    : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/tmp", TMPDIR: "/tmp" };
}

async function visible(locator) {
  try {
    await locator.first().waitFor({ state: "visible", timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

/** Exercise read-only owner pages with a fixed synthetic session, never a buyer checkout. */
export async function runBrowserSmoke(env = process.env, dependencies = {}) {
  const report = emptyReport("NOT_RUN", env.CELEBRATEDEAL_SOURCE_SHA);
  if (!validateBrowserSmokeBinding(env)) {
    report.reason = "INVALID_BINDING";
    return report;
  }
  report.deploymentHost = env.CELEBRATEDEAL_DEPLOYMENT_HOST;
  const immutablePreview = env.CELEBRATEDEAL_BROWSER_SURFACE === "immutable_preview";
  const targetHost = immutablePreview ? env.CELEBRATEDEAL_DEPLOYMENT_HOST : STAGING_ALIAS;
  report.surface = immutablePreview ? "immutable_preview" : "fixed_alias";
  // Optional extra read-only checks (workflow input `checks`); the default adds nothing to the receipt.
  const merchantChecks = parseBrowserChecks(env.CELEBRATEDEAL_BROWSER_CHECKS) === CHECKS_MERCHANT_A10;
  if (merchantChecks) report.merchantA10 = { checks: CHECKS_MERCHANT_A10, pages: [] };
  // A16-01: 375px screen and personal-data export slots; runs once, in the mobile pass.
  const a16Checks = parseBrowserChecks(env.CELEBRATEDEAL_BROWSER_CHECKS) === CHECKS_MERCHANT_A16;
  if (a16Checks) report.merchantA16 = { checks: CHECKS_MERCHANT_A16, mobile: null, exportSlot: null, passed: false };
  report.targetHost = targetHost;
  report.previewBinding = "NOT_VERIFIED";
  // A Preview result must never be mistaken for acceptance of the fixed alias.
  if (immutablePreview) report.schemaVersion = "celebratedeal-staging-preview-browser-smoke/v1";
  // Recheck immutable Preview lineage at execution time; an alias may have moved.
  const verifyLineage = dependencies.verifyLineage ?? verifyMvpPayUniLineage;
  let lineageVerified = false;
  try { lineageVerified = await verifyLineage(env); } catch { /* A lookup failure is not attestation. */ }
  if (!lineageVerified) {
    report.reason = "LINEAGE_NOT_VERIFIED";
    return report;
  }
  report.lineage = "VERIFIED";
  const verifyAlias = immutablePreview
    ? dependencies.verifyPreview ?? (async (binding) => await diagnoseStagingPreviewBinding(binding) === "VERIFIED")
    : dependencies.verifyAlias ?? verifyStagingAliasBinding;
  let aliasVerified = false;
  try { aliasVerified = await verifyAlias(env); } catch { /* An API failure is not attestation. */ }
  if (!aliasVerified) {
    report.reason = immutablePreview ? "PREVIEW_NOT_VERIFIED" : "ALIAS_NOT_VERIFIED";
    return report;
  }
  if (immutablePreview) report.previewBinding = "VERIFIED";
  else report.aliasBinding = "VERIFIED";
  // Exercise the URL people actually open. The session endpoint checks the source SHA.
  const origin = `https://${targetHost}`;
  const { chromium } = dependencies.playwright ?? await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    env: browserEnvironment(),
    args: ["--no-proxy-server", "--disable-quic"],
  });
  let cleanupFailed = false;
  let activeStep = "NONE";
  let activePage = null;
  let failureSequence = 0;
  let firstCriticalSequence = null;
  const resourceSettleTimeoutMs = dependencies.resourceSettleTimeoutMs ?? CRITICAL_RESOURCE_SETTLE_TIMEOUT_MS;
  const resourceQuietWindowMs = dependencies.resourceQuietWindowMs ?? CRITICAL_RESOURCE_QUIET_WINDOW_MS;
  try {
    for (const viewport of [{ id: "desktop", width: 1365, height: 768 }, { id: "mobile", width: 390, height: 844 }]) {
      report.browser.activeViewport = viewport.id;
      report.browser.executionPhase = "CONTEXT_SETUP";
      const context = await browser.newContext({
        locale: "zh-TW",
        viewport: { width: viewport.width, height: viewport.height },
        serviceWorkers: "block",
      });
      let sessionIssued = false;
      let settlePageDocumentAborts = null;
      try {
        // Block third-party traffic while the synthetic owner is signed in.
        await context.route("**/*", (route) => {
          const request = route.request();
          const requestClass = classifyBrowserRequest(request, targetHost);
          if (requestClass === "EXTERNAL") {
            report.browser.externalRequestsBlocked += 1;
            return route.abort();
          }
          if (requestClass === "UNSAFE") {
            const requestUrl = new URL(request.url());
            report.browser.unsafeRequestsBlocked += 1;
            report.browser.unsafeRequestCategories[classifyUnsafeRequestPath(requestUrl.pathname)] += 1;
            report.browser.unsafeRequestDetails[classifyUnsafeRequestDetail(requestUrl.pathname)] += 1;
            return route.abort();
          }
          if (requestClass === "SENTRY_TUNNEL" || requestClass === "CSP_REPORT") {
            // Synthetic browser telemetry stays local; business writes remain blocked.
            const category = requestClass === "SENTRY_TUNNEL" ? "sentryTunnel" : "cspReportApi";
            report.browser.observabilitySuppressed[category] += 1;
            return route.fulfill({ status: 204 });
          }
          if (requestClass === "ATTRIBUTION_RESET") {
            // This page-mount request clears cookies and touches the rate limiter.
            // Fulfill it inside Chromium; no staging write is needed for this journey.
            report.browser.safeAttributionResets += 1;
            return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
          }
          return route.continue();
        });
        // WebSocket handshakes use a separate Playwright interception path.
        await context.routeWebSocket("**/*", (webSocket) => {
          report.browser.webSocketsBlocked += 1;
          return webSocket.close();
        });
        // Recheck immediately before each credential-bearing request, including mobile.
        if (!await verifyAlias(env)) {
          report[immutablePreview ? "previewBinding" : "aliasBinding"] = "DRIFT";
          report.reason = immutablePreview ? "PREVIEW_NOT_VERIFIED" : "ALIAS_NOT_VERIFIED";
          return report;
        }
        report.browser.executionPhase = "SESSION_ISSUE";
        const session = await context.request.post(`${origin}/api/admin/ops/payuni/wp4-session`, {
          headers: {
            Authorization: `Bearer ${env.JOB_SECRET}`,
            "x-celebratedeal-source-sha": env.CELEBRATEDEAL_SOURCE_SHA,
          },
          maxRedirects: 0,
          timeout: 15_000,
          failOnStatusCode: false,
        });
        report.session = classifySessionStatus(session.status());
        await session.dispose();
        if (report.session !== "ISSUED") {
          report.reason = "SESSION_NOT_ISSUED";
          return report;
        }
        report.sideEffects.syntheticSessionCreated += 1;
        sessionIssued = true;
        report.browser.executionPhase = "PAGE_OPEN";
        const page = await context.newPage();
        activePage = page;
        let navigationProgress = null;
        const dashboardDetailsNetwork = { requests: 0, responses: 0, finished: 0, failures: 0, lastStatusClass: "NONE" };
        page.on("pageerror", () => { report.browser.pageErrors += 1; });
        // Record only fixed milestones; document URLs and browser errors may contain private data.
        page.on("request", (request) => {
          if (isDashboardDetailsGet(request, targetHost)) dashboardDetailsNetwork.requests += 1;
          if (navigationProgress && request.resourceType() === "document"
            && new URL(request.url()).hostname === targetHost) navigationProgress.documentRequestSeen = true;
        });
        page.on("domcontentloaded", () => {
          if (navigationProgress) navigationProgress.domContentLoadedSeen = true;
        });
        const currentFailureContext = () => ({
          phase: report.browser.executionPhase,
          viewport: report.browser.activeViewport, route: report.browser.activeRoute,
        });
        // Every failure takes its sequence number when it happens, so a deferred abort that is
        // decided later still ranks by when it occurred for firstCriticalResourceFailure.
        const nextFailureSequence = () => { failureSequence += 1; return failureSequence; };
        const recordCriticalResourceFailure = (category, failureContext = currentFailureContext(), kind = null, sequence = nextFailureSequence()) => {
          if (!category) return;
          report.browser.criticalResourceFailures += 1;
          report.browser.criticalResourceFailureCategories[category] += 1;
          if (firstCriticalSequence === null || sequence < firstCriticalSequence) {
            firstCriticalSequence = sequence;
            report.browser.firstCriticalResourceFailure = { category, ...failureContext };
            report.browser.firstCriticalResourceFailureKind = kind;
          }
        };
        const documentAborts = createDocumentAbortTracker(page, (request) => isCriticalResourceRequest(request, targetHost));
        const settleDocumentAborts = (options) => {
          for (const { entry, outcome } of documentAborts.settle(options)) {
            if (outcome === "SUPERSEDED") {
              report.browser.supersededDocumentAborts[entry.category === "abortedScript" ? "script" : "stylesheet"] += 1;
              report.browser.firstSupersededDocumentAbort ??= { category: entry.category, ...entry.failureContext };
            } else recordCriticalResourceFailure(entry.category, entry.failureContext, entry.kind, entry.sequence);
          }
        };
        // Leave a document only after its scripts and stylesheets finished (bounded wait).
        const waitForPageResources = async () => {
          const previousPhase = report.browser.executionPhase;
          report.browser.executionPhase = "RESOURCE_SETTLE";
          const stillPending = await waitForCriticalResources(page, documentAborts, resourceSettleTimeoutMs, resourceQuietWindowMs);
          for (const request of stillPending) {
            documentAborts.markReported(request);
            recordCriticalResourceFailure(classifyPendingCriticalResource(request), currentFailureContext(), "PENDING");
          }
          report.browser.executionPhase = previousPhase;
        };
        settlePageDocumentAborts = settleDocumentAborts;
        page.on("request", (request) => documentAborts.onRequest(request));
        page.on("framenavigated", (frame) => documentAborts.onFrameNavigated(frame));
        page.on("response", (response) => {
          if (isDashboardDetailsGet(response.request(), targetHost)) {
            dashboardDetailsNetwork.responses += 1;
            const status = response.status();
            dashboardDetailsNetwork.lastStatusClass = status >= 500 ? "5XX"
              : status >= 400 ? "4XX" : status >= 300 ? "3XX" : status >= 200 ? "2XX" : "OTHER";
          }
          if (new URL(response.url()).hostname === targetHost && response.status() >= 500) report.browser.sameHost5xx += 1;
          if (navigationProgress && response.request().resourceType() === "document"
            && new URL(response.url()).hostname === targetHost) {
            const status = response.status();
            navigationProgress.documentResponseClass = status >= 500 ? "5XX"
              : status >= 400 ? "4XX" : status >= 300 ? "3XX" : status >= 200 ? "2XX" : "OTHER";
          }
          // A request already counted as pending is not counted again however it ends.
          if (!documentAborts.isReported(response.request())) recordCriticalResourceFailure(classifyCriticalResourceResponse(response, targetHost));
        });
        page.on("requestfailed", (request) => {
          if (isDashboardDetailsGet(request, targetHost)) dashboardDetailsNetwork.failures += 1;
          const category = classifyCriticalResourceRequestFailure(request, targetHost);
          const kind = category ? classifyCriticalResourceFailureKind(request) : null;
          const sequence = category ? nextFailureSequence() : null;
          // Only ERR_ABORTED may be deferred; every other network failure is critical at once.
          const abortOutcome = kind === "ABORTED"
            ? documentAborts.classifyAbort(request, { category, kind, sequence, failureContext: currentFailureContext() })
            : null;
          documentAborts.onRequestFailed(request);
          // Already counted as pending: however it ends (abort or another error), not again.
          if (!category || abortOutcome === "DEFERRED" || documentAborts.isReported(request)) return;
          recordCriticalResourceFailure(category, currentFailureContext(), kind, sequence);
        });
        page.on("requestfinished", (request) => {
          if (isDashboardDetailsGet(request, targetHost)) dashboardDetailsNetwork.finished += 1;
          documentAborts.onRequestFinished(request);
        });
        for (const route of ROUTES) {
          report.browser.activeRoute = route.id;
          report.browser.executionPhase = "PAGE_NAVIGATION";
          navigationProgress = { documentRequestSeen: false, documentResponseClass: "NONE", domContentLoadedSeen: false };
          let response;
          try {
            response = await page.goto(`${origin}${route.path}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
          } catch (error) {
            report.browser.navigationFailure = {
              viewport: viewport.id, route: route.id, ...navigationProgress,
              finalPath: classifyFinalPath(page.url(), route.path, targetHost),
              partialDom: route.id === "dashboard" ? await capturePartialNavigation(page) : null,
            };
            throw error;
          } finally {
            navigationProgress = null;
          }
          // The navigation has committed: aborts of the replaced document are now decidable.
          settleDocumentAborts();
          report.browser.executionPhase = "PAGE_ASSERTIONS";
          const status = response?.status() ?? 0;
          const headingVisible = await visible(page.getByRole("heading", { name: route.heading, exact: true }));
          const productVisible = route.id === "products" || route.id === "product_preview"
            ? await visible(page.getByText("WP4 Synthetic Sandbox Product", { exact: true }))
            : true;
          const checkoutLinkVisible = route.id === "product_preview"
            ? await visible(page.locator(`a[href="/checkout/wp4_synthetic_vendor_v1/${PRODUCT_ID}"]`))
            : true;
          const dashboardKpisVisible = route.id === "dashboard"
            ? await visible(page.locator('[data-dashboard-scope="kpis"]')) : true;
          const dashboardDetailsVisible = route.id === "dashboard"
            ? await visible(page.locator('[data-dashboard-scope="details"]')) : true;
          const dashboardFrameworkAlertCount = route.id === "dashboard"
            ? await page.locator('next-route-announcer [role="alert"]').count() : 0;
          const dashboardAlertVisible = route.id === "dashboard"
            ? hasActionableDashboardAlert(await page.getByRole("alert").count(), dashboardFrameworkAlertCount) : false;
          const dashboardKpiAlertVisible = route.id === "dashboard" && dashboardKpisVisible
            ? await page.locator('[data-dashboard-scope="kpis"] [role="alert"]').count() > 0 : false;
          const dashboardDetailsAlertVisible = route.id === "dashboard" && dashboardDetailsVisible
            ? await page.locator('[data-dashboard-scope="details"] [role="alert"]').count() > 0 : false;
          const dashboardRouteErrorVisible = route.id === "dashboard"
            ? await page.getByRole("heading", { name: "營運資料暫時無法載入", exact: true }).count() > 0 : false;
          const dashboardMainAlertVisible = route.id === "dashboard"
            ? await page.locator('#main-content [role="alert"]').count() > 0 : false;
          const dashboardReadOperationCount = route.id === "dashboard" && dashboardKpisVisible
            ? boundedDashboardReadCount(await page.locator('[data-dashboard-scope="kpis"]').getAttribute("data-dashboard-read-operation-count"), 6)
            : null;
          const dashboardDetailsReadOperationCount = route.id === "dashboard" && dashboardDetailsVisible
            ? boundedDashboardReadCount(await page.locator('[data-dashboard-scope="details"]').getAttribute("data-dashboard-read-operation-count"), 13)
            : null;
          const dashboardDataVisible = dashboardKpisVisible && dashboardDetailsVisible && !dashboardAlertVisible;
          const appNavigationVisible = await visible(page.locator(appNavigationSelectorForViewport(viewport.id)));
          const contentVisible = await visible(page.locator("#main-content"));
          const finalPath = classifyFinalPath(page.url(), route.path, targetHost);
          report.journeys.push({ viewport: viewport.id, route: route.id, status, finalPath, headingVisible, productVisible, checkoutLinkVisible, dashboardDataVisible, dashboardKpisVisible, dashboardDetailsVisible, dashboardAlertVisible, dashboardFrameworkAlertVisible: dashboardFrameworkAlertCount > 0, dashboardKpiAlertVisible, dashboardDetailsAlertVisible, dashboardRouteErrorVisible, dashboardMainAlertVisible, dashboardReadOperationCount, dashboardDetailsReadOperationCount, dashboardDetailsNetwork: route.id === "dashboard" ? { ...dashboardDetailsNetwork } : null, appNavigationVisible, contentVisible });
          if (route.id === "product_edit") {
            report.browser.executionPhase = "HYDRATION_INTERACTION";
            // React state alone reveals this fieldset; do not submit or persist the form.
            // The select is addressed by its form name, as in tests/e2e/commerce-orders.spec.ts:
            // its wrapping label also contains every option's text.
            const fulfillmentType = page.locator(FULFILLMENT_SELECT);
            const deliverySettings = page.getByRole("group", { name: DELIVERY_GROUP_NAME });
            activeStep = "FULFILLMENT_HYDRATED";
            await waitForFulfillmentHydration(page);
            activeStep = "FULFILLMENT_SELECT_DIGITAL";
            await fulfillmentType.selectOption("digital", { timeout: 8_000 });
            activeStep = "DELIVERY_GROUP_VISIBLE";
            await deliverySettings.waitFor({ state: "visible", timeout: 8_000 });
            activeStep = "FULFILLMENT_SELECT_PHYSICAL";
            await fulfillmentType.selectOption("physical", { timeout: 8_000 });
            activeStep = "DELIVERY_GROUP_HIDDEN";
            await deliverySettings.waitFor({ state: "hidden", timeout: 8_000 });
            activeStep = "NONE";
            report.browser.hydrationInteractionsPassed += 1;
          }
          // Before the next goto or the app-shell click replaces or reroutes this document.
          await waitForPageResources();
        }
        // This read-only navigation must work through the rendered app shell.
        report.browser.executionPhase = "APP_NAVIGATION";
        if (viewport.id === "mobile") {
          // F-122: 手機底部導覽只列 4 個常用入口，商品在「更多」抽屜內。
          // 「更多」只是 React state 開關，hydration 前點擊不會開抽屜。
          activeStep = "NAV_MORE_HYDRATED";
          await waitForMobileNavHydration(page);
          activeStep = "NAV_MORE_OPEN";
          await page.locator(`${appNavigationSelectorForViewport("mobile")} button[aria-haspopup="dialog"]`).click({ timeout: 8_000 });
          activeStep = "NAV_MORE_PRODUCTS_LINK";
          await page.locator(MOBILE_NAV_PRODUCTS_LINK).click({ timeout: 8_000 });
        } else {
          activeStep = "NAV_PRODUCTS_LINK";
          await page.locator(`${appNavigationSelectorForViewport(viewport.id)} a[href="/products"]`).click({ timeout: 8_000 });
        }
        activeStep = "NAV_PRODUCTS_URL";
        await page.waitForURL(`${origin}/products`, { timeout: 8_000 });
        settleDocumentAborts();
        activeStep = "NONE";
        const navigationPassed = classifyFinalPath(page.url(), "/products", targetHost) === "EXPECTED"
          && await visible(page.getByRole("heading", { name: PRODUCTS_HEADING, exact: true }));
        if (navigationPassed) report.browser.navigationInteractionsPassed += 1;
        // The landed /products route must finish its chunks too, before the context closes.
        await waitForPageResources();
        if (merchantChecks) {
          report.browser.executionPhase = "MERCHANT_A10_CHECKS";
          const runChecks = dependencies.merchantA10Checks ?? runMerchantA10PageChecks;
          report.merchantA10.pages.push(...await runChecks(page, {
            origin, targetHost, viewport, classifyFinalPath,
            hooks: {
              onRoute: (id) => { report.browser.activeRoute = id; },
              afterNavigation: () => settleDocumentAborts(),
              beforeLeave: waitForPageResources,
            },
          }));
        }
        if (a16Checks && viewport.id === "mobile") {
          report.browser.executionPhase = "MERCHANT_A16_CHECKS";
          const runMobile = dependencies.merchantA16Mobile ?? runMerchantA16MobileChecks;
          report.merchantA16.mobile = await runMobile(page, {
            origin, targetHost, classifyFinalPath,
            hooks: {
              onRoute: (id) => { report.browser.activeRoute = id; },
              afterNavigation: () => settleDocumentAborts(),
              beforeLeave: waitForPageResources,
            },
          });
          report.browser.activeRoute = "a16_export_slots";
          const runExport = dependencies.merchantA16Export ?? runPersonalDataExportSlotCheck;
          const exportSlot = await runExport(page);
          report.merchantA16.exportSlot = { ...exportSlot, verified: exportSlot.outcome === "PASS", unverified: EXPORT_SLOT_UNVERIFIED_OUTCOMES.has(exportSlot.outcome), message: EXPORT_SLOT_OUTCOME_MESSAGES[exportSlot.outcome] ?? EXPORT_SLOT_OUTCOME_MESSAGES.REQUEST_FAILED };
        }
      } catch (error) {
        // Capture while the page is still open; the context closes in finally.
        report.browser.failureStep = browserFailureStep(activeStep);
        if (activePage) {
          try { report.browser.failurePath = classifyFailurePath(activePage.url(), targetHost); } catch { report.browser.failurePath = "INVALID_URL"; }
          if (report.browser.activeRoute === "product_edit") report.browser.failureDom = await captureFailureDom(activePage);
        }
        throw error;
      } finally {
        // An abort whose navigation never committed stays critical (fail closed).
        settlePageDocumentAborts?.({ final: true });
        if (sessionIssued) {
          try {
            if (!await verifyAlias(env)) throw new Error("alias drift before session cleanup");
            const cleanup = await context.request.delete(`${origin}/api/admin/ops/payuni/wp4-session`, {
              headers: {
                Authorization: `Bearer ${env.JOB_SECRET}`,
                "x-celebratedeal-source-sha": env.CELEBRATEDEAL_SOURCE_SHA,
              },
              maxRedirects: 0,
              timeout: 15_000,
              failOnStatusCode: false,
            });
            if (cleanup.status() === 204) report.sideEffects.syntheticSessionRevoked += 1;
            else cleanupFailed = true;
            await cleanup.dispose();
          } catch { cleanupFailed = true; }
        }
        await context.close();
      }
      if (cleanupFailed) {
        report.result = "BLOCKED";
        report.reason = "SESSION_CLEANUP_FAILED";
        return report;
      }
    }
    report.browser.executionPhase = "COMPLETE";
    const routesPass = report.journeys.length === ROUTES.length * 2
      && report.journeys.every((item) => item.status === 200 && item.finalPath === "EXPECTED"
        && item.headingVisible && item.productVisible && item.checkoutLinkVisible && item.dashboardDataVisible
        && item.appNavigationVisible && item.contentVisible);
    report.result = routesPass && report.browser.pageErrors === 0 && report.browser.sameHost5xx === 0
      && report.browser.criticalResourceFailures === 0 && report.browser.navigationInteractionsPassed === 2
      && report.browser.hydrationInteractionsPassed === 2
      && report.browser.unsafeRequestsBlocked === 0 && report.browser.webSocketsBlocked === 0
      && report.sideEffects.syntheticSessionCreated === report.sideEffects.syntheticSessionRevoked ? "PASS" : "BLOCKED";
    if (merchantChecks) {
      const extra = report.merchantA10.pages;
      report.merchantA10.passed = extra.length > 0 && extra.every((item) => item.pass === true);
      if (!report.merchantA10.passed) report.result = "BLOCKED";
    }
    if (a16Checks) {
      report.merchantA16.passed = report.merchantA16.mobile?.pass === true && exportSlotCheckAcceptable(report.merchantA16.exportSlot);
      if (!report.merchantA16.passed) report.result = "BLOCKED";
    }
    report.reason = report.result === "PASS" ? "NONE" : "BROWSER_JOURNEY_FAILED";
  } catch (error) {
    report.reason = "BROWSER_EXECUTION_FAILED";
    report.browser.failureCategory = classifyBrowserExecutionFailure(error);
  } finally {
    await browser.close();
  }
  if (cleanupFailed) { report.result = "BLOCKED"; report.reason = "SESSION_CLEANUP_FAILED"; }
  return report;
}

async function main() {
  if (process.argv[2] === "--verify-preview") {
    const reason = await diagnoseStagingPreviewBinding(process.env);
    process.stdout.write(`${JSON.stringify({ surface: "immutable_preview", previewBinding: reason === "VERIFIED" ? "VERIFIED" : "NOT_VERIFIED", reason })}\n`);
    process.exitCode = reason === "VERIFIED" ? 0 : 2;
    return;
  }
  if (process.argv[2] === "--verify-alias") {
    const { reason, method, vercelApi, aliasDeploymentId } = await diagnoseStagingAliasBindingWithFallback(process.env);
    process.stdout.write(`${JSON.stringify({ aliasBinding: reason === "VERIFIED" ? "VERIFIED" : "NOT_VERIFIED", reason, method, vercelApi, ...(aliasDeploymentId ? { aliasDeploymentId } : {}) })}\n`);
    if (reason !== "VERIFIED" && process.env.RUNNER_TEMP) {
      const report = emptyReport(reason, process.env.CELEBRATEDEAL_SOURCE_SHA);
      await writeFile(`${process.env.RUNNER_TEMP}/celebratedeal-staging-browser-smoke.json`, `${JSON.stringify(report)}\n`, { mode: 0o600 });
    }
    process.exitCode = reason === "VERIFIED" ? 0 : 2;
    return;
  }
  const report = await runBrowserSmoke();
  const serialized = `${JSON.stringify(report)}\n`;
  if (process.env.RUNNER_TEMP) {
    await writeFile(`${process.env.RUNNER_TEMP}/celebratedeal-staging-browser-smoke.json`, serialized, { mode: 0o600 });
  }
  process.stdout.write(serialized);
  // merchant_a16: say plainly what was and was not verified (fixed text, no page data).
  if (report.merchantA16 && process.env.GITHUB_STEP_SUMMARY) {
    try { await appendFile(process.env.GITHUB_STEP_SUMMARY, merchantA16SummaryMarkdown(report.merchantA16)); } catch { /* the receipt still has it */ }
  }
  process.exitCode = report.result === "PASS" ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stdout.write(`${JSON.stringify(emptyReport("BROWSER_EXECUTION_FAILED"))}\n`);
    process.exitCode = 2;
  });
}
