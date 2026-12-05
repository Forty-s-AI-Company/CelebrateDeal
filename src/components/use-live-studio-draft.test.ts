import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyLiveStudioDraft, type LiveStudioDraftEnvelope } from "@/lib/live-studio-draft";
import { LiveStudioDraftClientError } from "@/lib/live-studio-draft-client";
import {
  handleLiveStudioDraftBeforeUnload,
  LiveStudioDraftSaveQueue,
  useLiveStudioDraft,
  type LiveStudioDraftSaveState,
  type LiveStudioDraftSaveStatus,
} from "./use-live-studio-draft";

type HookEffect = () => void | (() => void);
type HookHarnessRuntime = {
  effects: HookEffect[];
  refs: Array<{ current: unknown }>;
  refIndex: number;
  states: unknown[];
  stateIndex: number;
  stateInitialized: boolean[];
};

const reactHookHarness = vi.hoisted(() => {
  let runtime: HookHarnessRuntime | null = null;
  return {
    setRuntime(nextRuntime: HookHarnessRuntime) {
      runtime = nextRuntime;
    },
    clearRuntime() {
      runtime = null;
    },
    useCallback<T>(callback: T) {
      return callback;
    },
    useEffect(effect: HookEffect) {
      if (!runtime) throw new Error("Hook runtime is not active.");
      runtime.effects.push(effect);
    },
    useRef<T>(initialValue: T) {
      if (!runtime) throw new Error("Hook runtime is not active.");
      const ref = runtime.refs[runtime.refIndex] ?? { current: initialValue };
      runtime.refs[runtime.refIndex] = ref;
      runtime.refIndex += 1;
      return ref as { current: T };
    },
    useState<T>(initialValue: T | (() => T)) {
      if (!runtime) throw new Error("Hook runtime is not active.");
      const stateIndex = runtime.stateIndex;
      runtime.stateIndex += 1;
      if (!runtime.stateInitialized[stateIndex]) {
        runtime.states[stateIndex] = typeof initialValue === "function"
          ? (initialValue as () => T)()
          : initialValue;
        runtime.stateInitialized[stateIndex] = true;
      }
      const setState = (nextState: T | ((currentState: T) => T)) => {
        if (!runtime) return;
        const currentState = runtime.states[stateIndex] as T;
        runtime.states[stateIndex] = typeof nextState === "function"
          ? (nextState as (currentState: T) => T)(currentState)
          : nextState;
      };
      return [runtime.states[stateIndex] as T, setState] as const;
    },
  };
});

vi.mock("react", () => ({
  useCallback: reactHookHarness.useCallback,
  useEffect: reactHookHarness.useEffect,
  useRef: reactHookHarness.useRef,
  useState: reactHookHarness.useState,
}));

const liveDraftClientMock = vi.hoisted(() => {
  class MockLiveStudioDraftClientError extends Error {
    constructor(public readonly code: string) {
      super(`Live Studio draft request failed (${code}).`);
      this.name = "LiveStudioDraftClientError";
    }
  }

  return {
    LiveStudioDraftClientError: MockLiveStudioDraftClientError,
    serializeLiveStudioDraft: vi.fn((_form: HTMLFormElement, activeStep: number) => ({ flowVersion: 3, activeStep })),
    saveLiveStudioDraft: vi.fn(async ({ draftId, revision, payload }: {
      draftId: string;
      revision: number | null;
      payload: unknown;
    }) => ({
      id: draftId || "draft-1",
      revision: (revision ?? 0) + 1,
      updatedAt: "2026-08-15T00:00:00.000Z",
      payload,
    })),
  };
});

vi.mock("@/lib/live-studio-draft-client", () => liveDraftClientMock);

function LiveStudioDraftHarness(initialDraft?: LiveStudioDraftEnvelope, activeStep = 0) {
  const runtime: HookHarnessRuntime = {
    effects: [],
    refs: [],
    refIndex: 0,
    states: [],
    stateIndex: 0,
    stateInitialized: [],
  };
  const formRef = { current: {} as HTMLFormElement };
  reactHookHarness.setRuntime(runtime);
  const result = useLiveStudioDraft({
    activeStep,
    csrfToken: "csrf-token",
    formRef,
    initialDraft,
    liveId: "live-1",
  });
  const cleanups = runtime.effects
    .map((effect) => effect())
    .filter((cleanup): cleanup is () => void => typeof cleanup === "function");

  return {
    result,
    unmount() {
      [...cleanups].reverse().forEach((cleanup) => cleanup());
      reactHookHarness.clearRuntime();
    },
  };
}

function createWindowListenerMock() {
  type Listener = (event: BeforeUnloadEvent) => void;
  const listeners = new Map<string, Set<Listener>>();
  const addEventListener = vi.fn((type: string, listener: Listener) => {
    const registered = listeners.get(type) ?? new Set<Listener>();
    registered.add(listener);
    listeners.set(type, registered);
  });
  const removeEventListener = vi.fn((type: string, listener: Listener) => {
    listeners.get(type)?.delete(listener);
  });
  const dispatchEvent = vi.fn((event: Event) => {
    for (const listener of listeners.get(event.type) ?? []) {
      listener(event as unknown as BeforeUnloadEvent);
    }
    return true;
  });
  const windowMock = { addEventListener, removeEventListener, dispatchEvent } as unknown as Window;
  vi.stubGlobal("window", windowMock);
  return { addEventListener, removeEventListener, dispatchEvent };
}

function createBeforeUnloadEvent() {
  return {
    type: "beforeunload",
    preventDefault: vi.fn(),
    returnValue: "initial",
  } as unknown as BeforeUnloadEvent;
}

afterEach(() => {
  reactHookHarness.clearRuntime();
  vi.unstubAllGlobals();
});

function envelope(
  id: string,
  revision: number,
  payload = emptyLiveStudioDraft(),
): LiveStudioDraftEnvelope {
  return {
    id,
    revision,
    payload,
    updatedAt: `2026-08-08T01:0${revision}:00.000Z`,
  };
}

describe("LiveStudioDraftSaveQueue", () => {
  it("never aborts an in-flight revision and saves the newest queued payload next", async () => {
    let resolveFirst: ((value: LiveStudioDraftEnvelope) => void) | undefined;
    let resolveSecond: ((value: LiveStudioDraftEnvelope) => void) | undefined;
    const firstSave = new Promise<LiveStudioDraftEnvelope>((resolve) => { resolveFirst = resolve; });
    const secondSave = new Promise<LiveStudioDraftEnvelope>((resolve) => { resolveSecond = resolve; });
    const save = vi.fn().mockReturnValueOnce(firstSave).mockReturnValueOnce(secondSave);
    const transitions: LiveStudioDraftSaveState[] = [];
    const queue = new LiveStudioDraftSaveQueue({
      liveId: "",
      save,
      onTransition: (state) => transitions.push(state),
    });
    const firstPayload = { ...emptyLiveStudioDraft(), title: "第一版" };
    const newestPayload = { ...emptyLiveStudioDraft(), title: "第二版" };
    queue.enqueue(firstPayload);
    await Promise.resolve();
    queue.markDirty(newestPayload);
    const completed = queue.flush(newestPayload);
    resolveFirst?.(envelope("draft-1", 1, firstPayload));
    await Promise.resolve();

    expect(save).toHaveBeenCalledTimes(2);
    expect(transitions.some((state) => state.status === "saved")).toBe(false);
    expect(transitions.at(-1)).toMatchObject({ status: "saving", draftId: "draft-1", revision: 1 });
    expect(save).toHaveBeenNthCalledWith(1, expect.objectContaining({ draftId: "", revision: null, payload: firstPayload }));
    expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ draftId: "draft-1", revision: 1, payload: newestPayload }));

    resolveSecond?.(envelope("draft-1", 2, newestPayload));
    await expect(completed).resolves.toBe(true);
    expect(transitions.at(-1)).toMatchObject({ status: "saved", draftId: "draft-1", revision: 2 });
    expect(queue.currentClaim()).toEqual({ draftId: "draft-1", revision: 2 });
    expect(queue.matches(newestPayload)).toBe(true);
    expect(queue.matches(firstPayload)).toBe(false);
  });

  it("saves the 常青自動場 schedule with the payload and treats a legacy draft without it as saved", async () => {
    const legacy = { ...emptyLiveStudioDraft(), title: "舊草稿" };
    expect(legacy).not.toHaveProperty("evergreen");
    const withEvergreen = { ...legacy, evergreen: { scheduleMode: "recurring_daily" as const, intervalMinutes: 30 as const, dailyTimes: ["10:00"] } };
    const save = vi.fn().mockResolvedValue(envelope("draft-eg", 2, withEvergreen));
    const queue = new LiveStudioDraftSaveQueue({ liveId: "", initialDraft: envelope("draft-eg", 1, legacy), save, onTransition: vi.fn() });
    // The restored legacy draft is its own saved snapshot: nothing is dirty yet.
    expect(queue.matches(legacy)).toBe(true);
    expect(queue.matches(withEvergreen)).toBe(false);

    await queue.flush(withEvergreen);

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft-eg", revision: 1, payload: withEvergreen }));
    expect(queue.matches(withEvergreen)).toBe(true);
    expect(queue.currentClaim()).toEqual({ draftId: "draft-eg", revision: 2 });
  });

  it("surfaces the server's slug-taken report from each save and clears it when the address is free again", async () => {
    const takenPayload = { ...emptyLiveStudioDraft(), slug: "taken" };
    const freePayload = { ...emptyLiveStudioDraft(), slug: "free" };
    const save = vi.fn()
      .mockResolvedValueOnce({ ...envelope("draft-1", 1, takenPayload), slugTaken: true })
      .mockResolvedValueOnce({ ...envelope("draft-1", 2, freePayload), slugTaken: false });
    const transitions: LiveStudioDraftSaveState[] = [];
    const queue = new LiveStudioDraftSaveQueue({ liveId: "", save, onTransition: (state) => transitions.push(state) });

    await queue.flush(takenPayload);
    expect(transitions.at(-1)).toMatchObject({ status: "saved", slugTaken: true });

    await queue.flush(freePayload);
    expect(transitions.at(-1)).toMatchObject({ status: "saved", slugTaken: false, slugCheckFailed: false });
  });

  it("reports when the server could not check the address", async () => {
    const payload = { ...emptyLiveStudioDraft(), slug: "x" };
    const save = vi.fn().mockResolvedValue({ ...envelope("draft-1", 1, payload), slugTaken: false, slugCheckFailed: true });
    const transitions: LiveStudioDraftSaveState[] = [];
    const queue = new LiveStudioDraftSaveQueue({ liveId: "", save, onTransition: (state) => transitions.push(state) });
    await queue.flush(payload);
    expect(transitions.at(-1)).toMatchObject({ status: "saved", slugCheckFailed: true });
  });

  it("keeps dirty when a newer local payload is scheduled before the debounce flush", async () => {
    let resolveFirst: ((value: LiveStudioDraftEnvelope) => void) | undefined;
    const firstSave = new Promise<LiveStudioDraftEnvelope>((resolve) => { resolveFirst = resolve; });
    const firstPayload = { ...emptyLiveStudioDraft(), title: "第一版" };
    const newestPayload = { ...emptyLiveStudioDraft(), title: "第二版" };
    const save = vi.fn()
      .mockReturnValueOnce(firstSave)
      .mockResolvedValueOnce(envelope("draft-1", 2, newestPayload));
    const transitions: LiveStudioDraftSaveState[] = [];
    const queue = new LiveStudioDraftSaveQueue({
      liveId: "",
      save,
      onTransition: (state) => transitions.push(state),
    });

    const firstDrain = queue.flush(firstPayload);
    await Promise.resolve();
    queue.markDirty(newestPayload);
    resolveFirst?.(envelope("draft-1", 1, firstPayload));

    await expect(firstDrain).resolves.toBe(true);
    expect(transitions.at(-1)).toMatchObject({ status: "dirty", draftId: "draft-1", revision: 1 });
    expect(queue.matches(firstPayload)).toBe(false);
    expect(queue.matches(newestPayload)).toBe(false);

    await expect(queue.flush(newestPayload)).resolves.toBe(true);
    expect(transitions.at(-1)).toMatchObject({ status: "saved", draftId: "draft-1", revision: 2 });
    expect(queue.matches(newestPayload)).toBe(true);
  });

  it("matches only the latest local payload after that payload is saved", async () => {
    const firstPayload = { ...emptyLiveStudioDraft(), title: "第一版" };
    const newestPayload = { ...emptyLiveStudioDraft(), title: "第二版" };
    const save = vi.fn().mockResolvedValue(envelope("draft-1", 2, newestPayload));
    const queue = new LiveStudioDraftSaveQueue({
      liveId: "",
      initialDraft: envelope("draft-1", 1, firstPayload),
      save,
      onTransition: vi.fn(),
    });

    queue.markDirty(newestPayload);
    expect(queue.matches(firstPayload)).toBe(false);
    expect(queue.matches(newestPayload)).toBe(false);

    await expect(queue.flush(newestPayload)).resolves.toBe(true);
    expect(queue.matches(firstPayload)).toBe(false);
    expect(queue.matches(newestPayload)).toBe(true);
  });

  it("never treats a draft whose stored row is in an older shape as saved", async () => {
    const payload = { ...emptyLiveStudioDraft(), title: "八步草稿轉換" };
    const save = vi.fn().mockResolvedValue(envelope("draft-1", 5, payload));
    const current = new LiveStudioDraftSaveQueue({ liveId: "", initialDraft: envelope("draft-1", 4, payload), save, onTransition: vi.fn() });
    const outdated = new LiveStudioDraftSaveQueue({
      liveId: "",
      initialDraft: { ...envelope("draft-1", 4, payload), storedPayloadOutdated: true },
      save,
      onTransition: vi.fn(),
    });

    expect(current.matches(payload)).toBe(true);
    expect(outdated.matches(payload)).toBe(false);
    expect(outdated.currentClaim()).toEqual({ draftId: "draft-1", revision: 4 });

    await expect(outdated.flush(payload)).resolves.toBe(true);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft-1", revision: 4, payload }));
    expect(outdated.matches(payload)).toBe(true);
  });

  it("locks after an optimistic conflict instead of overwriting or retrying", async () => {
    const save = vi.fn().mockRejectedValue(new LiveStudioDraftClientError("draft_conflict"));
    const transitions: LiveStudioDraftSaveState[] = [];
    const queue = new LiveStudioDraftSaveQueue({
      liveId: "live-1",
      initialDraft: envelope("draft-1", 3),
      save,
      onTransition: (state) => transitions.push(state),
    });

    await expect(queue.flush(emptyLiveStudioDraft())).resolves.toBe(false);
    await expect(queue.flush({ ...emptyLiveStudioDraft(), title: "不可覆蓋" })).resolves.toBe(false);

    expect(save).toHaveBeenCalledOnce();
    expect(transitions.at(-1)).toMatchObject({ status: "conflict", revision: 3 });
    expect(queue.currentClaim()).toEqual({ draftId: "draft-1", revision: 3 });
  });

  it("allows an explicit retry after a transient network failure", async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(new LiveStudioDraftClientError("network_error"))
      .mockResolvedValueOnce(envelope("draft-1", 1));
    const queue = new LiveStudioDraftSaveQueue({ liveId: "", save, onTransition: vi.fn() });

    await expect(queue.flush(emptyLiveStudioDraft())).resolves.toBe(false);
    await expect(queue.flush({ ...emptyLiveStudioDraft(), title: "重試" })).resolves.toBe(true);

    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe("Live Studio draft beforeunload guard", () => {
  const blockingStatuses: LiveStudioDraftSaveStatus[] = ["dirty", "saving", "error", "conflict"];
  const safeStatuses: LiveStudioDraftSaveStatus[] = ["idle", "saved"];

  it.each(blockingStatuses)("blocks navigation while status is %s", (status) => {
    const preventDefault = vi.fn();
    const event = { preventDefault, returnValue: "initial" } as unknown as BeforeUnloadEvent;

    handleLiveStudioDraftBeforeUnload(event, status);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(event.returnValue).toBe("");
  });

  it.each(safeStatuses)("does not block navigation while status is %s", (status) => {
    const preventDefault = vi.fn();
    const event = { preventDefault, returnValue: "initial" } as unknown as BeforeUnloadEvent;

    handleLiveStudioDraftBeforeUnload(event, status);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(event.returnValue).toBe("initial");
  });
});

describe("Live Studio draft hook beforeunload lifecycle", () => {
  it("serializes autosave with the canonical v3 active step", () => {
    createWindowListenerMock();
    const hook = LiveStudioDraftHarness(undefined, 3);

    hook.result.scheduleSave();

    expect(liveDraftClientMock.serializeLiveStudioDraft).toHaveBeenCalledWith(expect.any(Object), 3);
    hook.unmount();
  });
  it("registers the listener, blocks dirty dispatch, and removes it on unmount", () => {
    const browser = createWindowListenerMock();
    const hook = LiveStudioDraftHarness();

    expect(browser.addEventListener).toHaveBeenCalledWith("beforeunload", expect.any(Function));

    hook.result.scheduleSave();
    const dirtyEvent = createBeforeUnloadEvent();
    browser.dispatchEvent(dirtyEvent as unknown as Event);

    expect(dirtyEvent.preventDefault).toHaveBeenCalledOnce();
    expect(dirtyEvent.returnValue).toBe("");

    hook.unmount();
    expect(browser.removeEventListener).toHaveBeenCalledWith(
      "beforeunload",
      browser.addEventListener.mock.calls[0][1],
    );

    const afterUnmountEvent = createBeforeUnloadEvent();
    browser.dispatchEvent(afterUnmountEvent as unknown as Event);
    expect(afterUnmountEvent.preventDefault).not.toHaveBeenCalled();
    expect(afterUnmountEvent.returnValue).toBe("initial");
  });

  it("does not block after the hook transitions from dirty to saved", async () => {
    const browser = createWindowListenerMock();
    const hook = LiveStudioDraftHarness();

    hook.result.scheduleSave();
    const dirtyEvent = createBeforeUnloadEvent();
    browser.dispatchEvent(dirtyEvent as unknown as Event);
    expect(dirtyEvent.preventDefault).toHaveBeenCalledOnce();

    await expect(hook.result.saveNow()).resolves.toEqual({ draftId: "draft-1", revision: 1 });

    const savedEvent = createBeforeUnloadEvent();
    browser.dispatchEvent(savedEvent as unknown as Event);
    expect(savedEvent.preventDefault).not.toHaveBeenCalled();
    expect(savedEvent.returnValue).toBe("initial");

    hook.unmount();
  });
});

describe("Live Studio draft hook flush when leaving", () => {
  beforeEach(() => {
    liveDraftClientMock.saveLiveStudioDraft.mockClear();
    liveDraftClientMock.serializeLiveStudioDraft.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    liveDraftClientMock.saveLiveStudioDraft.mockClear();
    liveDraftClientMock.serializeLiveStudioDraft.mockClear();
  });

  it("saves the debounced edit once when the studio unmounts before the timer fires", async () => {
    vi.useFakeTimers();
    createWindowListenerMock();
    const hook = LiveStudioDraftHarness(undefined, 2);

    hook.result.scheduleSave();
    expect(liveDraftClientMock.saveLiveStudioDraft).not.toHaveBeenCalled();
    hook.unmount();

    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledWith(expect.objectContaining({
      draftId: "",
      revision: null,
      payload: { flowVersion: 3, activeStep: 2 },
    }));
    expect(liveDraftClientMock.saveLiveStudioDraft.mock.calls[0]?.[0]).not.toHaveProperty("keepalive");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
  });

  it("does not save on unmount when no edit is waiting for the debounce", () => {
    vi.useFakeTimers();
    createWindowListenerMock();
    const hook = LiveStudioDraftHarness();

    hook.unmount();

    expect(liveDraftClientMock.saveLiveStudioDraft).not.toHaveBeenCalled();
  });

  it("does not save the same edit twice when the debounce already started it", async () => {
    vi.useFakeTimers();
    createWindowListenerMock();
    const hook = LiveStudioDraftHarness();

    hook.result.scheduleSave();
    await vi.advanceTimersByTimeAsync(700);
    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
    hook.unmount();

    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
  });

  it("flushes the debounced edit with keepalive when the page is hidden", () => {
    vi.useFakeTimers();
    const browser = createWindowListenerMock();
    const hook = LiveStudioDraftHarness(undefined, 1);

    hook.result.scheduleSave();
    browser.dispatchEvent({ type: "pagehide" } as Event);

    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledWith(expect.objectContaining({
      keepalive: true,
      payload: { flowVersion: 3, activeStep: 1 },
    }));
    hook.unmount();
    expect(liveDraftClientMock.saveLiveStudioDraft).toHaveBeenCalledOnce();
    expect(browser.removeEventListener).toHaveBeenCalledWith("pagehide", expect.any(Function));
  });
});

describe("LiveStudioDraftSaveQueue keepMine (B07-20)", () => {
  it("stays locked until the user keeps their version, then overwrites exactly once", async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(new LiveStudioDraftClientError("draft_conflict"))
      .mockResolvedValue(envelope("draft-1", 5));
    const queue = new LiveStudioDraftSaveQueue({ liveId: "live-1", initialDraft: envelope("draft-1", 3), save, onTransition: vi.fn() });
    const mine = { ...emptyLiveStudioDraft(), title: "我的版本" };

    await expect(queue.flush(mine)).resolves.toBe(false);
    await expect(queue.flush(mine)).resolves.toBe(false);
    expect(save).toHaveBeenCalledOnce();

    await expect(queue.keepMine(mine)).resolves.toBe(true);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3, overwrite: true, payload: mine }));

    await expect(queue.flush({ ...mine, title: "之後" })).resolves.toBe(true);
    expect(save.mock.calls.at(-1)?.[0]).not.toHaveProperty("overwrite");
  });

  it("does nothing when there is no conflict", async () => {
    const save = vi.fn();
    const queue = new LiveStudioDraftSaveQueue({ liveId: "", save, onTransition: vi.fn() });
    await expect(queue.keepMine(emptyLiveStudioDraft())).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
  });
});
