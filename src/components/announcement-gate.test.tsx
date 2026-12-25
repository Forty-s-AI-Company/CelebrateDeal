import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/login" }));

import { AnnouncementGate } from "@/components/announcement-gate";
import { ANNOUNCEMENT_FEED } from "@/lib/announcement-feed";
import { WP4_STAGING_BINDING } from "@/lib/database-identity";
import { showsInternalAnnouncements } from "@/lib/internal-announcement-environment";

const staging = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_PROJECT_ID: WP4_STAGING_BINDING.projectId, NODE_ENV: "production" };
const production = { VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_ID: "prj_synthetic_production", NODE_ENV: "production" };

/** Every sentence of the notes, so a leak of any single line fails. */
const feedTexts = ANNOUNCEMENT_FEED.flatMap((item) => [
  item.title, item.summary, item.version, ...item.completed, ...item.incomplete, ...item.changes, ...item.nextSteps,
]);

function stub(env: Record<string, string>) {
  for (const key of ["VERCEL", "VERCEL_ENV", "VERCEL_PROJECT_ID", "NODE_ENV", "E2E_TEST_MODE", "E2E_BASE_URL", "NEXT_PUBLIC_APP_URL"]) {
    vi.stubEnv(key, env[key] ?? "");
  }
}

afterEach(() => vi.unstubAllEnvs());

describe("internal announcement environment", () => {
  const show = (env: Record<string, string>) => showsInternalAnnouncements(env as unknown as NodeJS.ProcessEnv);

  it("shows on the fixed staging Preview and on a developer machine", () => {
    expect(show(staging)).toBe(true);
    expect(show({ NODE_ENV: "development" })).toBe(true);
    expect(show({ VERCEL: "1", VERCEL_ENV: "development" })).toBe(true);
    expect(show({ NODE_ENV: "production", E2E_TEST_MODE: "true", E2E_BASE_URL: "http://127.0.0.1:31023", NEXT_PUBLIC_APP_URL: "http://127.0.0.1:31023" })).toBe(true);
  });

  it.each([
    ["Production", production],
    ["Production project's Preview", { ...production, VERCEL_ENV: "preview" }],
    ["Vercel without VERCEL_ENV", { VERCEL: "1", NODE_ENV: "development" }],
    ["unexpected VERCEL_ENV", { VERCEL_ENV: "staging", NODE_ENV: "development" }],
    ["self-hosted production build", { NODE_ENV: "production" }],
    ["E2E flag alone", { NODE_ENV: "production", E2E_TEST_MODE: "true" }],
    ["nothing to go on", {}],
  ])("treats %s as Production", (_name, env) => {
    expect(show(env as Record<string, string>)).toBe(false);
  });
});

describe("AnnouncementGate", () => {
  it("renders neither markup nor feed props in Production", () => {
    stub(production);
    const element = AnnouncementGate();
    expect(element).toBeNull();
    const html = renderToStaticMarkup(<main><AnnouncementGate /></main>);
    expect(html).toBe("<main></main>");
    const serialized = `${html}${JSON.stringify(element)}`;
    for (const text of feedTexts) expect(serialized).not.toContain(text);
  });

  it("hands the feed to the launcher on staging", () => {
    stub(staging);
    const element = AnnouncementGate();
    expect(element?.props).toEqual({ feed: ANNOUNCEMENT_FEED });
    expect(renderToStaticMarkup(<AnnouncementGate />)).toContain('data-testid="announcement-center-launcher"');
  });
});

describe("announcement allow list", () => {
  const sources = (readdirSync("src", { recursive: true }) as string[])
    .map((file) => `src/${file.split(path.sep).join("/")}`)
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file));
  const importers = (module: string) => sources
    .filter((file) => new RegExp(`from "[^"]*/${module}"`, "u").test(readFileSync(file, "utf8")))
    .sort();

  it("mounts the dialog only on the back office shell and the sign-in page", () => {
    expect(importers("announcement-gate")).toEqual(["src/app/login/page.tsx", "src/components/app-shell.tsx"]);
    // AppShell itself is the back office: a public route must not adopt it unnoticed.
    expect(importers("app-shell")).toEqual(["src/app/(app)/layout.tsx", "src/app/admin/layout.tsx"]);
  });

  it("keeps the announcement text out of every client bundle", () => {
    expect(importers("announcement-feed")).toEqual(["src/components/announcement-gate.tsx"]);
    expect(importers("announcement-center")).toEqual(["src/components/announcement-gate.tsx"]);
  });
});
