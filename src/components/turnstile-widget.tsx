"use client";

import Script from "next/script";
import { useCallback, useEffect, useRef, useState } from "react";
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
 * ends with the form still on the page the widget gets a new one.
 */
export function TurnstileWidget({ siteKey, action, optional = false, pending = false }: { siteKey: string; action: TurnstileAction; optional?: boolean; pending?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const nonce = useCspNonce();

  const renderWidget = useCallback(() => {
    const api = window.turnstile;
    if (!api || !container.current || widgetId.current) return;
    widgetId.current = api.render(container.current, {
      sitekey: siteKey,
      action,
      language: "zh-tw",
      "response-field-name": TURNSTILE_RESPONSE_FIELD,
      // A handled error keeps Turnstile from throwing on the merchant's page.
      ...(optional ? { appearance: "interaction-only", "error-callback": () => true } : {}),
    }) ?? null;
  }, [siteKey, action, optional]);

  useEffect(() => {
    // The script may already be loaded by an earlier page.
    renderWidget();
    return () => {
      if (widgetId.current) window.turnstile?.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [renderWidget]);

  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && !pending && widgetId.current) window.turnstile?.reset(widgetId.current);
    wasPending.current = pending;
  }, [pending]);

  return (
    <div className="grid gap-1.5" data-turnstile-widget="">
      <Script src={TURNSTILE_SCRIPT_URL} strategy="afterInteractive" nonce={nonce} onReady={renderWidget} onError={() => setLoadFailed(true)} />
      <div ref={container} className={optional ? undefined : "min-h-[65px]"} />
      {loadFailed && !optional ? <p role="alert" className="text-sm text-red-700">真人驗證元件無法載入，請確認網路連線後重新整理頁面。</p> : null}
    </div>
  );
}
