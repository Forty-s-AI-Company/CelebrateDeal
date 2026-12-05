"use client";

import { useId, useState } from "react";
import { EvergreenScheduleFields } from "@/components/evergreen-schedule-fields";
import {
  getEvergreenWizardReadiness,
  type EvergreenIntervalValue,
  type EvergreenScheduleModeValue,
  type EvergreenWizardReadiness,
  type EvergreenWizardRequirementCode,
} from "@/lib/evergreen-settings";
import type { EvergreenDraft } from "@/lib/live-studio-draft";
import type { WaitingVideoOptionFields } from "@/lib/live-waiting-video";

/** What the Studio needs from the switch and the schedule controls to judge the checklist. */
export type LiveEvergreenFieldState = {
  enabled: boolean;
  scheduleMode: EvergreenScheduleModeValue;
  intervalMinutes: EvergreenIntervalValue;
  dailyTimes: string[];
};

const DEFAULT_EVERGREEN_DRAFT: EvergreenDraft = { scheduleMode: "just_in_time", intervalMinutes: 15, dailyTimes: [] };

/** Checklist copy and the control each unmet condition sends the merchant back to. */
export const evergreenRequirementCopy: Record<EvergreenWizardRequirementCode, { label: string; action: string; focus: string }> = {
  vod: { label: "播放方式為預錄影片", action: "前往播放方式", focus: '[name="streamMode"]' },
  video: { label: "已選擇要自動播放的來源影片", action: "前往影片", focus: '[name="videoId"]' },
  duration: { label: "來源影片長度已確認（1 秒到 24 小時）；剛上傳的影片處理完成後，重新整理頁面即可", action: "前往影片", focus: '[name="videoId"]' },
  single_session: { label: "沒有使用指定場次", action: "前往場次設定", focus: 'input[name="sessionMode"][value="single"]' },
  daily_times: { label: "「每日固定場次」至少填一個時段", action: "前往時段", focus: '[name="evergreenDailyTimes"]' },
};

/**
 * Why the switch cannot be turned on yet, in the order the merchant fixes
 * them. The server repeats every check when the Live is created.
 */
export function evergreenSwitchBlockedReason(input: { streamMode: string; videoId: string; fixedSessions: boolean }) {
  if (input.fixedSessions) return "已設定指定場次；常青自動場讓每位觀眾依自己的時間看，不能和指定場次一起使用。請先把場次改回單一開播時間。";
  if (input.streamMode !== "vod") return "常青自動場只適用預錄影片；請先把播放方式改成預錄影片。";
  if (!input.videoId) return "請先在上方選擇要自動播放的預錄影片。";
  return "";
}

export type LiveEvergreenFieldOptions = {
  state: LiveEvergreenFieldState;
  /** Non-empty while the switch cannot be turned on; an already-on switch can always be turned off. */
  blockedReason: string;
  onEnabledChange: (enabled: boolean) => void;
  onFieldsChange: (state: LiveEvergreenFieldState) => void;
};

/**
 * The Studio's 常青自動場 state: only a new Live offers it (an existing Live
 * edits it on its edit page), and its checklist follows the Studio's current
 * playback choices.
 */
export function useLiveEvergreen(input: {
  creating: boolean;
  initial: EvergreenDraft | undefined;
  streamMode: string;
  videoId: string;
  videos: Array<{ id: string }>;
  sessionMode: string;
}) {
  const [state, setState] = useState<LiveEvergreenFieldState>(() => ({
    enabled: Boolean(input.initial),
    ...(input.initial ?? DEFAULT_EVERGREEN_DRAFT),
  }));
  const video = input.videos.find((candidate) => candidate.id === input.videoId) as WaitingVideoOptionFields | undefined;
  const fixedSessions = input.sessionMode === "fixed_sessions";
  const readiness = getEvergreenWizardReadiness({
    enabled: input.creating && state.enabled,
    streamMode: input.streamMode,
    videoId: input.videoId,
    videoDurationSec: video?.durationSec,
    sessionMode: input.sessionMode,
    scheduleMode: state.scheduleMode,
    dailyTimes: state.dailyTimes,
  });
  const fieldOptions: LiveEvergreenFieldOptions | null = input.creating
    ? {
        state,
        blockedReason: evergreenSwitchBlockedReason({ streamMode: input.streamMode, videoId: input.videoId, fixedSessions }),
        onEnabledChange: (enabled) => setState((current) => ({ ...current, enabled })),
        onFieldsChange: setState,
      }
    : null;
  return { readiness, fieldOptions };
}

function readState(container: HTMLElement): LiveEvergreenFieldState {
  const mode = container.querySelector<HTMLSelectElement>('[name="evergreenScheduleMode"]')?.value;
  const interval = Number(container.querySelector<HTMLSelectElement>('[name="evergreenIntervalMinutes"]')?.value);
  const dailyTimes = [...container.querySelectorAll<HTMLInputElement>('[name="evergreenDailyTimes"]')]
    .map((control) => control.value.trim())
    .filter(Boolean);
  return {
    enabled: true,
    scheduleMode: mode === "recurring_daily" || mode === "on_demand" ? mode : "just_in_time",
    intervalMinutes: interval === 5 || interval === 30 ? interval : 15,
    dailyTimes,
  };
}

/**
 * 常青自動場 switch of the Studio's content step: off by default; once on, the
 * same schedule fields as the edit page's settings (minimal variant).
 * Preview speed, the shared anchor and offer timing stay on the edit page.
 */
export function LiveEvergreenField({ state, blockedReason, onEnabledChange, onFieldsChange }: LiveEvergreenFieldOptions) {
  const reasonId = useId();
  const disabled = !state.enabled && blockedReason !== "";
  return (
    <div className="grid gap-3 rounded-md border border-border p-3" data-testid="live-evergreen-field">
      <label className="flex items-start gap-3 text-sm text-slate-700">
        <input
          name="isEvergreen"
          type="checkbox"
          checked={state.enabled}
          disabled={disabled}
          aria-describedby={disabled ? reasonId : undefined}
          onChange={(event) => onEnabledChange(event.target.checked)}
          className="mt-1 size-4"
        />
        <span>
          <span className="font-semibold">常青自動場</span>
          <br />
          <span className="text-slate-500">每位觀眾第一次進入時，系統依下方設定為他安排專屬場次並自動播放；不用每場手動開播。</span>
        </span>
      </label>
      {disabled ? <p id={reasonId} data-testid="live-evergreen-blocked" className="text-xs font-medium text-amber-800">{blockedReason}</p> : null}
      {state.enabled ? (
        // The latest values seed the uncontrolled controls, so turning the switch off and on again keeps them.
        <div className="grid gap-4" onChange={(event) => onFieldsChange(readState(event.currentTarget))}>
          <EvergreenScheduleFields
            variant="minimal"
            value={{ scheduleMode: state.scheduleMode, intervalMinutes: state.intervalMinutes, dailyTimes: state.dailyTimes }}
          />
          <p className="text-xs text-slate-500">啟用後不再使用上方的開播時間；優惠券與諮詢按鈕出現秒數、商家預覽等進階設定，建立後可在直播的編輯頁調整。</p>
        </div>
      ) : null}
    </div>
  );
}

/** 發布 step: the conditions an enabled 常青自動場 needs before the Live can be created. */
export function EvergreenReadinessSection({
  readiness,
  onFix,
}: {
  readiness: EvergreenWizardReadiness;
  onFix: (code: EvergreenWizardRequirementCode) => void;
}) {
  if (!readiness.enabled) return null;
  return (
    <section
      aria-labelledby="live-evergreen-readiness-title"
      aria-live="polite"
      data-testid="live-evergreen-readiness"
      className={`rounded-xl border p-4 ${readiness.ready ? "border-emerald-200 bg-emerald-50" : "border-amber-200 bg-amber-50"}`}
    >
      <h3 id="live-evergreen-readiness-title" className="font-semibold text-slate-950">常青自動場發布檢查</h3>
      <p className="mt-1 text-sm text-slate-600">已開啟常青自動場；建立前需要滿足以下條件，系統送出時還會再檢查一次。</p>
      <p className={`mt-3 text-sm font-semibold ${readiness.ready ? "text-emerald-800" : "text-amber-900"}`}>
        {readiness.ready ? "常青自動場條件已完成" : `還有 ${readiness.blockers.length} 項需要完成`}
      </p>
      <ul className="mt-3 grid gap-2">
        {readiness.requirements.map((requirement) => {
          const copy = evergreenRequirementCopy[requirement.code];
          return (
            <li key={requirement.code} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-white/80 px-3 py-2 text-sm">
              <span className={requirement.ready ? "font-medium text-emerald-800" : "font-medium text-amber-950"}>
                {requirement.ready ? "已完成" : "待完成"} · {copy.label}
              </span>
              {!requirement.ready ? (
                <button type="button" onClick={() => onFix(requirement.code)} className="min-h-9 rounded-md border border-amber-300 bg-white px-3 font-semibold text-amber-900">
                  {copy.action}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
