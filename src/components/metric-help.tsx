"use client";

import { useId, useState } from "react";
import { CircleHelp } from "lucide-react";
import { getMetricDefinition, type MetricKey } from "@/lib/metric-definitions";

/**
 * 數字旁的「怎麼算」說明鈕：點擊或用 Enter／空白鍵展開，Esc 收起。
 * 說明面板一直在文件中（收起時隱藏），按鈕以 aria-expanded／aria-controls 指向它。
 */
export function MetricHelp({ metric, className = "" }: { metric: MetricKey; className?: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const { name, definition, caveat } = getMetricDefinition(metric);

  return (
    <div
      className={`text-xs ${className}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${name}怎麼算`}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-slate-600 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
      >
        <CircleHelp size={14} aria-hidden="true" />
        <span aria-hidden="true">怎麼算</span>
      </button>
      <div id={panelId} role="note" hidden={!open} className="mt-1 rounded-md border border-border bg-slate-50 p-3 text-slate-700">
        <p className="font-medium text-slate-900">{name}</p>
        <p className="mt-1">{definition}</p>
        {caveat ? <p className="mt-1 text-slate-600">注意：{caveat}</p> : null}
      </div>
    </div>
  );
}
