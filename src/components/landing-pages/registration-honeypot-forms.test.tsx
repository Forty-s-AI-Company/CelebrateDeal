// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FunnelPageDocumentRenderer } from "./funnel-page-document-renderer";
import { FunnelSurvey } from "./funnel-survey";
import { FunnelWebinarExperience, type WebinarExperienceResource } from "./funnel-webinar-experience";
import { createEmptyPageDocument, type FunnelNode, type PageDocument } from "@/lib/funnel-page-document";
import { createGoalFunnelStepPages } from "@/lib/funnel-goal-step-pages";
import { REGISTRATION_HONEYPOT_FIELD } from "@/lib/registration-form-fields";

/**
 * A7-02 review m-2: the honeypot sits in every public registration form, not
 * only the lead form (covered in registration-honeypot-field.test.tsx).
 */
const HONEYPOT_INPUT = new RegExp(`<input[^>]*name="${REGISTRATION_HONEYPOT_FIELD}"[^>]*>`, "gu");
const identityFields = [
  { key: "name", label: "姓名", type: "text" as const, required: true },
  { key: "email", label: "Email", type: "email" as const, required: true },
];

function node(type: FunnelNode["type"], id: string, extra: Partial<FunnelNode> | FunnelNode[] = {}): FunnelNode {
  const details = Array.isArray(extra) ? { children: extra } : extra;
  return { schemaVersion: 1, id, type, props: {}, style: {}, overrides: {}, visible: true, actions: [], attributes: {}, ...details };
}

function documentWith(nodes: FunnelNode[]): PageDocument {
  return { ...createEmptyPageDocument("honeypot-test", "蜜罐測試"), root: [node("section", "section", [node("row", "row", nodes)])] };
}

function honeypotInputs(html: string) {
  return html.match(HONEYPOT_INPUT) ?? [];
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("registration honeypot in every public form (A7-02 review m-2)", () => {
  it("renders one off-screen honeypot in a designed funnel form", () => {
    const page = documentWith([node("form", "designed-form", { children: [node("form_input", "email-input", { props: { name: "email", label: "Email" } })] })]);
    const html = renderToStaticMarkup(<FunnelPageDocumentRenderer document={page} publicSurface submission={{ landingPageId: "page-1", form: { id: "form-1", submitLabel: "加入名單", successMessage: "收到", fields: identityFields } }} />);
    const inputs = honeypotInputs(html);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('tabindex="-1"');
    expect(inputs[0]).toContain('type="text"');
  });

  it("renders one off-screen honeypot in the webinar's native fallback form", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T01:30:00.000Z"));
    const draft = createGoalFunnelStepPages({ id: "test_flow", name: "Webinar", goal: "webinar", domain: "old-slug" })!;
    draft.flow.webinar = { timezone: "Asia/Taipei", startsAt: "2030-01-01T01:00:00.000Z", endsAt: "2030-01-01T02:00:00.000Z", replayEndsAt: "2030-01-02T02:00:00.000Z" };
    // No designed lead form on the page: the native fallback form is used.
    draft.pages.webinar_registration!.root = [];
    const resource: WebinarExperienceResource = {
      live: { id: "owned_live", slug: "owned-live", videoId: "owned_video", videoTitle: "已授權來源" },
      form: { id: "owned_form", fields: identityFields, submitLabel: "送出報名", successMessage: "待確認" },
    };
    const html = renderToStaticMarkup(<FunnelWebinarExperience state={draft} slug="current-slug" stepId="webinar_registration" resource={resource} />);
    expect(html).toContain('id="webinar-registration"');
    expect(honeypotInputs(html)).toHaveLength(1);
  });

  it("renders one off-screen honeypot in a public survey", () => {
    const page = documentWith([node("survey", "survey", { props: { name: "preference", question: "偏好時段", options: ["上午", "下午"], required: true } })]);
    const html = renderToStaticMarkup(<FunnelPageDocumentRenderer document={page} publicSurface submission={{ landingPageId: "page-1", form: { id: "form-1", submitLabel: "送出", successMessage: "已保存", fields: [
      ...identityFields,
      { key: "preference", label: "偏好", type: "text", required: true },
    ] } }} />);
    expect(html).toContain('name="preference"');
    expect(honeypotInputs(html)).toHaveLength(1);
  });

  it.each([
    ["left empty", "", undefined],
    ["filled by a script", "https://spam.example.test", "https://spam.example.test"],
  ])("a survey sends the honeypot outside its answers only when it is filled (%s)", async (_label, value, expected) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, verificationRequired: true }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => root.render(
      <FunnelSurvey nodeId="survey" question="偏好時段" options={["上午", "下午"]} multiple={false} required fieldKey="preference" submission={{ landingPageId: "page-1", form: { id: "form-1", submitLabel: "送出", successMessage: "已保存", fields: [
        ...identityFields,
        { key: "preference", label: "偏好", type: "text", required: true },
      ] } }} />,
    ));
    const form = container.querySelector("form")!;
    form.querySelector<HTMLInputElement>('input[name="preference"][value="上午"]')!.checked = true;
    form.querySelector<HTMLInputElement>('input[name="name"]')!.value = "王小明";
    form.querySelector<HTMLInputElement>('input[name="email"]')!.value = "ming@example.test";
    form.querySelector<HTMLInputElement>(`input[name="${REGISTRATION_HONEYPOT_FIELD}"]`)!.value = value;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body) as Record<string, unknown>;
    expect(body[REGISTRATION_HONEYPOT_FIELD]).toBe(expected);
    expect(body.payload).toEqual({ name: "王小明", email: "ming@example.test", preference: "上午" });
  });
});
