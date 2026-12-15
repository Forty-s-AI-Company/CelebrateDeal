"use client";

import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { clsx } from "clsx";
import { CircleCheck, Info, X } from "lucide-react";

export type ToastTone = "success" | "info";

export type ToastMessage = {
  /** Changes on every `showToast`, so the same text shown twice is announced twice. */
  id: number;
  text: string;
  tone: ToastTone;
  /** Milliseconds before it disappears on its own; `null` keeps it until it is closed. */
  duration: number | null;
  /** Optional follow-up link (for example the page that was just published); the text must still make sense without it. */
  link?: { href: string; label: string; external?: boolean };
};

export const DEFAULT_TOAST_DURATION_MS = 5_000;

/**
 * State for one `Toast`: `showToast` replaces the current message (toasts
 * never stack), `dismissToast` clears it. Keep the hook and the `<Toast>` in
 * the same component so the live region is mounted before the first message.
 */
export function useToast() {
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const nextId = useRef(0);
  const showToast = useCallback((text: string, options: { tone?: ToastTone; duration?: number | null; link?: ToastMessage["link"] } = {}) => {
    nextId.current += 1;
    setToast({
      id: nextId.current,
      text,
      tone: options.tone ?? "success",
      duration: options.duration === undefined ? DEFAULT_TOAST_DURATION_MS : options.duration,
      ...(options.link ? { link: options.link } : {}),
    });
  }, []);
  const dismissToast = useCallback(() => setToast(null), []);
  return { toast, showToast, dismissToast };
}

// 2026-12 設計系統：一律白卡；狀態只用左側圖示的顏色區分。
const toneStyles: Record<ToastTone, { iconClassName: string; icon: typeof CircleCheck }> = {
  success: { iconClassName: "bg-emerald-50 text-emerald-700", icon: CircleCheck },
  info: { iconClassName: "bg-primary-soft text-primary-dark", icon: Info },
};

/**
 * A short, non-blocking confirmation such as 「已儲存」. It is announced
 * through a polite `role="status"` live region that is always mounted, never
 * takes focus, disappears after `toast.duration` (paused while the pointer is
 * over it or focus is inside it) and can be closed with its button or Escape.
 * When it is closed from the keyboard, focus returns to where it came from.
 * The entrance motion is off under `prefers-reduced-motion`.
 *
 * Errors and anything the user must act on stay inline (`role="alert"`, next
 * to the field or form) instead of in a toast.
 */
export function Toast({
  toast,
  onDismiss,
  dismissLabel = "關閉通知",
}: {
  toast: ToastMessage | null;
  onDismiss: () => void;
  dismissLabel?: string;
}) {
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const paused = toast !== null && (hoveredId === toast.id || focusedId === toast.id);

  useEffect(() => {
    if (!toast || toast.duration === null || paused) return;
    const timer = window.setTimeout(onDismiss, toast.duration);
    return () => window.clearTimeout(timer);
  }, [toast, paused, onDismiss]);

  function dismiss() {
    const card = cardRef.current;
    if (card && card.contains(document.activeElement)) {
      const target = returnFocusRef.current;
      if (target?.isConnected) target.focus();
    }
    onDismiss();
  }

  function onFocus(event: FocusEvent<HTMLDivElement>) {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !event.currentTarget.contains(from)) returnFocusRef.current = from;
    setFocusedId(toast?.id ?? null);
  }

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFocusedId(null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || !toast) return;
    event.preventDefault();
    dismiss();
  }

  const tone = toast ? toneStyles[toast.tone] : null;
  const Icon = tone?.icon;
  return (
    <div data-ui-toast="" className="ui-toast-region pointer-events-none fixed inset-x-4 z-[100] flex justify-center sm:inset-x-auto sm:left-4 sm:w-96">
      <div
        ref={cardRef}
        onMouseEnter={() => setHoveredId(toast?.id ?? null)}
        onMouseLeave={() => setHoveredId(null)}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        className={toast && tone
          ? "ui-toast-card pointer-events-auto flex w-full items-start gap-2 rounded-2xl border border-border bg-white py-2 pl-3 pr-2 text-sm text-slate-900 shadow-lg"
          : "w-full"}
      >
        <p role="status" aria-live="polite" aria-atomic="true" className={toast ? "flex min-w-0 flex-1 items-start gap-2.5 py-1.5 font-medium" : "sr-only"}>
          {toast && tone && Icon ? (
            <>
              <Icon size={28} aria-hidden="true" className={clsx("shrink-0 rounded-full p-1.5", tone.iconClassName)} />
              <span key={toast.id} className="min-w-0 break-words pt-1">{toast.text}</span>
            </>
          ) : null}
        </p>
        {toast?.link ? (
          <a
            href={toast.link.href}
            {...(toast.link.external ? { target: "_blank", rel: "noreferrer" } : {})}
            className="flex min-h-11 shrink-0 items-center rounded-md px-2 font-semibold underline hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {toast.link.label}
          </a>
        ) : null}
        {toast ? (
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={dismiss}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-md text-current hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <X size={18} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
