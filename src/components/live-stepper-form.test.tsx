import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import type { Product } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyLiveStudioDraft } from "@/lib/live-studio-draft";
import { liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX, liveStudioStepIndex } from "@/lib/live-studio-steps";

const CONTENT_STEP = liveStudioStepIndex("content");
const SALES_STEP = liveStudioStepIndex("sales");
const NOTIFICATIONS_STEP = liveStudioStepIndex("notifications");
const PUBLISH_STEP = LIVE_STUDIO_LAST_STEP_INDEX;

const hookState = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
}));
const draftMocks = vi.hoisted(() => ({
  getCurrentClaim: vi.fn(() => ({ draftId: "draft-1", revision: 2 })),
  isCurrentFormSaved: vi.fn(() => true),
  saveNow: vi.fn().mockResolvedValue({ draftId: "draft-1", revision: 2 }),
  scheduleSave: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();

  return {
    ...react,
    useEffect: (effect: () => void | (() => void)) => { effect(); },
    useState: <Value,>(initialValue: Value) => {
      const index = hookState.cursor++;
      if (!(index in hookState.values)) hookState.values[index] = initialValue;

      const setValue = (nextValue: Value | ((currentValue: Value) => Value)) => {
        const currentValue = hookState.values[index] as Value;
        hookState.values[index] = typeof nextValue === "function"
          ? (nextValue as (currentValue: Value) => Value)(currentValue)
          : nextValue;
      };

      return [hookState.values[index] as Value, setValue];
    },
    useRef: <Value,>(initialValue: Value) => {
      const index = hookState.cursor++;
      if (!hookState.refs[index]) hookState.refs[index] = { current: initialValue };
      return hookState.refs[index] as { current: Value };
    },
  };
});

vi.mock("@/app/actions", () => ({ upsertLiveAction: vi.fn() }));
vi.mock("@/components/use-live-studio-draft", () => ({
  useLiveStudioDraft: () => ({
    status: "saved",
    draftId: "draft-1",
    revision: 2,
    updatedAt: "2026-08-08T01:00:00.000Z",
    errorCode: "",
    canSubmit: true,
    message: "草稿已儲存，可安全離開後再繼續。",
    getCurrentClaim: draftMocks.getCurrentClaim,
    isCurrentFormSaved: draftMocks.isCurrentFormSaved,
    saveNow: draftMocks.saveNow,
    scheduleSave: draftMocks.scheduleSave,
  }),
}));
vi.mock("@/components/stream-allocation-editor", () => ({
  StreamAllocationEditor: ({ members, pages }: { members: Array<{ label: string }>; pages: Array<{ label: string }> }) => (
    <section>
      <h3>觀看用量與額度分配</h3>
      {members.map((member) => <span key={member.label}>{member.label}</span>)}
      {pages.map((page) => <span key={page.label}>{page.label}</span>)}
      <input type="hidden" name="customAllocations" value="[]" />
      <input type="hidden" name="memberQuotas" value="[]" />
      <input type="hidden" name="pageQuotas" value="[]" />
    </section>
  ),
}));

import { LiveStudioStepNav, LiveStudioStepperForm } from "./live-stepper-form";
import { LiveSlugField } from "./live-slug-field";

type ElementNode = {
  type: unknown;
  props: Record<string, unknown>;
};

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === "object" && value !== null && "props" in value && "type" in value;
}

function findElement(value: unknown, predicate: (element: ElementNode) => boolean): ElementNode | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const matchingChild = findElement(child, predicate);
      if (matchingChild) return matchingChild;
    }
    return undefined;
  }

  if (!isElementNode(value)) return undefined;
  if (predicate(value)) return value;
  return findElement(value.props.children, predicate);
}

function textContent(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textContent).join("");
  return isElementNode(value) ? textContent(value.props.children) : "";
}

const products: Product[] = [
  {
    id: "test-fixture-product-1",
    vendorId: "test-fixture-vendor-1",
    name: "亮白精華組",
    slug: "test-fixture-brightening-serum",
    description: null,
    priceCents: 128000,
    compareAtCents: null,
    currency: "TWD",
    imageUrl: null,
    imageAssetId: null,
    checkoutUrl: null,
    customCheckoutFields: null,
    upsellProductId: null,
    upsellDiscountCents: null,
    downsellProductId: null,
    inventory: 12,
    isActive: true,
    commerceDomain: "merchant",
    fulfillmentType: "physical",
    fulfillmentTypeConfirmed: true,
    courseContentOwnerMembershipId: null,
    coursePromoterShareBps: null,
    coursePolicyVersion: 1,
    revision: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  },
  {
    id: "test-fixture-product-2",
    vendorId: "test-fixture-vendor-1",
    name: "保濕修護霜",
    slug: "test-fixture-repair-cream",
    description: null,
    priceCents: 98000,
    compareAtCents: null,
    currency: "TWD",
    imageUrl: null,
    imageAssetId: null,
    checkoutUrl: null,
    customCheckoutFields: null,
    upsellProductId: null,
    upsellDiscountCents: null,
    downsellProductId: null,
    inventory: 8,
    isActive: true,
    commerceDomain: "merchant",
    fulfillmentType: "physical",
    fulfillmentTypeConfirmed: true,
    courseContentOwnerMembershipId: null,
    coursePromoterShareBps: null,
    coursePolicyVersion: 1,
    revision: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  },
  {
    id: "test-fixture-product-3",
    vendorId: "test-fixture-vendor-1",
    name: "夜間舒緩面膜",
    slug: "test-fixture-night-mask",
    description: null,
    priceCents: 68000,
    compareAtCents: null,
    currency: "TWD",
    imageUrl: null,
    imageAssetId: null,
    checkoutUrl: null,
    customCheckoutFields: null,
    upsellProductId: null,
    upsellDiscountCents: null,
    downsellProductId: null,
    inventory: 20,
    isActive: true,
    commerceDomain: "merchant",
    fulfillmentType: "physical",
    fulfillmentTypeConfirmed: true,
    courseContentOwnerMembershipId: null,
    coursePromoterShareBps: null,
    coursePolicyVersion: 1,
    revision: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  },
];

type FormOverrides = Partial<Parameters<typeof LiveStudioStepperForm>[0]>;

function renderForm(availableProducts: Product[] = products, overrides: FormOverrides = {}) {
  hookState.cursor = 0;
  return LiveStudioStepperForm({
    videos: [],
    forms: [],
    templates: [],
    scripts: [],
    affiliates: [],
    streamMembers: [],
    streamPages: [],
    csrfToken: "test-fixture-csrf-token",
    timeZone: "Asia/Taipei",
    ...overrides,
    products: availableProducts,
  });
}

function control(tree: unknown, name: string, value?: string) {
  const element = findElement(tree, (candidate) => (
    candidate.type === "input" &&
    candidate.props.name === name &&
    (value === undefined || candidate.props.value === value)
  ));

  expect(element).toBeDefined();
  return element as ElementNode & {
    props: Record<string, unknown> & {
      onChange: (event: { target: { value?: string; checked?: boolean } }) => void;
    };
  };
}

/** The studio form's `ref`, from the rendered tree rather than the hook call order. */
function formRefOf(tree: unknown) {
  const formElement = findElement(tree, (candidate) => candidate.type === "form");
  expect(formElement).toBeDefined();
  return formElement!.props.ref as { current: unknown };
}

function productSelection(tree: unknown) {
  const element = findElement(tree, (candidate) => (
    typeof candidate.type === "function" && candidate.type.name === "LiveProductSelection"
  ));
  expect(element).toBeDefined();
  return element as ElementNode & {
    props: Record<string, unknown> & {
      onSelectionChange: (productId: string, checked: boolean) => void;
    };
  };
}

function notificationRulesEditor(tree: unknown) {
  const element = findElement(tree, (candidate) => (
    typeof candidate.type === "function" && candidate.type.name === "NotificationRulesEditor"
  ));
  expect(element).toBeDefined();
  return element as ElementNode & {
    props: Record<string, unknown> & {
      rules: Array<{ id: string; trigger: string; messageTemplateId: string; offsetMinutes: number; isActive: boolean }>;
    };
  };
}

function renderNotificationRulesEditor(tree: unknown) {
  const editor = notificationRulesEditor(tree);
  return (editor.type as (props: Record<string, unknown>) => unknown)(editor.props);
}

function submitAction(tree: unknown, label: string) {
  const actions = findElement(tree, (candidate) => (
    typeof candidate.type === "function" && candidate.type.name === "LiveSubmitActions"
  ));
  expect(actions).toBeDefined();
  const renderedActions = (actions?.type as (props: Record<string, unknown>) => unknown)(actions?.props ?? {});
  return findElement(renderedActions, (candidate) => (
    typeof candidate.type === "function"
    && ["FormSubmitButton", "LiveConfirmedSubmitButton"].includes(candidate.type.name)
    && textContent(candidate.props.children) === label
  ));
}

function stepButton(tree: unknown, label: string) {
  return findElement(tree, (candidate) => (
    candidate.type === "button" && candidate.props["aria-controls"] !== undefined && textContent(candidate.props.children).includes(label)
  ));
}

/** Renders the studio's single step navigation so its buttons can be inspected. */
function renderedStepNav(tree: unknown) {
  const nav = findElement(tree, (candidate) => typeof candidate.type === "function" && candidate.type.name === "LiveStudioStepNav");
  expect(nav).toBeDefined();
  // LiveStudioStepNav delegates to the shared Stepper; render that as well so the step buttons are in the tree.
  const stepper = (nav?.type as (props: Record<string, unknown>) => unknown)(nav?.props ?? {}) as ElementNode;
  expect(typeof stepper.type === "function" && stepper.type.name).toBe("Stepper");
  return (stepper.type as (props: Record<string, unknown>) => unknown)(stepper.props);
}

function showPublishPreview(tree: unknown, overrides: FormOverrides = {}) {
  let currentTree = tree;
  for (let step = 0; step < PUBLISH_STEP; step += 1) {
    const nextButton = findElement(currentTree, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "下一步"
    ));
    expect(nextButton).toBeDefined();
    (nextButton?.props.onClick as () => void)();
    currentTree = renderForm(undefined, overrides);
  }

  const publishPanel = findElement(currentTree, (candidate) => (
    candidate.props.active === true && candidate.props.step === "publish"
  ));
  expect(publishPanel).toBeDefined();
  return renderToStaticMarkup(publishPanel as unknown as ReactElement);
}

describe("LiveStepperForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.cursor = 0;
    hookState.values = [];
    hookState.refs = [];
    draftMocks.isCurrentFormSaved.mockReturnValue(true);
    draftMocks.getCurrentClaim.mockReturnValue({ draftId: "draft-1", revision: 2 });
    draftMocks.saveNow.mockResolvedValue({ draftId: "draft-1", revision: 2 });
  });

  it("shows the tenant timezone beside the schedule input without submitting a timezone field", () => {
    const markup = renderToStaticMarkup(renderForm([], { timeZone: "America/New_York" }) as ReactElement);

    expect(markup).toContain("開播時間（America/New_York）");
    expect(markup).toContain("請依商家時區輸入");
    expect(markup).not.toContain('name="timezone"');
  });

  it("hides the live-stream play mode for a new session but keeps it for an existing live session", () => {
    const fresh = renderToStaticMarkup(renderForm([], {
      initialValues: { ...emptyLiveStudioDraft(), activeStep: CONTENT_STEP },
    }) as ReactElement);
    expect(fresh).toContain('<option value="vod"');
    expect(fresh).not.toContain('<option value="live"');
    expect(fresh).not.toContain("用直播軟體推流");

    const existing = renderToStaticMarkup(renderForm([], {
      initialValues: { ...emptyLiveStudioDraft(), streamMode: "live", activeStep: CONTENT_STEP },
    }) as ReactElement);
    expect(existing).toContain('<option value="live"');
    expect(existing).toContain('<option value="vod"');
  });

  it("explains the project-publish relationship on the publish step when a project is attached", () => {
    const withProject = showPublishPreview(renderForm([], { projectId: "proj 1/x" }), { projectId: "proj 1/x" });
    expect(withProject).toContain("報名頁屬於銷售專案");
    expect(withProject).toContain("檢查並發布");
    expect(withProject).toContain('href="/projects/proj%201%2Fx"');
  });

  it("does not mention a project on the publish step when none is attached", () => {
    const withoutProject = showPublishPreview(renderForm([]));
    expect(withoutProject).not.toContain("報名頁屬於銷售專案");
    expect(withoutProject).not.toContain("/projects/");
  });

  it("labels the default Taipei zone as Taiwan time", () => {
    const markup = renderToStaticMarkup(renderForm([], { timeZone: "Asia/Taipei" }) as ReactElement);

    expect(markup).toContain("開播時間（台灣時間）");
    expect(markup).not.toContain("Asia/Taipei");
    expect(markup).not.toContain("UTC");
  });

  it("submits the optional replay deadline and clears it when replay is disabled", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      replayEnabled: true,
      replayAvailableUntil: "2026-08-21T20:00",
      activeStep: CONTENT_STEP,
    };
    let form = renderForm([], { initialValues, timeZone: "America/New_York" });
    let deadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "datetime-local" && candidate.props.name === "replayAvailableUntil"
    ));
    let clearDeadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "hidden" && candidate.props.name === "replayAvailableUntil"
    ));

    expect(renderToStaticMarkup(form as ReactElement)).toContain("回放觀看期限（America/New_York，選填）");
    expect(deadline?.props.disabled).toBe(false);
    expect(deadline?.props.value).toBe("2026-08-21T20:00");
    expect(clearDeadline?.props.disabled).toBe(true);
    expect(clearDeadline?.props.value).toBe("");

    control(form, "replayEnabled").props.onChange({ target: { checked: false } });
    form = renderForm([], { initialValues, timeZone: "America/New_York" });
    deadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "datetime-local" && candidate.props.name === "replayAvailableUntil"
    ));
    clearDeadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "hidden" && candidate.props.name === "replayAvailableUntil"
    ));
    expect(deadline?.props.disabled).toBe(true);
    expect(deadline?.props.value).toBe("");
    expect(clearDeadline?.props.disabled).toBe(false);
    expect(clearDeadline?.props.value).toBe("");

    control(form, "replayEnabled").props.onChange({ target: { checked: true } });
    form = renderForm([], { initialValues, timeZone: "America/New_York" });
    deadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "datetime-local" && candidate.props.name === "replayAvailableUntil"
    ));
    expect(deadline?.props.disabled).toBe(false);
    (deadline?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "2026-08-22T09:30" } });
    form = renderForm([], { initialValues, timeZone: "America/New_York" });
    expect(findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "datetime-local" && candidate.props.name === "replayAvailableUntil"
    ))?.props.value).toBe("2026-08-22T09:30");
  });

  it("autosaves the latest replay deadline from the bubbling form change without a second render", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      replayEnabled: true,
      replayAvailableUntil: "2026-08-21T20:00",
      activeStep: CONTENT_STEP,
    };
    const form = renderForm([], { initialValues });
    const deadline = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.type === "datetime-local" && candidate.props.name === "replayAvailableUntil"
    ));
    const formData = new FormData();
    formData.set("streamMode", "vod");
    formData.set("affiliateMode", "disabled");
    formData.set("usageAttributionMode", "OWNER");
    formData.set("quotaPayerScope", "VENDOR");
    formData.set("replayEnabled", "on");
    formData.set("replayAvailableUntil", "2026-08-22T09:30");
    const autosavedPayloads: ReturnType<typeof liveStudioDraftFromFormData>[] = [];
    draftMocks.scheduleSave.mockImplementationOnce(() => {
      autosavedPayloads.push(liveStudioDraftFromFormData(formData, CONTENT_STEP));
    });

    (deadline?.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "2026-08-22T09:30" } });
    (form.props.onChange as () => void)();

    expect(draftMocks.scheduleSave).toHaveBeenCalledOnce();
    expect(autosavedPayloads[0]?.replayAvailableUntil).toBe("2026-08-22T09:30");
  });

  it("autosaves an empty replay deadline on the same change that disables replay", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      replayEnabled: true,
      replayAvailableUntil: "2026-08-21T20:00",
      activeStep: CONTENT_STEP,
    };
    const form = renderForm([], { initialValues });
    const formData = new FormData();
    formData.set("streamMode", "vod");
    formData.set("affiliateMode", "disabled");
    formData.set("usageAttributionMode", "OWNER");
    formData.set("quotaPayerScope", "VENDOR");
    formData.set("replayAvailableUntil", "2026-08-21T20:00");
    const autosavedPayloads: ReturnType<typeof liveStudioDraftFromFormData>[] = [];
    draftMocks.scheduleSave.mockImplementationOnce(() => {
      autosavedPayloads.push(liveStudioDraftFromFormData(formData, CONTENT_STEP));
    });

    control(form, "replayEnabled").props.onChange({ target: { checked: false } });
    (form.props.onChange as () => void)();

    expect(draftMocks.scheduleSave).toHaveBeenCalledOnce();
    expect(autosavedPayloads[0]?.replayEnabled).toBe(false);
    expect(autosavedPayloads[0]?.replayAvailableUntil).toBe("");
  });

  it("shows stable default copy in the empty publish preview", () => {
    const preview = showPublishPreview(renderForm([]));

    expect(preview).toContain("未命名直播");
    expect(preview).toContain("直播限定優惠");
    expect(preview).toContain("尚未選擇主打商品");
  });

  it("keeps an accessible live preview available while editing earlier steps", () => {
    const markup = renderToStaticMarkup(renderForm([]) as ReactElement);

    expect(markup).toContain("即時手機預覽");
    expect(markup).toContain("查看即時手機預覽");
    expect(markup).toContain('aria-labelledby="live-studio-preview-title"');
    expect(markup).toContain("修改標題、促銷短句或商品時會同步更新。");
  });

  it("offers a persisted purpose starter and selects commerce without submitting the form", () => {
    const form = renderForm([]);
    const starter = findElement(form, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "LiveStudioPurposeStarter"
    ));
    expect(starter).toBeDefined();
    const renderedStarter = (starter?.type as (props: Record<string, unknown>) => unknown)(starter?.props ?? {});
    const commerceButton = findElement(renderedStarter, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children).includes("商品銷售直播")
    ));

    expect(commerceButton?.props.type).toBe("button");
    expect(commerceButton?.props["aria-pressed"]).toBe(false);
    (commerceButton?.props.onClick as () => void)();

    const selectedForm = renderForm([]);
    const selectedStarter = findElement(selectedForm, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "LiveStudioPurposeStarter"
    ));
    expect(selectedStarter?.props.selectedPreset).toBe("COMMERCE");
    expect(draftMocks.scheduleSave).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(renderForm([], { liveId: "live-1" }) as ReactElement)).not.toContain("先選這場直播的用途");
  });

  it("does not expose a writable Cloudflare Live Input UID field", () => {
    const form = renderForm();
    const providerUidInput = findElement(form, (candidate) => (
      candidate.type === "input" && candidate.props.name === "cloudflareLiveInputUid"
    ));

    expect(providerUidInput).toBeUndefined();
  });

  it("marks the current step and connects every step control to its panel", () => {
    const form = renderForm();
    const nav = renderedStepNav(form);
    const contentButton = stepButton(nav, "內容");

    expect(contentButton?.props["aria-current"]).toBe("step");
    expect(contentButton?.props["aria-controls"]).toBe("live-step-panel-content");
    const labels = [["content", "內容"], ["sales", "成交"], ["notifications", "通知"], ["publish", "發布"]] as const;
    labels.forEach(([key, label]) => {
      expect(stepButton(nav, label)?.props["aria-controls"]).toBe(`live-step-panel-${key}`);
      expect(findElement(form, (candidate) => candidate.props.step === key && "active" in candidate.props)).toBeDefined();
    });
    expect(findElement(nav, (candidate) => candidate.type === "button")).toBeDefined();
  });

  it("keeps one responsive step navigation with the mobile position and 44px controls (F-118)", () => {
    const html = renderToStaticMarkup(renderForm() as ReactElement);
    expect(html).toContain("第 1 步／共 4 步：內容");
    expect(html).toContain('aria-label="直播設定步驟"');
    // One navigation: no separate mobile picker and no second desktop button grid.
    expect(html).not.toContain("切換步驟");
    expect(html.match(/aria-controls="live-step-panel-content"/g)).toHaveLength(1);
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);

    const onSelect = vi.fn();
    const nav = renderToStaticMarkup(
      <LiveStudioStepNav activeStep="sales" statuses={{ content: "complete", sales: "optional", notifications: "required", publish: "required" }} onSelect={onSelect} />,
    );
    expect(nav).toContain("第 2 步／共 4 步：成交");
    expect(nav.match(/<button/g)).toHaveLength(4);
    expect(nav).toContain("min-h-14");
    expect(nav).toMatch(/aria-controls="live-step-panel-sales" aria-current="step"/);
    // Status is text (full label for assistive tech, short label on phones), never colour alone.
    expect(nav).toContain("已完成");
    expect(nav).toContain("選配未設定");
    expect(nav).toContain("尚有必填");
    expect(nav).toContain("選配");
    expect(nav).toContain("待補");

    const form = renderForm();
    for (const label of ["上一步", "下一步"]) {
      const button = findElement(form, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === label);
      expect(String(button?.props.className)).toContain("min-h-11");
    }
  });

  it("reports a taken live address as a message that tells the user the draft is kept", () => {
    const html = renderToStaticMarkup(renderForm(products, { error: "slug_taken" }) as ReactElement);
    expect(html).toContain("這個直播網址已被使用");
    expect(html).toContain("草稿已保留");
    expect(html).not.toContain("Slug");
  });

  it("keeps every field in its canonical four-step panel, with optional fields in 進階設定", () => {
    const form = renderForm();
    const ownsField = (scope: unknown, name: string) => findElement(scope, (candidate) => (
      name === "slug" ? candidate.type === LiveSlugField : candidate.props.name === name
    ));
    const expectedFields = [
      ["content", ["studioPreset", "title", "streamMode", "videoId", "formId", "replayEnabled"], ["slug", "description", "replayAvailableUntil"]],
      ["sales", ["accentCopy", "interactionScriptId"], []],
      ["notifications", ["messageTemplateId", "liveReminderTemplateId", "liveReminderOffsetMinutes"], []],
    ] as const;

    for (const [step, mainNames, advancedNames] of expectedFields) {
      const panel = findElement(form, (candidate) => candidate.props.step === step && "active" in candidate.props);
      expect(panel).toBeDefined();
      const advanced = findElement(panel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "AdvancedSettings");
      for (const name of mainNames) {
        expect(ownsField(panel?.props.children, name), `step ${step} should own ${name}`).toBeDefined();
        expect(ownsField(advanced?.props.children, name), `${name} stays outside 進階設定`).toBeUndefined();
      }
      for (const name of advancedNames) {
        expect(ownsField(advanced?.props.children, name), `step ${step} should keep ${name} in 進階設定`).toBeDefined();
      }
    }
    const contentPanel = findElement(form, (candidate) => candidate.props.step === "content" && "active" in candidate.props);
    expect(findElement(contentPanel?.props.children, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "ScheduleDateTimeField"
    ))).toBeDefined();
    expect(findElement(contentPanel?.props.children, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "LiveFixedSessionsEditor" && candidate.props.showSessionSettings === false
    ))).toBeDefined();
    const contentAdvanced = findElement(contentPanel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "AdvancedSettings");
    expect(findElement(contentAdvanced?.props.children, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "MediaUploadField" && candidate.props.urlInputName === "heroImageUrl"
    ))).toBeDefined();
    const salesPanel = findElement(form, (candidate) => candidate.props.step === "sales" && "active" in candidate.props);
    expect(findElement(salesPanel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "LiveProductSelection")).toBeDefined();
    const salesAdvanced = findElement(salesPanel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "AdvancedSettings");
    expect(findElement(salesAdvanced?.props.children, (candidate) => (
      typeof candidate.type === "function" && candidate.type.name === "LiveRulesFields"
    ))).toBeDefined();
    const notificationsPanel = findElement(form, (candidate) => candidate.props.step === "notifications" && "active" in candidate.props);
    expect(findElement(notificationsPanel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "AdvancedSettings")).toBeUndefined();
    // Advanced sections are collapsed by default.
    expect(renderToStaticMarkup(form as ReactElement)).not.toMatch(/<details[^>]*data-advanced-settings="[^"]*"[^>]*open/);
  });

  it("names the fixed-session settings only inside the content step's 進階設定", () => {
    const form = renderForm([], { initialValues: { ...emptyLiveStudioDraft(), sessionMode: "fixed_sessions", fixedSessions: [], sessionRegistrationCutoffMinutes: "15", sessionReplayWindowHours: "48" } });
    const contentPanel = findElement(form, (candidate) => candidate.props.step === "content" && "active" in candidate.props);
    const advanced = findElement(contentPanel?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "AdvancedSettings");
    const settings = findElement(advanced?.props.children, (candidate) => typeof candidate.type === "function" && candidate.type.name === "LiveFixedSessionSettingsFields");
    expect(settings?.props).toMatchObject({ initialCutoffMinutes: "15", initialReplayWindowHours: "48" });
    const html = renderToStaticMarkup(form as ReactElement);
    expect(html.match(/name="sessionRegistrationCutoffMinutes"/g)).toHaveLength(1);
    expect(html.match(/name="sessionReplayWindowHours"/g)).toHaveLength(1);
  });

  it("shows an instructive empty product state instead of a blank panel", () => {
    const form = renderForm([]);
    const productButton = stepButton(renderedStepNav(form), "成交");
    expect(productButton).toBeDefined();

    const onClick = productButton?.props.onClick as () => void;
    onClick();
    const productPanel = findElement(renderForm([]), (candidate) => candidate.props.active === true);
    const markup = renderToStaticMarkup(productPanel as unknown as ReactElement);
    expect(markup).toContain("目前沒有可綁定的啟用商品");
    expect(markup).toContain('href="/products/new"');
  });

  it("updates the publish phone preview with entered copy and selected product summary", () => {
    const form = renderForm();
    control(form, "title").props.onChange({ target: { value: "夏日保養直播" } });
    control(form, "accentCopy").props.onChange({ target: { value: "今晚滿額免運" } });
    const selection = productSelection(form);
    for (const product of products) selection.props.onSelectionChange(product.id, true);

    const preview = showPublishPreview(form);

    expect(preview).toContain("夏日保養直播");
    expect(preview).toContain("今晚滿額免運");
    expect(preview).toContain("亮白精華組");
    expect(preview).toContain("保濕修護霜");
    expect(preview).toContain("及其他 1 件商品");
    expect(preview).not.toContain("尚未選擇主打商品");
  });

  it("moves between steps in both directions and keeps the active panel linked", () => {
    const form = renderForm();
    const nextButton = findElement(form, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "下一步"
    ));
    expect(nextButton).toBeDefined();
    (nextButton?.props.onClick as () => void)();

    const conversionForm = renderForm();
    const conversionButton = stepButton(renderedStepNav(conversionForm), "成交");
    expect(conversionButton?.props["aria-current"]).toBe("step");
    expect(conversionButton?.props["aria-controls"]).toBe("live-step-panel-sales");
    const activePanel = findElement(conversionForm, (candidate) => candidate.props.active === true);
    expect(activePanel?.props.step).toBe("sales");

    const previousButton = findElement(conversionForm, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "上一步"
    ));
    expect(previousButton).toBeDefined();
    (previousButton?.props.onClick as () => void)();
    const basicsForm = renderForm();
    const basicsButton = stepButton(renderedStepNav(basicsForm), "內容");
    expect(basicsButton?.props["aria-current"]).toBe("step");
    expect(findElement(basicsForm, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "上一步"
    ))?.props.disabled).toBe(true);
  });

  it("reports required-field validation and refuses to advance until the panel is valid", () => {
    const reportValidity = vi.fn();
    let invalidControl: { reportValidity: () => void } | null = { reportValidity };
    const panel = {
      querySelector: vi.fn(() => invalidControl),
    };
    const formNode = {
      querySelector: vi.fn(() => panel),
    };
    const form = renderForm();
    const formRef = formRefOf(form);
    formRef.current = formNode;

    const nextButton = findElement(form, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "下一步"
    ));
    expect(nextButton).toBeDefined();
    (nextButton?.props.onClick as () => void)();

    const blockedForm = renderForm();
    const status = findElement(blockedForm, (candidate) => candidate.props.role === "status");
    expect(textContent(status?.props.children)).toBe("請先完成本步驟的必填欄位，再繼續下一步。");
    expect(reportValidity).toHaveBeenCalledTimes(1);
    expect(panel.querySelector).toHaveBeenCalledWith("input:invalid, select:invalid, textarea:invalid");

    invalidControl = null;
    const retryButton = findElement(blockedForm, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "下一步"
    ));
    expect(retryButton).toBeDefined();
    (retryButton?.props.onClick as () => void)();
    const advancedForm = renderForm();
    const conversionButton = stepButton(renderedStepNav(advancedForm), "成交");
    expect(conversionButton?.props["aria-current"]).toBe("step");
  });

  it("moves to the invalid field step, focuses the field, and renders invalid-reference feedback", () => {
    const globalScope = globalThis as Record<string, unknown>;
    const previousHTMLElement = globalScope.HTMLElement;
    const previousRequestAnimationFrame = globalScope.requestAnimationFrame;

    class SyntheticHTMLElement {
      focus = vi.fn();
      closest = vi.fn(() => ({ dataset: { stepKey: "notifications" } }));
    }

    globalScope.HTMLElement = SyntheticHTMLElement;
    globalScope.requestAnimationFrame = (callback: (timestamp: number) => void) => {
      callback(0);
      return 0;
    };

    try {
      const form = renderForm(products, { error: "invalid_reference" });
      const control = new SyntheticHTMLElement();
      const preventDefault = vi.fn();
      const onInvalid = form.props.onInvalid as (event: {
        preventDefault: () => void;
        target: unknown;
      }) => void;

      onInvalid({ preventDefault, target: control });
      const movedForm = renderForm(products, { error: "invalid_reference" });
      const activePanel = findElement(movedForm, (candidate) => candidate.props.active === true);
      expect(activePanel?.props.step).toBe("notifications");
      expect(control.focus).toHaveBeenCalledTimes(1);
      expect(preventDefault).toHaveBeenCalledTimes(1);

      const alert = findElement(movedForm, (candidate) => candidate.props.role === "alert");
      expect(textContent(alert?.props.children)).toContain("直播關聯資料無效");

      onInvalid({ preventDefault, target: {} });
      expect(preventDefault).toHaveBeenCalledTimes(2);
    } finally {
      if (previousHTMLElement === undefined) delete globalScope.HTMLElement;
      else globalScope.HTMLElement = previousHTMLElement;
      if (previousRequestAnimationFrame === undefined) delete globalScope.requestAnimationFrame;
      else globalScope.requestAnimationFrame = previousRequestAnimationFrame;
    }
  });

  it("supports selecting and then removing a product from the preview", () => {
    const form = renderForm();
    const selection = productSelection(form);
    selection.props.onSelectionChange(products[0].id, true);
    selection.props.onSelectionChange(products[0].id, false);

    const preview = showPublishPreview(form);
    expect(preview).toContain("尚未選擇主打商品");
    expect(preview).not.toContain("亮白精華組");
  });

  it("renders every available media, form, template, script, and affiliate option", () => {
    const form = renderForm(products, {
      videos: [{ id: "video-1", title: "示範影片" }],
      forms: [{ id: "form-1", name: "活動報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播通知", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
      scripts: [{ id: "script-1", name: "互動腳本" }] as FormOverrides["scripts"],
      affiliates: [{ id: "affiliate-1", code: "REF-1", name: "合作推廣者" }] as FormOverrides["affiliates"],
    });
    const markup = renderToStaticMarkup(form as ReactElement);

    expect(markup).toContain("示範影片");
    expect(markup).toContain("活動報名表");
    expect(markup).toContain("選配通知規則");
    expect(markup).toContain("互動腳本");
    expect(markup).toContain("合作推廣者 · REF-1");
  });

  it("disables suggestions with a clear explanation when no notification templates exist", () => {
    const editor = renderNotificationRulesEditor(renderForm([], {
      initialValues: { ...emptyLiveStudioDraft(), activeStep: NOTIFICATIONS_STEP },
    }));
    const suggestionButton = findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "套用建議設定");
    expect(suggestionButton?.props.disabled).toBe(true);
    const markup = renderToStaticMarkup(editor as ReactElement);
    expect(markup).toContain("目前沒有可用的開播提醒或課後 Email 模板");
    for (const label of ["新增開播前通知", "新增直播中通知", "新增課後通知"]) {
      expect(findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === label)?.props.disabled).toBe(true);
    }
    expect(markup).toContain("需要啟用中的 Email 開播提醒模板（live_reminder）才能新增。");
    expect(markup).toContain("需要啟用中的課後 Email 模板（post_live_followup）才能新增。");
    expect(markup).toContain("常青 Webinar 生效期間，在同一個瀏覽器完成 Email 驗證並進入觀看頁的觀眾，會在自己的場次結束後依設定時間收到課後通知；驗證與觀看不在同一個瀏覽器的報名者，常青期間不會收到；有設定共用開場時間時，看過直播的報名者會在共用場次結束後收到，沒看過的不寄。常青場結束或改回草稿後，會依原開播時間補寄給還沒收過、且看過直播的報名者。");
  });

  it("suggests only post rules when only a post-live template exists", () => {
    const overrides: FormOverrides = {
      initialValues: { ...emptyLiveStudioDraft(), activeStep: NOTIFICATIONS_STEP },
      templates: [{ id: "followup-1", name: "課後追蹤", channel: "email", trigger: "post_live_followup" }] as FormOverrides["templates"],
    };
    const editor = renderNotificationRulesEditor(renderForm([], overrides));
    const suggestionButton = findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "套用建議設定");
    expect(suggestionButton?.props.disabled).toBe(false);
    expect(findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "新增開播前通知")?.props.disabled).toBe(true);
    expect(findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "新增直播中通知")?.props.disabled).toBe(true);
    expect(findElement(editor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "新增課後通知")?.props.disabled).toBe(false);
    (suggestionButton?.props.onClick as () => void)();
    expect(notificationRulesEditor(renderForm([], overrides)).props.rules).toMatchObject([
      { trigger: "post_live_followup", messageTemplateId: "followup-1", offsetMinutes: 15 },
      { trigger: "post_live_followup", messageTemplateId: "followup-1", offsetMinutes: 1440 },
      { trigger: "post_live_followup", messageTemplateId: "followup-1", offsetMinutes: 4320 },
    ]);
  });

  it("supports empty, suggested, add, delete, reorder, enable, and template controls across 3/3/8 groups", () => {
    const overrides: FormOverrides = {
      initialValues: { ...emptyLiveStudioDraft(), activeStep: NOTIFICATIONS_STEP },
      templates: [
        { id: "registration-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "reminder-1", name: "直播提醒", channel: "email", trigger: "live_reminder" },
        { id: "followup-1", name: "課後追蹤", channel: "email", trigger: "post_live_followup" },
      ] as FormOverrides["templates"],
    };
    let form = renderForm([], overrides);
    let renderedEditor = renderNotificationRulesEditor(form);
    let markup = renderToStaticMarkup(renderedEditor as ReactElement);
    expect(markup).toContain("開播前 0/3");
    expect(markup).toContain("直播中 0/3");
    expect(markup).toContain("課後 0/8");
    expect(control(form, "notificationRules").props.value).toBe("[]");
    for (const label of ["新增開播前通知", "新增直播中通知", "新增課後通知"]) {
      expect(findElement(renderedEditor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === label)?.props.disabled).toBe(false);
    }
    const boundaryCopy = "開播前與直播中通知已接通排程；課後通知維持既有排程。";
    expect(renderToStaticMarkup(form as ReactElement).split(boundaryCopy)).toHaveLength(3);

    const addBefore = findElement(renderedEditor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "新增開播前通知");
    (addBefore?.props.onClick as () => void)();
    form = renderForm([], overrides);
    expect(notificationRulesEditor(form).props.rules).toMatchObject([
      { trigger: "before_live", messageTemplateId: "reminder-1", isActive: true },
    ]);
    renderedEditor = renderNotificationRulesEditor(form);
    expect(renderToStaticMarkup(renderedEditor as ReactElement)).toContain("直播提醒");

    const enabled = findElement(renderedEditor, (candidate) => candidate.type === "input" && candidate.props["aria-label"] === "開播前第 1 則通知啟用");
    (enabled?.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    form = renderForm([], overrides);
    expect(notificationRulesEditor(form).props.rules[0]?.isActive).toBe(false);

    renderedEditor = renderNotificationRulesEditor(form);
    const applyDefaults = findElement(renderedEditor, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "套用建議設定");
    (applyDefaults?.props.onClick as () => void)();
    form = renderForm([], overrides);
    expect(notificationRulesEditor(form).props.rules.map((rule) => rule.trigger)).toEqual([
      "before_live", "before_live", "before_live",
      "during_live", "during_live", "during_live",
      "post_live_followup", "post_live_followup", "post_live_followup",
    ]);
    renderedEditor = renderNotificationRulesEditor(form);
    markup = renderToStaticMarkup(renderedEditor as ReactElement);
    expect(markup).toContain("開播前 3/3");
    expect(markup).toContain("直播中 3/3");
    expect(markup).toContain("課後 3/8");
    expect(markup).toContain("課後追蹤");

    const firstId = notificationRulesEditor(form).props.rules[0]?.id;
    const moveDown = findElement(renderedEditor, (candidate) => candidate.type === "button" && candidate.props["aria-label"] === "下移開播前第 1 則");
    (moveDown?.props.onClick as () => void)();
    form = renderForm([], overrides);
    expect(notificationRulesEditor(form).props.rules[1]?.id).toBe(firstId);

    renderedEditor = renderNotificationRulesEditor(form);
    const remove = findElement(renderedEditor, (candidate) => candidate.type === "button" && candidate.props["aria-label"] === "刪除開播前第 1 則");
    (remove?.props.onClick as () => void)();
    form = renderForm([], overrides);
    expect(notificationRulesEditor(form).props.rules.filter((rule) => rule.trigger === "before_live")).toHaveLength(2);
    expect(draftMocks.scheduleSave).toHaveBeenCalled();
  });

  it("offers direct create links for every missing Studio resource", () => {
    const markup = renderToStaticMarkup(renderForm([]) as ReactElement);

    for (const href of ["/videos/new", "/products/new", "/forms/new", "/settings/brand", "/messages/templates/new", "/interaction-scripts/new"]) {
      expect(markup).toContain(`href="${href}"`);
    }
  });

  it("shows a readonly selected-script summary with an edit-timeline link", () => {
    const markup = renderToStaticMarkup(renderForm([], {
      scripts: [{ id: "script-1", name: "首波促購腳本" }] as FormOverrides["scripts"],
      initialValues: { ...emptyLiveStudioDraft(), interactionScriptId: "script-1", activeStep: SALES_STEP },
    }) as ReactElement);

    expect(markup).toContain("已選腳本");
    expect(markup).toContain("首波促購腳本");
    expect(markup).toContain("至互動腳本編輯時間軸");
    expect(markup).toContain('href="/interaction-scripts/script-1/edit"');
  });

  it("renders the final confirmation step and submit action", () => {
    const form = renderForm();
    const publishButton = stepButton(renderedStepNav(form), "發布");
    expect(publishButton).toBeDefined();
    (publishButton?.props.onClick as () => void)();

    const reviewForm = renderForm();
    const markup = renderToStaticMarkup(reviewForm as ReactElement);
    expect(markup).toContain("確認直播間設定");
    expect(markup).toContain("桌機預覽");
    expect(markup).toContain("手機預覽");
    // One switchable preview on the publish step: no side preview and no collapsed phone preview beside it.
    const publishPanel = findElement(reviewForm, (candidate) => candidate.props.active === true && candidate.props.step === "publish");
    expect(renderToStaticMarkup(publishPanel as unknown as ReactElement).match(/aria-pressed=/g)).toHaveLength(2);
    expect(markup).not.toContain("即時手機預覽");
    expect(markup).not.toContain("查看即時手機預覽");
    expect(markup.match(/>LIVE</g)).toHaveLength(1);
    expect(markup).toContain("建立草稿並預覽");
    expect(markup).toContain('name="liveDraftRevision"');
    expect(findElement(reviewForm, (candidate) => (
      candidate.type === "button" && textContent(candidate.props.children) === "上一步"
    ))?.props.disabled).toBe(false);
  });

  it("does not mark optional product, copy, hero, or script fields as pending for a complete content live", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      studioPreset: "CONTENT" as const,
      title: "內容場",
      slug: "content-live",
      scheduledAt: "2026-08-20T20:00",
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      activeStep: PUBLISH_STEP,
    };
    const markup = renderToStaticMarkup(renderForm([], {
      initialValues,
      videos: [{ id: "video-1", title: "影片" }],
      forms: [{ id: "form-1", name: "報名頁" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名信", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "提醒信", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
    }) as ReactElement);

    const nav = renderedStepNav(renderForm([], {
      initialValues,
      videos: [{ id: "video-1", title: "影片" }],
      forms: [{ id: "form-1", name: "報名頁" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名信", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "提醒信", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
    }));
    // Required items are complete; the optional products and script are shown as optional, not as complete or pending.
    expect(textContent(stepButton(nav, "內容")?.props.children)).toContain("已完成");
    expect(textContent(stepButton(nav, "成交")?.props.children)).toContain("選配未設定");
    expect(textContent(stepButton(nav, "成交")?.props.children)).not.toContain("已完成");
    expect(textContent(stepButton(nav, "通知")?.props.children)).toContain("已完成");
    expect(textContent(stepButton(nav, "發布")?.props.children)).toContain("已完成");
    expect(markup).not.toContain("尚有必填");
  });

  it("shows three distinct step states and never marks a step without products or a script as complete", () => {
    const resources: FormOverrides = {
      videos: [{ id: "video-1", title: "影片" }],
      forms: [{ id: "form-1", name: "報名頁" }] as FormOverrides["forms"],
      templates: [{ id: "template-1", name: "報名信", channel: "email", trigger: "registration_confirmed" }] as FormOverrides["templates"],
      scripts: [{ id: "script-1", name: "腳本" }] as FormOverrides["scripts"],
    };
    const base = {
      ...emptyLiveStudioDraft(),
      title: "狀態測試",
      slug: "state-test",
      scheduledAt: "2026-08-20T20:00",
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
    };
    const statusOf = (overrides: Partial<typeof base>, label: string) => {
      // Each case is a fresh studio mount.
      hookState.values = [];
      hookState.refs = [];
      return textContent(
        stepButton(renderedStepNav(renderForm(products, { ...resources, initialValues: { ...base, ...overrides } })), label)?.props.children,
      );
    };

    // Commerce live with products but no script: optional, not complete.
    expect(statusOf({ studioPreset: "COMMERCE", productIds: [products[0].id] }, "成交")).toContain("選配未設定");
    // Commerce live without products: the product requirement is missing.
    expect(statusOf({ studioPreset: "COMMERCE" }, "成交")).toContain("尚有必填");
    // Products and a script: complete.
    expect(statusOf({ productIds: [products[0].id], interactionScriptId: "script-1" }, "成交")).toContain("已完成");
    // Registration email missing: required; present without extra notifications: optional.
    expect(statusOf({ messageTemplateId: "" }, "通知")).toContain("尚有必填");
    expect(statusOf({}, "通知")).toContain("選配未設定");
    expect(statusOf({ notificationRules: [{ id: "rule-1", trigger: "before_live", messageTemplateId: "template-1", offsetMinutes: 60, sortOrder: 0, isActive: true }] }, "通知")).toContain("已完成");
    // Missing schedule keeps 內容 required.
    expect(statusOf({ scheduledAt: "" }, "內容")).toContain("尚有必填");
  });

  it("moves a readiness blocker to its exact step and focuses its control after render", () => {
    const initialValues = { ...emptyLiveStudioDraft(), activeStep: PUBLISH_STEP };
    const form = renderForm([], { initialValues });
    const target = { focus: vi.fn() };
    const querySelector = vi.fn(() => target);
    formRefOf(form).current = { querySelector };
    const review = findElement(form, (candidate) => typeof candidate.type === "function" && candidate.type.name === "LiveReviewPanel");
    const renderedReview = (review?.type as (props: Record<string, unknown>) => unknown)(review?.props ?? {});
    const fixMedia = findElement(renderedReview, (candidate) => candidate.type === "button" && textContent(candidate.props.children) === "前往媒體");

    (fixMedia?.props.onClick as () => void)();
    const moved = renderForm([], { initialValues });

    expect(findElement(moved, (candidate) => candidate.props.active === true)?.props.step).toBe("content");
    expect(querySelector).toHaveBeenCalledWith('[name="videoId"]');
    expect(target.focus).toHaveBeenCalledOnce();
  });

  it("offers separate draft and schedule submitters for a new complete content live", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      studioPreset: "CONTENT" as const,
      title: "內容研討會",
      slug: "content-webinar-new",
      scheduledAt: "2026-08-20T20:00",
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      activeStep: PUBLISH_STEP,
    };
    const form = renderForm([], {
      initialValues,
      videos: [{ id: "video-1", title: "預錄影片" }],
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
    });
    const draftButton = submitAction(form, "建立草稿並預覽");
    const scheduleButton = submitAction(form, "建立並排程");

    expect(draftButton?.props.name).toBe("status");
    expect(draftButton?.props.value).toBe("draft");
    expect(draftButton?.props.disabled).toBe(false);
    expect(scheduleButton?.props.name).toBe("status");
    expect(scheduleButton?.props.value).toBe("scheduled");
    expect(scheduleButton?.props.disabled).toBe(false);
  });

  it("keeps optional notification rules empty without blocking the schedule submitter", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      studioPreset: "CONTENT" as const,
      title: "待補提醒研討會",
      slug: "missing-reminder-webinar",
      scheduledAt: "2026-08-20T20:00",
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
      activeStep: PUBLISH_STEP,
    };
    const overrides: FormOverrides = {
      initialValues,
      videos: [{ id: "video-1", title: "預錄影片" }],
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
    };
    const form = renderForm([], overrides);
    const draftButton = submitAction(form, "建立草稿並預覽");
    const schedule = submitAction(form, "建立並排程");
    expect(draftButton?.props.disabled).toBe(false);
    expect(schedule?.props.disabled).toBe(false);
    expect(renderToStaticMarkup(form as ReactElement)).not.toContain("可寄送的開播提醒 Email");
    expect(renderToStaticMarkup(form as ReactElement)).toContain("發布條件已完成");
  });

  it("shows a complete sales-live checklist and enables scheduling", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      title: "新品銷售直播",
      slug: "new-sales-live",
      scheduledAt: "2026-08-10T20:00",
      productIds: [products[0].id],
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      interactionScriptId: "script-1",
      activeStep: PUBLISH_STEP,
    };
    const form = renderForm(products, {
      liveId: "live-1",
      currentStatus: "draft",
      initialValues,
      videos: [{ id: "video-1", title: "可播放影片" }],
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
      scripts: [{ id: "script-1", name: "已發布腳本" }] as FormOverrides["scripts"],
    });
    const markup = renderToStaticMarkup(form as ReactElement);
    const scheduleButton = submitAction(form, "排程發布");

    expect(markup).toContain("銷售型直播發布檢查");
    expect(markup).toContain("發布條件已完成");
    expect(markup).toContain("有效的報名表單");
    expect(scheduleButton?.props.disabled).toBe(false);
  });

  it("lets a sales live publish without an interaction script and only recommends one", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      title: "不用腳本的銷售直播",
      slug: "no-script-live",
      scheduledAt: "2026-08-10T20:00",
      productIds: [products[0].id],
      videoId: "video-1",
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      interactionScriptId: "",
      activeStep: PUBLISH_STEP,
    };
    const form = renderForm(products, {
      liveId: "live-1",
      currentStatus: "draft",
      initialValues,
      videos: [{ id: "video-1", title: "可播放影片" }],
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
      scripts: [],
    });
    const markup = renderToStaticMarkup(form as ReactElement);

    expect(markup).toContain("銷售型直播發布檢查");
    expect(markup).toContain("發布條件已完成");
    expect(markup).toContain("建議（選配，不影響發布）");
    expect(markup).toContain("已發布的互動腳本");
    expect(markup).not.toContain("待完成 · 已發布的互動腳本");
    expect(submitAction(form, "排程發布")?.props.disabled).toBe(false);
  });

  it("keeps sales publishing disabled and links each missing requirement to its step", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      title: "待補媒體直播",
      slug: "missing-media-live",
      scheduledAt: "2026-08-10T20:00",
      productIds: [products[0].id],
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      interactionScriptId: "script-1",
      activeStep: PUBLISH_STEP,
    };
    const form = renderForm(products, {
      liveId: "live-1",
      currentStatus: "draft",
      initialValues,
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
      scripts: [{ id: "script-1", name: "已發布腳本" }] as FormOverrides["scripts"],
    });
    const markup = renderToStaticMarkup(form as ReactElement);
    const scheduleButton = submitAction(form, "排程發布");

    expect(markup).toContain("還有 1 項需要完成");
    expect(markup).toContain("待完成 · 可播放的影片或即時直播");
    expect(markup).toContain("前往媒體");
    expect(scheduleButton?.props.disabled).toBe(true);
  });

  it("keeps content-live publishing simple and offers a recoverable unpublish action", () => {
    const initialValues = {
      ...emptyLiveStudioDraft(),
      title: "內容講座",
      slug: "content-webinar",
      scheduledAt: "2026-08-10T20:00",
      videoId: "video-1",
      productIds: [],
      formId: "form-1",
      messageTemplateId: "template-1",
      liveReminderTemplateId: "template-2",
      activeStep: PUBLISH_STEP,
    };
    const form = renderForm(products, {
      liveId: "live-1",
      currentStatus: "scheduled",
      initialValues,
      videos: [{ id: "video-1", title: "講座影片" }],
      forms: [{ id: "form-1", name: "有效報名表" }] as FormOverrides["forms"],
      templates: [
        { id: "template-1", name: "報名成功", channel: "email", trigger: "registration_confirmed" },
        { id: "template-2", name: "開播提醒", channel: "email", trigger: "live_reminder" },
      ] as FormOverrides["templates"],
    });
    const markup = renderToStaticMarkup(form as ReactElement);
    const unpublishButton = submitAction(form, "下架為草稿");

    expect(markup).toContain("內容直播發布檢查");
    expect(markup).toContain("發布條件已完成");
    expect(markup).toContain("有效的報名表單");
    expect(unpublishButton?.props.value).toBe("draft");
    expect(unpublishButton?.props.disabled).toBe(false);
  });

  it("flushes the newest form payload before allowing a fast final submit", async () => {
    draftMocks.isCurrentFormSaved.mockReturnValue(false);
    draftMocks.saveNow.mockResolvedValueOnce({ draftId: "draft-2", revision: 4 });
    const form = renderForm();
    const requestSubmit = vi.fn();
    const draftIdControl = { value: "draft-1" };
    const revisionControl = { value: "3" };
    const formRef = formRefOf(form);
    formRef.current = {
      requestSubmit,
      elements: {
        namedItem: (name: string) => name === "liveDraftId" ? draftIdControl : revisionControl,
      },
    };
    const preventDefault = vi.fn();
    const previousButton = (globalThis as Record<string, unknown>).HTMLButtonElement;
    class SyntheticButton {
      name = "status";
      value = "scheduled";
      form: unknown = formRef.current;
      isConnected = true;
    }
    const submitter = new SyntheticButton();
    (globalThis as Record<string, unknown>).HTMLButtonElement = SyntheticButton;

    try {
      (form.props.onSubmit as (event: unknown) => void)({
        preventDefault,
        nativeEvent: { submitter },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(preventDefault).toHaveBeenCalledOnce();
      expect(draftMocks.saveNow).toHaveBeenCalledWith(0);
      expect(draftIdControl.value).toBe("draft-2");
      expect(revisionControl.value).toBe("4");
      expect(submitter.name).toBe("status");
      expect(submitter.value).toBe("scheduled");
      expect(requestSubmit).toHaveBeenCalledWith(submitter);
    } finally {
      if (previousButton === undefined) delete (globalThis as Record<string, unknown>).HTMLButtonElement;
      else (globalThis as Record<string, unknown>).HTMLButtonElement = previousButton;
    }
  });
});
