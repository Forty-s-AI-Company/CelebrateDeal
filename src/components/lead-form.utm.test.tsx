// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFormSubmissionRequestBody, LeadForm } from "./lead-form";

const fields = [{ key: "name", label: "姓名", required: true }, { key: "email", label: "Email", type: "email", required: true }];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("LeadForm UTM", () => {
  it("includes utm in the request body only when present", () => {
    const input = { formId: "form-1", payload: {}, referralCode: null, shareCode: "" };
    expect(buildFormSubmissionRequestBody(input)).not.toHaveProperty("utm");
    expect(buildFormSubmissionRequestBody({ ...input, utm: { source: "line" } })).toMatchObject({ utm: { source: "line" } });
  });

  it("renders hidden native fields for each UTM key", () => {
    const html = renderToStaticMarkup(<LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />);
    for (const key of ["source", "medium", "campaign", "term", "content"]) expect(html).toContain(`name="__utm_${key}"`);
  });

  it("fills the native hidden fields from the remembered entry UTM after navigating away", async () => {
    window.history.replaceState(null, "", "/lp/demo?utm_source=line&utm_content=hero");
    const { captureRegistrationUtm } = await import("@/lib/registration-utm-client");
    captureRegistrationUtm();
    window.history.replaceState(null, "", "/lp/demo/register");
    await act(async () => root.render(<LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />));
    const value = (key: string) => container.querySelector<HTMLInputElement>(`input[name="__utm_${key}"]`)!.value;
    expect([value("source"), value("content"), value("medium")]).toEqual(["line", "hero", ""]);
  });

  it("sends the URL's utm_* parameters in the submitted payload", async () => {
    window.history.replaceState(null, "", "/form/demo?utm_source=line&utm_medium=social&utm_campaign=autumn&gclid=dropped");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, verificationRequired: true }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => root.render(<LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />));
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('input[name="name"]')!.value = "王小明";
    form.querySelector<HTMLInputElement>('input[name="email"]')!.value = "ming@example.test";
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.utm).toEqual({ source: "line", medium: "social", campaign: "autumn" });
    expect(body.payload).toEqual({ name: "王小明", email: "ming@example.test" });
    expect(JSON.stringify(body)).not.toContain("gclid");
  });
});
