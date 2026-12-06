import { useEffect, useState } from "react";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useStore } from "@/store";
import { useSocketState } from "@/use-socket-state";
import { serverLinkStatus, speechLinkStatus, capturingStatus, formatElapsed, type StatusItem } from "@/status";
import { describeSurfaces } from "@/surfaces";
import { portStatus } from "@/port";
import { useShell } from "./app-state";
import { StatusMark } from "@/components/ui/misc";
import { DebugPanel } from "@/components/DebugPanel";
import { cn } from "@/lib/utils";
import { Terminal, RotateCcw } from "lucide-react";

// Four separate things, said separately. See status.ts and CONTEXT.md: the
// server link, the speech link, capturing and surfaces fail independently, and
// one light for all of them would answer none. Nothing here says "on air".

export function StatusStrip() {
  const socket  = useSocketState();
  const link    = useStore((s) => s.link);
  const running = useStore((s) => s.running);
  const dropped = useStore((s) => s.linesDropped);
  const debugOpen = useStore((s) => s.debugOpen);
  const setDebugOpen = useStore((s) => s.setDebugOpen);
  const setTab  = useStore((s) => s.setTab);
  const surfaces = useShell((s) => s.surfaces);
  const disagreeing = useShell((s) => s.disagreeing);
  const startedAt = useShell((s) => s.captureStartedAt);
  const restartPending = useShell((s) => s.restartPending);
  const port = portStatus(useShell((s) => s.portStatus?.actual ?? s.info?.port));
  // The marker is the one place the port shows on every screen; it leads to
  // the warning and the URL to paste, on Live.
  const showPortWarning = () => {
    setTab("live");
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector("main [data-port-warning]")?.scrollIntoView({ block: "center", behavior: "smooth" });
    }));
  };

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const server  = serverLinkStatus(socket);
  const speech  = speechLinkStatus(socket.conn, link, running, socket);
  const capture = capturingStatus(socket.conn, running, running && startedAt ? formatElapsed(now - startedAt) : null);
  const surf    = socket.conn === "open" && surfaces
    ? describeSurfaces(surfaces, disagreeing)
    : { label: "Surfaces unknown", tone: "idle" as const, detail: "Unknown until this page can reach the captions server." };

  return (
    <footer className="relative flex h-9 shrink-0 items-center gap-1 border-t border-line bg-sunken/70 px-2 text-xs">
      <Tooltip.Provider delayDuration={250}>
        <Item item={server} />
        <Sep />
        <Item item={speech} pulse={speech.tone === "fault" || speech.tone === "warn"} />
        <Sep />
        <Item item={capture} pulse={running} live={running} />
        <Sep />
        <Item item={{ label: surf.label, tone: surf.tone === "warn" ? "warn" : surf.tone === "ok" ? "ok" : "idle", detail: surf.detail }} />
        {port && (<><Sep /><Item item={port} onActivate={showPortWarning} /></>)}
        <div className="flex-1" />
        {restartPending && (
          <button
            type="button"
            onClick={() => setTab("preferences")}
            className="inline-flex h-7 items-center gap-1.5 rounded px-2 text-warn hover:bg-warn/10 focus-visible:outline-none focus-visible:shadow-focus"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Restart to apply settings
          </button>
        )}
        <button
          type="button"
          onClick={() => setDebugOpen(!debugOpen)}
          aria-expanded={debugOpen}
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded px-2 text-fgMuted hover:bg-elevated hover:text-fg",
            "focus-visible:outline-none focus-visible:shadow-focus",
            debugOpen && "bg-elevated text-fg",
          )}
          title="The server's log, and how many lines this page dropped"
        >
          <Terminal className="h-3.5 w-3.5" aria-hidden />
          Log
          {dropped > 0 && <span className="rounded bg-warn/14 px-1 text-warn tabular">{dropped} dropped</span>}
        </button>
      </Tooltip.Provider>
      <DebugPanel />
    </footer>
  );
}

function Sep() {
  return <span aria-hidden className="mx-0.5 h-3.5 w-px bg-line" />;
}

function Item({ item, pulse, live, onActivate }: { item: StatusItem; pulse?: boolean; live?: boolean; onActivate?: () => void }) {
  const Tag = onActivate ? "button" : "span";
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <Tag
          {...(onActivate ? { type: "button" as const, onClick: onActivate } : { tabIndex: 0 })}
          className={cn(
            "inline-flex h-7 items-center gap-2 rounded px-2 outline-none",
            onActivate ? "cursor-pointer" : "cursor-default",
            "hover:bg-elevated/70 focus-visible:shadow-focus",
            item.tone === "fault" ? "text-danger font-medium"
              : item.tone === "warn" ? "text-warn"
              : item.tone === "ok" ? "text-fg" : "text-fgMuted",
          )}
        >
          {live
            ? <span aria-hidden className="h-2 w-2 rounded-full bg-rec rec-pulse" />
            : <StatusMark tone={item.tone} pulse={pulse} />}
          <span className="tabular">{item.label}</span>
          <span className="sr-only">. {item.detail}</span>
        </Tag>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="top"
          sideOffset={6}
          className="app-root z-[70] max-w-[300px] rounded-md bg-elevated px-3 py-2 text-xs leading-relaxed text-fg shadow-float animate-fade-in"
        >
          {item.detail}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
