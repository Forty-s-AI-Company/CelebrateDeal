import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/auth-security-actions", () => ({ loginAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="synthetic" /> }));
vi.mock("@/components/announcement-gate", () => ({ AnnouncementGate: () => null }));
vi.mock("@/components/public-policy", () => ({ PublicResourceLinks: () => null }));

import LoginPage from "./page";

async function render(searchParams: Record<string, string>) {
  return renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("/login error messages", () => {
  it("explains a sign-in form left open too long instead of a generic failure", async () => {
    const html = await render({ error: "expired" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("頁面停留太久");
    expect(html).not.toContain("登入失敗，請稍後再試。");
  });

  it("keeps an invitation return path through the stale-form redirect", async () => {
    const html = await render({ error: "expired", next: "/invitations/accept?token=abc" });
    expect(html).toContain('name="next" value="/invitations/accept?token=abc"');
  });

  it("drops a non-invitation or unsafe next", async () => {
    for (const next of ["/dashboard", "//evil.example", "https://evil.example"]) {
      expect(await render({ error: "expired", next })).not.toContain('name="next"');
    }
  });
});
