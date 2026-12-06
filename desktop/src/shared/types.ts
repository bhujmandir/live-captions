// Types shared by the main process and the preload. The bridge shape is the
// contract in docs/desktop-architecture.md ("window.desktop"); change that
// document before changing anything here that the operator UI can see.

export interface DesktopPrefs {
  launchAtLogin: boolean;
  startHidden: boolean;
  runOverlayGate: boolean;
  updateChannel: "stable" | "beta";
  autoCheckUpdates: boolean;
  port: number;
}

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

/** The window's colour scheme: the UI's theme choice ("system" follows the OS). */
export type WindowTheme = "dark" | "light" | "system";

export interface DesktopBridge {
  isDesktop: true;
  platform: "win32" | "darwin" | "linux";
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
  /** Match the window chrome (title-bar controls, background) to the UI's theme. */
  setTitleBarTheme(theme: WindowTheme): Promise<void>;
  /** Where the engine runs against the preferred port, and who holds that port. */
  getPortStatus(): Promise<PortStatus>;
  /** Pushed on every change: fallback, preferred freed or taken again, holder changed, moved back. */
  onPortStatus(cb: (s: PortStatus) => void): () => void;
  /** Save the port pref and restart the engine there. Refused (nothing saved) if the port is held by something else. */
  setPort(port: number): Promise<{ ok: boolean; reason?: string }>;
  /** Restart the engine on the preferred port. Refused with a reason while it is still held. The UI confirms first when capturing. */
  reclaimPreferredPort(): Promise<{ ok: boolean; reason?: string }>;
  /** Stop the program holding the preferred port (only when `canStop`; the UI has confirmed, naming it), then move there. */
  stopPortHolder(): Promise<{ ok: boolean; reason?: string }>;
  /**
   * The UI's own stored choices (input device, language pair, layout, theme),
   * kept by the shell so they survive a port change (localStorage is per
   * origin, and the origin is the port). A snapshot taken when the page loaded.
   */
  uiState: Record<string, string>;
  /** Save one of them (null deletes it). Fire-and-forget; refused writes are logged by the shell. */
  setUiState(key: string, value: string | null): void;
}

/** The process holding the preferred port, for the banner's "Details". */
export interface PortHolderInfo {
  pid: number;
  /** What a person would call it: "Python (http.server)", "Live Captions". */
  name: string;
  /** The executable's own name, as the OS reports it. */
  process?: string;
  commandLine?: string;
  /** ISO 8601. */
  startedAt?: string;
  /** true: runs as this user. Absent when the OS would not say. */
  ownedByUser?: boolean;
}

/**
 * Where the engine runs against where it should. `actual !== preferred` means
 * the preferred port was busy at start and the engine fell back to the first
 * free port above it: vMix's overlay URL names `preferred`, so the hall screen
 * is blank until one of the two changes.
 */
export interface PortStatus {
  /** The port pref (8765 unless changed): where vMix looks. */
  preferred: number;
  /** Where the engine is running now. */
  actual: number;
  /** `preferred` is held by something else right now. */
  preferredBusy: boolean;
  /** Who holds `preferred`, when busy and identified. */
  holder: PortHolderInfo | null;
  /** The holder is an older (from-source) Live Captions. */
  legacy?: boolean;
  /** The holder is identified, runs as this user, and is not this app. */
  canStop?: boolean;
  /** Plain words when busy and the holder could not be identified. */
  reason?: string;
}

/** What the local splash / failure page is told. Not part of the bridge. */
export type SplashState =
  | { kind: "starting"; message: string }
  | { kind: "failed"; title: string; message: string; logLines: string[]; logPath?: string; hasLogs: boolean };

export interface SplashBridge {
  version: string;
  platform: string;
  onState(cb: (s: SplashState) => void): void;
  retry(): void;
  openLogs(): void;
}

export const IPC = {
  getPrefs: "desktop:get-prefs",
  setPrefs: "desktop:set-prefs",
  restartEngine: "desktop:restart-engine",
  openPath: "desktop:open-path",
  revealLogs: "desktop:reveal-logs",
  copyText: "desktop:copy-text",
  checkForUpdates: "desktop:check-for-updates",
  installUpdate: "desktop:install-update",
  updateStatus: "desktop:update-status",
  engineStatus: "desktop:engine-status",
  setTitleBarTheme: "desktop:set-title-bar-theme",
  getPortStatus: "desktop:get-port-status",
  portStatus: "desktop:port-status",
  setPort: "desktop:set-port",
  reclaimPreferredPort: "desktop:reclaim-preferred-port",
  stopPortHolder: "desktop:stop-port-holder",
  getUiStateSync: "desktop:get-ui-state-sync",
  setUiState: "desktop:set-ui-state",
  splashState: "splash:state",
  splashReady: "splash:ready",
  splashRetry: "splash:retry",
  splashOpenLogs: "splash:open-logs",
} as const;

export const DEFAULT_PREFS: DesktopPrefs = {
  // On by default on Windows, the hall OS (contract). Elsewhere a developer's
  // laptop should not grow a login item it never asked for.
  launchAtLogin: process.platform === "win32",
  startHidden: process.platform === "win32",
  runOverlayGate: false,
  updateChannel: "stable",
  autoCheckUpdates: true,
  // 8765 is frozen: vMix composites the overlay from that URL (ADR 0002).
  port: 8765,
};
