import { normalizeRegistrationUtm, type RegistrationUtm, REGISTRATION_UTM_KEYS } from "@/lib/registration-utm";

const STORAGE_KEY = "celebratedeal_utm";

/** 只讀網址上的 `utm_*`；同一個鍵重複出現時視為無效，與其他歸因參數的規則一致。 */
export function utmFromSearch(search: string): RegistrationUtm | undefined {
  const query = new URLSearchParams(search);
  const found: Record<string, string> = {};
  for (const key of REGISTRATION_UTM_KEYS) {
    const values = query.getAll(`utm_${key}`);
    if (values.length === 1) found[key] = values[0];
  }
  return normalizeRegistrationUtm(found);
}

function readStored(): RegistrationUtm | undefined {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    return raw ? normalizeRegistrationUtm(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/** 進站時記下網址上的 UTM（換頁後仍可帶到報名）；網址沒有 UTM 時保留先前記下的。 */
export function captureRegistrationUtm(): RegistrationUtm | undefined {
  if (typeof window === "undefined") return undefined;
  const fromUrl = utmFromSearch(window.location.search);
  if (!fromUrl) return readStored();
  try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(fromUrl)); } catch { /* 隱私模式或儲存空間停用時，只用目前網址。 */ }
  return fromUrl;
}

/** 報名 JSON payload 用；沒有 UTM 時回傳空物件，不新增鍵。 */
export function registrationUtmPayload(): { utm?: RegistrationUtm } {
  const utm = captureRegistrationUtm();
  return utm ? { utm } : {};
}
