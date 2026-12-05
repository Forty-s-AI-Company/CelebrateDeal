import { fixedBrowserEnvironment, validateInvocation } from "./mvp-payuni-sandbox-e2e.mjs";
import {
  admitPayuniNavigation,
  getDefaultPayuniRateGuard,
  isPayuniRateLimitError,
  watchPayuniResponses,
} from "./lib/payuni-rate-guard.mjs";
import { observeIssuedRecovery } from "./payuni-issued-recovery-observation.mjs";

const UPP = "https://sandbox-api.payuni.com.tw/api/upp";
// Public PayUni Sandbox fixture: ECI mismatch with automatic authorization cancellation.
// https://docs.payuni.com.tw/web/#/7/374 — never a real payment card.
export const PUBLIC_FAILURE_CARD = "4147631000000002";
function requireSafe(condition) {
  if (!condition) throw new Error("PAYUNI_ISSUED_RECOVERY_BROWSER_REJECTED");
}

/** Keep the original provider page alive. A retry uses its existing card form
 * exactly once; no second UPP POST, replacement checkout or recreated page.
 * The provider query determines whether the original TradeNo was preserved.
 */
export async function observeIssuedRecoveryBrowser({ prepared, queryProvider }, dependencies = {}) {
  requireSafe(validateInvocation(prepared?.invocation).ok && typeof queryProvider === "function");
  const { invocation, checkout, supportCookie } = prepared;
  requireSafe(checkout?.formAction === UPP && checkout.formMethod === "POST"
    && Number.isSafeInteger(checkout.amountCents) && checkout.amountCents > 0 && checkout.amountCents % 100 === 0
    && typeof checkout.orderNumber === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(checkout.orderNumber)
    && typeof supportCookie === "string" && /^celebrate_support_[A-Za-z0-9_]+=[^;\s]+$/.test(supportCookie));
  const { chromium } = dependencies.playwright ?? await import("playwright");
  const browser = await chromium.launch({ headless: true, env: fixedBrowserEnvironment(), args: ["--no-proxy-server", "--disable-quic"] });
  // Real runs always go through the local PayUni rate guard; a test that injects a fake Playwright
  // is not reaching PayUni, so it only uses a guard that it injects itself.
  const guard = dependencies.rateGuard ?? (dependencies.playwright ? null : getDefaultPayuniRateGuard());
  let guardWatch = { tripped: () => null };
  let guardBlocked = null;
  let initialSubmissions = 0;
  let retries = 0;
  try {
    const context = await browser.newContext({ locale: "zh-TW" });
    const origin = prepared.canonicalStagingOrigin === true
      ? "https://celebrate-deal-staging.carry-digital-nomad.in.net" : `https://${invocation.previewHost}`;
    const allowed = new Set([new URL(origin).hostname, invocation.previewHost, "sandbox-api.payuni.com.tw", "sandbox-vendor.payuni.com.tw"]);
    let blockedReplacementUpp = false;
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.href === UPP && route.request().method() === "POST") {
        // The initial encrypted UPP document is obtained once via APIRequest.
        // A later browser UPP POST would rebuild the provider checkout.
        blockedReplacementUpp = true;
        return route.abort();
      }
      if (url.protocol !== "https:" || !allowed.has(url.hostname)) return route.abort();
      // A navigation to PayUni counts against the local rate guard; sub-resource loads do not.
      if (!await admitPayuniNavigation(guard, route.request(), error => { guardBlocked = error; })) return route.abort();
      return route.continue();
    });
    const separator = supportCookie.indexOf("=");
    await context.addCookies([{ name: supportCookie.slice(0, separator), value: supportCookie.slice(separator + 1),
      url: origin, httpOnly: true, secure: true, sameSite: "Lax" }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    // A 403/429 from a PayUni host records the cooldown and closes the context, so the flow stops and never retries.
    guardWatch = watchPayuniResponses(page, guard, () => { void context.close().catch(() => {}); });
    await guard?.beforeRequest("upp-post");
    const document = await context.request.post(UPP, { form: checkout.formPayload, maxRedirects: 0, failOnStatusCode: false, timeout: 10000 });
    guard?.recordResponse(document.status(), "upp-post");
    requireSafe(document.ok());
    await page.route(UPP, route => route.fulfill({ response: document }), { times: 1 });
    await page.goto(UPP, { waitUntil: "commit", timeout: 10000 });
    requireSafe(page.url() === UPP);
    await page.getByText("一次付清", { exact: true }).click();
    await page.locator('input[name="radioOptionpayGroupCredit"]').check({ force: true });
    // The redesigned UPP page uses `**** **** **** ****`; the old placeholder is kept as a fallback.
    // Exact matching keeps the CVV `***` from also matching the card field.
    const card = page.getByPlaceholder("**** **** **** ****", { exact: true }).or(page.getByPlaceholder("16 碼或 19 碼", { exact: true }));
    const expiry = page.getByPlaceholder("MM/YY", { exact: true });
    const cvv = page.getByPlaceholder("***", { exact: true });
    const submit = page.getByRole("button", { name: "確認送出", exact: true });
    async function fillCard(number) {
      await card.fill("");
      await card.pressSequentially(number);
      await expiry.fill("");
      await expiry.pressSequentially(invocation.cardExpiry);
      await cvv.fill("");
      await cvv.pressSequentially(invocation.cardCvv);
    }
    await fillCard(PUBLIC_FAILURE_CARD);
    await page.getByPlaceholder("example@example.com").fill("wp4-buyer-v1@invalid.example");
    // Each card submission counts as one PayUni hit; a refused budget stops before the click.
    await guard?.beforeRequest("card-submit");
    initialSubmissions = 1;
    await submit.click();
    await page.waitForTimeout(5000);
    requireSafe(!blockedReplacementUpp);
    const receipt = await observeIssuedRecovery({
      expected: { orderNumber: checkout.orderNumber, amount: checkout.amountCents / 100 }, queryProvider,
      originalPage: {
        retryAvailable: async () => page.url() === UPP && await card.isVisible() && await expiry.isVisible()
          && await cvv.isVisible() && await submit.isVisible() && await submit.isEnabled()
          && await page.locator('[role="dialog"], .modal.show, .swal2-popup').filter({ visible: true }).count() === 0,
        retryOnce: async () => {
          requireSafe(retries === 0 && page.url() === UPP);
          retries = 1;
          await fillCard(invocation.cardNumber);
          await guard?.beforeRequest("card-submit");
          await submit.click();
          await page.waitForTimeout(5000);
          requireSafe(!blockedReplacementUpp);
        },
      },
    });
    return { ...receipt, publicFailureScenario: "ECI_MISMATCH_AUTO_CANCEL", initialCardSubmissions: initialSubmissions,
      originalPageCardResubmissions: retries, initialUppPosts: 1 };
  } catch (error) {
    // The local rate guard's own error (code PAYUNI_LOCAL_RATE_LIMIT) carries only a reason and a Chinese
    // message about waiting; it is never retried.
    const guardStop = isPayuniRateLimitError(error) ? error : (guardBlocked ?? guardWatch.tripped());
    if (guardStop) throw guardStop;
    // No browser/provider/card payloads escape on failure, and no retry fallback.
    throw new Error("PAYUNI_ISSUED_RECOVERY_BROWSER_REJECTED");
  } finally {
    await browser.close();
  }
}
