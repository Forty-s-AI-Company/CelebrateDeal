"use client";

import { useEffect, useRef, useState } from "react";
import { liveSlugFromTitle, randomLiveSlugSuffix, slugBaseFromTitle } from "@/lib/live-slug";

/**
 * 網址欄位的「自動帶入」邏輯（直播、商品、報名表共用）：
 * 在使用者自己改過網址之前，網址會跟著名稱或標題自動產生；改過之後就不再覆蓋。
 * 欄位的值由呼叫端持有；自動產生新值時呼叫 `onAutoValue`。
 * 網址是否重複仍由伺服器檢查，這裡只負責輸入輔助。
 */
export function useSlugAutoFill({
  source,
  value,
  initialTouched,
  fallbackBase,
  onAutoValue,
}: {
  source: string;
  value: string;
  /** 已有網址（編輯既有資料）時為 true，不會自動覆蓋。 */
  initialTouched: boolean;
  fallbackBase: string;
  onAutoValue: (next: string) => void;
}) {
  const [touched, setTouched] = useState(initialTouched);
  const suffixRef = useRef("");
  const valueRef = useRef(value);
  const onAutoValueRef = useRef(onAutoValue);

  useEffect(() => {
    valueRef.current = value;
    onAutoValueRef.current = onAutoValue;
  });

  useEffect(() => {
    if (touched) return;
    if (!suffixRef.current) suffixRef.current = randomLiveSlugSuffix();
    const next = source.trim() ? liveSlugFromTitle(source, suffixRef.current, fallbackBase) : "";
    if (next === valueRef.current) return;
    valueRef.current = next;
    onAutoValueRef.current(next);
  }, [source, touched, fallbackBase]);

  return {
    touched,
    markTouched: () => setTouched(true),
    /** 名稱沒有英數字（例如全是中文），網址退回了通用代稱。 */
    usedFallback: !touched && source.trim() !== "" && slugBaseFromTitle(source) === "",
  };
}
