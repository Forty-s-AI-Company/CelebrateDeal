import fs from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A9-a / SEC-02 standing check: every platform finance entry point that can
 * write or export must demand the 15-minute MFA step-up, not only
 * `requireFinanceAdmin()`. Read-only pages stay exempt so reading is never
 * interrupted every 15 minutes.
 *
 * Two layers, both over the whole `src` tree (tests excluded):
 *
 * 1. File rule (shape-independent, so it also covers `route.tsx`, default
 *    exports, higher-order wrappers and private helpers):
 *    - a Server Action file (`"use server"` at the top) or a Route Handler
 *      file (`route.*`) under `src/app` must not use `requireFinanceAdmin`
 *      at all; it uses `requireFinanceAdminStepUp` instead;
 *    - any other `src/app` file that holds an inline `"use server"` function
 *      and uses `requireFinanceAdmin` (a page that both renders and acts) must
 *      also use `requireFinanceAdminStepUp`;
 *    - outside `src/app`, only the guard's own definition files may use it,
 *      so no wrapper can launder the plain guard into an entry point.
 *    Anything else must be listed in FILE_ALLOWLIST with a written reason.
 * 2. Entry rule (per function): every exported Server Action, inline
 *    `"use server"` function and Route Handler method that calls
 *    `requireFinanceAdmin()` directly must also call `requireRecentMfa(...)`
 *    or use the step-up guard. This keeps allowlisted files honest.
 */

const srcRoot = path.join(process.cwd(), "src");
const ROUTE_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROUTE_FILE = /(^|\/)route\.(ts|tsx|js|jsx|mjs)$/u;

// The guard's own definitions; they are not entry points.
const DEFINITION_FILES = new Set(["src/lib/auth.ts", "src/lib/finance-step-up.ts"]);

// `relative/path` -> reason. Every exception needs a written justification and
// stays subject to the per-function entry rule below.
const FILE_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/app/actions/vendor-suspension-actions.ts":
    "Pre-A9-a step-up pattern: every export calls requireFinanceAdmin() immediately followed by requireRecentMfa() (equivalent to requireFinanceAdminStepUp); the entry rule still checks each export.",
  "src/app/actions/account-security-hold-actions.ts":
    "Pre-A9-a step-up pattern: every export calls requireFinanceAdmin() immediately followed by requireRecentMfa() (equivalent to requireFinanceAdminStepUp); the entry rule still checks each export.",
  "src/app/actions/merchant-invitation-actions.ts":
    "Pre-A9-a step-up pattern: every export calls requireFinanceAdmin() followed by requireRecentMfa() before any input or DB access (equivalent to requireFinanceAdminStepUp); the entry rule still checks each export.",
};

// `relative/path#entryName` -> reason. Must stay empty unless an entry is
// genuinely read-only.
const ENTRY_ALLOWLIST: Readonly<Record<string, string>> = {};

type Entry = { file: string; name: string; kind: "server-action" | "inline-server-action" | "route-handler" };
type Finding = Entry & { callsFinanceAdmin: boolean; callsStepUp: boolean; callsRecentMfa: boolean };

function parse(file: string, sourceText: string) {
  const kind = /\.(tsx|jsx)$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, kind);
}

function hasUseServerDirective(statements: ts.NodeArray<ts.Statement>) {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === "use server") return true;
  }
  return false;
}

function isExported(node: ts.Node) {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function isDefaultExport(node: ts.Node) {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) ?? false);
}

/** Every identifier in code (imports, calls, property names) — comments are ignored. */
function identifierNames(node: ts.Node) {
  const names = new Set<string>();
  const visit = (child: ts.Node) => {
    if (ts.isIdentifier(child)) names.add(child.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

function calledNames(node: ts.Node) {
  const names = new Set<string>();
  const visit = (child: ts.Node) => {
    if (ts.isCallExpression(child)) {
      if (ts.isIdentifier(child.expression)) names.add(child.expression.text);
      else if (ts.isPropertyAccessExpression(child.expression)) names.add(child.expression.name.text);
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

function hasInlineUseServer(source: ts.SourceFile) {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isBlock(node) && ts.isFunctionLike(node.parent) && hasUseServerDirective(node.statements)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Layer 1: returns why the file breaks the rule, or null. */
function fileRuleViolation(file: string, sourceText: string): string | null {
  const source = parse(file, sourceText);
  const names = identifierNames(source);
  if (!names.has("requireFinanceAdmin") || DEFINITION_FILES.has(file)) return null;
  if (!file.startsWith("src/app/")) return "uses requireFinanceAdmin outside src/app (possible wrapper around the plain guard)";
  if (ROUTE_FILE.test(file)) return "Route Handler file uses requireFinanceAdmin instead of requireFinanceAdminStepUp";
  if (hasUseServerDirective(source.statements)) return "Server Action file uses requireFinanceAdmin instead of requireFinanceAdminStepUp";
  if (hasInlineUseServer(source) && !names.has("requireFinanceAdminStepUp")) {
    return "file with inline \"use server\" actions uses requireFinanceAdmin without requireFinanceAdminStepUp";
  }
  return null;
}

function functionName(node: ts.FunctionLikeDeclaration) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return "<anonymous>";
}

/** Layer 2: per-entry analysis so the guarantee is testable on synthetic sources. */
function analyseFinanceEntries(file: string, sourceText: string): Finding[] {
  const source = parse(file, sourceText);
  const fileIsServer = hasUseServerDirective(source.statements);
  const isRoute = ROUTE_FILE.test(file);
  const entries: Array<{ entry: Entry; body: ts.Node }> = [];
  const add = (name: string, body: ts.Node, kind: Entry["kind"]) => entries.push({ entry: { file, name, kind }, body });

  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && fileIsServer) {
      add("default", statement.expression, "server-action");
      continue;
    }
    if (!isExported(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.body) {
      const name = statement.name?.text ?? (isDefaultExport(statement) ? "default" : "<anonymous>");
      if (fileIsServer) add(name, statement.body, "server-action");
      else if (isRoute && ROUTE_METHODS.has(name)) add(name, statement.body, "route-handler");
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const name = declaration.name.text;
        // The whole initializer, so `wrap(async () => ...)` is analysed too.
        if (fileIsServer) add(name, declaration.initializer, "server-action");
        else if (isRoute && ROUTE_METHODS.has(name)) add(name, declaration.initializer, "route-handler");
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
      && node.body
      && ts.isBlock(node.body)
      && hasUseServerDirective(node.body.statements)
      && !entries.some(({ body }) => body === node.body || body === node)
    ) {
      add(functionName(node), node.body, "inline-server-action");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return entries.map(({ entry, body }) => {
    const names = calledNames(body);
    return {
      ...entry,
      callsFinanceAdmin: names.has("requireFinanceAdmin"),
      callsStepUp: names.has("requireFinanceAdminStepUp"),
      callsRecentMfa: names.has("requireRecentMfa"),
    };
  });
}

function isUnguarded(finding: Finding) {
  return finding.callsFinanceAdmin && !finding.callsStepUp && !finding.callsRecentMfa;
}

/** Aliased or namespace imports would hide a guard from the analyser, so they are refused outright. */
function aliasedGuardImports(file: string, sourceText: string) {
  const source = parse(file, sourceText);
  const aliased: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && /["'`]@\/lib\/(auth|finance-step-up|recent-mfa)["'`]/u.test(statement.moduleSpecifier.getText(source))) {
      aliased.push(`* as ${bindings.name.text}`);
    }
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text;
      if (imported && ["requireFinanceAdmin", "requireFinanceAdminStepUp", "requireRecentMfa"].includes(imported)) {
        aliased.push(`${imported} as ${element.name.text}`);
      }
    }
  }
  return aliased;
}

function walk(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(full);
    if (!/\.(ts|tsx|js|jsx|mjs)$/u.test(entry.name) || /\.test\.(ts|tsx|js|jsx|mjs)$/u.test(entry.name) || entry.name.endsWith(".d.ts")) return [];
    return [full];
  });
}

function relative(file: string) {
  return path.relative(process.cwd(), file).split(path.sep).join("/");
}

const SOURCES = walk(srcRoot).map((file) => ({ file: relative(file), text: fs.readFileSync(file, "utf8") }));
const APP_SOURCES = SOURCES.filter(({ file }) => file.startsWith("src/app/"));

function allFindings() {
  return APP_SOURCES.flatMap(({ file, text }) => analyseFinanceEntries(file, text));
}

// The work-order finance entries (A9-a), all expected to use the shared guard.
const WORK_ORDER_ENTRIES = [
  "src/app/actions.ts#generateSettlementAction",
  "src/app/actions.ts#updateSettlementAdjustmentAction",
  "src/app/actions.ts#approveSettlementAdjustmentAction",
  "src/app/actions.ts#rejectSettlementAdjustmentAction",
  "src/app/actions.ts#lockSettlementAction",
  "src/app/actions.ts#createPayoutBatchAction",
  "src/app/actions.ts#updatePayoutItemStatusAction",
  "src/app/actions.ts#markPayoutBatchExportedAction",
  "src/app/actions.ts#refundPaymentTransactionAction",
  "src/app/actions/admin-billing-actions.ts#retryWebhookEventAction",
  "src/app/actions/admin-billing-actions.ts#recoverExhaustedPaidWebhookAction",
  "src/app/actions/affiliate-actions.ts#voidAffiliateCommissionAction",
  "src/app/actions/beta-plan-actions.ts#applyBetaPlanAction",
  "src/app/actions/beta-plan-actions.ts#endBetaPlanAction",
  "src/app/actions/course-payout-actions.ts#recordCoursePayoutOutcomeAction",
  "src/app/actions/payout-reissue-actions.ts#cancelFailedPayoutItemAction",
  "src/app/actions/platform-referral-payout-actions.ts#recordPlatformReferralPayoutOutcomeAction",
  "src/app/actions/platform-referral-payout-actions.ts#createPlatformReferralPayoutBatchAction",
  "src/app/actions/platform-referral-payout-actions.ts#recalculatePlatformReferralPayoutAction",
  "src/app/actions/platform-referral-terms-actions.ts#setPlatformReferralTermsAction",
  "src/app/actions/platform-referral-terms-actions.ts#endPlatformReferralTermsAction",
  "src/app/actions/support-case-actions.ts#reviewSupportRefundHandoffAction",
  "src/app/actions/vendor-beta-feature-actions.ts#updateVendorBetaFeatureGrantsAction",
  "src/app/actions/webhook-reconciliation-actions.ts#closeManualReconciliationAction",
  "src/app/admin/billing/stream-reconciliation/actions.ts#importStreamUsageReconciliationAction",
  "src/app/admin/billing/stream-reconciliation/actions.ts#resolveStreamUsageReconciliationAction",
  "src/app/admin/billing/refund-reconciliation/[id]/page.tsx#reconcileAction",
  "src/app/admin/billing/refund-reconciliation/[id]/page.tsx#releaseHoldAction",
  "src/app/admin/billing/payouts/[id]/csv/route.ts#GET",
  "src/app/admin/billing/webhooks/[id]/reconciliation/route.ts#GET",
];

// Whole-repo static scans: CI runners take ~6 s, above the 5 s default.
describe("finance step-up coverage (A9-a static check)", { timeout: 30_000 }, () => {
  it("scans a non-trivial source tree", () => {
    expect(APP_SOURCES.length).toBeGreaterThan(100);
    expect(SOURCES.some(({ file }) => file === "src/lib/finance-step-up.ts")).toBe(true);
  });

  it("file rule: no Server Action, Route Handler or helper outside src/app relies on the plain finance guard", () => {
    const violations = SOURCES
      .map(({ file, text }) => ({ file, reason: fileRuleViolation(file, text) }))
      .filter((result): result is { file: string; reason: string } => result.reason !== null)
      .filter(({ file }) => !(file in FILE_ALLOWLIST))
      .map(({ file, reason }) => `${file}: ${reason}`);
    expect(violations).toEqual([]);
  });

  it("entry rule: every finance write or export entry in src/app demands a recent MFA step-up", () => {
    const violations = allFindings()
      .filter(isUnguarded)
      .map((finding) => `${finding.file}#${finding.name}`)
      .filter((key) => !(key in ENTRY_ALLOWLIST));
    expect(violations).toEqual([]);
  });

  it("does not let an aliased or namespace import hide a finance guard anywhere in src", () => {
    const aliased = SOURCES.flatMap(({ file, text }) => aliasedGuardImports(file, text).map((alias) => `${file}: ${alias}`));
    expect(aliased).toEqual([]);
  });

  it("keeps every allowlist entry justified and still needed", () => {
    const sourceByFile = new Map(SOURCES.map(({ file, text }) => [file, text]));
    for (const [file, reason] of Object.entries(FILE_ALLOWLIST)) {
      expect(reason.trim().length, file).toBeGreaterThan(40);
      const text = sourceByFile.get(file);
      expect(text, `stale allowlist entry ${file}`).toBeDefined();
      expect(fileRuleViolation(file, text!), `allowlist entry no longer needed: ${file}`).not.toBeNull();
    }
    const keys = new Set(allFindings().map((finding) => `${finding.file}#${finding.name}`));
    for (const [key, reason] of Object.entries(ENTRY_ALLOWLIST)) {
      expect(reason.trim().length, key).toBeGreaterThan(40);
      expect(keys.has(key), `stale allowlist entry ${key}`).toBe(true);
    }
  });

  it("finds the work-order finance entries and sees them use the step-up guard (the scan is not vacuous)", () => {
    const stepUp = new Set(allFindings().filter((finding) => finding.callsStepUp).map((finding) => `${finding.file}#${finding.name}`));
    for (const key of WORK_ORDER_ENTRIES) expect(stepUp.has(key), key).toBe(true);
  });

  it("fails if any work-order file is temporarily switched back to the plain guard", () => {
    const files = [...new Set(WORK_ORDER_ENTRIES.map((key) => key.split("#")[0]!))];
    for (const file of files) {
      const text = SOURCES.find((source) => source.file === file)?.text;
      expect(text, file).toBeDefined();
      expect(fileRuleViolation(file, text!), file).toBeNull();
      const reverted = text!
        .replaceAll('import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";', 'import { requireFinanceAdmin } from "@/lib/auth";')
        .replace(/requireFinanceAdminStepUp\([^;]*?\);/gu, "requireFinanceAdmin();");
      expect(reverted, file).not.toBe(text);
      const fileRule = fileRuleViolation(file, reverted);
      const entryRule = analyseFinanceEntries(file, reverted).filter(isUnguarded);
      expect(fileRule !== null || entryRule.length > 0, `reverting ${file} was not detected`).toBe(true);
      expect(entryRule.length, `entry rule for reverted ${file}`).toBeGreaterThan(0);
    }
  });

  it("leaves read-only admin pages on requireFinanceAdmin without a step-up", () => {
    for (const file of ["src/app/admin/billing/dashboard/page.tsx", "src/app/admin/billing/settlements/page.tsx", "src/app/admin/layout.tsx"]) {
      const text = SOURCES.find((source) => source.file === file)!.text;
      expect(fileRuleViolation(file, text), file).toBeNull();
      expect(analyseFinanceEntries(file, text), file).toEqual([]);
    }
  });

  describe("fails when a new finance entry skips the step-up", () => {
    const cases: Array<[string, string, string]> = [
      ["server action file", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nexport async function payoutEverythingAction(formData: FormData) {\n  const { member } = await requireFinanceAdmin();\n  return member;\n}\n`],
      ["exported arrow action", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nexport const payoutEverythingAction = async () => { await requireFinanceAdmin(); };\n`],
      ["higher-order wrapper", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nconst wrap = (fn: () => Promise<void>) => fn;\nexport const payoutEverythingAction = wrap(async () => { await requireFinanceAdmin(); });\n`],
      ["default export", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nexport default async function (formData: FormData) { await requireFinanceAdmin(); return formData; }\n`],
      ["inline page action", "src/app/admin/billing/new/page.tsx", `import { requireFinanceAdmin } from "@/lib/auth";\nexport default async function Page() {\n  await requireFinanceAdmin();\n  async function refundAction() {\n    "use server";\n    await requireFinanceAdmin();\n  }\n  return <form action={refundAction} />;\n}\n`],
      ["route.ts export", "src/app/admin/billing/new/route.ts", `import { requireFinanceAdmin } from "@/lib/auth";\nexport async function GET() {\n  await requireFinanceAdmin();\n  return new Response("bank accounts");\n}\n`],
      ["route.tsx export", "src/app/api/new/route.tsx", `import { requireFinanceAdmin } from "@/lib/auth";\nexport const POST = async () => {\n  await requireFinanceAdmin();\n  return new Response("ok");\n};\n`],
      ["route outside src/app/admin", "src/app/(app)/billing/new/route.ts", `import { requireFinanceAdmin } from "@/lib/auth";\nexport async function GET() { await requireFinanceAdmin(); return new Response("x"); }\n`],
    ];

    it.each(cases)("%s (file rule and entry rule)", (_label, file, sourceText) => {
      expect(fileRuleViolation(file, sourceText)).not.toBeNull();
      expect(analyseFinanceEntries(file, sourceText).filter(isUnguarded)).toHaveLength(1);
    });

    it("an indirect helper inside a server action file (file rule)", () => {
      const sourceText = `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nasync function guard() { return requireFinanceAdmin(); }\nexport async function payoutEverythingAction() { await guard(); }\n`;
      expect(fileRuleViolation("src/app/actions/new-finance-actions.ts", sourceText)).not.toBeNull();
    });

    it("a server action file that also imports the step-up guard but keeps one plain-guard action (file rule)", () => {
      const sourceText = `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nimport { requireFinanceAdminStepUp } from "@/lib/finance-step-up";\nexport async function a() { await requireFinanceAdminStepUp("/admin"); }\nexport async function b() { await requireFinanceAdmin(); }\n`;
      expect(fileRuleViolation("src/app/actions/new-finance-actions.ts", sourceText)).not.toBeNull();
    });

    it("a wrapper outside src/app (file rule)", () => {
      const sourceText = `import { requireFinanceAdmin } from "@/lib/auth";\nexport const requirePlatformMoney = () => requireFinanceAdmin();\n`;
      expect(fileRuleViolation("src/lib/platform-money-guard.ts", sourceText)).not.toBeNull();
    });

    it("an aliased or namespace guard import", () => {
      expect(aliasedGuardImports("src/app/actions/x.ts", `import { requireFinanceAdmin as guard } from "@/lib/auth";`)).toEqual(["requireFinanceAdmin as guard"]);
      expect(aliasedGuardImports("src/app/actions/x.ts", `import * as auth from "@/lib/auth";`)).toEqual(["* as auth"]);
    });
  });

  it.each([
    ["the shared step-up guard in an action file", "src/app/actions/ok.ts", `"use server";\nimport { requireFinanceAdminStepUp } from "@/lib/finance-step-up";\nexport async function a() { await requireFinanceAdminStepUp("/admin/billing/payouts"); }\n`],
    ["the shared step-up guard in a route.tsx", "src/app/admin/ok/route.tsx", `import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";\nexport const GET = async () => { await requireFinanceAdminStepUp("/admin"); return new Response("ok"); };\n`],
    ["a page that reads with requireFinanceAdmin and acts with the step-up guard", "src/app/admin/ok/page.tsx", `import { requireFinanceAdmin } from "@/lib/auth";\nimport { requireFinanceAdminStepUp } from "@/lib/finance-step-up";\nexport default async function Page() {\n  await requireFinanceAdmin();\n  async function act() {\n    "use server";\n    await requireFinanceAdminStepUp("/admin/ok");\n  }\n  return <form action={act} />;\n}\n`],
    ["a read-only page", "src/app/admin/ok/page.tsx", `import { requireFinanceAdmin } from "@/lib/auth";\nexport default async function Page() { await requireFinanceAdmin(); return null; }\n`],
    ["a comment that merely mentions the plain guard", "src/app/actions/ok.ts", `"use server";\n// requireFinanceAdmin() alone is not enough here.\nexport async function a() { return 1; }\n`],
  ])("accepts %s", (_label, file, sourceText) => {
    expect(fileRuleViolation(file, sourceText)).toBeNull();
    expect(analyseFinanceEntries(file, sourceText).filter(isUnguarded)).toEqual([]);
  });
});
