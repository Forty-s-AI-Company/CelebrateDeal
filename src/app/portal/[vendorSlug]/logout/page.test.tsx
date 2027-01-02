import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ cookies: new Map<string, string>(), locale: vi.fn(), notFound: vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (mocks.cookies.has(name) ? { name, value: mocks.cookies.get(name) } : undefined) }) }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/student-portal-auth", () => ({ STUDENT_PORTAL_SESSION_COOKIE: "synthetic_portal_session" }));
vi.mock("@/lib/student-portal-locale", () => ({ resolveStudentPortalLocale: mocks.locale }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="fresh-synthetic-token" /> }));
vi.mock("@/app/actions/student-portal-actions", () => ({ logoutStudentPortalAction: vi.fn() }));

import StudentPortalLogoutConfirmPage from "./page";

async function render(vendorSlug = "teacher") {
  return renderToStaticMarkup(await StudentPortalLogoutConfirmPage({ params: Promise.resolve({ vendorSlug }) }));
}

beforeEach(() => {
  mocks.cookies.clear();
  mocks.locale.mockResolvedValue("zh-TW");
  mocks.notFound.mockClear();
});

describe("/portal/[vendorSlug]/logout confirmation", () => {
  it("keeps the vendor and offers one fresh sign-out to a learner still signed in", async () => {
    mocks.cookies.set("synthetic_portal_session", "synthetic-portal-session");
    const html = await render();
    expect(html).toContain("確認登出");
    expect(html).toContain('role="alert"');
    expect(html).toContain("剛才的登出沒有完成，你目前仍是登入狀態");
    expect(html).toContain('<input type="hidden" name="vendorSlug" value="teacher"/>');
    expect(html).toContain('<input type="hidden" name="_csrf" value="fresh-synthetic-token"/>');
    expect(html.match(/<button/gu)).toHaveLength(1);
    expect(html).toContain("安全登出");
    expect(html).not.toContain("synthetic-portal-session");
  });

  it("points a signed-out learner back to the vendor's sign-in page without a form", async () => {
    const html = await render();
    expect(html).toContain("你已經登出了");
    expect(html).toContain('href="/portal/teacher/login"');
    expect(html).not.toContain("<form");
  });

  it("translates the confirmation for English learners", async () => {
    mocks.locale.mockResolvedValue("en");
    mocks.cookies.set("synthetic_portal_session", "synthetic-portal-session");
    const html = await render();
    expect(html).toContain("Confirm sign-out");
    expect(html).toContain("Sign out securely");
    expect(html).not.toContain("確認登出");
  });

  it.each(["Teacher", "../admin", "a b", "a".repeat(121)])("returns 404 for the malformed slug %j", async (vendorSlug) => {
    await expect(render(vendorSlug)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
