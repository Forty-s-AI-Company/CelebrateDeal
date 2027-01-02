import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="synthetic" /> }));
vi.mock("@/app/actions/auth-security-actions", () => ({ confirmPasswordResetAction: vi.fn() }));

import PasswordResetConfirmPage from "./page";

// Synthetic, in the issued 43-character format.
const token = "SyntheticResetToken_0123456789-abcdefghijkl";

async function render(searchParams: { token?: string; error?: string }) {
  return renderToStaticMarkup(await PasswordResetConfirmPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("/password-reset/confirm", () => {
  it("explains a form left open too long and keeps the reset link on the form", async () => {
    const html = await render({ token, error: "form_expired" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("頁面停留太久，為了安全已經失效。請重新輸入新密碼再送出一次。");
    expect(html).not.toContain("重設連結已失效");
    expect(html).not.toContain("無法重設密碼。");
    expect(html).toContain(`<input type="hidden" name="token" value="${token}"/>`);
  });

  it("still tells an unusable reset link apart from a stale form", async () => {
    const html = await render({ token, error: "expired" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("這個重設連結已失效，請重新申請。");
    expect(html).not.toContain("頁面停留太久");
  });

  it("shows no notice before the form is sent", async () => {
    const html = await render({ token });
    expect(html).not.toContain('role="alert"');
    expect(html).toContain(`<input type="hidden" name="token" value="${token}"/>`);
  });
});
