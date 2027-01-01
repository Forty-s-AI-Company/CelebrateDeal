"use client";

import { useEffect, useRef, useState } from "react";
import { trapDialogFocus } from "@/components/landing-pages/unsaved-changes-dialog";
import { useDialogBehavior } from "@/lib/use-dialog-behavior";

/**
 * Shown once after a merchant switched a partner off. The page reads the name
 * and amount for the current vendor; the address only names the partner, and
 * loses that name at once so a reload does not show the dialog again.
 */
export function AffiliateDeactivatedDialog({ message }: { message: string }) {
  const [open, setOpen] = useState(true);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useDialogBehavior(open, () => setOpen(false));
  useEffect(() => { buttonRef.current?.focus(); }, []);
  useEffect(() => {
    // After every mount effect: only then does the router's own history hook keep its address in step.
    const timer = window.setTimeout(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("deactivated");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[200] grid place-items-center bg-slate-950/60 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="affiliate-deactivated-message"
        onKeyDown={(event) => { if (panelRef.current) trapDialogFocus(panelRef.current, event); }}
        className="w-full max-w-md rounded-2xl bg-white p-6 text-left shadow-2xl"
      >
        <p id="affiliate-deactivated-message" className="text-base font-semibold leading-7 text-slate-950 [overflow-wrap:anywhere]">{message}</p>
        <div className="mt-6 flex justify-end">
          <button ref={buttonRef} type="button" onClick={() => setOpen(false)} className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md bg-cta px-4 text-sm font-semibold text-white transition hover:bg-cta-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300">知道了</button>
        </div>
      </div>
    </div>
  );
}
