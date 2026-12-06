import { useState } from "react";
import { TriangleAlert } from "lucide-react";
import { useStore } from "@/store";
import { DESKTOP } from "@/shell/window-chrome";
import { bannerShowing, portQuietLine, portWarning, OVERLAY_PORT } from "@/port";
import { useShell } from "@/shell/app-state";
import { Notice } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";

/**
 * Said wherever the overlay URL is shown, when the engine is not on 8765.
 *
 * The switch back is offered only by a shell that can make it
 * (`window.desktop.setPort`); a plain browser or an older shell gets the words
 * alone. Switching restarts the engine, so it is always confirmed, and the
 * confirmation says so plainly when captions are capturing.
 */
export function PortWarning({ port, urlShown = true, className }: { port: number; urlShown?: boolean; className?: string }) {
  const running = useStore((s) => s.running);
  const [asking, setAsking] = useState(false);
  // The app banner already says it, with the actions, above every screen.
  // Here it is then one quiet line, so the Live screen does not warn twice.
  const quiet = useShell((s) => bannerShowing(s.portStatus, s.info?.port));
  // Only reached without the banner (below), so this is the one place to
  // switch: a deliberate non-8765 preference, where "reclaim" would mean that
  // preference and setPort(8765) is what moves the engine to where vMix looks.
  const canSwitch = typeof DESKTOP?.setPort === "function";

  const switchBack = async () => {
    try {
      const r = await DESKTOP!.setPort!(OVERLAY_PORT);
      if (r && r.ok === false) toast(`Could not switch to ${OVERLAY_PORT}: ${r.reason || "the app gave no reason"}.`, "fault");
      else toast(`Switching to port ${OVERLAY_PORT}`, "info");
    } catch (e: any) {
      toast(`Could not switch to ${OVERLAY_PORT}: ${String(e?.message || e)}`, "fault");
    }
  };

  if (quiet) {
    return (
      <p data-port-warning className="flex items-center gap-1.5 py-1 text-2xs text-fgMuted">
        <TriangleAlert className="h-3 w-3 shrink-0 text-warn" aria-hidden />
        {portQuietLine(port)}
      </p>
    );
  }

  return (
    <>
      <div data-port-warning>
      <Notice tone="warn" icon={TriangleAlert} className={className}>
        <span className="text-fg">{portWarning(port, urlShown)}</span>
        {canSwitch && (
          <span className="mt-2 block">
            <Button size="sm" variant="secondary" onClick={() => setAsking(true)}>Switch back to {OVERLAY_PORT}</Button>
          </span>
        )}
      </Notice>
      </div>
      {canSwitch && (
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title={`Switch back to port ${OVERLAY_PORT}?`}
          description={running
            ? `The engine restarts on ${OVERLAY_PORT}. Captions are capturing now and stop until it is back; start them again afterwards. If something else still holds ${OVERLAY_PORT}, the app says so and stays on ${port}.`
            : `The engine restarts on ${OVERLAY_PORT}, where the overlay URL points. If something else still holds ${OVERLAY_PORT}, the app says so and stays on ${port}.`}
          confirmLabel={`Restart on ${OVERLAY_PORT}`}
          destructive={running}
          onConfirm={switchBack}
        />
      )}
    </>
  );
}
