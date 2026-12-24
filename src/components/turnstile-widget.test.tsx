// @vitest-environment happy-dom
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_ACTIONS, TURNSTILE_SCRIPT_URL } from "@/lib/turnstile-constants";

/**
 * The order api.js really loads in: nothing here pretends the script is ready
 * on mount. Script tags are captured instead of fetched, and each test decides
 * when one loads or fails.
 */
const turnstile = { render: vi.fn(), remove: vi.fn(), reset: vi.fn() };
const FAILURE_TEXT = "真人驗證元件無法載入";
let scripts: HTMLScriptElement[] = [];
let act: typeof import("react").act;
let widgets: typeof import("./turnstile-widget");
let nonceProvider: typeof import("./csp-nonce");
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // What has been loaded is remembered per page, so every test is a new page.
  vi.resetModules();
  ({ act } = await import("react"));
  widgets = await import("./turnstile-widget");
  nonceProvider = await import("./csp-nonce");
  const { createRoot } = await import("react-dom/client");
  scripts = [];
  const appendChild = document.body.appendChild.bind(document.body);
  vi.spyOn(document.body, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
    if (node.nodeName !== "SCRIPT") return appendChild(node);
    scripts.push(node as unknown as HTMLScriptElement);
    return node;
  });
  let id = 0;
  turnstile.render.mockReset().mockImplementation(() => `widget-${id += 1}`);
  turnstile.remove.mockReset();
  turnstile.reset.mockReset();
  delete window.turnstile;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.turnstile;
  vi.restoreAllMocks();
});

const show = (children: ReactNode) => act(async () => root.render(children));
const loads = (script: HTMLScriptElement) => act(async () => { window.turnstile = turnstile; script.dispatchEvent(new Event("load")); });
const fails = (script: HTMLScriptElement) => act(async () => { script.dispatchEvent(new Event("error")); });
const renderedInto = () => turnstile.render.mock.calls.map(([element]) => (element as HTMLElement).closest("[data-form]")?.getAttribute("data-form"));

function OptionalForm({ name, pending = false }: { name: string; pending?: boolean }) {
  return <div data-form={name}><widgets.TurnstileWidget siteKey="synthetic" action={TURNSTILE_ACTIONS.publicRegistration} optional pending={pending} /></div>;
}

describe("a public registration form", () => {
  it("gets its widget when it appears while the script is still loading for another form", async () => {
    await show(<OptionalForm key="a" name="a" />);
    await show(<><OptionalForm key="a" name="a" /><OptionalForm key="b" name="b" /></>);
    expect(scripts).toHaveLength(1);
    expect(turnstile.render).not.toHaveBeenCalled();
    await loads(scripts[0]!);
    expect(renderedInto().sort()).toEqual(["a", "b"]);
  });

  it("gets its widget when it was replaced while the script was loading (live page panels)", async () => {
    await show(<OptionalForm key="1" name="first" />);
    await show(<OptionalForm key="2" name="second" />);
    await loads(scripts[0]!);
    expect(renderedInto()).toEqual(["second"]);
  });

  it("gets its widget at once when the script is already there, without a second script", async () => {
    await show(<OptionalForm key="a" name="a" />);
    await loads(scripts[0]!);
    await show(<><OptionalForm key="a" name="a" /><OptionalForm key="b" name="b" /></>);
    expect(renderedInto()).toEqual(["a", "b"]);
    expect(scripts).toHaveLength(1);
  });

  it("loads the script again for the next form after a failure, and both get a widget", async () => {
    await show(<OptionalForm key="a" name="a" />);
    await fails(scripts[0]!);
    expect(container.textContent).toBe("");
    await show(<><OptionalForm key="a" name="a" /><OptionalForm key="b" name="b" /></>);
    expect(scripts).toHaveLength(2);
    await loads(scripts[1]!);
    expect(renderedInto().sort()).toEqual(["a", "b"]);
  });

  it("loads the script again after a submission when it had failed", async () => {
    await show(<OptionalForm name="a" />);
    await fails(scripts[0]!);
    await show(<OptionalForm name="a" pending />);
    expect(scripts).toHaveLength(1);
    await show(<OptionalForm name="a" />);
    expect(scripts).toHaveLength(2);
    await loads(scripts[1]!);
    expect(renderedInto()).toEqual(["a"]);
  });

  it("stays usable when Turnstile throws while rendering (n-3)", async () => {
    window.turnstile = turnstile;
    turnstile.render.mockImplementation(() => { throw new Error("Invalid input for parameter sitekey"); });
    await show(<form data-form="a"><input name="email" /><OptionalForm name="inner" /><button type="submit">送出</button></form>);
    expect(turnstile.render).toHaveBeenCalled();
    expect(container.querySelector("button")!.disabled).toBe(false);
    expect(container.textContent).toBe("送出");
  });
});

describe.each([TURNSTILE_ACTIONS.register, TURNSTILE_ACTIONS.resendVerification])("the merchant form %s", (action) => {
  const element = () => <nonceProvider.CspNonceProvider nonce="synthetic-nonce"><widgets.TurnstileWidget siteKey="synthetic" action={action} /></nonceProvider.CspNonceProvider>;

  it("loads one script with the page's nonce and always shows the widget", async () => {
    await show(element());
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.src).toBe(TURNSTILE_SCRIPT_URL);
    expect(scripts[0]!.getAttribute("nonce") || scripts[0]!.nonce).toBe("synthetic-nonce");
    expect(container.querySelector(".min-h-\\[65px\\]")).not.toBeNull();
    await loads(scripts[0]!);
    expect(turnstile.render).toHaveBeenCalledOnce();
    expect(turnstile.render.mock.calls[0]![1]).toEqual({ sitekey: "synthetic", action, language: "zh-tw", "response-field-name": "cf-turnstile-response" });
    expect(container.textContent).toBe("");
  });

  it("says so when the script cannot load", async () => {
    await show(element());
    await fails(scripts[0]!);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(FAILURE_TEXT);
    expect(scripts).toHaveLength(1);
  });
});
