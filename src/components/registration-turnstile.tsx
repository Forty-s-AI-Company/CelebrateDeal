"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { TurnstileWidget } from "@/components/turnstile-widget";
import { TURNSTILE_ACTIONS } from "@/lib/turnstile-constants";

/**
 * Only public pages provide a site key (registrationRetryBoundary for /form,
 * /lp and /p; the live page's own data), so the editor and its previews never
 * load the check.
 */
const SiteKeyContext = createContext<string | null>(null);

export function RegistrationTurnstileProvider({ siteKey, children }: { siteKey: string | null | undefined; children: ReactNode }) {
  return <SiteKeyContext.Provider value={siteKey ?? null}>{children}</SiteKeyContext.Provider>;
}

const START_EVENTS = ["focusin", "pointerdown", "input"] as const;

/**
 * A20-01: the Turnstile check of a public registration form. Nothing is
 * loaded until the visitor starts using the form (or a submission failed,
 * `eager`), so the page's first load is unchanged. Place it after the submit
 * button: it must not move that button while someone is pressing it.
 */
export function RegistrationTurnstile({ pending, eager = false }: { pending: boolean; eager?: boolean }) {
  const siteKey = useContext(SiteKeyContext);
  const marker = useRef<HTMLDivElement>(null);
  const [started, setStarted] = useState(eager);
  // Stays loaded once started: a widget that went away would take its token along.
  if (eager && !started) setStarted(true);

  useEffect(() => {
    const form = marker.current?.closest("form");
    if (started || !form) return;
    const start = () => setStarted(true);
    for (const name of START_EVENTS) form.addEventListener(name, start);
    return () => { for (const name of START_EVENTS) form.removeEventListener(name, start); };
  }, [started, siteKey]);

  // L1: the started widget is an empty, zero-height box until Cloudflare needs
  // the visitor, yet still costs the form's row gap. While it is that small it
  // stays out of the layout; once it has something to show it takes its place.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = marker.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setVisible(element.offsetHeight > 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [siteKey]);

  if (!siteKey) return null;
  return <div ref={marker} data-registration-turnstile="" className={visible ? "empty:hidden" : "absolute empty:hidden"}>
    {started ? <TurnstileWidget siteKey={siteKey} action={TURNSTILE_ACTIONS.publicRegistration} optional pending={pending} /> : null}
  </div>;
}
