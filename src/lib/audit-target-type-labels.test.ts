import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { auditTargetTypeLabel } from "@/lib/audit-action-labels";

describe("audit target type labels (A23)", () => {
  it("names every target type the application writes", () => {
    const root = path.join(process.cwd(), "src");
    const types = new Set<string>();
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/u.test(file) || /\.test\.|^test[\\/]/u.test(file)) continue;
      for (const match of readFileSync(path.join(root, file), "utf8").matchAll(/targetType: "(\w+)"/gu)) types.add(match[1]!);
    }
    // Only fixtures write these.
    types.delete("Synthetic");
    expect(types.size).toBeGreaterThan(40);
    expect([...types].filter((type) => auditTargetTypeLabel(type).startsWith("其他（"))).toEqual([]);
    expect(auditTargetTypeLabel("SomethingNew")).toBe("其他（SomethingNew）");
  });
});
