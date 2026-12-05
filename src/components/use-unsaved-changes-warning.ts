"use client";

import { useEffect, useRef } from "react";
import { useConfirmDialog } from "@/components/confirm-action-button";

/**
 * WO-B7: warns before leaving a page with unsaved edits.
 *
 * - Closing or reloading the tab: the browser's own `beforeunload` prompt
 *   (its text cannot be customised).
 * - Same-origin link clicks: intercepted in the capture phase so the in-page
 *   confirmation (not `window.confirm`) can ask first. App Router has no
 *   route-leave hook, so confirming replays the click on the same anchor and
 *   Next's own `Link` handler performs the soft navigation.
 *
 * `isDirty` is read at event time, so callers can compare the live form
 * against a snapshot without re-rendering. Render the returned `dialog` once.
 */
export function useUnsavedChangesWarning(isDirty: () => boolean) {
  const { confirm, dialog } = useConfirmDialog();
  const isDirtyRef = useRef(isDirty);
  const replaying = useRef(false);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  });

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirtyRef.current()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const onClick = (event: MouseEvent) => {
      if (replaying.current || event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return;
      let destination: URL;
      try {
        destination = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      // Other origins leave the app, so the browser's beforeunload prompt covers them.
      if (destination.origin !== window.location.origin) return;
      // Hash-only and same-page links keep the form on screen.
      if (destination.pathname === window.location.pathname && destination.search === window.location.search) return;
      if (!isDirtyRef.current()) return;
      event.preventDefault();
      event.stopPropagation();
      confirm(
        {
          message: "你有尚未儲存的變更，要離開嗎？",
          description: "離開後，這次修改的內容不會保留。",
          confirmLabel: "離開",
          cancelLabel: "留在此頁",
          destructive: true,
        },
        () => {
          replaying.current = true;
          try {
            anchor.click();
          } finally {
            replaying.current = false;
          }
        },
        anchor,
      );
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [confirm]);

  return { dialog };
}
