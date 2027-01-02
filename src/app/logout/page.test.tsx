import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ cookies: new Map<string, string>() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (mocks.cookies.has(name) ? { name, value: mocks.cookies.get(name) } : undefined) }) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="fresh-synthetic-token" /> }));
vi.mock("@/app/actions/auth-security-actions", () => ({ logoutAction: vi.fn() }));

import LogoutConfirmPage from "./page";
import { AUTH_COOKIE } from "@/lib/session-cookie";

beforeEach(() => mocks.cookies.clear());

describe("/logout confirmation", () => {
  it("tells a still signed-in visitor the sign-out did not finish and offers one fresh sign-out", async () => {
    mocks.cookies.set(AUTH_COOKIE, "synthetic-session-token");
    const html = renderToStaticMarkup(await LogoutConfirmPage());
    expect(html).toContain("確認登出");
    expect(html).toContain('role="alert"');
    expect(html).toContain("頁面停留太久，為了安全，剛才的登出沒有完成，你目前仍是登入狀態。");
    expect(html).toContain('<input type="hidden" name="_csrf" value="fresh-synthetic-token"/>');
    expect(html.match(/<form/gu)).toHaveLength(1);
    expect(html.match(/<button/gu)).toHaveLength(1);
    expect(html).toContain("登出");
    expect(html).not.toContain("synthetic-session-token");
  });

  it("offers no sign-out without a session, only the way back to sign-in", async () => {
    const html = renderToStaticMarkup(await LogoutConfirmPage());
    expect(html).toContain("你已經登出了");
    expect(html).toContain('href="/login"');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<button");
  });
});
