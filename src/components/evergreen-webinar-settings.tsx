import { updateEvergreenWebinarSettingsAction } from "@/app/actions/evergreen-webinar-actions";
import { EvergreenScheduleFields } from "@/components/evergreen-schedule-fields";
import { Card, Field, SelectField, SubmitButton } from "@/components/ui";
import { EVERGREEN_ERROR_MESSAGES } from "@/lib/evergreen-settings";

export type EvergreenWebinarSettingsValue = {
  isEvergreen: boolean;
  evergreenScheduleMode: "just_in_time" | "recurring_daily" | "on_demand";
  evergreenIntervalMinutes: 5 | 15 | 30;
  evergreenDailyTimes: string[];
  evergreenSessionStartAt: string;
  evergreenPitchAtSeconds: number | null;
  evergreenConsultationAtSeconds: number | null;
  evergreenPreviewEnabled: boolean;
  evergreenPreviewRate: 0.5 | 1 | 1.25 | 1.5 | 2;
};

export function EvergreenWebinarSettings({
  liveId,
  csrfToken,
  value,
  error,
  notice,
}: {
  liveId: string;
  csrfToken: string;
  value: EvergreenWebinarSettingsValue;
  error?: string;
  notice?: string;
}) {
  return (
    <Card className="mb-6">
      <form action={updateEvergreenWebinarSettingsAction} className="grid gap-4">
        <input type="hidden" name="_csrf" value={csrfToken} />
        <input type="hidden" name="liveId" value={liveId} />
        <div>
          <h2 className="text-lg font-semibold text-slate-950">常青線上講座設定</h2>
          <p className="mt-1 text-sm text-slate-600">沿用這場直播目前的來源影片；公開觀看永遠鎖定正常倍速。</p>
        </div>
        <div role="note" className="grid gap-1 rounded-md border border-blue-100 bg-blue-50/60 px-3 py-2 text-sm text-slate-700">
          <p><strong>公開觀看頁如何運作：</strong>啟用後，每位觀眾第一次進入觀看頁或線上講座感謝頁時，系統會依商家時區為他安排專屬場次，重新整理也不會改變；場次開始前顯示等候室倒數，開始後以正常倍速從場次進度播放，觀眾無法快轉或加速。</p>
          <ul className="list-disc pl-5 text-xs leading-5 text-slate-600">
            <li>即時入場：排入下一個整點間隔（例如每 15 分鐘的 :00、:15、:30、:45）；每日固定場次：排入進行中或下一個時段；隨選播放：從觀眾第一次進入時開始。</li>
            <li>優惠券、諮詢按鈕與互動腳本的商品聚焦、按鈕，只會在該觀眾的場次播放到設定秒數後才由伺服器送出。</li>
            <li>場次結束後依直播的「回放」設定開放回放；未開放時觀眾可自行安排下一場。每位觀眾的專屬場次與個人回放最多保留 7 天（未開放回放時為場次結束後 1 小時），之後再次進入會重新安排場次。</li>
            <li><strong>啟用後不再使用這場直播原本設定的開播時間（scheduledAt）</strong>：公開觀看頁、播放與漏斗都改依觀眾自己的場次；依開播時間排定的 LINE／Email 開播提醒不會寄出。課後 Email 通知改依觀眾自己的場次寄送：在同一個瀏覽器完成 Email 驗證並進入觀看頁的觀眾，會在自己的場次結束後依設定時間收到課後信；驗證與觀看不在同一個瀏覽器、或同一瀏覽器之後又報名其他場的報名者，常青期間不會收到；觀眾重新安排場次時，還沒寄出的課後信會延到新場次之後。有設定共用開場時間時，看過直播（有入場播放紀錄）的報名者會在共用場次結束後依設定時間收到，沒看過的不寄。常青場結束或改回草稿後，會依原開播時間補寄給還沒收過課後信、且看過直播的報名者；若要保留原場次的課後信，請先結束直播，或等課後信寄完再開啟常青。報名確認信的開播時間會改為觀眾的場次時間（未知時顯示「依你的觀看時段開始」）。</li>
            <li><strong>以下全場共用互動會停用</strong>：幸運抽獎、投票、空投限時紅包與限時快閃搶購不會出現在常青場次；觀看頁也不顯示「最新購買」跑馬燈，以免提前透露尚未揭露的商品。</li>
            <li>商品揭露只影響頁面呈現，不是購買授權；結帳仍由伺服器依商品與訂單規則檢查。</li>
            <li>觀眾端的標籤與一般直播相同（「即將直播」「直播中」，不另標預錄；見 D-47）。變更排程設定後，既有觀眾的場次會重新安排。</li>
          </ul>
        </div>
        {error ? <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{evergreenError(error)}</p> : null}
        {notice === "evergreen_saved" ? <p role="status" className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">常青線上講座設定已儲存。</p> : null}
        <label className="flex items-start gap-3 rounded-md border border-border p-3 text-sm text-slate-700">
          <input name="isEvergreen" type="checkbox" defaultChecked={value.isEvergreen} className="mt-1 size-4" />
          <span><span className="font-semibold">啟用常青線上講座</span><br /><span className="text-slate-500">停用時會清除常青排程與預覽控制，不影響原本直播資料。</span></span>
        </label>
        <EvergreenScheduleFields
          variant="full"
          value={{
            scheduleMode: value.evergreenScheduleMode,
            intervalMinutes: value.evergreenIntervalMinutes,
            dailyTimes: value.evergreenDailyTimes,
            sessionStartAt: value.evergreenSessionStartAt,
          }}
        />
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="優惠券出現秒數" name="evergreenPitchAtSeconds" type="number" min={0} defaultValue={value.evergreenPitchAtSeconds} />
          <Field label="諮詢按鈕出現秒數" name="evergreenConsultationAtSeconds" type="number" min={0} defaultValue={value.evergreenConsultationAtSeconds} />
        </div>
        <fieldset className="grid gap-3 rounded-md border border-blue-100 bg-blue-50/60 p-3">
          <legend className="px-1 text-sm font-medium text-slate-700">商家預覽</legend>
          <label className="flex items-center gap-2 text-sm text-slate-700"><input name="evergreenPreviewEnabled" type="checkbox" defaultChecked={value.evergreenPreviewEnabled} />啟用預覽模式</label>
          <SelectField label="預覽播放倍速（只影響商家預覽）" name="evergreenPreviewRate" defaultValue={String(value.evergreenPreviewRate)}>
            <option value="0.5">0.5×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option>
          </SelectField>
        </fieldset>
        <div><SubmitButton>儲存常青設定</SubmitButton></div>
      </form>
    </Card>
  );
}

function evergreenError(error: string) {
  return EVERGREEN_ERROR_MESSAGES[error] ?? EVERGREEN_ERROR_MESSAGES.invalid_evergreen_settings;
}
