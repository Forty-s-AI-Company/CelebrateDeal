import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Exemption, scanSource } from "./ui-copy-glossary-scan";

/**
 * 使用者可見文案不得出現工程術語（詞彙表見 docs/product/glossary.md）。
 * 掃描 src/components/** 與 src/app/** 的非測試 .tsx，以及下方白名單內會輸出畫面文字的 .ts：
 * JSX 文字，以及含中文的字串。
 * 例外必須寫在下方 EXEMPTIONS（附理由）；新增例外要有人審查。
 */

/** 會把文字顯示在畫面上的 .ts 檔（白名單；新增這類檔案時請一併加入）。 */
const SCREEN_TEXT_TS_FILES = [
  "src/lib/merchant-onboarding.ts",
  "src/lib/status-labels.ts",
  "src/lib/buyer-support-labels.ts",
  "src/lib/app-navigation.ts",
  "src/lib/analytics-funnel.ts",
  "src/lib/metric-definitions.ts",
  "src/lib/live-attendance-analytics.ts",
  "src/lib/live-source-performance.ts",
  "src/lib/automation-followup-trio-content.ts",
  "src/lib/funnel-flow.ts",
  "src/lib/funnel-webinar.ts",
  "src/lib/funnel-block-library.ts",
  "src/lib/funnel-operations-service.ts",
  "src/lib/funnel-template-functional-pages.ts",
  "src/lib/funnel-template-gallery.ts",
  "src/lib/funnel-template-transaction.ts",
  "src/lib/funnel-templates/webinar/06-travel-story.ts",
  "src/lib/landing-page-service.ts",
  "src/lib/announcement-feed.ts",
  "src/lib/interaction-event.ts",
  "src/lib/stream-quota.ts",
  "src/app/actions/interaction-actions.ts",
  "src/app/actions/team-funnel-live-share-actions.ts",
];

const EXEMPTIONS: Exemption[] = [
  {
    path: "src/components/line-official-account-form.tsx",
    reason: "對照 LINE Developers Console 的英文欄位名稱，詞彙表規定此頁保留並說明",
    terms: /(provider|webhook|token)/i,
  },
];

function walk(dir: string, out: string[] = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith(".tsx") && !/\.test\.tsx$/.test(full)) out.push(full);
  }
  return out;
}

function rel(file: string) {
  return path.relative(process.cwd(), file).split(path.sep).join("/");
}

/** 掃描指定的檔案清單（絕對或相對於專案根目錄的路徑）。 */
function findViolations(files: string[]) {
  return files.flatMap((file) => {
    const name = rel(path.resolve(process.cwd(), file));
    return scanSource(name, readFileSync(path.resolve(process.cwd(), file), "utf8"), EXEMPTIONS);
  });
}

describe("使用者可見文案不得使用工程術語", () => {
  it("src/components 與 src/app 的畫面文字沒有詞彙表禁用詞", () => {
    const files = [...walk(path.join(process.cwd(), "src/components")), ...walk(path.join(process.cwd(), "src/app"))];
    expect(findViolations(files)).toEqual([]);
  });

  it("後台與帳務頁的狀態標籤不直接顯示資料庫原始值", () => {
    const roots = ["src/app/admin", "src/app/(app)/billing", "src/app/(app)/affiliates/commissions"];
    const offenders = roots
      .flatMap((root) => walk(path.join(process.cwd(), root)))
      .filter((file) => />\{[\w.]+\.status\}\s*<\/Badge>/.test(readFileSync(file, "utf8")))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("白名單內的畫面用 .ts 沒有詞彙表禁用詞", () => {
    expect(findViolations(SCREEN_TEXT_TS_FILES)).toEqual([]);
  });

  it("每個例外都指向真實存在的路徑並寫明理由", () => {
    for (const item of EXEMPTIONS) {
      expect(item.reason.length).toBeGreaterThan(5);
      expect(() => statSync(path.join(process.cwd(), item.path))).not.toThrow();
    }
    for (const file of SCREEN_TEXT_TS_FILES) {
      expect(() => statSync(path.join(process.cwd(), file))).not.toThrow();
    }
  });
});

describe("scanSource 掃描函式", () => {
  const tsx = (body: string) => `export const X = () => (<div>${body}</div>);`;

  it.each([
    ["CTA 按鈕", "CTA"],
    ["Cloudflare Stream 用量", "Stream"],
    ["常青 Webinar", "Webinar"],
    ["Funnel 設定", "Funnel"],
    ["Presenter Studio", "Studio"],
    ["核心 onboarding", "onboarding"],
    ["步驟 stepper", "stepper"],
    ["Step 3. 設定付款", "Step 3"],
    ["post_live_followup 提醒", "post_live_followup"],
    ["live_reminder 提醒", "live_reminder"],
    ["Live Commerce OS 後台", "Live Commerce OS"],
  ])("JSX 文字「%s」會被抓到", (text, term) => {
    const result = scanSource("src/components/x.tsx", tsx(text));
    expect(result).toHaveLength(1);
    expect(result[0]).toContain(`「${term}」`);
  });

  it("含中文的字串常值會被抓到，不含中文的識別用字串不會", () => {
    expect(scanSource("src/components/x.tsx", `const a = "請點 CTA 按鈕";`)).toHaveLength(1);
    expect(scanSource("src/components/x.tsx", `const a = "post_live_followup";`)).toEqual([]);
  });

  it(".ts 檔案同樣會掃描含中文的字串", () => {
    expect(scanSource("src/lib/x.ts", `export const a = { note: "Stream 用量" };`)).toHaveLength(1);
    expect(scanSource("src/lib/x.ts", `export const a = { note: "影片用量" };`)).toEqual([]);
  });

  it("glossary-allow 註記在同一行或上一行都有效", () => {
    expect(scanSource("src/components/x.tsx", `const a = "請點 CTA 按鈕"; // glossary-allow: 對外專有名詞`)).toEqual([]);
    expect(scanSource("src/components/x.tsx", `// glossary-allow: 對外專有名詞\nconst a = "請點 CTA 按鈕";`)).toEqual([]);
    expect(scanSource("src/components/x.tsx", `// glossary-allow: 對外專有名詞\n\nconst a = "請點 CTA 按鈕";`)).toHaveLength(1);
  });

  it("整檔豁免與指定詞豁免都會生效", () => {
    const code = `const a = "請點 CTA 按鈕與 webhook";`;
    expect(scanSource("src/app/admin/y.tsx", code, [{ path: "src/app/admin/", reason: "營運人員專用" }])).toEqual([]);
    const partial = [{ path: "src/components/y.tsx", reason: "對照外部後台", terms: /webhook/i }];
    const result = scanSource("src/components/y.tsx", code, partial);
    expect(result).toHaveLength(1);
    expect(result[0]).toContain("「CTA」");
  });
});
