// The one window: the local splash / failure page until the engine answers,
// then the operator UI served by the engine. Navigation is locked to those two
// places; anything else goes to the OS browser.

import { app, BrowserWindow, nativeTheme, screen, shell, session } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assetPath } from "./paths";
import { getBounds, setBounds } from "./prefs";
import { log } from "./log";

export const TITLEBAR_HEIGHT = 40;

// The window's own colours, matched to web/src/index.css --bg so no other
// colour shows while a page loads or resizes. The title-bar overlay (Windows,
// Linux) stays transparent over the UI's header; only its symbols change, or
// they would be light-on-light in the light theme. They follow
// nativeTheme, whose themeSource is the UI's theme choice (setTitleBarTheme).
const COLORS = {
  dark: { background: "#141418", symbols: "#e6e8ee" },
  light: { background: "#f7f6f8", symbols: "#1f1d24" },
} as const;

function colors() {
  return nativeTheme.shouldUseDarkColors ? COLORS.dark : COLORS.light;
}

function overlay() {
  return { color: "#00000000", symbolColor: colors().symbols, height: TITLEBAR_HEIGHT };
}

/** Re-colour an open window after the theme changed (OS setting or UI choice). */
export function applyTheme(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  win.setBackgroundColor(colors().background);
  if (process.platform !== "darwin") {
    try {
      win.setTitleBarOverlay(overlay());
    } catch (err) {
      log.warn(`window: could not re-colour the title bar: ${String(err)}`);
    }
  }
}

export function splashUrl(): string {
  return pathToFileURL(assetPath("splash.html")).toString();
}

function onScreen(b: { x?: number; y?: number; width: number; height: number }): boolean {
  if (b.x === undefined || b.y === undefined) return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    // At least a 100x60 corner of the title bar on some display.
    return b.x! + 100 > a.x && b.x! < a.x + a.width - 100 && b.y! >= a.y - 10 && b.y! < a.y + a.height - 60;
  });
}

export function createMainWindow(getEngineOrigin: () => string): BrowserWindow {
  const saved = getBounds();
  const isMac = process.platform === "darwin";
  const width = Math.max(saved?.width ?? 1280, 960);
  const height = Math.max(saved?.height ?? 820, 640);
  const pos = saved && onScreen(saved) ? { x: saved.x, y: saved.y } : {};

  const win = new BrowserWindow({
    width,
    height,
    ...pos,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "Live Captions",
    backgroundColor: colors().background,
    icon: process.platform === "linux" ? assetPath("icon.png") : undefined,
    titleBarStyle: isMac ? "hiddenInset" : "hidden",
    trafficLightPosition: isMac ? { x: 16, y: 14 } : undefined,
    titleBarOverlay: isMac ? undefined : overlay(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      additionalArguments: [`--live-captions-version=${app.getVersion()}`],
    },
  });
  if (saved?.maximized) win.maximize();

  // Remember where it was, debounced: move and resize fire per pixel.
  let t: NodeJS.Timeout | null = null;
  const remember = () => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      const maximized = win.isMaximized();
      const b = maximized ? (getBounds() ?? win.getNormalBounds()) : win.getBounds();
      setBounds({ x: b.x, y: b.y, width: b.width, height: b.height, maximized });
    }, 400);
  };
  win.on("resize", remember);
  win.on("move", remember);
  win.on("maximize", remember);
  win.on("unmaximize", remember);

  lockNavigation(win, getEngineOrigin);
  return win;
}

function isAllowed(url: string, engineOrigin: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return url.split(/[?#]/)[0] === splashUrl();
    return u.origin === engineOrigin;
  } catch {
    return false;
  }
}

function openExternally(url: string): void {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
      void shell.openExternal(url);
    } else {
      log.warn(`window: refused to open ${u.protocol} link`);
    }
  } catch {
    /* not a URL */
  }
}

function lockNavigation(win: BrowserWindow, getEngineOrigin: () => string): void {
  const wc = win.webContents;
  const guard = (e: Electron.Event, url: string) => {
    if (isAllowed(url, getEngineOrigin())) return;
    e.preventDefault();
    log.info(`window: navigation to ${url} sent to the OS browser`);
    openExternally(url);
  };
  wc.on("will-navigate", guard);
  wc.on("will-redirect", guard);
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    // The overlay preview (?overlay=1) opened in a new tab from the UI is the
    // engine's own page; still, a second Electron window would be one more
    // thing to close by mistake. The OS browser shows it just as well.
    openExternally(url);
    return { action: "deny" };
  });

  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wcReq, permission, cb, details) => {
    const fromEngine = isAllowed(details.requestingUrl ?? wcReq.getURL(), getEngineOrigin());
    const allowed = fromEngine && (permission === "clipboard-sanitized-write" || permission === "fullscreen");
    if (!allowed) log.info(`window: denied permission ${permission} for ${details.requestingUrl}`);
    cb(allowed);
  });
}
