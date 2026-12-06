import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useStore } from "@/store";
import { cn } from "@/lib/utils";
import { deskNotice } from "@/link-health";
import { useSocketState } from "@/use-socket-state";
import { StatusMark } from "@/components/ui/misc";
import type { Tone } from "@/status";

// What the person running the desk sees about the health of the pipeline.
//
// The question they are actually asking, mid-katha, with a full hall, is
// "is this thing working?" — and until now a blank caption bar answered it
// two contradictory ways: nobody is speaking, or the connection has died.
// These two pieces separate them:
//
//   LinkChip   — always up while capturing, small and calm. Names which of
//                the four states we are in.
//   LinkBanner — only when the link is down, and then unmissable. A fault
//                should not have to be looked for.
//
// Four states, not two, because a deliberate close (a direction flip, or the
// service hanging up an idle connection) recovers on its own in about a
// second. Painting that in fault red would teach the operator to ignore the
// one colour that matters.

type Status = "down" | "reconnecting" | "silent" | "listening";

// How long the audio has to stay under the gate threshold before we call it
// silence. Shorter than this and the chip flickers on the gaps between words.
const SILENCE_HOLD_MS = 2000;

export function useStatus(): Status {
  const link    = useStore((s) => s.link);
  const socket  = useSocketState();
  const peak    = useStore((s) => s.audioPeak);
  const running = useStore((s) => s.running);
  // The same threshold the server's gate uses — it is posted from here on
  // Start, so the chip agrees with what is actually being sent.
  const threshold = useStore((s) => s.settings.silencePct) / 100;

  // `deskNotice` is the whole decision, and it lives outside this file
  // because it was wrong here and could not be tested here. On 3 September the
  // banner below was gated behind `running`, and `running` is precisely
  // what a page with no socket cannot know — so a desk that had not pressed
  // Start, or that reloaded during the outage, was shown nothing at all
  // while the server was gone.
  const notice = deskNotice(socket, { state: link.state, reason: link.reason, running });
  const down = notice !== "none";
  const [quiet, setQuiet] = useState(false);

  useEffect(() => {
    if (!running || down || (peak ?? 0) >= threshold) {
      setQuiet(false);
      return;
    }
    const t = setTimeout(() => setQuiet(true), SILENCE_HOLD_MS);
    return () => clearTimeout(t);
  }, [peak, running, down, threshold]);

  if (notice !== "none") return notice;
  return quiet ? "silent" : "listening";
}

const CHIP: Record<Status, { label: string; title: string; tone: Tone }> = {
  down: {
    label: "No connection",
    title: "The speech service cannot be reached — captions have stopped and the overlay is blank",
    tone: "fault",
  },
  reconnecting: {
    label: "Reconnecting",
    title: "The connection closed and is being reopened — normal after a language flip or a long pause",
    tone: "warn",
  },
  silent: {
    label: "Silent",
    title: "Connected and listening — nobody is speaking",
    tone: "idle",
  },
  listening: {
    label: "Hearing speech",
    title: "Connected, and audio is coming through",
    tone: "ok",
  },
};

const CHIP_CLASS: Record<Tone, string> = {
  fault: "border-danger/40 bg-danger/10 text-danger",
  warn:  "border-warn/35 bg-warn/10 text-warn",
  idle:  "border-line bg-elevated text-fgMuted",
  ok:    "border-success/30 bg-success/10 text-success",
};

export function LinkChip({ className }: { className?: string }) {
  const status = useStatus();
  const chip   = CHIP[status];

  return (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors duration-base",
        CHIP_CLASS[chip.tone],
        className,
      )}
      title={chip.title}
    >
      <StatusMark tone={chip.tone} pulse={chip.tone === "fault" || chip.tone === "warn"} />
      {chip.label}
    </span>
  );
}

/**
 * The desk banner. Only when the link is down or reopening, and then
 * unmissable — a fault should not have to be looked for. In the page flow,
 * above the preview, so it pushes the layout rather than covering a control.
 */
export function LinkBanner() {
  const status  = useStatus();
  const link    = useStore((s) => s.link);
  const conn    = useStore((s) => s.conn);

  if (status !== "down" && status !== "reconnecting") return null;

  const serverGone = conn !== "open";
  const fault      = status === "down";

  return (
    <div
      role={fault ? "alert" : "status"}
      className={cn(
        "flex items-start gap-3 rounded-lg border px-4 py-3 animate-fade-in",
        fault ? "border-danger/45 bg-danger/12" : "border-warn/35 bg-warn/10",
      )}
    >
      <AlertTriangle className={cn("mt-0.5 h-[18px] w-[18px] shrink-0", fault ? "text-danger" : "text-warn")} aria-hidden />
      <div className="min-w-0 grid gap-0.5">
        <div className={cn("text-sm font-semibold", fault ? "text-danger" : "text-warn")}>
          {fault
            ? (serverGone ? "No connection to the captions server" : "No connection to the speech service — captions have stopped")
            : "Reconnecting to the speech service"}
        </div>
        <div className="text-sm text-fgMuted">
          {serverGone
            ? "This page cannot reach the captions server. It has stopped, or it was "
              + "never started. On the desktop app it restarts itself; otherwise start the service on the captions machine."
            : fault
              ? `The overlay has been cleared so the hall is not left reading an old line. Retrying, attempt ${link.attempt + 1}.`
              : "The connection closed and is being reopened. Normal after a language flip or a long pause."}
        </div>
      </div>
    </div>
  );
}
