// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FunnelPageDocumentRenderer } from "./landing-pages/funnel-page-document-renderer";
import { FunnelSurvey } from "./landing-pages/funnel-survey";
import { FunnelWebinarExperience, type WebinarExperienceResource } from "./landing-pages/funnel-webinar-experience";
import { LeadForm } from "./lead-form";
import { RegistrationTurnstileProvider } from "./registration-turnstile";
import { createGoalFunnelStepPages } from "@/lib/funnel-goal-step-pages";
import { createEmptyPageDocument, type FunnelNode } from "@/lib/funnel-page-document";
import { REGISTRATION_VERIFICATION_REQUIRED_MESSAGE } from "@/lib/registration-submission-client";
import { TURNSTILE_ACTIONS, TURNSTILE_RESPONSE_FIELD, TURNSTILE_SCRIPT_URL } from "@/lib/turnstile-constants";

const fields = [{ key: "name", label: "姓名", type: "text" as const, required: true }, { key: "email", label: "Email", type: "email" as const, required: true }];
const submission = { landingPageId: "page-1", form: { id: "form-1", submitLabel: "送出", successMessage: "已收到", fields: [...fields, { key: "preference", label: "偏好", type: "text" as const, required: false }] } };

function formPage() {
  const node = (type: FunnelNode["type"], id: string, children?: FunnelNode[]): FunnelNode => ({ schemaVersion: 1, id, type, props: {}, style: {}, overrides: {}, visible: true, actions: [], attributes: {}, ...(children ? { children } : {}) });
  return { ...createEmptyPageDocument("turnstile-test", "測試"), root: [node("section", "section", [node("row", "row", [node("form", "lead-form", [])])])] };
}

function webinar(preview = false) {
  const draft = createGoalFunnelStepPages({ id: "test_flow", name: "Webinar", goal: "webinar", domain: "old-slug" })!;
  draft.flow.webinar = { timezone: "Asia/Taipei", startsAt: "2090-01-01T01:00:00.000Z", endsAt: "2090-01-01T02:00:00.000Z", replayEndsAt: "2090-01-02T02:00:00.000Z" };
  draft.pages.webinar_registration!.root = [];
  const resource: WebinarExperienceResource = { live: { id: "live", slug: "live", videoId: "video", videoTitle: "影片" }, form: { id: "form-1", fields, submitLabel: "送出", successMessage: "待確認" } };
  return <FunnelWebinarExperience state={draft} slug="slug" stepId="webinar_registration" resource={resource} preview={preview} />;
}

const jsonForms: Array<[string, () => ReactNode]> = [
  ["the lead form", () => <LeadForm formId="form-1" fields={fields} submitLabel="送出" successMessage="完成" />],
  ["a funnel page form", () => <FunnelPageDocumentRenderer document={formPage()} publicSurface submission={submission} />],
  ["a survey", () => <FunnelSurvey nodeId="s" question="時段" options={["上午"]} multiple required={false} fieldKey="preference" submission={submission} />],
];
const allForms: Array<[string, () => ReactNode]> = [...jsonForms, ["the native webinar form", () => webinar()]];

let container: HTMLDivElement;
let root: Root;
const turnstile = { render: vi.fn(), remove: vi.fn(), reset: vi.fn() };
/** Answers the script tag at once; the real loading order is covered by turnstile-widget.test.tsx. */
const loader = { rendered: vi.fn(), fail: false };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState(null, "", "/form/demo");
  loader.rendered.mockReset();
  loader.fail = false;
  let issued = 0;
  const setToken = (host: HTMLElement) => { host.innerHTML = `<input type="hidden" name="${TURNSTILE_RESPONSE_FIELD}" value="token-${issued += 1}" />`; };
  let host: HTMLElement | null = null;
  turnstile.render.mockReset().mockImplementation((element: HTMLElement) => { host = element; setToken(element); return "widget-1"; });
  turnstile.reset.mockReset().mockImplementation(() => { if (host) setToken(host); });
  turnstile.remove.mockReset();
  const appendChild = document.body.appendChild.bind(document.body);
  vi.spyOn(document.body, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
    if (node.nodeName !== "SCRIPT") return appendChild(node);
    loader.rendered((node as unknown as HTMLScriptElement).src);
    if (!loader.fail) window.turnstile = turnstile;
    node.dispatchEvent(new Event(loader.fail ? "error" : "load"));
    return node;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.turnstile;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(children: ReactNode, siteKey: string | null = "synthetic-site-key") {
  await act(async () => root.render(<RegistrationTurnstileProvider siteKey={siteKey}>{children}</RegistrationTurnstileProvider>));
  return container.querySelector("form")!;
}
const start = (form: HTMLElement) => act(async () => { form.querySelector('input[name="email"]')!.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
const submit = (form: HTMLFormElement) => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

describe.each(allForms)("the human check in %s", (_label, element) => {
  it("loads only once the visitor uses the form, after the submit button", async () => {
    const form = await mount(element());
    expect(loader.rendered).not.toHaveBeenCalled();
    await start(form);
    expect(loader.rendered).toHaveBeenCalledWith(TURNSTILE_SCRIPT_URL);
    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(turnstile.render.mock.calls[0]![1]).toMatchObject({ sitekey: "synthetic-site-key", action: TURNSTILE_ACTIONS.publicRegistration, appearance: "interaction-only" });
    expect(new FormData(form).get(TURNSTILE_RESPONSE_FIELD)).toBe("token-1");
    const button = form.querySelector("button:last-of-type")!;
    expect(button.compareDocumentPosition(form.querySelector("[data-registration-turnstile]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is absent without a site key", async () => {
    const form = await mount(element(), null);
    await start(form);
    expect(form.querySelector("[data-registration-turnstile]")).toBeNull();
    expect(loader.rendered).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<>{element()}</>)).not.toContain("turnstile");
  });

  it("says nothing when the widget cannot load: the form still works", async () => {
    loader.fail = true;
    const form = await mount(element());
    await start(form);
    expect(form.textContent).not.toContain("無法載入");
    expect(form.querySelector<HTMLButtonElement>('button:not([type="button"])')!.disabled).toBe(false);
  });
});

describe.each(jsonForms)("submitting %s", (_label, element) => {
  it("sends the token, explains a refusal and gets a new token for the next try", async () => {
    const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async () => Response.json({ error: "Human verification required" }, { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    const form = await mount(element());
    await start(form);
    await submit(form);
    const sent = (index: number) => JSON.parse(fetchMock.mock.calls[index]![1].body) as Record<string, unknown>;
    expect(sent(0).turnstileToken).toBe("token-1");
    expect(sent(0).payload).not.toHaveProperty(TURNSTILE_RESPONSE_FIELD);
    expect(form.textContent).toContain(REGISTRATION_VERIFICATION_REQUIRED_MESSAGE);
    expect(turnstile.reset).toHaveBeenCalledTimes(1);
    await submit(form);
    expect(sent(1).turnstileToken).toBe("token-2");
    expect(turnstile.render).toHaveBeenCalledTimes(1);
  });

  it("starts the check after a failed submission even if nothing was touched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429 })));
    const form = await mount(element());
    await submit(form);
    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(form.textContent).not.toContain(REGISTRATION_VERIFICATION_REQUIRED_MESSAGE);
  });
});

it("never loads in the webinar editor preview", async () => {
  const form = await mount(webinar(true));
  await start(form);
  expect(form.querySelector("[data-registration-turnstile]")).toBeNull();
  expect(loader.rendered).not.toHaveBeenCalled();
});

describe("the space the human check takes (A20-10)", () => {
  it("stays out of the form's layout until the widget has something to show", async () => {
    let resized = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    const form = await mount(allForms[0]![1]());
    await start(form);
    const box = form.querySelector<HTMLElement>("[data-registration-turnstile]")!;
    expect(box.classList.contains("absolute")).toBe(true);
    let height = 65;
    Object.defineProperty(box, "offsetHeight", { configurable: true, get: () => height });
    await act(async () => resized());
    expect(box.classList.contains("absolute")).toBe(false);
    height = 0;
    await act(async () => resized());
    expect(box.classList.contains("absolute")).toBe(true);
  });
});
