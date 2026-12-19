import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ preference: vi.fn(), emailVerifiedAt: null as Date | null }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: async () => ({ auth: { user: { id: "user-1", email: "owner@example.com", emailVerifiedAt: mocks.emailVerifiedAt } }, vendor: { id: "vendor-1" } }) }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ userOnboardingPreference: { findUnique: mocks.preference } }) }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/app/actions/sales-workspace-actions", () => ({ completePersonalizedOnboardingAction: vi.fn(), saveOnboardingAnswerAction: vi.fn(), skipPersonalizedOnboardingAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import WelcomePage from "./page";

beforeEach(() => { vi.clearAllMocks(); mocks.emailVerifiedAt = null; mocks.preference.mockResolvedValue(null); });

describe("/welcome", () => {
  it("offers 稍後再填 and explains where to resume instead of the old skip wording", async () => {
    const html = renderToStaticMarkup(await WelcomePage());
    expect(html).toContain("稍後再填");
    expect(html).toContain("預設專案");
    expect(html).toContain("上線導引");
    expect(html).not.toContain("我是老使用者");
    expect(html).not.toContain("略過設定");
  });

  it("still sends a merchant who finished the questionnaire to the dashboard", async () => {
    mocks.preference.mockResolvedValue({ questionnaireDoneAt: new Date() });
    await expect(WelcomePage()).rejects.toThrow("redirect:/dashboard");
  });

  it("reminds an unverified merchant to check the inbox and spam folder, linking to /verify-email", async () => {
    const html = renderToStaticMarkup(await WelcomePage());
    expect(html).toContain("o***@example.com");
    expect(html).toContain("24 小時內");
    expect(html).toContain("垃圾郵件匣");
    expect(html).toContain('href="/verify-email"');
  });

  it("hides the verification reminder once the email is verified", async () => {
    mocks.emailVerifiedAt = new Date();
    const html = renderToStaticMarkup(await WelcomePage());
    expect(html).not.toContain("垃圾郵件匣");
    expect(html).not.toContain("/verify-email");
  });
});
