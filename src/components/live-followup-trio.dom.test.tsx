// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FollowupTrioRuleState } from "@/lib/automation-followup-trio-content";

const mocks = vi.hoisted(() => ({ applyFollowupTrioAction: vi.fn() }));

vi.mock("@/app/actions/automation-followup-trio-actions", () => ({ applyFollowupTrioAction: mocks.applyFollowupTrioAction }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { LiveFollowupTrio } from "./live-followup-trio";
import { FOLLOWUP_TRIO_DEFAULT_EMAILS, FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE } from "@/lib/automation-followup-trio-content";
import { CSRF_FIELD_NAME } from "@/lib/csrf-constants";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const rule = (kind: FollowupTrioRuleState["kind"], overrides: Partial<FollowupTrioRuleState> = {}): FollowupTrioRuleState => ({
  kind,
  status: "not_created",
  available: true,
  missingFeatures: [],
  ...overrides,
});
const allAvailable = [rule("no_show"), rule("watched_not_bought"), rule("purchased")];

async function render(initialRules: FollowupTrioRuleState[]) {
  await act(async () => { root.render(<LiveFollowupTrio csrfToken="csrf-fixture" initialRules={initialRules} />); });
}

function applyButton() {
  return Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("一鍵套用")) ?? null;
}

function ruleItem(kind: string) {
  const item = container.querySelector<HTMLElement>(`[data-followup-trio-rule="${kind}"]`);
  if (!item) throw new Error(`missing rule ${kind}`);
  return item;
}

async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  await act(async () => { element.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function settle() {
  for (let index = 0; index < 5; index += 1) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("LiveFollowupTrio", () => {
  it("lists the three rules with when, stop and e-mail, the device note, and the e-mail texts collapsed", async () => {
    await render(allAvailable);
    for (const kind of ["no_show", "watched_not_bought", "purchased"]) {
      const text = ruleItem(kind).textContent ?? "";
      expect(text).toContain("尚未建立");
      expect(text).toContain("何時寄：");
      expect(text).toContain("何時停：");
      expect(text).toContain("信件：");
    }
    expect(ruleItem("no_show").textContent).toContain(FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE);
    expect(ruleItem("purchased").textContent).not.toContain(FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE);
    const emails = container.querySelector<HTMLDetailsElement>("details[data-followup-trio-emails]")!;
    expect(emails.open).toBe(false);
    // Unnamed: nothing here is serialized by the studio form around it.
    expect(container.querySelectorAll("[data-followup-trio] [name]")).toHaveLength(0);
    expect(applyButton()?.getAttribute("type")).toBe("button");
    expect(container.querySelector('a[href="/settings/automations"]')).toBeNull();
  });

  it("applies the edited texts with the CSRF token and shows the rules as created and switched off", async () => {
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: allAvailable.map((item) => ({ ...item, status: "inactive" })),
      outcomes: allAvailable.map((item) => ({ kind: item.kind, outcome: "created" })),
    });
    await render(allAvailable);
    const [subject] = Array.from(container.querySelectorAll<HTMLInputElement>("[data-followup-trio-emails] input"));
    await typeInto(subject, "看完還有問題嗎？");

    await act(async () => { applyButton()!.click(); });
    await settle();

    expect(mocks.applyFollowupTrioAction).toHaveBeenCalledTimes(1);
    const data = mocks.applyFollowupTrioAction.mock.calls[0][0] as FormData;
    expect(data.get(CSRF_FIELD_NAME)).toBe("csrf-fixture");
    expect(data.get("watched_not_bought_subject")).toBe("看完還有問題嗎？");
    expect(data.get("watched_not_bought_body")).toBe(FOLLOWUP_TRIO_DEFAULT_EMAILS.watched_not_bought.body);
    expect(data.get("purchased_subject")).toBe(FOLLOWUP_TRIO_DEFAULT_EMAILS.purchased.subject);
    // Re-review R-2: no tick asked for, so no choice is sent and the server decides inside its transaction.
    expect(data.has("purchased_choice")).toBe(false);
    expect(Array.from(data.keys()).some((key) => /id$/i.test(key))).toBe(false);

    for (const kind of ["no_show", "watched_not_bought", "purchased"]) expect(ruleItem(kind).textContent).toContain("已建立（停用中）");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("已建立 3 條規則，全部是停用狀態");
    expect(applyButton()).toBeNull();
    expect(container.textContent).toContain("可以建立的規則都已建立。");
    expect(container.querySelector('a[href="/settings/automations"]')?.textContent).toBe("到自動化設定確認並啟用");
  });

  it("says nothing was duplicated when every rule already existed", async () => {
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: allAvailable.map((item) => ({ ...item, status: "inactive" })),
      outcomes: allAvailable.map((item) => ({ kind: item.kind, outcome: "exists" })),
    });
    await render(allAvailable);
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("這些規則先前已經建立，沒有重複建立。");
  });

  it("marks the rejected e-mail and keeps the button for another try", async () => {
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({ status: "error", message: "信件主旨或內容不符規則", invalid: ["purchased"] });
    await render(allAvailable);
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("信件主旨或內容不符規則");
    const fields = Array.from(container.querySelectorAll<HTMLElement>("[data-followup-trio-emails] fieldset"));
    expect(fields[0].querySelector('[aria-invalid="true"]')).toBeNull();
    expect(fields[1].querySelector('[aria-invalid="true"]')).not.toBeNull();
    expect(applyButton()?.disabled).toBe(false);
  });

  it("reports a dropped connection instead of leaving the button stuck", async () => {
    mocks.applyFollowupTrioAction.mockRejectedValueOnce(new Error("network"));
    await render(allAvailable);
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("連線中斷，沒有收到結果");
    expect(applyButton()?.disabled).toBe(false);
  });

  it("shows 需由平台開通 for a rule the vendor lacks the grant for, and offers only what it can create", async () => {
    await render([
      rule("no_show", { available: false, missingFeatures: ["未出席追蹤"] }),
      rule("watched_not_bought", { available: false, missingFeatures: ["觀看進度追蹤", "延遲寄送"] }),
      rule("purchased"),
    ]);
    expect(ruleItem("no_show").textContent).toContain("需由平台開通：未出席追蹤");
    expect(ruleItem("watched_not_bought").textContent).toContain("需由平台開通：觀看進度追蹤、延遲寄送");
    expect(ruleItem("purchased").textContent).not.toContain("需由平台開通");
    expect(applyButton()).not.toBeNull();
  });

  it("offers no button at all when nothing can be created", async () => {
    await render([
      rule("no_show", { available: false, missingFeatures: ["未出席追蹤"] }),
      rule("watched_not_bought", { available: false, missingFeatures: ["觀看進度追蹤"] }),
      rule("purchased", { status: "active" }),
    ]);
    expect(applyButton()).toBeNull();
    expect(container.textContent).toContain("可以建立的規則都已建立。");
    expect(ruleItem("purchased").textContent).toContain("已啟用");
  });

  it("says nothing can be created when no rule is available yet", async () => {
    await render([
      rule("no_show", { available: false, missingFeatures: ["未出席追蹤"] }),
      rule("watched_not_bought", { available: false, missingFeatures: ["觀看進度追蹤"] }),
      rule("purchased", { available: false, missingFeatures: ["x"] }),
    ]);
    expect(applyButton()).toBeNull();
    expect(mocks.applyFollowupTrioAction).not.toHaveBeenCalled();
  });

  it("says what a missing grant means for a rule already created: cannot be switched on, or sends nothing while on (review m-1)", async () => {
    await render([
      rule("no_show", { status: "active", available: false, missingFeatures: ["未出席追蹤"] }),
      rule("watched_not_bought", { status: "inactive", available: false, missingFeatures: ["延遲寄送"] }),
      rule("purchased", { status: "inactive" }),
    ]);
    expect(ruleItem("no_show").textContent).toContain("需由平台開通：未出席追蹤。開通前這條規則不會寄信。");
    expect(ruleItem("watched_not_bought").textContent).toContain("需由平台開通：延遲寄送。開通前這條規則不能啟用。");
  });

  it("offers to restore a deleted 看過沒買 e-mail step and reports it (review m-2)", async () => {
    const existing = [rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "inactive", stepMissing: true }), rule("purchased", { status: "inactive" })];
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: existing.map((item) => ({ ...item, stepMissing: item.kind === "watched_not_bought" ? false : undefined })),
      outcomes: [{ kind: "no_show", outcome: "exists" }, { kind: "watched_not_bought", outcome: "step_restored" }, { kind: "purchased", outcome: "exists" }],
    });
    await render(existing);
    expect(ruleItem("watched_not_bought").textContent).toContain("追蹤信步驟已被刪除，目前只會貼標籤、不會寄信。再按一次「一鍵套用」會補回");
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("已補回「看過沒買」1 天後寄出的追蹤信步驟。");
    expect(ruleItem("watched_not_bought").textContent).not.toContain("追蹤信步驟已被刪除");
    expect(applyButton()).toBeNull();
  });

  it("never offers to restore the step of a 看過沒買 rule that is switched on, and says why (re-review R-1)", async () => {
    await render([rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "active", stepMissing: true }), rule("purchased", { status: "inactive" })]);
    const note = ruleItem("watched_not_bought").querySelector("[data-followup-trio-step-missing]")!;
    expect(note.textContent).toContain("目前只會貼標籤、不會寄信。規則啟用中，「一鍵套用」不會補回步驟，因為補回後會立刻開始寄信；要補回請先到自動化設定停用這條規則");
    expect(note.textContent).not.toContain("再按一次「一鍵套用」會補回");
    expect(applyButton()).toBeNull();
  });

  it("reports an active 看過沒買 rule whose step was not restored, e.g. switched on after the page loaded (re-review R-1)", async () => {
    const existing = [rule("no_show"), rule("watched_not_bought", { status: "inactive", stepMissing: true }), rule("purchased", { status: "inactive" })];
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: [rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "active", stepMissing: true }), rule("purchased", { status: "inactive" })],
      outcomes: [{ kind: "no_show", outcome: "created" }, { kind: "watched_not_bought", outcome: "step_missing_active" }, { kind: "purchased", outcome: "exists" }],
    });
    await render(existing);
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "已建立 1 條規則，全部是停用狀態，還不會寄出任何信。請到自動化設定確認後逐條啟用。「看過沒買」規則啟用中，沒有補回追蹤信步驟：補回後會立刻開始寄信。要補回請先到自動化設定停用這條規則，再按一次「一鍵套用」。",
    );
  });

  it("reports 已購買 skipped by the server when another payment rule appeared after the page loaded (re-review R-2)", async () => {
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: [rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "inactive" }), rule("purchased", { otherPaymentRules: 1 })],
      outcomes: [{ kind: "no_show", outcome: "created" }, { kind: "watched_not_bought", outcome: "created" }, { kind: "purchased", outcome: "skipped" }],
    });
    await render(allAvailable);
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect((mocks.applyFollowupTrioAction.mock.calls[0][0] as FormData).has("purchased_choice")).toBe(false);
    expect(container.querySelector('[role="status"]')?.textContent).toContain("「已購買」沒有建立：你已經有其他付款完成的規則。");
    expect(container.querySelector("[data-followup-trio-purchased-choice]")).not.toBeNull();
  });

  it("makes 已購買 opt-in when the vendor already has payment_paid rules (review m-4)", async () => {
    await render([rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "inactive" }), rule("purchased", { otherPaymentRules: 2 })]);
    const choice = container.querySelector<HTMLElement>("[data-followup-trio-purchased-choice]")!;
    expect(choice.textContent).toContain("你已經有 2 條「付款完成」的自動化規則。兩條都啟用時，買家可能收到兩封感謝信");
    const checkbox = choice.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    expect(applyButton()).toBeNull();
    expect(container.textContent).toContain("要建立「已購買」請勾選上方選項。");

    mocks.applyFollowupTrioAction.mockResolvedValueOnce({ status: "success", rules: [], outcomes: [{ kind: "purchased", outcome: "created" }] });
    await act(async () => { checkbox.click(); });
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect((mocks.applyFollowupTrioAction.mock.calls[0][0] as FormData).get("purchased_choice")).toBe("create");
  });

  it("sends no 已購買 choice while the merchant leaves it unchecked, and says it was not created (re-review R-2)", async () => {
    mocks.applyFollowupTrioAction.mockResolvedValueOnce({
      status: "success",
      rules: [rule("no_show", { status: "inactive" }), rule("watched_not_bought", { status: "inactive" }), rule("purchased", { otherPaymentRules: 1 })],
      outcomes: [{ kind: "no_show", outcome: "created" }, { kind: "watched_not_bought", outcome: "created" }, { kind: "purchased", outcome: "skipped" }],
    });
    await render([rule("no_show"), rule("watched_not_bought"), rule("purchased", { otherPaymentRules: 1 })]);
    expect(container.textContent).toContain("「已購買」對你商店的所有訂單觸發");
    await act(async () => { applyButton()!.click(); });
    await settle();
    expect((mocks.applyFollowupTrioAction.mock.calls[0][0] as FormData).has("purchased_choice")).toBe(false);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("已建立 2 條規則，全部是停用狀態，還不會寄出任何信。請到自動化設定確認後逐條啟用。「已購買」沒有建立：你已經有其他付款完成的規則。");
  });
});
