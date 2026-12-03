import fs from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A9-a / SEC-02 standing check: every platform finance entry point that can
 * write or export (Server Action, inline `"use server"` function or Route
 * Handler) must demand the 15-minute MFA step-up, not only
 * `requireFinanceAdmin()`. Read-only pages are not entries and stay exempt so
 * reading is never interrupted every 15 minutes.
 *
 * An entry passes when it calls `requireFinanceAdminStepUp(...)`, or calls
 * `requireFinanceAdmin()` together with `requireRecentMfa(...)` (the older,
 * equivalent pattern used by vendor suspension, account holds and merchant
 * invitations). Anything else must be listed in ALLOWLIST with a reason.
 */

const appRoot = path.join(process.cwd(), "src", "app");
const ROUTE_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

// `relative/path.ts#entryName` -> reason. Must stay empty unless an entry is
// genuinely read-only; every exception needs a written justification.
const ALLOWLIST: Readonly<Record<string, string>> = {};

type Entry = { file: string; name: string; kind: "server-action" | "inline-server-action" | "route-handler" };
type Finding = Entry & { callsFinanceAdmin: boolean; callsStepUp: boolean; callsRecentMfa: boolean };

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

function calledNames(node: ts.Node) {
  const names = new Set<string>();
  const visit = (child: ts.Node) => {
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) names.add(child.expression.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

function functionName(node: ts.FunctionLikeDeclaration) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return "<anonymous>";
}

/** Pure analyser so the guarantee itself is testable on synthetic sources. */
function analyseFinanceEntries(file: string, sourceText: string): Finding[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const fileIsServer = hasUseServerDirective(source.statements);
  const isRoute = /(^|[\\/])route\.ts$/u.test(file);
  const entries: Array<{ entry: Entry; body: ts.Node }> = [];

  for (const statement of source.statements) {
    if (!isExported(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      const name = statement.name.text;
      if (fileIsServer) entries.push({ entry: { file, name, kind: "server-action" }, body: statement.body });
      else if (isRoute && ROUTE_METHODS.has(name)) entries.push({ entry: { file, name, kind: "route-handler" }, body: statement.body });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const name = declaration.name.text;
        const initializer = declaration.initializer;
        if (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer)) continue;
        if (fileIsServer) entries.push({ entry: { file, name, kind: "server-action" }, body: initializer.body });
        else if (isRoute && ROUTE_METHODS.has(name)) entries.push({ entry: { file, name, kind: "route-handler" }, body: initializer.body });
      }
    }
  }

  // Inline `"use server"` functions (for example inside an admin page).
  const visit = (node: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
      && node.body
      && ts.isBlock(node.body)
      && hasUseServerDirective(node.body.statements)
      && !entries.some(({ body }) => body === node.body)
    ) {
      entries.push({ entry: { file, name: functionName(node), kind: "inline-server-action" }, body: node.body });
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

/** Aliased imports would hide a guard from the analyser, so they are refused outright. */
function aliasedGuardImports(file: string, sourceText: string) {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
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

function isUnguarded(finding: Finding) {
  return finding.callsFinanceAdmin && !finding.callsStepUp && !finding.callsRecentMfa;
}

function walk(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(full);
    if (!/\.(ts|tsx)$/u.test(entry.name) || /\.test\.(ts|tsx)$/u.test(entry.name)) return [];
    return [full];
  });
}

function scannedFiles() {
  return [
    path.join(appRoot, "actions.ts"),
    ...walk(path.join(appRoot, "actions")),
    ...walk(path.join(appRoot, "admin")),
  ];
}

function relative(file: string) {
  return path.relative(process.cwd(), file).split(path.sep).join("/");
}

function allFindings() {
  return scannedFiles().flatMap((file) => analyseFinanceEntries(relative(file), fs.readFileSync(file, "utf8")));
}

describe("finance step-up coverage (A9-a static check)", () => {
  it("every finance write or export entry in src/app/actions* and src/app/admin demands a recent MFA step-up", () => {
    const violations = allFindings()
      .filter(isUnguarded)
      .map((finding) => `${finding.file}#${finding.name}`)
      .filter((key) => !(key in ALLOWLIST));
    expect(violations).toEqual([]);
  });

  it("does not let an aliased import hide a finance guard", () => {
    const aliased = scannedFiles().flatMap((file) => aliasedGuardImports(relative(file), fs.readFileSync(file, "utf8")).map((alias) => `${relative(file)}: ${alias}`));
    expect(aliased).toEqual([]);
  });

  it("keeps every allowlist entry justified and still present", () => {
    const keys = new Set(allFindings().map((finding) => `${finding.file}#${finding.name}`));
    for (const [key, reason] of Object.entries(ALLOWLIST)) {
      expect(reason.trim().length, key).toBeGreaterThan(20);
      expect(keys.has(key), `stale allowlist entry ${key}`).toBe(true);
    }
  });

  it("finds the work-order finance entries and sees them use the step-up guard (the scan is not vacuous)", () => {
    const stepUp = new Set(allFindings().filter((finding) => finding.callsStepUp).map((finding) => `${finding.file}#${finding.name}`));
    for (const key of [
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
      "src/app/actions/affiliate-actions.ts#voidAffiliateCommissionAction",
      "src/app/actions/course-payout-actions.ts#recordCoursePayoutOutcomeAction",
      "src/app/actions/platform-referral-payout-actions.ts#recordPlatformReferralPayoutOutcomeAction",
      "src/app/actions/platform-referral-payout-actions.ts#createPlatformReferralPayoutBatchAction",
      "src/app/actions/support-case-actions.ts#reviewSupportRefundHandoffAction",
      "src/app/actions/vendor-beta-feature-actions.ts#updateVendorBetaFeatureGrantsAction",
      "src/app/admin/billing/stream-reconciliation/actions.ts#importStreamUsageReconciliationAction",
      "src/app/admin/billing/stream-reconciliation/actions.ts#resolveStreamUsageReconciliationAction",
      "src/app/admin/billing/refund-reconciliation/[id]/page.tsx#reconcileAction",
      "src/app/admin/billing/refund-reconciliation/[id]/page.tsx#releaseHoldAction",
      "src/app/admin/billing/payouts/[id]/csv/route.ts#GET",
      "src/app/admin/billing/webhooks/[id]/reconciliation/route.ts#GET",
    ]) {
      expect(stepUp.has(key), key).toBe(true);
    }
  });

  it("leaves read-only admin pages on requireFinanceAdmin without a step-up", () => {
    const pageSource = fs.readFileSync(path.join(appRoot, "admin", "billing", "dashboard", "page.tsx"), "utf8");
    expect(analyseFinanceEntries("src/app/admin/billing/dashboard/page.tsx", pageSource)).toEqual([]);
  });

  describe("fails when a new finance entry skips the step-up", () => {
    it.each([
      ["server action file", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nexport async function payoutEverythingAction(formData: FormData) {\n  const { member } = await requireFinanceAdmin();\n  return member;\n}\n`],
      ["exported arrow action", "src/app/actions/new-finance-actions.ts", `"use server";\nimport { requireFinanceAdmin } from "@/lib/auth";\nexport const payoutEverythingAction = async () => { await requireFinanceAdmin(); };\n`],
      ["inline page action", "src/app/admin/billing/new/page.tsx", `import { requireFinanceAdmin } from "@/lib/auth";\nexport default async function Page() {\n  await requireFinanceAdmin();\n  async function refundAction() {\n    "use server";\n    await requireFinanceAdmin();\n  }\n  return <form action={refundAction} />;\n}\n`],
      ["route export", "src/app/admin/billing/new/route.ts", `import { requireFinanceAdmin } from "@/lib/auth";\nexport async function GET() {\n  await requireFinanceAdmin();\n  return new Response("bank accounts");\n}\n`],
    ])("%s", (_label, file, sourceText) => {
      const findings = analyseFinanceEntries(file, sourceText);
      expect(findings.filter(isUnguarded)).toHaveLength(1);
    });

    it("flags an aliased guard import", () => {
      expect(aliasedGuardImports("src/app/actions/x.ts", `import { requireFinanceAdmin as guard } from "@/lib/auth";`)).toEqual(["requireFinanceAdmin as guard"]);
      expect(aliasedGuardImports("src/app/actions/x.ts", `import * as auth from "@/lib/auth";`)).toEqual(["* as auth"]);
    });
  });

  it.each([
    ["the shared step-up guard", `"use server";\nexport async function a() { await requireFinanceAdminStepUp("/admin/billing/payouts"); }\n`],
    ["the explicit finance admin + recent MFA pair", `"use server";\nexport async function a() { const auth = await requireFinanceAdmin(); requireRecentMfa(auth, { nextPath: "/admin" }); }\n`],
  ])("accepts %s", (_label, sourceText) => {
    const findings = analyseFinanceEntries("src/app/actions/ok.ts", sourceText);
    expect(findings).toHaveLength(1);
    expect(findings.filter(isUnguarded)).toEqual([]);
  });
});
