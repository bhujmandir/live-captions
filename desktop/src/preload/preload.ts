// The preload: exposes exactly `window.desktop` (docs/desktop-architecture.md)
// to the operator UI, and a separate, smaller `window.splash` to the local
// starting/failure page. contextIsolation is on and the renderer is sandboxed:
// the page gets these functions and nothing of Node or Electron.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { IPC } from "../shared/types";
import type {
  DesktopBridge,
  DesktopPrefs,
  EngineStatus,
  PortStatus,
  SplashBridge,
  SplashState,
  UpdateStatus,
  WindowTheme,
} from "../shared/types";

type Answer = { ok: boolean; reason?: string };

const platform = process.platform as "win32" | "darwin" | "linux";
// The shell passes its version in webPreferences.additionalArguments, which
// arrive in process.argv (available in a sandboxed preload).
const version = (() => {
  const arg = process.argv.find((a) => a.startsWith("--live-captions-version="));
  return arg ? arg.split("=")[1] : "";
})();

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const h = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

// Lets the page's CSS lay out around the window controls with no JS of its own:
//   html[data-desktop="darwin"]  traffic lights at the top left, 40px strip
//   html[data-desktop="win32"]   window controls overlay at the top right
// The preload runs before the parser has created <html>, so watch for it: the
// attribute is then in place before any of the page's own scripts run.
function markDocument(): boolean {
  const el = document.documentElement;
  if (!el) return false;
  el.dataset.desktop = platform;
  return true;
}
if (!markDocument()) {
  const mo = new MutationObserver(() => {
    if (markDocument()) mo.disconnect();
  });
  mo.observe(document, { childList: true });
}

if (location.protocol === "file:") {
  const splash: SplashBridge = {
    version,
    platform,
    onState: (cb: (s: SplashState) => void) => {
      subscribe<SplashState>(IPC.splashState, cb);
      ipcRenderer.send(IPC.splashReady);
    },
    retry: () => ipcRenderer.send(IPC.splashRetry),
    openLogs: () => ipcRenderer.send(IPC.splashOpenLogs),
  };
  contextBridge.exposeInMainWorld("splash", splash);
} else {
  // Synchronous on purpose: the page's stores read their saved values at module
  // load, before any promise could resolve. One small file, read once per page load.
  let uiState: Record<string, string> = {};
  try {
    const v: unknown = ipcRenderer.sendSync(IPC.getUiStateSync);
    if (v && typeof v === "object") uiState = v as Record<string, string>;
  } catch {
    /* the shell refused (not the engine's page): no saved state */
  }
  const desktop: DesktopBridge = {
    isDesktop: true,
    platform,
    version,
    getPrefs: () => ipcRenderer.invoke(IPC.getPrefs) as Promise<DesktopPrefs>,
    setPrefs: (p: Partial<DesktopPrefs>) => ipcRenderer.invoke(IPC.setPrefs, p) as Promise<DesktopPrefs>,
    restartEngine: (opts?: { force?: boolean }) =>
      ipcRenderer.invoke(IPC.restartEngine, { force: opts?.force === true }) as Promise<{ ok: boolean; reason?: string }>,
    openPath: (which: "data" | "logs" | "config") => ipcRenderer.invoke(IPC.openPath, which) as Promise<void>,
    revealLogs: () => ipcRenderer.invoke(IPC.revealLogs) as Promise<void>,
    copyText: (text: string) => ipcRenderer.invoke(IPC.copyText, String(text)) as Promise<void>,
    checkForUpdates: () => ipcRenderer.invoke(IPC.checkForUpdates) as Promise<UpdateStatus>,
    installUpdate: () => ipcRenderer.invoke(IPC.installUpdate) as Promise<{ ok: boolean; reason?: string }>,
    onUpdateStatus: (cb: (s: UpdateStatus) => void) => subscribe<UpdateStatus>(IPC.updateStatus, cb),
    onEngineStatus: (cb: (s: EngineStatus) => void) => subscribe<EngineStatus>(IPC.engineStatus, cb),
    setTitleBarTheme: (theme: WindowTheme) => ipcRenderer.invoke(IPC.setTitleBarTheme, theme) as Promise<void>,
    getPortStatus: () => ipcRenderer.invoke(IPC.getPortStatus) as Promise<PortStatus>,
    onPortStatus: (cb: (s: PortStatus) => void) => subscribe<PortStatus>(IPC.portStatus, cb),
    setPort: (port: number) => ipcRenderer.invoke(IPC.setPort, Number(port)) as Promise<Answer>,
    reclaimPreferredPort: () => ipcRenderer.invoke(IPC.reclaimPreferredPort) as Promise<Answer>,
    stopPortHolder: () => ipcRenderer.invoke(IPC.stopPortHolder) as Promise<Answer>,
    uiState,
    setUiState: (key: string, value: string | null) => {
      ipcRenderer.send(IPC.setUiState, String(key), value === null ? null : String(value));
    },
  };
  contextBridge.exposeInMainWorld("desktop", desktop);
}
