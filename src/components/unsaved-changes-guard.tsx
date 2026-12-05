"use client";

import { useEffect, useRef } from "react";
import { useUnsavedChangesWarning } from "@/components/use-unsaved-changes-warning";

function findForm(marker: HTMLElement | null): HTMLFormElement | null {
  const next = marker?.nextElementSibling;
  if (next instanceof HTMLFormElement) return next;
  return marker?.parentElement?.querySelector("form") ?? null;
}

/** Stable text snapshot of every submitted field (files compare by name and size). */
export function snapshotForm(form: HTMLFormElement): string {
  return JSON.stringify(
    Array.from(new FormData(form).entries()).map(([name, value]) =>
      [name, typeof value === "string" ? value : `${value.name}:${value.size}`]),
  );
}

/**
 * Drop-in unsaved-changes warning for a form, usable from server components.
 * Render it as the element directly before the `<form>`: it stays mounted when
 * the form is re-keyed after a failed save, so the baseline survives and the
 * kept input still counts as unsaved. While a submit is in flight nothing is
 * intercepted; the next edit (or the form leaving its busy state) re-arms it.
 */
export function UnsavedChangesGuard() {
  const marker = useRef<HTMLSpanElement>(null);
  const baseline = useRef<string | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    const read = () => findForm(marker.current);
    const initial = read();
    baseline.current = initial ? snapshotForm(initial) : null;

    const onEdit = (event: Event) => {
      const form = read();
      if (form && event.target instanceof Node && form.contains(event.target)) submitting.current = false;
    };
    const onSubmit = (event: Event) => {
      if (event.target === read()) submitting.current = true;
    };
    document.addEventListener("input", onEdit, true);
    document.addEventListener("change", onEdit, true);
    document.addEventListener("submit", onSubmit, true);

    // Forms flag a finished submit by leaving aria-busy (or by being replaced).
    const parent = marker.current?.parentElement;
    const rearmWhenIdle = () => {
      if (read()?.getAttribute("aria-busy") !== "true") submitting.current = false;
    };
    const busyObserver = parent ? new MutationObserver(rearmWhenIdle) : null;
    const replaceObserver = parent ? new MutationObserver(rearmWhenIdle) : null;
    if (parent) {
      busyObserver?.observe(parent, { attributes: true, attributeFilter: ["aria-busy"], subtree: true });
      replaceObserver?.observe(parent, { childList: true });
    }

    return () => {
      document.removeEventListener("input", onEdit, true);
      document.removeEventListener("change", onEdit, true);
      document.removeEventListener("submit", onSubmit, true);
      busyObserver?.disconnect();
      replaceObserver?.disconnect();
    };
  }, []);

  const { dialog } = useUnsavedChangesWarning(() => {
    if (submitting.current || baseline.current === null) return false;
    const form = findForm(marker.current);
    return form !== null && snapshotForm(form) !== baseline.current;
  });

  return (
    <>
      <span ref={marker} hidden />
      {dialog}
    </>
  );
}
