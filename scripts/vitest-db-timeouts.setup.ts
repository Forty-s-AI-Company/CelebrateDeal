import { expect, vi } from "vitest";

// 所有 `*.db.test.ts` 共用的逾時設定。資料庫整合測試要建立 fixture、跑
// serializable transaction 與鎖等待，CI 的共用 runner 比本機慢，預設 5 秒／10 秒
// 太容易誤判。各檔案不需要再自行 `vi.setConfig`；需要更久的檔案仍可在檔內
// 設定較大的值（檔內設定在本 setup 之後執行，會覆蓋這裡）。
export const DB_TEST_TIMEOUT_MS = 30_000;
export const DB_HOOK_TIMEOUT_MS = 30_000;

export function isDatabaseTestPath(testPath: string | undefined): boolean {
  return typeof testPath === "string" && /\.db\.test\.[cm]?[jt]sx?$/.test(testPath.replaceAll("\\", "/"));
}

if (isDatabaseTestPath(expect.getState().testPath)) {
  vi.setConfig({ testTimeout: DB_TEST_TIMEOUT_MS, hookTimeout: DB_HOOK_TIMEOUT_MS });
}
