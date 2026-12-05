import { Field, SelectField } from "@/components/ui";
import type { EvergreenIntervalValue, EvergreenScheduleModeValue } from "@/lib/evergreen-settings";

export type EvergreenScheduleFieldsValue = {
  scheduleMode: EvergreenScheduleModeValue;
  intervalMinutes: EvergreenIntervalValue;
  dailyTimes: string[];
  /** Merchant-timezone `datetime-local` text; only used by the full variant. */
  sessionStartAt?: string;
};

/**
 * The schedule controls of an evergreen webinar, shared by the settings form
 * on the edit page (`full`) and the Live Studio's content step (`minimal`,
 * which leaves the shared anchor to the edit page). Uncontrolled: the controls
 * keep the names the settings Server Action and the Studio draft read.
 */
export function EvergreenScheduleFields({ value, variant }: { value: EvergreenScheduleFieldsValue; variant: "full" | "minimal" }) {
  const full = variant === "full";
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        <SelectField label="開播模式" name="evergreenScheduleMode" defaultValue={value.scheduleMode}>
          <option value="just_in_time">即時入場（依間隔湊場）</option>
          <option value="recurring_daily">每日固定場次</option>
          <option value="on_demand">隨選播放</option>
        </SelectField>
        <SelectField label="即時入場間隔" name="evergreenIntervalMinutes" defaultValue={String(value.intervalMinutes)}>
          <option value="5">每 5 分鐘</option>
          <option value="15">每 15 分鐘</option>
          <option value="30">每 30 分鐘</option>
        </SelectField>
        {full ? (
          <Field label="可選排程錨點（商家時區）" name="evergreenSessionStartAt" type="datetime-local" defaultValue={value.sessionStartAt ?? ""} />
        ) : null}
      </div>
      {full ? (
        <p className="-mt-2 text-xs text-slate-500">設定排程錨點後，所有觀眾共用這一個開場時間（取代上方開播模式）；留空則依開播模式為每位觀眾安排場次。</p>
      ) : null}
      <fieldset className="grid gap-2 rounded-md border border-border p-3">
        <legend className="px-1 text-sm font-medium text-slate-700">每日固定場次</legend>
        <p className="text-xs text-slate-500">只在「每日固定場次」使用；最多可設定 4 個時段。</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Field key={index} label={`場次 ${index + 1}`} name="evergreenDailyTimes" type="time" defaultValue={value.dailyTimes[index] ?? ""} />
          ))}
        </div>
      </fieldset>
    </>
  );
}
