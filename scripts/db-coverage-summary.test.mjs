import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { failedFloors, readFloors, renderSummary, summarizeCoverage } from "./db-coverage-summary.mjs";

const pct = (covered, total) => ({ covered, total, pct: total === 0 ? 100 : Math.round((covered / total) * 10_000) / 100 });
const summary = {
  total: { statements: pct(50, 100), branches: pct(30, 100), functions: pct(40, 100), lines: pct(55, 100) },
  "C:\\repo\\src\\lib\\a.ts": { statements: pct(8, 10), branches: pct(1, 2), functions: pct(2, 2), lines: pct(8, 10) },
  "/repo/src/lib/b.ts": { statements: pct(2, 10), branches: pct(0, 2), functions: pct(0, 2), lines: pct(2, 10) },
  "/repo/src/app/c.ts": { statements: pct(10, 10), branches: pct(2, 2), functions: pct(2, 2), lines: pct(10, 10) },
};

test("src/lib is aggregated separately from the global total", () => {
  const { libPct } = summarizeCoverage(summary);
  assert.deepEqual(libPct, { statements: 50, branches: 25, functions: 50, lines: 50 });
});

test("with no floors it only reports and never fails", () => {
  const result = summarizeCoverage(summary);
  assert.deepEqual(failedFloors(result, readFloors({})), []);
  assert.match(renderSummary(result, {}), /量測模式（不擋）/u);
  assert.deepEqual(readFloors({ DB_COVERAGE_MIN_LINES: "  " }), {});
});

test("a floor above the measured value fails and is shown", () => {
  const result = summarizeCoverage(summary);
  const floors = readFloors({ DB_COVERAGE_MIN_LINES: "60", DB_COVERAGE_MIN_STATEMENTS: "50" });
  assert.deepEqual(failedFloors(result, floors), ["lines"]);
  assert.match(renderSummary(result, floors), /門檻模式/u);
});

test("a malformed floor is rejected instead of silently ignored", () => {
  assert.throws(() => readFloors({ DB_COVERAGE_MIN_LINES: "abc" }), /0-100/u);
  assert.throws(() => readFloors({ DB_COVERAGE_MIN_BRANCHES: "101" }), /0-100/u);
});

test("the CLI fails when floors are required but no variable is set, and gates on the floors", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-cov-"));
  try {
    const file = path.join(dir, "coverage-summary.json");
    fs.writeFileSync(file, JSON.stringify(summary));
    const script = path.join(import.meta.dirname, "db-coverage-summary.mjs");
    const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const run = (extra) => spawnSync(process.execPath, [script, file], { env: { ...base, ...extra }, encoding: "utf8" });
    const missing = run({ DB_COVERAGE_REQUIRE_FLOORS: "true" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /floors are required/u);
    assert.equal(run({}).status, 0);
    assert.equal(run({ DB_COVERAGE_REQUIRE_FLOORS: "true", DB_COVERAGE_MIN_STATEMENTS: "50" }).status, 0);
    assert.equal(run({ DB_COVERAGE_REQUIRE_FLOORS: "true", DB_COVERAGE_MIN_STATEMENTS: "50.1" }).status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
