import { createOriginalRefundHandoff, ORIGINAL_TRANSACTION_SOURCE } from "./q1-original-refund-handoff.mjs";
import { launchPendingRefundBrowser } from "./payuni-sandbox-pending-refund-consumer.mjs";
import { expect, it, vi } from "vitest";
import { createPendingRefundHandoff, reference } from "./payuni-sandbox-payment-handoff.mjs";
import { assertProofMatchesHandoff, consumePendingRefund } from "./payuni-sandbox-pending-refund-consumer.mjs";

const source = "a".repeat(40);
const transactionId = "synthetic-transaction";
const order = "synthetic-order";
const trade = "synthetic-trade";
const now = new Date("2026-10-06T00:00:01Z");
function fixture() {
  const receipt = createPendingRefundHandoff({ startedAt: "2026-10-06T00:00:00Z", completedAt: now.toISOString(),
    appUrl: "https://celebrate-deal-staging.carry-digital-nomad.in.net",
    checkout: { transactionId, orderNumber: order, amount: 1 }, paid: { TradeStatus: "1", TradeNo: trade, TradeAmt: 1 } });
  const proof = { schemaVersion: "celebratedeal-payuni-pending-refund-proof/v1", environment: "preview",
    payuniEnvironment: "sandbox", providerHost: receipt.providerHost, appHost: receipt.appHost,
    sourceCommit: source, databaseBound: true, nonProductionScope: "fixed-staging-project",
    transactionRef: reference(transactionId), orderRef: reference(order), tradeRef: reference(trade),
    paymentCallbackMatched: true, grossAmountCents: 100, refundedAmountCents: 0, refundRecordCount: 0, status: "paid" };
  return { receipt, proof };
}
it.each([{ sourceCommit: "b".repeat(40) }, { orderRef: "b".repeat(12) }, { tradeRef: "b".repeat(12) },
  { transactionRef: "b".repeat(12) }, { paymentCallbackMatched: false }, { environment: "production" },
  { grossAmountCents: 200 }, { payuniEnvironment: "live" }, { databaseBound: false }, { nonProductionScope: "unverified" }])("rejects unsafe authenticated evidence before UI writes: %j", (mismatch) => {
  const { receipt, proof } = fixture();
  expect(() => assertProofMatchesHandoff(receipt, { ...proof, ...mismatch }, transactionId, source, now)).toThrow();
});

function pageFixture() {
  // `click` is the submission: the page asks first (A21-16), and only its 確認 sends the refund.
  const click = vi.fn();
  let asked = false;
  const form = { count: vi.fn(async () => 1), locator: vi.fn((selector) => ({
    inputValue: vi.fn(async () => selector.includes('name="id"') ? transactionId : "synthetic-csrf"), fill: vi.fn(),
  })), getByRole: vi.fn((_role, { name }) => ({ click: () => { if (name === "退款") asked = true; } })) };
  const dialog = { getByRole: vi.fn((_role, { name }) => ({ click: () => {
    if (!asked || name !== "確認") throw new Error("refund-confirmation-missing");
    asked = false;
    click();
  } })) };
  const page = { goto: vi.fn(), getByTestId: vi.fn(() => form), getByRole: vi.fn(() => dialog), waitForURL: vi.fn(), close: vi.fn() };
  return { page, form, click };
}
function runnerFixture({ completed = true, refundStatus = "2", finalCount = 1, providerPatch = {} } = {}) {
  const { receipt, proof } = fixture();
  const first = pageFixture(); const duplicate = pageFixture();
  const final = { ...proof, status: "refunded", refundedAmountCents: 100, refundRecordCount: 1,
    singleProcessedRefund: true, refundPersistencePassed: true };
  const loadProof = vi.fn().mockResolvedValue(completed ? final : { ...proof, refundRecordCount: 1 });
  loadProof.mockResolvedValueOnce(proof);
  if (completed) loadProof.mockResolvedValueOnce(final).mockResolvedValueOnce({ ...final, refundRecordCount: finalCount });
  return { first, duplicate, options: { receipt, transactionId, expectedSourceSha: source,
    context: { newPage: vi.fn().mockResolvedValueOnce(first.page).mockResolvedValueOnce(duplicate.page) }, loadProof,
    queryProvider: vi.fn(async () => ({ MerTradeNo: order, TradeNo: trade, TradeAmt: 1, RefundStatus: refundStatus,
      TradeStatus: "1", PaymentType: "1", DataSource: "A", RefundAmt: 1, RemainAmt: 0, ...providerPatch })),
    now: () => now, sleep: vi.fn() } };
}
it("unit orchestration uses the same real form contract twice and returns only safe references", async () => {
  const run = runnerFixture();
  const result = await consumePendingRefund(run.options);
  expect(result.status).toBe("COMPLETED");
  expect(JSON.stringify(result)).not.toContain(transactionId);
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.page.waitForURL).toHaveBeenCalledWith(expect.stringContaining("error=refund_already_processed"), { waitUntil: "domcontentloaded" });
  expect(run.first.form.locator).toHaveBeenCalledWith('input[name="_csrf"]');
  expect(run.first.page.close).toHaveBeenCalledTimes(1);
});
it("completes exact refund proof without waiting for blocked external page assets", async () => {
  const run = runnerFixture();
  const wait = async (_target, options) => {
    if (options?.waitUntil !== "domcontentloaded") throw new Error("synthetic blocked external asset");
  };
  run.first.page.goto.mockImplementation(wait);
  run.duplicate.page.goto.mockImplementation(wait);
  run.duplicate.page.waitForURL.mockImplementation(wait);
  await expect(consumePendingRefund(run.options)).resolves.toMatchObject({ status: "COMPLETED" });
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).toHaveBeenCalledTimes(1);
  expect(run.options.queryProvider).toHaveBeenCalledTimes(1);
});
it("stops on pending persistence without resubmitting the reserved refund", async () => {
  const run = runnerFixture({ completed: false });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).not.toHaveBeenCalled();
  expect(run.options.queryProvider).not.toHaveBeenCalled();
  expect(run.duplicate.page.close).toHaveBeenCalledTimes(1);
});

it("durable stage failure before the refund click prevents submission", async () => {
  const run = runnerFixture();
  run.options.onStage = vi.fn(async phase => {
    if (phase.stage === "refund-submit-pending-confirmation") throw new Error("synthetic persistence failure");
  });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.first.click).not.toHaveBeenCalled();
  expect(run.duplicate.click).not.toHaveBeenCalled();
  expect(run.first.page.close).toHaveBeenCalledTimes(1);
});
it("refund confirmation failure retains conservative submission state without resubmitting", async () => {
  const run = runnerFixture({ completed: false });
  const stages = [];
  run.options.onStage = async phase => { stages.push(phase); };
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(stages.at(-1)).toEqual({ stage: "refund-submit-pending-confirmation", refundSubmissionMayHaveOccurred: true });
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).not.toHaveBeenCalled();
});
it.each(["0", "1", "3", "8"])("does not accept incomplete/ambiguous provider state %s", async (refundStatus) => {
  const run = runnerFixture({ refundStatus });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.duplicate.click).not.toHaveBeenCalled();
  expect(run.options.queryProvider).toHaveBeenCalledTimes(20);
});
it("waits for terminal provider success without resubmitting a pending refund", async () => {
  const run = runnerFixture();
  run.options.queryProvider.mockResolvedValueOnce({ MerTradeNo: order, TradeNo: trade, TradeAmt: 1,
    TradeStatus: "1", PaymentType: "1", DataSource: "A", RefundStatus: "1", RefundAmt: 1, RemainAmt: 0 });
  await expect(consumePendingRefund(run.options)).resolves.toMatchObject({ status: "COMPLETED" });
  expect(run.options.queryProvider).toHaveBeenCalledTimes(2);
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).toHaveBeenCalledTimes(1);
});
it.each([{ DataSource: "B" }, { PaymentType: "2" }, { TradeStatus: "4" }, { RefundAmt: 0 },
  { RefundAmt: 2 }, { RemainAmt: 1 }, { TradeAmt: "1junk" }, { TradeNo: "other-trade" },
  { MerTradeNo: "other-order" }, { MerTradeNo: undefined }, { TradeNo: undefined },
  { MerTradeNo: ` ${order}` }])("rejects incomplete or mismatched terminal provider evidence %j", async (providerPatch) => {
  const run = runnerFixture({ providerPatch });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.first.click).toHaveBeenCalledTimes(1);
  expect(run.duplicate.click).not.toHaveBeenCalled();
});
it("rejects an additional refund row after the duplicate action", async () => {
  const run = runnerFixture({ finalCount: 2 });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
});
it("does not fall back to another dashboard transaction when the exact target is absent", async () => {
  const run = runnerFixture();
  run.first.form.count.mockResolvedValue(0);
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.first.page.getByTestId).toHaveBeenCalledExactlyOnceWith(`billing-refund-${transactionId}`);
  expect(run.first.click).not.toHaveBeenCalled();
});

it("keeps injected finance and provider credentials out of the standalone CLI browser", async () => {
  const names = ["JOB_SECRET", "GITHUB_TOKEN", "PAYUNI_SANDBOX_HASH_KEY", "PAYUNI_SANDBOX_HASH_IV",
    "PAYUNI_QA_FINANCE_EMAIL", "PAYUNI_QA_FINANCE_PASSWORD", "PAYUNI_QA_FINANCE_TOTP_SECRET"];
  try {
    for (const name of names) vi.stubEnv(name, "synthetic-cli-secret-sentinel");
    const chromium = { launch: vi.fn(async (options) => {
      expect(options.headless).toBe(true);
      expect(options.env).toBeDefined();
      expect(Object.keys(options.env).sort()).toEqual(process.platform === "win32"
        ? ["PATH", "SystemRoot", "TEMP", "TMP"].sort() : ["PATH", "HOME", "TMPDIR"].sort());
      for (const name of names) expect(options.env).not.toHaveProperty(name);
      expect(JSON.stringify(options.env)).not.toContain("synthetic-cli-secret-sentinel");
      return "isolated-cli-browser";
    }) };
    await expect(launchPendingRefundBrowser(chromium)).resolves.toBe("isolated-cli-browser");
    expect(chromium.launch).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllEnvs(); }
});

function originalRunnerFixture() {
  const run = runnerFixture(), original = fixture().proof;
  Object.assign(original, { transactionSourceCommit: ORIGINAL_TRANSACTION_SOURCE, historicalOriginalBound: true,
    vendorId: "wp4_synthetic_vendor_v1" });
  run.options.receipt = createOriginalRefundHandoff({ proof: original,
    target: { transactionId, orderNumber: order, providerTradeNo: trade },
    paid: { MerTradeNo: order, TradeNo: trade, TradeStatus: "1", TradeAmt: 1, PaymentType: "1", DataSource: "A", RemainAmt: 1, RefundAmt: 0 },
    browser: { origin: `https://${original.appHost}`, exactTransactionRef: original.transactionRef,
      formTransactionRef: original.transactionRef, exactRefundFormCount: 1, csrfPresent: true, financeAuthenticated: true },
    executionSource: source, startedAt: now.toISOString(), completedAt: now.toISOString(), now });
  const completed = { ...original, status: "refunded", refundedAmountCents: 100, refundRecordCount: 1,
    singleProcessedRefund: true, refundPersistencePassed: true };
  run.options.loadProof = vi.fn().mockResolvedValueOnce(original).mockResolvedValue(completed);
  return run;
}
it("original handoff preserves exact UI, CREDIT terminal proof and duplicate protection without historical checkout claim", async () => {
  const run = originalRunnerFixture();
  expect(run.options.receipt.checks.browserCheckout).toBeUndefined();
  await expect(consumePendingRefund(run.options)).resolves.toMatchObject({ status: "COMPLETED" });
  expect(run.first.click).toHaveBeenCalledTimes(1); expect(run.duplicate.click).toHaveBeenCalledTimes(1);
  expect(run.options.queryProvider).toHaveBeenCalledTimes(1);
});
it("original handoff rejects changed original provenance before opening any refund UI", async () => {
  const run = originalRunnerFixture(), wrong = { ...fixture().proof, transactionSourceCommit: source, historicalOriginalBound: true,
    vendorId: "wp4_synthetic_vendor_v1" };
  run.options.loadProof.mockReset().mockResolvedValue(wrong);
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.options.context.newPage).not.toHaveBeenCalled(); expect(run.first.click).not.toHaveBeenCalled();
});
it("original handoff never resubmits while exact CREDIT query reports pending", async () => {
  const run = originalRunnerFixture();
  run.options.queryProvider.mockResolvedValue({ MerTradeNo: order, TradeNo: trade, TradeAmt: 1, TradeStatus: "1",
    PaymentType: "1", DataSource: "A", RefundStatus: "8", RemainAmt: 1, RefundAmt: 1 });
  await expect(consumePendingRefund(run.options)).rejects.toThrow();
  expect(run.first.click).toHaveBeenCalledTimes(1); expect(run.duplicate.click).toHaveBeenCalledTimes(1);
});