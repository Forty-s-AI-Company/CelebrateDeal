// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FormSubmitButton } from "./form-submit-button";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
});

async function mount(element: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  cleanups.push(async () => { await act(async () => root.unmount()); container.remove(); });
  return container;
}
const buttonIn = (scope: ParentNode, name: string) => {
  const match = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.trim() === name);
  if (!match) throw new Error(`button not found: ${name}`);
  return match;
};
const click = async (element: HTMLElement) => { await act(async () => element.click()); };
const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');

function Form({ onSubmit, onClick, required = false, noValidate = false, confirmMessage = "確定刪除？" }: {
  onSubmit: (data: FormData) => void;
  onClick?: () => void;
  required?: boolean;
  noValidate?: boolean;
  confirmMessage?: string;
}) {
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      onSubmit(new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter));
    }}>
      <input name="id" defaultValue="row-1" required={required} />
      <FormSubmitButton
        name="intent"
        value="delete"
        formNoValidate={noValidate}
        confirmMessage={confirmMessage}
        confirmDestructive
        onClick={onClick}
        pendingChildren="刪除中…"
        pendingMessage="正在刪除。"
      >
        刪除
      </FormSubmitButton>
    </form>
  );
}

describe("FormSubmitButton before the page is interactive", () => {
  const plain = <form><FormSubmitButton pendingChildren="儲存中…" pendingMessage="正在儲存。">儲存</FormSubmitButton></form>;

  it("is disabled in the server HTML when it has to ask, so an early click cannot skip the question", () => {
    const html = renderToString(<Form onSubmit={vi.fn()} />);
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*aria-disabled="true"[^>]*>刪除<\/button>/u);
    expect(html).toContain("disabled:opacity-60");
    // Waiting for the page is not the same as submitting.
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain("刪除中…");
  });

  it("stays enabled in the server HTML without a confirmation, so the form works without JavaScript", () => {
    const html = renderToString(plain);
    expect(html).toContain('aria-disabled="false"');
    expect(html).not.toContain('disabled=""');
  });

  it("keeps a business-rule disabled button disabled once interactive", async () => {
    const container = await mount(<form><FormSubmitButton disabled confirmMessage="確定？" pendingChildren="…" pendingMessage="…">送出</FormSubmitButton></form>);
    expect(buttonIn(container, "送出").disabled).toBe(true);
  });

  it("ignores a click before hydration, then hydrates without a mismatch or moving focus and asks as usual", async () => {
    const onSubmit = vi.fn();
    const nativeSubmit = vi.fn((event: Event) => event.preventDefault());
    const onRecoverableError = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const container = document.createElement("div");
    container.innerHTML = renderToString(<Form onSubmit={onSubmit} />);
    document.body.append(container);
    const form = container.querySelector("form")!;
    form.addEventListener("submit", nativeSubmit);
    const button = buttonIn(container, "刪除");
    const input = container.querySelector("input")!;
    const classBefore = button.className;
    input.focus();
    button.click();
    expect(nativeSubmit).not.toHaveBeenCalled();
    form.removeEventListener("submit", nativeSubmit);

    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => { root = hydrateRoot(container, <Form onSubmit={onSubmit} />, { onRecoverableError }); });
    cleanups.push(async () => { await act(async () => root.unmount()); container.remove(); });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
    expect(buttonIn(container, "刪除")).toBe(button);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("false");
    expect(button.className).toBe(classBefore);
    expect(document.activeElement).toBe(input);

    await click(button);
    expect(dialog()).not.toBeNull();
    await click(buttonIn(document.body, "取消"));
    expect(onSubmit).not.toHaveBeenCalled();
    await click(button);
    await click(buttonIn(document.body, "確認"));
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});

describe("FormSubmitButton in-page confirmation", () => {
  it("does not use the native confirm dialog and holds the submit until confirmed", async () => {
    const nativeConfirm = vi.fn(() => true);
    vi.stubGlobal("confirm", nativeConfirm);
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} />);
    await click(buttonIn(container, "刪除"));
    expect(dialog()?.textContent).toContain("確定刪除？");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it("submits the same button, so its name, value and the form data are kept, once confirmed", async () => {
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} />);
    await click(buttonIn(container, "刪除"));
    await click(buttonIn(document.body, "確認"));
    expect(onSubmit).toHaveBeenCalledOnce();
    const data = onSubmit.mock.calls[0]![0] as FormData;
    expect(data.get("id")).toBe("row-1");
    expect(data.get("intent")).toBe("delete");
    expect(dialog()).toBeNull();
  });

  it("prevents the submit when the user cancels", async () => {
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} />);
    await click(buttonIn(container, "刪除"));
    await click(buttonIn(document.body, "取消"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("lets native validation report invalid required fields before showing confirmation", async () => {
    const onSubmit = vi.fn();
    const onClick = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} onClick={onClick} required />);
    container.querySelector<HTMLInputElement>("input")!.value = "";
    await click(buttonIn(container, "刪除"));
    expect(dialog()).toBeNull();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("keeps confirmation mandatory for a formNoValidate destructive submit on an invalid form", async () => {
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} required noValidate />);
    container.querySelector<HTMLInputElement>("input")!.value = "";
    await click(buttonIn(container, "刪除"));
    expect(dialog()).not.toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    await click(buttonIn(document.body, "確認"));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("splits a multi-line message into a title and supporting text", async () => {
    const container = await mount(<Form onSubmit={vi.fn()} confirmMessage={"確定要封存「影片」嗎？\n\n既有回放不受影響。"} />);
    await click(buttonIn(container, "刪除"));
    expect(dialog()?.querySelector("h2")?.textContent).toBe("確定要封存「影片」嗎？");
    expect(dialog()?.querySelector("p")?.textContent).toBe("既有回放不受影響。");
  });

  it("runs onClick only after the user confirms, never on cancel", async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} onClick={onClick} />);
    await click(buttonIn(container, "刪除"));
    expect(onClick).not.toHaveBeenCalled();
    await click(buttonIn(document.body, "取消"));
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    await click(buttonIn(container, "刪除"));
    await click(buttonIn(document.body, "確認"));
    expect(onClick).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("submits with the exact submitter when it carries a function formAction (server-action style)", async () => {
    const serverAction = vi.fn(async () => undefined);
    const container = await mount(
      <form>
        <input name="id" defaultValue="row-1" />
        <FormSubmitButton name="liveId" value="live-1" formAction={serverAction} confirmMessage="確定解除綁定？" pendingChildren="處理中…" pendingMessage="處理中。">解除綁定</FormSubmitButton>
      </form>,
    );
    const form = container.querySelector("form")!;
    const submitter = buttonIn(container, "解除綁定");
    const requestSubmit = vi.spyOn(form, "requestSubmit").mockImplementation(() => undefined);
    await click(submitter);
    expect(requestSubmit).not.toHaveBeenCalled();
    await click(buttonIn(document.body, "確認"));
    expect(requestSubmit).toHaveBeenCalledOnce();
    expect(requestSubmit).toHaveBeenCalledWith(submitter);
  });

  it("opens the dialog for Enter-key (implicit) submission, which the browser reports as a click on the submit button", async () => {
    const onSubmit = vi.fn();
    const container = await mount(<Form onSubmit={onSubmit} />);
    // Implicit submission synthesizes a click on the form's default submit button.
    await act(async () => { buttonIn(container, "刪除").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })); });
    expect(dialog()).not.toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps Tab focus inside the dialog", async () => {
    const container = await mount(<Form onSubmit={vi.fn()} />);
    await click(buttonIn(container, "刪除"));
    const cancel = buttonIn(document.body, "取消");
    const confirmButton = buttonIn(document.body, "確認");
    expect(document.activeElement).toBe(cancel);
    confirmButton.focus();
    await act(async () => { confirmButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(cancel);
    await act(async () => { cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(confirmButton);
  });
});
