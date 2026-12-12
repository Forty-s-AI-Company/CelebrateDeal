import ts from "typescript";

/**
 * 使用者可見文案掃描器（詞彙表見 docs/product/glossary.md）。
 * 只做字串掃描，檔案清單與豁免由 ui-copy-glossary.test.ts 提供。
 */

/** 不分大小寫的工程詞。 */
const FORBIDDEN_INSENSITIVE =
  /(provider|ledger|session|slug|payload|webhook|admission|heartbeat|fail[- ]closed|immutable|basis points?|workspace|release gate|release owner|\bSLA\b|streamKey|ISO 4217|\bref\b|\btoken\b|append-only|\bVOD\b|Live Input|\bF\/G\b|\bpayables?\b|\bvoid(?:ed)?\b|\bpaid\b|\bpayouts?\b|read model)/i;

/**
 * 帳務欄位英文標籤（A12-04）。獨立成一組，不併入上面兩組：scripts/staging-browser-smoke-merchant.mjs
 * 複製了上面兩組去掃商家頁全文，這些詞（pending、reference…）也可能是商家自訂的名稱，不能拿去判斷整頁文字。
 */
const FORBIDDEN_FINANCE_LABELS = /(\bgross\b|net reference|\brecipient\b|\boutcome\b|\breference\b|\bsnapshot\b|\bconfirmed\b|\bpending\b|\bbatch\b)/i;

/**
 * 區分大小寫的新增詞（避免誤抓一般英文小寫字，例如識別字或 CSS 類別）。
 * `Step` 後面接數字，或在 JSX 文字結尾（後面緊接 {index + 1} 之類的運算式）才算。
 */
const FORBIDDEN_CASE_SENSITIVE =
  /(\bCTA\b|\bStream\b|Webinar|Funnel|Studio|onboarding|stepper|\bStep(?:\s*\d|\s*$)|post_live_followup|live_reminder|Live Commerce OS)/;

const CJK = /[一-鿿]/;

export type Exemption = { path: string; reason: string; terms?: RegExp };

/** 回傳文字中所有命中的禁用詞（可能為空陣列）。 */
export function findForbiddenTerms(text: string): string[] {
  const out: string[] = [];
  for (const re of [FORBIDDEN_INSENSITIVE, FORBIDDEN_CASE_SENSITIVE, FORBIDDEN_FINANCE_LABELS]) {
    const match = text.match(new RegExp(re.source, re.flags.replace("g", "") + "g"));
    if (match) out.push(...match);
  }
  return out;
}

/** 掃描單一檔案內容，回傳違規描述；`name` 是相對專案根目錄、使用 / 的路徑。 */
export function scanSource(name: string, source: string, exemptions: Exemption[] = []): string[] {
  const own = exemptions.filter((item) => name.startsWith(item.path));
  if (own.some((item) => !item.terms)) return [];
  const lines = source.split(/\r?\n/);
  const kind = name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, kind);
  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    let text: string | null = null;
    if (ts.isJsxText(node)) text = node.text;
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) text = node.text;
    if (text !== null && (CJK.test(text) || ts.isJsxText(node))) {
      const matches = findForbiddenTerms(text).filter((term) => !own.some((item) => item.terms?.test(term)));
      if (matches.length > 0) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        const marked = /glossary-allow:/.test(lines[line] ?? "") || /glossary-allow:/.test(lines[line - 1] ?? "");
        if (!marked) violations.push(`${name}:${line + 1} 「${matches[0]}」 ${text.trim().replace(/\s+/g, " ").slice(0, 60)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}
