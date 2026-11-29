import assert from "node:assert/strict";
import test from "node:test";

import { heapOnlyNodeOptions, withHeapOnlyNodeOptions } from "./node-heap-options.mjs";

test("forwards only the heap size from the host NODE_OPTIONS", () => {
  assert.equal(heapOnlyNodeOptions("--max-old-space-size=5120"), "--max-old-space-size=5120");
  assert.equal(heapOnlyNodeOptions("--max_old_space_size=4096"), "--max-old-space-size=4096");
  assert.equal(heapOnlyNodeOptions("--require=/host/hook.cjs --max-old-space-size=5120 --import=evil"), "--max-old-space-size=5120");
});

test("drops loaders, preloads and malformed heap values", () => {
  assert.equal(heapOnlyNodeOptions(undefined), undefined);
  assert.equal(heapOnlyNodeOptions(""), undefined);
  assert.equal(heapOnlyNodeOptions("--require=/host/hook.cjs"), undefined);
  assert.equal(heapOnlyNodeOptions("--max-old-space-size=5120;--require=x"), undefined);
  assert.equal(heapOnlyNodeOptions("--max-old-space-size=abc"), undefined);
  assert.equal(heapOnlyNodeOptions("--max-old-space-size=1"), undefined);
});

test("adds NODE_OPTIONS to an allowlisted environment only when a heap size exists", () => {
  const base = { PATH: "synthetic-path" };
  assert.deepEqual(withHeapOnlyNodeOptions(base, "--max-old-space-size=5120 --inspect"), { PATH: "synthetic-path", NODE_OPTIONS: "--max-old-space-size=5120" });
  assert.deepEqual(withHeapOnlyNodeOptions(base, "--inspect"), base);
  assert.deepEqual(withHeapOnlyNodeOptions(base, undefined), base);
});
