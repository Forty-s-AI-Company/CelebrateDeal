import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="synthetic" /> }));
vi.mock("@/app/actions/auth-security-actions", () => ({ requestPasswordResetAction: vi.fn() }));
vi.mock("@/lib/e2e-loading-diagnostic", () => ({ applyE2eLoadingDelay: vi.fn() }));

import PasswordResetRequestPage from "./page";

async function render(searchParams: Record<string, string>) {
  return renderToStaticMarkup(await PasswordResetRequestPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("/password-reset/request", () => {
  it("shows the non-enumerating sent notice with a spam-folder hint after a request", async () => {
    const html = await render({ updated: "sent" });
    expect(html).toContain("如果這個 Email 存在，系統已寄出密碼重設信。");
    expect(html).toContain("幾分鐘內沒收到，請查看垃圾郵件匣。");
  });

  it("explains a form left open too long instead of a generic failure", async () => {
    const html = await render({ error: "expired" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("頁面停留太久");
    expect(html).not.toContain("無法處理請求。");
  });

  it("shows neither notice before a request is sent", async () => {
    const html = await render({});
    expect(html).not.toContain("系統已寄出密碼重設信");
    expect(html).not.toContain("垃圾郵件匣");
  });
});
