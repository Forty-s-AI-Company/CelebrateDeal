import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import SanitizedPlaywrightCiReporter, { sanitizedTestTitle, classifySanitizedAxeError, classifySyntheticCheckoutError, formatSanitizedAxeBlockingError, formatSanitizedPlaywrightAnnotation } from "./playwright-ci-reporter";

const safeFile = path.join(process.cwd(), "tests", "e2e", "smoke.spec.ts");

function testCase(input: {
  id: string;
  outcome: "unexpected" | "flaky" | "expected";
  statuses: Array<"failed" | "passed" | "timedOut">;
  file?: string;
}) {
  return {
    id: input.id,
    title: "Authorization: Bearer secret-token-must-not-appear",
    location: { file: input.file ?? safeFile, line: 42, column: 1 },
    outcome: () => input.outcome,
    results: input.statuses.map((status) => ({
      status,
      retry: 0,
      duration: status === "timedOut" ? 90_000 : 14,
      error: { message: "Authorization: Bearer secret-token-must-not-appear" },
      attachments: [{ name: "secret", path: "secret-token-must-not-appear" }],
    })),
  };
}

describe("SanitizedPlaywrightCiReporter", () => {
  it("reports only the closed live transport category and retains the failed gate", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "live-transport", outcome: "unexpected", statuses: ["failed"] });
    Object.assign(current.results[0]!, { errors: [{ message: "Error: PUBLIC_LIVE:ADMISSION:NETWORK:CONNECTION_RESET\nprivate-value" }] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("class=public_live stage=admission cause=network_connection_reset");
    expect(output).toContain("playwright status=failed");
    expect(output).not.toContain("private-value");
  });

  it("reports the closed live lifecycle diagnostic and drops anything after its first line", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "live-lifecycle", outcome: "unexpected", statuses: ["failed"] });
    Object.assign(current.results[0]!, { errors: [{ message: "LIVE_LIFECYCLE:EARLY_SOURCE:P=403@5210:S=200@5400:LATE=150\n\nReceived: private-value" }] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("class=live_lifecycle early_source profile=403@5210 source=200@5400 late_ms=150");
    expect(output).not.toContain("private-value");
  });

  it("reports a closed inbox diagnostic and discards appended worker diagnostics", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "private-inbox", outcome: "unexpected", statuses: ["failed"] });
    Object.assign(current.results[0]!, { errors: [{ message: "Error: PRIVATE_INBOX:N200:A403:P1:M1\n\nFailed worker ran secret-token-must-not-appear\n::error::private", cause: { message: "secret-token-must-not-appear" } }] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("class=private_inbox navigation_http=200 api_http=403 private_page=1 message_persisted=1");
    expect(output).not.toContain("secret-token-must-not-appear");
    expect(output).not.toContain("::error::private");
  });
  it("formats only fixed axe rule IDs and never forwards nodes or arbitrary IDs", () => {
    const violations = [
      { id: "document-title", nodes: [{ html: "secret-token-must-not-appear", target: ["#private-customer"] }] },
      { id: "color-contrast" }, { id: "document-title" },
      { id: "secret-token-must-not-appear" }, { id: null },
    ];
    const message = formatSanitizedAxeBlockingError(violations);
    expect(message).toBe("AXE_BLOCKING:RULES:color-contrast,document-title,unknown");
    expect(classifySanitizedAxeError(message)).toBe("axe_blocking rules=color-contrast,document-title,unknown");
    expect(classifySanitizedAxeError(`Error: ${message}`)).toBe("axe_blocking rules=color-contrast,document-title,unknown");
    expect(message).toMatch(/AXE_BLOCKING:/u);
    expect(message).not.toContain("private-customer");
    expect(message).not.toContain("secret-token-must-not-appear");
  });

  it("adds only a fixed ASCII scan point and tag/class/colour node fingerprints", () => {
    const message = formatSanitizedAxeBlockingError([{ id: "color-contrast" }], {
      at: "publish-desktop-preview",
      nodes: [
        { tag: "button", classes: ["min-h-11", "bg-primary", "text-white", "hover:bg-primary-dark", "w-[secret]", "a/b", "Secret-Token"], fg: "#FFFFFF", bg: "#7da2ef", ratio: 2.614 },
        { tag: "p", classes: ["text-xs", "text-slate-500"], fg: "#64748b", bg: "url(secret)", ratio: 4.1 },
        { tag: "<script>", classes: "secret-token-must-not-appear" },
      ],
    });
    expect(message).toBe("AXE_BLOCKING:RULES:color-contrast:AT:publish-desktop-preview:NODES:button.min-h-11.bg-primary.text-white(fg=#ffffff,bg=#7da2ef,ratio=2.61);p.text-xs.text-slate-500;node");
    expect(classifySanitizedAxeError(`Error: ${message}`)).toBe("axe_blocking rules=color-contrast at=publish-desktop-preview nodes=button.min-h-11.bg-primary.text-white(fg=#ffffff,bg=#7da2ef,ratio=2.61);p.text-xs.text-slate-500;node");
    expect(message).not.toContain("secret");
    expect(message).not.toContain("Secret");
  });

  it("drops a non-ASCII or malformed scan point and caps the node list", () => {
    const nodes = Array.from({ length: 9 }, () => ({ tag: "span", classes: ["text-xs"] }));
    const message = formatSanitizedAxeBlockingError([{ id: "color-contrast" }], { at: "發布步 secret", nodes });
    expect(message).toBe(`AXE_BLOCKING:RULES:color-contrast:NODES:${Array.from({ length: 5 }, () => "span.text-xs").join(";")}`);
    expect(classifySanitizedAxeError(message)).toBe(`axe_blocking rules=color-contrast nodes=${Array.from({ length: 5 }, () => "span.text-xs").join(";")}`);
    expect(formatSanitizedAxeBlockingError([{ id: "color-contrast" }], { at: "Bad_ID" })).toBe("AXE_BLOCKING:RULES:color-contrast");
  });

  it("rejects axe context outside the closed scan-point and node grammar", () => {
    for (const value of [
      "AXE_BLOCKING:RULES:color-contrast:AT:",
      "AXE_BLOCKING:RULES:color-contrast:AT:Secret",
      "AXE_BLOCKING:RULES:color-contrast:AT:a b",
      "AXE_BLOCKING:RULES:color-contrast:NODES:",
      "AXE_BLOCKING:RULES:color-contrast:NODES:#private-customer",
      "AXE_BLOCKING:RULES:color-contrast:NODES:button[name=secret]",
      "AXE_BLOCKING:RULES:color-contrast:NODES:div.hover:bg-slate-50",
      "AXE_BLOCKING:RULES:color-contrast:NODES:p(fg=red,bg=#ffffff,ratio=2.00)",
      "AXE_BLOCKING:RULES:color-contrast:NODES:p\n::error::secret",
      "AXE_BLOCKING:RULES:color-contrast:NODES:a;b;c;d;e;f",
      "AXE_BLOCKING:RULES:color-contrast:NODES:p:AT:live-step-4",
    ]) expect(classifySanitizedAxeError(value)).toBeNull();
  });

  it("rejects partial axe messages, raw JSON, unknown rules and annotation injection", () => {
    for (const value of [
      null, "AXE_BLOCKING:RULES:", "TypeError: AXE_BLOCKING:RULES:document-title", "AXE_BLOCKING:RULES:document-title\nsecret",
      "AXE_BLOCKING:RULES:document-title,secret-token-must-not-appear", "AXE_BLOCKING:RULES:document-title,%0A::error::secret",
      'AXE_BLOCKING:[{"id":"document-title","nodes":[{"html":"secret"}]}]',
      `AXE_BLOCKING:RULES:${Array.from({ length: 100 }, () => "document-title").join(",")}`,
    ]) expect(classifySanitizedAxeError(value)).toBeNull();
  });

  it("reports a flaky first-attempt axe rule while preserving the failing gate", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "axe-flaky", outcome: "flaky", statuses: ["failed", "passed"] });
    Object.assign(current.results[0]!, { errors: [{ message: "Error: AXE_BLOCKING:RULES:color-contrast,document-title" }] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("class=axe_blocking rules=color-contrast,document-title");
    expect(output).toContain("playwright status=failed retry=0");
    expect(output).toContain("playwright status=flaky retry=1");
    expect(output).toContain("playwright status=failed failed=0 timedout=0 flaky=1");
    expect(output).not.toContain("secret-token-must-not-appear");
  });

  it("classifies only the closed synthetic checkout grammar", () => {
    expect(classifySyntheticCheckoutError("G748:503:A:T0O0S0G0")).toBe("checkout_http_503 branch=A transactions=0 orders=0 snapshots=0 grants=0");
    expect(classifySyntheticCheckoutError("G748:COOKIE:MISSING")).toBe("checkout_cookie_missing");
    for (const message of ["G748:503:A:T0O0S0G0\nsecret", "Error: G748:503:A:T0O0S0G0", "G748:503:SECRET:T0O0S0G0", "G748:503:A:T9999O0S0G0", null]) {
      expect(classifySyntheticCheckoutError(message)).toBeNull();
    }
  });

  it("reports direct throw locations and classified counts without arbitrary text", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "direct", outcome: "flaky", statuses: ["failed", "passed"] });
    Object.assign(current.results[0]!, { errors: [
      { message: "G748:500:S:T1O1S1G0" },
      { message: "secret-token-must-not-appear", location: { file: safeFile, line: 99 } },
      { message: "secret-token-must-not-appear", location: { file: "../secret.spec.ts", line: 2 } },
    ] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("class=checkout_http_500 branch=S transactions=1 orders=1 snapshots=1 grants=0");
    expect(output).toContain("line=99::playwright status=failed retry=0 class=test_error_location");
    expect(output).not.toContain("secret-token-must-not-appear");
    expect(output).not.toContain("../secret.spec.ts");
  });

  it("emits only file, line, and fixed failed or timedout status", () => {
    expect(formatSanitizedPlaywrightAnnotation({ file: safeFile, line: 42, status: "failed", retry: 0 }))
      .toBe("::error file=tests/e2e/smoke.spec.ts,line=42::playwright status=failed retry=0");
    expect(formatSanitizedPlaywrightAnnotation({ file: safeFile, line: 2, status: "timedout", retry: 1 }))
      .toBe("::error file=tests/e2e/smoke.spec.ts,line=2::playwright status=timedout retry=1");
  });

  it("rejects paths that escape the repository test directory", () => {
    expect(formatSanitizedPlaywrightAnnotation({ file: "../secrets.spec.ts", line: 1, status: "failed", retry: 0 })).toBeNull();
    expect(formatSanitizedPlaywrightAnnotation({ file: path.join(process.cwd(), "src", "app", "page.spec.ts"), line: 1, status: "failed", retry: 0 })).toBeNull();
  });

  it("reports final failures and flaky retries without leaking synthetic errors", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    reporter.onTestEnd(testCase({ id: "failed", outcome: "unexpected", statuses: ["failed"] }) as never);
    reporter.onTestEnd(testCase({ id: "timedout", outcome: "unexpected", statuses: ["timedOut"] }) as never);
    reporter.onTestEnd(testCase({ id: "flaky", outcome: "flaky", statuses: ["failed", "passed"] }) as never);
    reporter.onEnd({ status: "failed" } as never);

    expect(output).toContain("::error file=tests/e2e/smoke.spec.ts,line=42::playwright status=failed retry=0");
    expect(output).toContain("::error file=tests/e2e/smoke.spec.ts,line=42::playwright status=timedout retry=0");
    expect(output).toContain("::warning file=tests/e2e/smoke.spec.ts,line=42::playwright status=flaky retry=1");
    expect(output).toContain("::notice::playwright status=failed failed=1 timedout=1 flaky=1 global=0");
    expect(output).toContain("first_status=timedOut first_duration_ms=90000");
    expect(output).not.toContain("secret-token-must-not-appear");
    expect(output).not.toContain("Authorization");
    expect(output).not.toContain("attachments");
  });

  it("reports one failed step per attempt without reading error text or titles", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "step", outcome: "unexpected", statuses: ["failed"] });
    const result = current.results[0]!;
    const step = {
      error: { message: "secret-token-must-not-appear" },
      title: "secret-token-must-not-appear",
      category: "expect",
      duration: 100,
      location: { file: safeFile, line: 55 },
    };
    reporter.onStepEnd(current as never, result as never, step as never);
    reporter.onStepEnd(current as never, result as never, step as never);
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output.match(/class=step_error/gu)).toHaveLength(1);
    expect(output).toContain("file=tests/e2e/smoke.spec.ts,line=55");
    expect(output).toContain("class=step_error category=expect duration_ms=100");
    expect(output).not.toContain("secret-token-must-not-appear");
  });

  it("preserves the first allowlisted guard assertion instead of its parent test location", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "guard", outcome: "flaky", statuses: ["failed", "passed"] });
    const helper = path.join(process.cwd(), "tests", "e2e", "helpers", "direct-url-guard.ts");
    const failed = current.results[0]!;
    reporter.onStepEnd(current as never, failed as never, {
      error: { message: "secret-token-must-not-appear" },
      title: "secret-token-must-not-appear", category: "expect", duration: 2,
      location: { file: helper, line: 268 },
    } as never);
    reporter.onStepEnd(current as never, failed as never, {
      error: {}, category: "test.step", duration: 581,
      location: { file: safeFile, line: 14 },
    } as never);
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("file=tests/e2e/helpers/direct-url-guard.ts,line=268");
    expect(output.match(/class=step_error/gu)).toHaveLength(1);
    expect(output).not.toContain("secret-token-must-not-appear");
    for (const file of ["tests/e2e/helpers/credentials.ts", "../tests/e2e/helpers/direct-url-guard.ts", "tests/e2e/helpers/direct-url-guard.ts\nsecret"]) {
      expect(formatSanitizedPlaywrightAnnotation({ file, line: 1, status: "failed", retry: 0 })).toBeNull();
    }
  });

  it("does not emit caught step errors for a passing test", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "caught", outcome: "expected", statuses: ["passed"] });
    reporter.onStepEnd(current as never, current.results[0] as never, {
      error: {}, category: "expect", duration: 1,
      location: { file: safeFile, line: 55 },
    } as never);
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "passed" } as never);
    expect(output).not.toContain("::error");
    expect(output).toContain("status=passed failed=0");
  });

  it("forwards only a closed portal push diagnostic from a failed attempt", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const current = testCase({ id: "portal-push", outcome: "flaky", statuses: ["failed", "passed"] });
    Object.assign(current.results[0]!, { annotations: [
      { type: "portal-push-diagnostic", description: "PORTAL_PUSH:delivered:R11-none:Wactivated/running:P1:Sok:N0:T29512" },
      { type: "portal-push-diagnostic", description: "PORTAL_PUSH:delivered secret-token-must-not-appear" },
      { type: "other", description: "PORTAL_PUSH:done:R11-none:Wactivated/running:P1:Sok:N1:T5" },
    ] });
    Object.assign(current.results[1]!, { retry: 1, annotations: [{ type: "portal-push-diagnostic", description: "PORTAL_PUSH:done:R11-none:Wactivated/running:P1:Sok:N1:T120" }] });
    reporter.onTestEnd(current as never);
    reporter.onEnd({ status: "failed" } as never);
    expect(output).toContain("::error file=tests/e2e/smoke.spec.ts,line=42::playwright status=failed retry=0 class=portal_push stage=delivered registration=11-none worker=activated/running push_events=1 show=ok notifications=0 waited_ms=29512");
    expect(output.match(/class=portal_push/gu)).toHaveLength(1);
    expect(output).not.toContain("secret-token-must-not-appear");
  });

  it("lists failed tests with file, line and a safe title at the end of the log", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    const failed = testCase({ id: "titled", outcome: "unexpected", statuses: ["failed"] });
    Object.assign(failed, { title: "買家可以完成結帳 (訂閱方案)" });
    const hidden = testCase({ id: "hidden", outcome: "unexpected", statuses: ["timedOut"] });
    const flaky = testCase({ id: "flaky-listed", outcome: "flaky", statuses: ["failed", "passed"] });
    Object.assign(flaky, { title: "flaky title" });
    reporter.onTestEnd(failed as never);
    reporter.onTestEnd(hidden as never);
    reporter.onTestEnd(flaky as never);
    reporter.onEnd({ status: "failed" } as never);

    expect(output).toContain("playwright failed tests (2):");
    expect(output).toContain("  FAILED tests/e2e/smoke.spec.ts:42 買家可以完成結帳 (訂閱方案) [failed]");
    expect(output).toContain("  FAILED tests/e2e/smoke.spec.ts:42 (title withheld) [timedout]");
    expect(output).not.toContain("flaky title");
    expect(output).not.toContain("secret-token-must-not-appear");
    expect(output.indexOf("playwright failed tests")).toBeLessThan(output.indexOf("::notice::playwright status="));
  });

  it("appends the same failure list to the GitHub step summary file when one is given", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pw-summary-"));
    const summaryFile = path.join(directory, "summary.md");
    try {
      const reporter = new SanitizedPlaywrightCiReporter(() => undefined, summaryFile);
      const failed = testCase({ id: "titled", outcome: "unexpected", statuses: ["failed"] });
      Object.assign(failed, { title: "買家可以完成結帳" });
      reporter.onTestEnd(failed as never);
      reporter.onEnd({ status: "failed" } as never);
      const summary = fs.readFileSync(summaryFile, "utf8");
      expect(summary).toContain("Playwright 失敗的測試（1）");
      expect(summary).toContain("- `tests/e2e/smoke.spec.ts:42 買家可以完成結帳 [failed]`");

      const passingFile = path.join(directory, "passing.md");
      const passing = new SanitizedPlaywrightCiReporter(() => undefined, passingFile);
      passing.onTestEnd(testCase({ id: "ok", outcome: "expected", statuses: ["passed"] }) as never);
      passing.onEnd({ status: "passed" } as never);
      expect(fs.existsSync(passingFile)).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prints no failure list when every test passed", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    reporter.onTestEnd(testCase({ id: "ok", outcome: "expected", statuses: ["passed"] }) as never);
    reporter.onEnd({ status: "passed" } as never);
    expect(output).not.toContain("playwright failed tests");
  });

  it("shows only plain-prose titles", () => {
    expect(sanitizedTestTitle("結帳頁顯示付款方式")).toBe("結帳頁顯示付款方式");
    expect(sanitizedTestTitle("Authorization: Bearer abc")).toBeNull();
    expect(sanitizedTestTitle("user a@b.co sees page")).toBeNull();
    expect(sanitizedTestTitle("opens https://example.test/x")).toBeNull();
    expect(sanitizedTestTitle("order abcdefghijklmnopqrstuvwxyz0123 shown")).toBeNull();
    expect(sanitizedTestTitle("order 123456789012 shown")).toBeNull();
    expect(sanitizedTestTitle("x".repeat(121))).toBeNull();
    expect(sanitizedTestTitle("")).toBeNull();
    expect(sanitizedTestTitle(42)).toBeNull();
  });

  it("counts an unsafe-path failure and emits a fixed global error without raw details", () => {
    let output = "";
    const reporter = new SanitizedPlaywrightCiReporter((value: string) => { output += value; });
    reporter.onTestEnd(testCase({ id: "unsafe", outcome: "unexpected", statuses: ["failed"], file: "../secret.spec.ts" }) as never);
    reporter.onError();
    reporter.onEnd({ status: "failed" } as never);

    expect(output).toContain("::error::playwright status=failed class=global_error");
    expect(output).toContain("::notice::playwright status=failed failed=1 timedout=0 flaky=0 global=1");
    expect(output).not.toContain("secret-token-must-not-appear");
    expect(output).not.toContain("../secret.spec.ts");
  });
});

 it("retains annotations for both mandatory isolated recovery scenarios", () => {
  for (const name of ["native-subscription-recovery", "native-buyer-recovery"]) {
    expect(formatSanitizedPlaywrightAnnotation({ file: `tests/subscription-recovery/${name}.browser.ts`, line: 35, status: "failed", retry: 0 }))
      .toBe(`::error file=tests/subscription-recovery/${name}.browser.ts,line=35::playwright status=failed retry=0`);
  }
  expect(formatSanitizedPlaywrightAnnotation({ file: "tests/subscription-recovery/credentials.ts", line: 1, status: "failed", retry: 0 })).toBeNull();
 });
