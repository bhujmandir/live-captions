import { useEffect, useRef } from "react";
import { useStore } from "@/store";
import { observedArrivalMs } from "@/fit";
import { Button } from "@/components/ui/button";
import { X, Eraser } from "lucide-react";
import { cn } from "@/lib/utils";

// The server log, as a sheet above the status strip. Records arrive on the WS
// bus: `log_snapshot` on connect (the server's ring buffer) then live `log`
// events. State lives in the store, so opening and closing it is free.

const LVL_COLOR: Record<string, string> = {
  DEBUG: "text-fgSubtle",
  INFO: "text-fgMuted",
  WARNING: "text-warn",
  ERROR: "text-danger",
  CRITICAL: "text-danger",
};

export function DebugPanel() {
  const open      = useStore((s) => s.debugOpen);
  const setOpen   = useStore((s) => s.setDebugOpen);
  const rows      = useStore((s) => s.debugLogs);
  const clearLogs = useStore((s) => s.clearLogs);
  // What the display itself has done, alongside what the server has said.
  // Dropped lines are the one thing the hall experiences that leaves no
  // trace anywhere else: the caption was translated, recorded in the session
  // transcript, and never shown to anybody.
  const dropped   = useStore((s) => s.linesDropped);
  const gaps      = useStore((s) => s.arrivalGaps);
  const arrivalMs = observedArrivalMs(gaps);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Stick to the bottom only when the operator was already near the bottom.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [rows, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label="Server log"
      className="absolute inset-x-3 bottom-[calc(100%+8px)] z-40 flex max-h-[44vh] flex-col overflow-hidden rounded-lg bg-surface shadow-float animate-sheet-in"
    >
      <header className="flex items-center justify-between gap-3 border-b border-line px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-4 text-xs">
          <strong className="text-sm font-semibold text-fg">Server log</strong>
          <span className="text-fgMuted tabular" title="Median gap between line arrivals this session. The dwell floor must stay well under this.">
            Lines arriving every {arrivalMs === null ? "—" : `${(arrivalMs / 1000).toFixed(1)} s`}
          </span>
          <span
            className={cn("tabular", dropped > 0 ? "text-warn" : "text-fgMuted")}
            title="Completed lines this page never showed, because speech outran the scroll and the queue hit its bound. Dropping keeps the screen current; queueing without limit is what put the captions a minute behind."
          >
            {dropped} dropped line{dropped === 1 ? "" : "s"}
          </span>
        </div>
        <div className="flex gap-1">
          <Button variant="ghost" size="xs" onClick={clearLogs} title="Clear this view (the server keeps its log)">
            <Eraser className="h-3.5 w-3.5" /> Clear
          </Button>
          <Button variant="ghost" size="iconSm" onClick={() => setOpen(false)} aria-label="Close the log">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>
      <div ref={listRef} className="flex-1 overflow-y-auto bg-sunken/50 px-3.5 py-2 font-mono text-[11.5px] leading-[18px]">
        {rows.length === 0 && <p className="py-6 text-center font-ui text-sm text-fgMuted">Nothing logged since this page connected.</p>}
        {rows.map((r, i) => (
          <div key={`${r.t}-${i}`} className={cn("whitespace-pre-wrap break-words", LVL_COLOR[r.level] || "text-fgMuted")}>
            <span className="text-fgSubtle">{new Date(r.t * 1000).toLocaleTimeString("en-GB", { hour12: false })}</span>
            {"  "}{r.level.padEnd(7)}{"  "}{r.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
