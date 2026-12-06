// The desktop shell's preload bridge, as docs/desktop-architecture.md defines
// it. ABSENT in a plain browser (CLI mode, a LAN browser), and every caller
// must work without it: desktop-only controls are hidden, never broken.

export type DesktopPlatform = "win32" | "darwin" | "linux";

export type DesktopPrefs = {
  launchAtLogin: boolean;
  startHidden: boolean;
  runOverlayGate: boolean;
  updateChannel: "stable" | "beta";
  autoCheckUpdates: boolean;
  port: number;
};

export type UpdateStatus = {
  state: "idle" | "checking" | "available" | "downloading" | "ready" | "none" | "error";
  version?: string;
  progress?: number;
  message?: string;
};

export type EngineStatus = {
  state: "starting" | "running" | "restarting" | "down" | "attached";
  message?: string;
};

export interface DesktopBridge {
  isDesktop: true;
  platform: DesktopPlatform;
  version: string;
  getPrefs(): Promise<DesktopPrefs>;
  setPrefs(p: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  restartEngine(opts?: { force?: boolean }): Promise<{ ok: boolean; reason?: string }>;
  openPath(which: "data" | "logs" | "config"): Promise<void>;
  revealLogs(): Promise<void>;
  copyText(text: string): Promise<void>;
  checkForUpdates(): Promise<UpdateStatus>;
  installUpdate(): Promise<{ ok: boolean; reason?: string }>;
  onUpdateStatus(cb: (s: UpdateStatus) => void): () => void;
  onEngineStatus(cb: (s: EngineStatus) => void): () => void;
  /** Newer shells only: tint the native window controls (Windows titleBarOverlay). */
  setTitleBarTheme?(theme: "dark" | "light" | "system"): void | Promise<void>;
  /** Newer shells only: save the port and restart the engine on it. */
  setPort?(port: number): Promise<{ ok: boolean; reason?: string } | void>;
  /**
   * Newer shells only: the port fallback. The payload is read through
   * normalizePortStatus (port.ts), never trusted as typed.
   */
  getPortStatus?(): Promise<unknown>;
  onPortStatus?(cb: (s: unknown) => void): () => void;
  /** Restart the engine on the preferred port. */
  reclaimPreferredPort?(): Promise<{ ok: boolean; reason?: string } | void>;
  /** Stop whatever holds the preferred port, then move the engine there. */
  stopPortHolder?(): Promise<{ ok: boolean; reason?: string } | void>;
}

declare global {
  interface Window {
    desktop?: DesktopBridge;
  }
}

/** The bridge, or null in a plain browser or under node. */
export function desktop(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const d = window.desktop;
  return d && d.isDesktop === true ? d : null;
}

/**
 * Tell the shell which theme the window controls should match. Passes the
 * operator's choice through unresolved, so "system" lets the shell follow the
 * OS itself. A no-op in a browser or an older shell; never throws.
 */
export function syncTitleBarTheme(theme: "dark" | "light" | "system"): void {
  const d = desktop();
  if (!d || typeof d.setTitleBarTheme !== "function") return;
  try {
    const r = d.setTitleBarTheme(theme);
    if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch(() => {});
  } catch {
    /* the controls keep their colour; the page is unaffected */
  }
}

/**
 * Copy text, through the shell when there is one.
 *
 * The browser clipboard API needs a secure context and a focused document; a
 * LAN browser on http:// has neither. Returns false when nothing could copy,
 * so the caller can show the text to select by hand instead.
 */
export async function copyText(text: string): Promise<boolean> {
  const d = desktop();
  if (d) {
    try { await d.copyText(text); return true; } catch { /* fall through */ }
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

/**
 * Room the window chrome needs, in px, for a platform.
 *
 * macOS draws its traffic lights inside the window at the top left; Windows'
 * titleBarOverlay draws minimise/maximise/close at the top right. A plain
 * browser draws nothing inside the page.
 */
export function chromeInsets(platform: DesktopPlatform | null): { left: number; right: number } {
  if (platform === "darwin") return { left: 78, right: 0 };
  if (platform === "win32") return { left: 0, right: 140 };
  if (platform === "linux") return { left: 0, right: 0 };
  return { left: 0, right: 0 };
}
