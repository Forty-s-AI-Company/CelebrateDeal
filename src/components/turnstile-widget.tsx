"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import { useCspNonce } from "@/components/csp-nonce";
import { TURNSTILE_RESPONSE_FIELD, TURNSTILE_SCRIPT_URL, type TurnstileAction } from "@/lib/turnstile-constants";

type TurnstileApi = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string | undefined;
  remove: (widgetId: string) => void;
  reset: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

type ScriptListener = { ready: () => void; failed: () => void };
/** Every widget on the page, so that one load serves all of them. */
const listeners = new Set<ScriptListener>();
let scriptLoading = false;

/**
 * Loads api.js once for the whole page. Not `next/script`: that never tells a
 * component mounted during the load that the script is ready, and never asks
 * again for a script that failed. Here every mounted widget hears about every
 * load, and a failed one can be requested again.
 */
function requestScript(nonce: string | undefined) {
  if (scriptLoading || window.turnstile) return;
  scriptLoading = true;
  const script = document.createElement("script");
  script.async = true;
  if (nonce) script.setAttribute("nonce", nonce);
  script.addEventListener("load", () => {
    scriptLoading = false;
    for (const listener of [...listeners]) listener.ready();
  });
  script.addEventListener("error", () => {
    scriptLoading = false;
    script.remove();
    for (const listener of [...listeners]) listener.failed();
  });
  script.src = TURNSTILE_SCRIPT_URL;
  document.body.appendChild(script);
}

/**
 * Cloudflare Turnstile widget (explicit rendering, so it also works after a
 * client-side navigation). The widget writes its token into the hidden
 * `cf-turnstile-response` field of the surrounding form; the server action
 * verifies it with siteverify. Rendered only when the server passes a site key.
 *
 * `optional` is for forms that can also be sent without a token (the public
 * registration forms): the widget takes no space unless Cloudflare needs the
 * visitor to do something, and a widget that cannot load says nothing.
 * `pending` marks a submission in progress: a token works once, so when it
 * ends with the form still on the page the widget gets a new one (or, when
 * there is no widget yet, another try at loading it).
 */
export function TurnstileWidget({ siteKey, action, optional = false, pending = false }: { siteKey: string; action: TurnstileAction; optional?: boolean; pending?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const nonce = useCspNonce();
  preload(TURNSTILE_SCRIPT_URL, { as: "script", nonce });

  const renderWidget = useCallback(() => {
    const api = window.turnstile;
    if (!api || !container.current || widgetId.current) return;
    try {
      widgetId.current = api.render(container.current, {
        sitekey: siteKey,
        action,
        language: "zh-tw",
        "response-field-name": TURNSTILE_RESPONSE_FIELD,
        // A handled error keeps Turnstile from throwing on the merchant's page.
        ...(optional ? { appearance: "interaction-only", "error-callback": () => true } : {}),
      }) ?? null;
    } catch (error) {
      // An optional check that cannot start must not take the page down with it:
      // the form is sent without a token.
      if (!optional) throw error;
    }
  }, [siteKey, action, optional]);

  useEffect(() => {
    const listener = { ready: renderWidget, failed: () => setLoadFailed(true) };
    listeners.add(listener);
    // The script may already be loaded by an earlier page or another form.
    renderWidget();
    requestScript(nonce);
    return () => {
      listeners.delete(listener);
      if (widgetId.current) window.turnstile?.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [renderWidget, nonce]);

  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && !pending) {
      if (widgetId.current) window.turnstile?.reset(widgetId.current);
      else requestScript(nonce);
    }
    wasPending.current = pending;
  }, [pending, nonce]);

  return (
    <div className="grid gap-1.5" data-turnstile-widget="">
      <div ref={container} className={optional ? undefined : "min-h-[65px]"} />
      {loadFailed && !optional ? <p role="alert" className="text-sm text-red-700">真人驗證元件無法載入，請確認網路連線後重新整理頁面。</p> : null}
    </div>
  );
}
