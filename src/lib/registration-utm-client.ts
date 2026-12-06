import { normalizeRegistrationUtm, type RegistrationUtm, REGISTRATION_UTM_KEYS } from "@/lib/registration-utm";

const STORAGE_KEY = "celebratedeal_utm";

/** 只讀網址上的 `utm_*`；同一個鍵重複出現時視為無效，與其他歸因參數的規則一致。 */
export function utmFromSearch(search: string): RegistrationUtm | undefined {
  const query = new URLSearchParams(search);
  const found: Record<string, string> = {};
  for (const key of REGISTRATION_UTM_KEYS) {
    const values = query.getAll(`utm_${key}`);
    const [only] = values;
    if (values.length === 1 && only !== undefined) found[key] = only;
  }
  return normalizeRegistrationUtm(found);
}

/**
 * 所有商家共用同一個網域，記下的 UTM 必須綁定進站的公開頁面（`/lp/{slug}` 或 `/form/{slug}`），
 * 換到另一個頁面（可能是另一個商家）就不沿用，避免把 A 商家的活動帶進 B 商家的報名。
 * 一頁式網站內換步驟仍在同一個 `/lp/{slug}` 範圍內；跨頁的連結本來就會帶著網址上的 utm_*。
 */
export function utmScope(pathname: string): string {
  const match = /^\/(lp|form)\/([^/?#]+)/u.exec(pathname);
  return match ? `${match[1]}/${match[2]}` : pathname;
}

function readStored(scope: string): RegistrationUtm | undefined {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || (parsed as { scope?: unknown }).scope !== scope) return undefined;
    return normalizeRegistrationUtm((parsed as { utm?: unknown }).utm);
  } catch {
    return undefined;
  }
}

/** 進站時記下網址上的 UTM（同一頁面範圍內換頁後仍可帶到報名）；網址沒有 UTM 時沿用同範圍先前記下的。 */
export function captureRegistrationUtm(): RegistrationUtm | undefined {
  if (typeof window === "undefined") return undefined;
  const scope = utmScope(window.location.pathname);
  const fromUrl = utmFromSearch(window.location.search);
  if (!fromUrl) return readStored(scope);
  try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ scope, utm: fromUrl })); } catch { /* 隱私模式或儲存空間停用時，只用目前網址。 */ }
  return fromUrl;
}

/** 報名 JSON payload 用；沒有 UTM 時回傳空物件，不新增鍵。 */
export function registrationUtmPayload(): { utm?: RegistrationUtm } {
  const utm = captureRegistrationUtm();
  return utm ? { utm } : {};
}
