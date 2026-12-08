// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeadForm } from "./lead-form";
import { RegistrationHoneypotField } from "./registration-honeypot-field";
import { REGISTRATION_FORM_RESERVED_FIELDS, REGISTRATION_HONEYPOT_FIELD, registrationHoneypotPayload } from "@/lib/registration-form-fields";

const fields = [{ key: "name", label: "姓名", required: true }, { key: "email", label: "Email", type: "email", required: true }];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState(null, "", "/form/demo");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function submit(honeypot: string) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, verificationRequired: true }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => root.render(<LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />));
  const form = container.querySelector("form")!;
  form.querySelector<HTMLInputElement>('input[name="name"]')!.value = "王小明";
  form.querySelector<HTMLInputElement>('input[name="email"]')!.value = "ming@example.test";
  form.querySelector<HTMLInputElement>(`input[name="${REGISTRATION_HONEYPOT_FIELD}"]`)!.value = honeypot;
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  return JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body) as Record<string, unknown>;
}

describe("registration honeypot (A7-02)", () => {
  it("renders an off-screen text field people cannot see, reach by Tab, or have autofilled", () => {
    const html = renderToStaticMarkup(<RegistrationHoneypotField />);
    expect(html).toContain(`name="${REGISTRATION_HONEYPOT_FIELD}"`);
    expect(html).toContain('type="text"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toMatch(/autocomplete="off"/iu);
    expect(html).toContain("left:-10000px");
    // Not a hidden input: scripts that fill every field must see it.
    expect(html).not.toContain('type="hidden"');
  });

  it("is a reserved name, never a form answer, and sits in every public form", () => {
    expect(REGISTRATION_FORM_RESERVED_FIELDS.has(REGISTRATION_HONEYPOT_FIELD)).toBe(true);
    expect(renderToStaticMarkup(<LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />)).toContain(`name="${REGISTRATION_HONEYPOT_FIELD}"`);
  });

  it("sends nothing extra when the field is left empty, as a person leaves it", async () => {
    const body = await submit("");
    expect(body).not.toHaveProperty(REGISTRATION_HONEYPOT_FIELD);
    expect(body.payload).toEqual({ name: "王小明", email: "ming@example.test" });
  });

  it("passes a filled value to the server outside the answers, so the server can catch it", async () => {
    const body = await submit("https://spam.example.test");
    expect(body[REGISTRATION_HONEYPOT_FIELD]).toBe("https://spam.example.test");
    expect(body.payload).toEqual({ name: "王小明", email: "ming@example.test" });
  });

  it("reads only a non-empty string from form data", () => {
    const data = new FormData();
    expect(registrationHoneypotPayload(data)).toEqual({});
    data.set(REGISTRATION_HONEYPOT_FIELD, "");
    expect(registrationHoneypotPayload(data)).toEqual({});
    data.set(REGISTRATION_HONEYPOT_FIELD, "x".repeat(3_000));
    expect(registrationHoneypotPayload(data)[REGISTRATION_HONEYPOT_FIELD]).toHaveLength(2_000);
  });
});
