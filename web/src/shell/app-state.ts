import { useEffect, useRef } from "react";
import { create } from "zustand";
import { appApi, type AppInfo } from "@/app-api";
import { api, singleFlight } from "@/api";
import { summarizeSurfaces, sustainedDisagreement, type SurfaceSummary, type SurfaceReport } from "@/surfaces";
import { useStore } from "@/store";
import type { PortStatus } from "@/port";

// Operator-only state that is not the caption pipeline's: who the app is,
// whether setup is due, the surfaces board. Kept out of `store.ts`, which the
// overlay loads, so none of this can reach the hall's bundle.

type Shell = {
  info: AppInfo | null;
  infoError: string | null;
  /** True when the server predates /api/app (an older engine): no setup, no app prefs. */
  legacyServer: boolean;
  onboardingOpen: boolean;
  /** A Preferences section asked for by the URL (`?view=settings&section=`), taken once. */
  prefsSection: string | null;
  setPrefsSection: (s: string | null) => void;
  restartPending: boolean;
  surfaces: SurfaceSummary | null;
  disagreeing: string[];
  /** Epoch ms the current capture started, from the server's own count. */
  captureStartedAt: number | null;
  /** The desktop shell's port fallback status; null in a browser or an older shell. */
  portStatus: PortStatus | null;
  setPortStatus: (s: PortStatus | null) => void;
  setOnboardingOpen: (o: boolean) => void;
  setRestartPending: (r: boolean) => void;
  loadInfo: () => Promise<void>;
};

export const useShell = create<Shell>((set) => ({
  info: null,
  infoError: null,
  legacyServer: false,
  onboardingOpen: false,
  prefsSection: null,
  setPrefsSection: (prefsSection) => set({ prefsSection }),
  restartPending: false,
  surfaces: null,
  disagreeing: [],
  captureStartedAt: null,
  portStatus: null,
  setPortStatus: (portStatus) => set({ portStatus }),
  setOnboardingOpen: (o) => set({ onboardingOpen: o }),
  setRestartPending: (r) => set({ restartPending: r }),
  loadInfo: async () => {
    try {
      const info = await appApi.app();
      set((st) => ({
        info, infoError: null, legacyServer: false,
        restartPending: !!info.restart_pending,
        onboardingOpen: st.onboardingOpen || (!!info.first_run && st.info === null),
      }));
    } catch (e: any) {
      set({ infoError: e?.message ? String(e.message) : String(e), legacyServer: e?.status === 404 });
    }
  },
}));

const SURFACE_POLL_MS = 5000;

/** Polls /api/overlay-status while the page is connected. */
export function useSurfacePoll() {
  const conn = useStore((s) => s.conn);
  const prev = useRef<string[]>([]);
  useEffect(() => {
    if (conn !== "open") return;
    let cancelled = false;
    const fetchStatus = singleFlight(() => api.overlayStatus());
    const poll = () => {
      fetchStatus()
        .then((st: any) => {
          if (cancelled || !st) return;
          const sum = summarizeSurfaces(st?.surfaces as SurfaceReport[] | undefined);
          const disagreeing = sustainedDisagreement(prev.current, sum.blankWhileOthersShow);
          prev.current = sum.blankWhileOthersShow;
          const cap = st?.capture;
          const running = !!cap?.running;
          const forSec = typeof cap?.running_for_sec === "number" ? cap.running_for_sec : null;
          const anchor = running && forSec !== null ? Date.now() - forSec * 1000 : null;
          useShell.setState((prevState) => ({
            surfaces: sum,
            disagreeing,
            // Keep the first anchor while it agrees within two seconds, so the
            // running clock does not twitch with each poll's rounding.
            captureStartedAt: anchor !== null && prevState.captureStartedAt !== null
              && Math.abs(anchor - prevState.captureStartedAt) < 2000
              ? prevState.captureStartedAt : anchor,
          }));
        })
        .catch(() => { /* the server link is reported elsewhere, loudly */ });
    };
    poll();
    const iv = window.setInterval(poll, SURFACE_POLL_MS);
    return () => { cancelled = true; window.clearInterval(iv); };
  }, [conn]);
}
