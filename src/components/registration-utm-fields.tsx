"use client";

import { useEffect } from "react";
import { captureRegistrationUtm } from "@/lib/registration-utm-client";
import { REGISTRATION_UTM_NATIVE_FIELDS, type RegistrationUtmKey } from "@/lib/registration-utm";

/** 原生 POST（不經 JavaScript 送出）的表單用：把進站記下的 UTM 放進隱藏欄位，伺服器端同樣會驗證。 */
export function RegistrationUtmFields() {
  // 隱藏欄位不受 React 控制：掛載後直接寫入 DOM，避免伺服器端與瀏覽器首次繪製不一致。
  // 注意：React 重新繪製時會把 defaultValue 寫回空字串，靠每次繪製都產生新的 ref 函式才會重新填值；
  // 不要把 fill 包進 useCallback／useMemo，否則重新繪製後欄位會被清空。
  // 沒有 JS（或尚未 hydrate）就送出時這些欄位是空的，不會帶 UTM。
  const fill = (key: RegistrationUtmKey) => (node: HTMLInputElement | null) => {
    if (node) node.value = captureRegistrationUtm()?.[key] ?? "";
  };
  return <>{REGISTRATION_UTM_NATIVE_FIELDS.map(([key, name]) => <input key={name} type="hidden" name={name} defaultValue="" ref={fill(key)} />)}</>;
}

/** 放在公開頁面上，進站時就記下 UTM，之後換頁再報名也不會遺失。 */
export function RegistrationUtmCapture() {
  useEffect(() => { captureRegistrationUtm(); }, []);
  return null;
}
