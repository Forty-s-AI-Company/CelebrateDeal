import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.resolve("src/app/globals.css"), "utf8");
const token = (name: string) => new RegExp(`--${name}: *(#[0-9a-fA-F]{6})`).exec(css)?.[1] ?? "";

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("F-121 design tokens", () => {
  it("keeps form control borders and the focus ring at 3:1 against white", () => {
    expect(contrast(token("border-control"), "#ffffff")).toBeGreaterThanOrEqual(3);
    expect(contrast(token("focus-ring"), "#ffffff")).toBeGreaterThanOrEqual(3);
  });
  it("uses the focus-ring token for the global :focus-visible outline", () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus-ring\)/);
  });
  it("does not use text-slate-400 for light-surface text in the shared shell and form components", () => {
    for (const file of ["src/components/app-shell.tsx", "src/components/ui.tsx"]) {
      expect(fs.readFileSync(path.resolve(file), "utf8")).not.toContain("text-slate-400");
    }
  });

  it("restores pointer cursors on usable controls and not-allowed on disabled ones", () => {
    expect(css).toMatch(/@layer base\s*\{[^@]*button:not\(:disabled\)[^{]*\{\s*cursor:\s*pointer;/);
    expect(css).toMatch(/button:disabled,\s*\[aria-disabled="true"\]\s*\{\s*cursor:\s*not-allowed;/);
  });

  it("keeps every chart color at 3:1 against white so bars and slices stay visible (WCAG 1.4.11)", () => {
    const colors = [1, 2, 3, 4, 5].map((index) => token(`chart-${index}`));
    for (const color of colors) {
      expect(color).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(contrast(color, "#ffffff")).toBeGreaterThanOrEqual(3);
    }
    expect(new Set(colors.map((color) => color.toLowerCase())).size).toBe(5);
    expect(css).toMatch(/--color-chart-5:\s*var\(--chart-5\)/);
  });

  it("keeps the LIVE badge text readable and does not repurpose --muted as a background", () => {
    expect(contrast(token("live"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    // --muted 是白底上的次要文字色；--surface-muted 淺灰底上的次要文字改用 slate-600（#475569）。
    expect(contrast(token("muted"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#475569", token("surface-muted"))).toBeGreaterThanOrEqual(4.5);
    for (const file of ["card", "tabs", "toggle-group", "skeleton", "empty-state", "stat-tile", "section-card", "chart", "chart-cards", "pill-toggle", "badge", "live-badge"]) {
      expect(fs.readFileSync(path.resolve(`src/components/ds/${file}.tsx`), "utf8")).not.toMatch(/bg-muted|muted-foreground/);
    }
  });
});
