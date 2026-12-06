import { useEffect, useId, useRef, useState } from "react";
import * as Tooltip from "@radix-ui/react-tooltip";
import { TriangleAlert, Copy, Check, ChevronDown } from "lucide-react";
import { useStore } from "@/store";
import { useShell } from "./app-state";
import { DESKTOP, INSETS } from "./window-chrome";
import { portBanner, holderDetails, type PortStatus } from "@/port";
import { engineOrigin } from "@/engine-origin";
import { copyText } from "@/desktop";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

type Answer = { ok: boolean; reason?: string } | void;

/**
 * The port fallback, said once for the whole app and never in the way.
 *
 * A port conflict must not block the app: the shell starts the engine on a
 * free port, and this strip says so above every screen until the engine is
 * back where vMix looks. It is not dismissable, because the hall overlay is
 * blank for as long as it is true. Every shell call is feature-detected; a
 * plain browser gets the words and Copy.
 */
export function PortBanner({ inline = false }: { inline?: boolean } = {}) {
  // `inline`: inside the setup wizard, whose full-window layer covers the app
  // banner. It sits in the wizard's content column, below the wizard's own top
  // bar, so it neither needs the title-bar inset nor serves as a drag strip.
  const rightPad = 12 + (inline ? 0 : INSETS.right);
  const status = useShell((s) => s.portStatus);
  const enginePort = useShell((s) => s.info?.port ?? null);
  const running = useStore((s) => s.running);
  const canReclaim = typeof DESKTOP?.reclaimPreferredPort === "function";
  const canStopHolder = typeof DESKTOP?.stopPortHolder === "function";
  const model = portBanner(status, enginePort, { reclaim: canReclaim });

  const [copied, setCopied] = useState(false);
  const [askMove, setAskMove] = useState(false);
  const [askStop, setAskStop] = useState(false);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const reasonId = useId();
  const detailsBtn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  // The panel closes on Escape (focus back to its button) and on a click outside.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); detailsBtn.current?.focus(); } };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !detailsBtn.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    panel.current?.focus();
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onDown); };
  }, [open]);

  if (!model) return null;

  const url = `${engineOrigin(window.location, model.actual)}/?overlay=1`;
  const copy = async () => {
    if (await copyText(url)) {
      setCopied(true);
      toast("Overlay URL copied");
      setTimeout(() => setCopied(false), 1600);
    } else {
      toast(`This browser would not copy. The URL is ${url}`, "fault");
    }
  };

  const answer = (r: Answer, doing: string) => {
    if (r && r.ok === false) toast(`Could not move to ${model.preferred}: ${r.reason || "the app gave no reason"}.`, "fault");
    else toast(doing, "info");
  };
  const move = async () => {
    try { answer(await DESKTOP!.reclaimPreferredPort!(), `Moving Live Captions to ${model.preferred}`); }
    catch (e: any) { toast(`Could not move to ${model.preferred}: ${String(e?.message || e)}`, "fault"); }
  };
  const stop = async () => {
    try { answer(await DESKTOP!.stopPortHolder!(), `Stopping it and moving to ${model.preferred}`); setOpen(false); }
    catch (e: any) { toast(`Could not stop it: ${String(e?.message || e)}`, "fault"); }
  };
  const onMove = () => {
    if (!model.move || model.move.disabled) return;
    if (running) setAskMove(true); else void move();
  };

  const details = status && model.details ? holderDetails(status) : null;
  const showStop = !!(details?.canStop && canStopHolder && status?.holder);

  return (
    <div
      role="region"
      aria-label="Port"
      className={cn(
        "relative z-30 flex min-h-10 shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-warn/30 bg-warn/[0.09] py-1.5 pl-4 text-sm",
        DESKTOP && !inline && "drag-region",
      )}
      style={{ paddingRight: rightPad }}
    >
      {/* When the row is short (a narrow window, or Windows' caption buttons
          taking the right), the actions drop below the words rather than
          squeezing them into a column. */}
      <div className="flex min-w-[260px] flex-[1_1_420px] items-start gap-3">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
        <p role="status" className="min-w-0 flex-1 leading-snug text-fg">{model.message}</p>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="secondary" onClick={copy} title={url}>
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
          {copied ? "Copied" : "Copy overlay URL"}
        </Button>
        {model.move && (
          <Tooltip.Provider delayDuration={150}>
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={onMove}
                  aria-disabled={model.move.disabled || undefined}
                  aria-describedby={model.move.disabled ? reasonId : undefined}
                  className={cn(model.move.disabled && "cursor-not-allowed opacity-50 hover:bg-transparent")}
                >
                  Move back to {model.preferred}
                </Button>
              </Tooltip.Trigger>
              {model.move.disabled && (
                <Tooltip.Portal>
                  <Tooltip.Content side="bottom" sideOffset={6} className="app-root z-[70] max-w-[280px] rounded-md bg-elevated px-3 py-2 text-xs text-fg shadow-float">
                    {model.move.reason}
                  </Tooltip.Content>
                </Tooltip.Portal>
              )}
            </Tooltip.Root>
          </Tooltip.Provider>
        )}
        {model.move?.disabled && <span id={reasonId} className="sr-only">{model.move.reason}</span>}
        {details && (
          <Button
            ref={detailsBtn}
            size="sm"
            variant="ghost"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls={panelId}
          >
            Details <ChevronDown className={cn("h-3.5 w-3.5 transition-transform duration-fast", open && "rotate-180")} aria-hidden />
          </Button>
        )}
      </div>

      {open && details && status && (
        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-label="Who is using the port"
          tabIndex={-1}
          className="no-drag absolute top-full z-40 mt-1.5 w-[440px] max-w-[calc(100%-24px)] rounded-lg border border-line bg-elevated p-4 shadow-float outline-none animate-fade-in"
          style={{ right: rightPad }}
        >
          <p className="text-sm font-semibold text-fg">{details.title}</p>
          <p className="mt-1 text-sm leading-relaxed text-fgMuted">{details.body}</p>
          {details.rows.length > 0 && (
            <dl className="mt-3 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
              {details.rows.map((r) => (
                <div key={r.label} className="contents">
                  <dt className="text-fgSubtle">{r.label}</dt>
                  <dd className={cn("min-w-0 select-text text-fg", r.mono ? "font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere]" : "tabular")}>{r.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {details.stopNote && <p className="mt-3 text-xs text-fgMuted">{details.stopNote}</p>}
          {showStop && (
            <div className="mt-4 flex justify-end">
              <Button size="sm" variant="danger" onClick={() => setAskStop(true)}>Stop it and use {status.preferred}</Button>
            </div>
          )}
        </div>
      )}

      {model.move && (
        <ConfirmDialog
          open={askMove}
          onOpenChange={setAskMove}
          title={`Move back to ${model.preferred}?`}
          description={`The engine restarts on ${model.preferred}. Captions are capturing now and stop until it is back; start them again afterwards.`}
          confirmLabel={`Restart on ${model.preferred}`}
          onConfirm={move}
        />
      )}
      {showStop && status?.holder && (
        <ConfirmDialog
          open={askStop}
          onOpenChange={setAskStop}
          title={`Stop ${status.legacy ? "the older Live Captions" : status.holder.name} (PID ${status.holder.pid})?`}
          description={stopWords(status, running)}
          confirmLabel={`Stop it and use ${status.preferred}`}
          onConfirm={stop}
        />
      )}
    </div>
  );
}

function stopWords(s: PortStatus, running: boolean): string {
  const h = s.holder!;
  const what = s.legacy
    ? `This ends the older Live Captions (${h.name}, PID ${h.pid}), then moves this app to ${s.preferred}, where the overlay URL points.`
    : `This ends ${h.name} (PID ${h.pid}), then moves Live Captions to ${s.preferred}, where the overlay URL points. Anything unsaved in that program is lost.`;
  return running ? `${what} Captions are capturing now and stop while the engine restarts; start them again afterwards.` : what;
}
