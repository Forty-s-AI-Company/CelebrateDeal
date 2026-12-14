#!/usr/bin/env node
// Reads Vitest's json-summary coverage output of the PostgreSQL suite and
// writes a short Markdown table to $GITHUB_STEP_SUMMARY (stdout when unset).
//
// The DB coverage workflow gates through this script: a metric under its floor
// (DB_COVERAGE_MIN_STATEMENTS / _BRANCHES / _FUNCTIONS / _LINES, repository
// variables) fails the run. Floors only go up, never down. With no floor set the
// script only reports, unless DB_COVERAGE_REQUIRE_FLOORS=true (the workflow sets
// it): then missing variables fail the run with a message.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const metrics = ["statements", "branches", "functions", "lines"];

/** Sums every `src/lib/` file entry so the domain layer is reported next to the global total. */
export function summarizeCoverage(summary) {
  const total = summary.total;
  const lib = Object.fromEntries(metrics.map((metric) => [metric, { covered: 0, total: 0 }]));
  for (const [file, entry] of Object.entries(summary)) {
    if (file === "total" || !file.replaceAll("\\", "/").includes("/src/lib/")) continue;
    for (const metric of metrics) {
      lib[metric].covered += entry[metric]?.covered ?? 0;
      lib[metric].total += entry[metric]?.total ?? 0;
    }
  }
  const libPct = Object.fromEntries(metrics.map((metric) => [
    metric,
    lib[metric].total === 0 ? null : Math.round((lib[metric].covered / lib[metric].total) * 10_000) / 100,
  ]));
  return { total, libPct };
}

/** Parses the optional floors; blank or missing means "report only". */
export function readFloors(env) {
  const floors = {};
  for (const metric of metrics) {
    const raw = env[`DB_COVERAGE_MIN_${metric.toUpperCase()}`];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(`DB_COVERAGE_MIN_${metric.toUpperCase()} must be 0-100.`);
    floors[metric] = value;
  }
  return floors;
}

export function renderSummary({ total, libPct }, floors) {
  const mode = Object.keys(floors).length === 0 ? "量測模式（不擋）" : "門檻模式";
  const lines = [
    "### PostgreSQL 測試覆蓋率",
    "",
    `模式：${mode}`,
    "",
    "| 指標 | 全部 | src/lib | 門檻 |",
    "|---|---|---|---|",
  ];
  for (const metric of metrics) {
    const all = total[metric]?.pct;
    const lib = libPct[metric];
    lines.push(`| ${metric} | ${all ?? "n/a"}% | ${lib ?? "n/a"}% | ${floors[metric] ?? "—"} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function failedFloors({ total }, floors) {
  return Object.entries(floors).filter(([metric, floor]) => typeof total[metric]?.pct !== "number" || total[metric].pct < floor).map(([metric]) => metric);
}

function main() {
  const file = process.argv[2] ?? path.join("coverage", "coverage-summary.json");
  const output = process.env.GITHUB_STEP_SUMMARY;
  if (!fs.existsSync(file)) {
    const message = `### PostgreSQL 測試覆蓋率\n\n找不到 ${file}，覆蓋率沒有產生（通常是測試先失敗）。\n`;
    if (output) fs.appendFileSync(output, message); else process.stdout.write(message);
    process.exitCode = 1;
    return;
  }
  const summary = JSON.parse(fs.readFileSync(file, "utf8"));
  const result = summarizeCoverage(summary);
  const floors = readFloors(process.env);
  const rendered = renderSummary(result, floors);
  if (output) fs.appendFileSync(output, rendered); else process.stdout.write(rendered);
  if (process.env.DB_COVERAGE_REQUIRE_FLOORS === "true" && Object.keys(floors).length === 0) {
    process.stderr.write("DB coverage floors are required but no DB_COVERAGE_MIN_* repository variable is set.\n");
    process.exitCode = 1;
    return;
  }
  const failed = failedFloors(result, floors);
  if (failed.length > 0) {
    process.stderr.write(`DB coverage below floor: ${failed.join(", ")}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
