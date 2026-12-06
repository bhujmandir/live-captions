import { useEffect } from "react";
import { DESKTOP } from "./window-chrome";
import { normalizePortStatus } from "@/port";
import { useShell } from "./app-state";

/**
 * Keeps `useShell().portStatus` current from the desktop shell: one read at
 * start, then every push. A shell without the calls, or a payload this page
 * cannot read, leaves it null, and the banner falls back to /api/app's port.
 */
export function usePortStatusFeed() {
  useEffect(() => {
    const d = DESKTOP;
    if (!d) return;
    const set = useShell.getState().setPortStatus;
    let live = true;
    if (typeof d.getPortStatus === "function") {
      Promise.resolve()
        .then(() => d.getPortStatus!())
        .then((raw) => { if (live) set(normalizePortStatus(raw)); })
        .catch(() => { /* an older or failing shell: the browser banner stands in */ });
    }
    let off: (() => void) | undefined;
    if (typeof d.onPortStatus === "function") {
      try { off = d.onPortStatus((raw) => { if (live) set(normalizePortStatus(raw)); }); } catch { off = undefined; }
    }
    return () => { live = false; try { off?.(); } catch { /* already gone */ } };
  }, []);
}
