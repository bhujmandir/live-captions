// Live Captions desktop shell: main process.
//
// The shell is a window, a tray icon and a supervisor around the engine. The
// engine (live_captions.py, packaged) is what produces captions; vMix reads the
// overlay from it directly. So the shell's first duty is to never be the reason
// captions stop: closing the window hides it, a shell crash leaves the engine
// running, and Quit while capturing asks first, naming what stops.

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  Notification,
  nativeTheme,
  powerMonitor,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initLog, log, logPath } from "./log";
import { defaultDataDir, defaultLogDir, engineCommand, engineExists } from "./paths";
import {
  getPrefs,
  setPrefs,
  effectivePort,
  getFlag,
  setFlag,
  getWindowTheme,
  setWindowTheme,
  getLastFallbackPort,
  setLastFallbackPort,
} from "./prefs";
import { EngineSupervisor, probe, type Failure } from "./engine";
import { identifyHolder, isAlive, isPortFree, portProblem, stopProcess, type HolderResult } from "./portholder";
import {
  buildPortStatus,
  fallbackNotice,
  movedBackNotice,
  reclaimRefusal,
  samePortStatus,
  shouldAutoMoveBack,
} from "./portstatus";
import { moveBackWhileCapturing, quitWhileCapturing, stopCaptions, testConfirmAnswer, type ConfirmSpec } from "./dialogs";
import { isInstalledCopy, userDataDir } from "./install";
import { UiStateStore, UI_STATE_FILE } from "./uistate";
import { OverlayGateSupervisor } from "./gate";
import { AppTray, type TrayState } from "./tray";
import { Updater } from "./updater";
import { applyLaunchAtLogin, isLaunchAtLogin, launchedAtLogin } from "./autostart";
import { applyTheme, createMainWindow, splashUrl } from "./window";
import {
  IPC,
  type DesktopPrefs,
  type EngineStatus,
  type PortStatus,
  type SplashState,
  type UpdateStatus,
  type WindowTheme,
} from "../shared/types";

// ── Before ready ─────────────────────────────────────────────────────────────

// `--selftest`: load every module, wait for ready, check the engine is where the
// shell will look for it, print one JSON line and exit. CI and dist.mjs run it
// against the packaged app, because a main-process bundle that throws at load
// leaves Electron running with no window, no tray and nothing in any log. It
// runs on build machines, so it writes nowhere but a scratch folder it removes.
const SELFTEST = process.argv.includes("--selftest");
const selftestDir = SELFTEST ? fs.mkdtempSync(path.join(app.getPath("temp"), "live-captions-selftest-")) : null;
// ⚠️ Electron's default userData for "Live Captions" on macOS is the ENGINE's
// data dir (platformdirs gives both the same folder). Keep the shell's
// Chromium caches and prefs out of it.
// Only the installed app (in /Applications, Program Files, …) uses the real
// "Live Captions Desktop" folder, which holds the prefs AND the single-instance
// lock: a build run from desktop/release/ or a download folder gets a folder of
// its own and never rewrites the hall machine's settings (install.ts).
// LIVE_CAPTIONS_USER_DATA (test switch) names the folder outright.
const INSTALLED_COPY = app.isPackaged && isInstalledCopy(process.execPath, process.platform, process.env, os.homedir());
app.setPath(
  "userData",
  selftestDir ??
    userDataDir({
      appData: app.getPath("appData"),
      packaged: app.isPackaged,
      installed: INSTALLED_COPY,
      override: process.env.LIVE_CAPTIONS_USER_DATA,
    }),
);
if (process.platform === "win32") app.setAppUserModelId("org.bhujmandir.livecaptions");

initLog(selftestDir ?? defaultLogDir());

if (SELFTEST) {
  app.whenReady().then(() => {
    const cmd = engineCommand();
    const result = {
      selftest: engineExists(cmd) ? "ok" : "engine-missing",
      version: app.getVersion(),
      packaged: app.isPackaged,
      engine: cmd.describe,
      updater: typeof Updater === "function",
    };
    console.log(JSON.stringify(result));
    try {
      fs.rmSync(selftestDir!, { recursive: true, force: true });
    } catch {
      // A Chromium helper may still hold a file on Windows; it is in temp anyway.
    }
    app.exit(result.selftest === "ok" ? 0 : 1);
  });
}

const isPrimary = !SELFTEST && app.requestSingleInstanceLock();
if (!isPrimary && !SELFTEST) {
  // A second launch: the first instance gets `second-instance` and shows its window.
  log.info("shell: another instance is running; handing over to it");
  app.exit(0);
}

// ── State ────────────────────────────────────────────────────────────────────

let win: BrowserWindow | null = null;
let tray: AppTray | null = null;
let engine: EngineSupervisor;
let gate: OverlayGateSupervisor;
let updater: Updater;
let allowQuit = false; // set once the quit has been decided; lets windows close
let quitInProgress = false;
let systemEnding = false; // OS logoff / shutdown: no dialogs, engine left alone
let splashState: SplashState = { kind: "starting", message: "Starting the caption engine…" };
let uiStore: UiStateStore | null = null;
let gateStarted = false;

const PREFERENCES_PATH = "/?view=settings";

function engineOrigin(): string {
  return `http://127.0.0.1:${engine.port}`;
}

function overlayUrl(): string {
  // ADR 0002: the overlay URL vocabulary is frozen. This is its plain form.
  return `http://127.0.0.1:${engine.port}/?overlay=1`;
}

function onEnginePage(): boolean {
  if (!win || win.isDestroyed()) return false;
  try {
    return new URL(win.webContents.getURL()).origin === engineOrigin();
  } catch {
    return false;
  }
}

// ── Window ───────────────────────────────────────────────────────────────────

function ensureWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win;
  win = createMainWindow(engineOrigin);
  win.on("close", (e) => {
    if (allowQuit) return;
    // Closing the window never stops captions. Hide to the tray instead.
    e.preventDefault();
    hideWindow();
  });
  win.on("closed", () => {
    win = null;
  });
  win.on("session-end", () => {
    // Windows logoff/shutdown. The OS ends the engine too; no dialog can help.
    onSystemEnding();
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: aborted by a newer navigation
    log.warn(`window: failed to load ${url}: ${desc} (${code})`);
    if (url.startsWith("http")) void showSplash();
  });
  win.webContents.on("did-finish-load", () => {
    // A push sent while the page was still loading is lost; send the current one.
    if (onEnginePage() && portStatus) win!.webContents.send(IPC.portStatus, currentPortStatus());
  });
  win.webContents.on("render-process-gone", (_e, d) => {
    log.error(`window: renderer gone (${d.reason}); reloading`);
    setTimeout(() => win && !win.isDestroyed() && win.reload(), 1000);
  });
  if (engine.isUp) void loadUi();
  else void showSplash();
  return win;
}

function showWindow(): void {
  const w = ensureWindow();
  if (process.platform === "darwin") void app.dock?.show();
  if (w.isMinimized()) w.restore();
  if (!w.isVisible()) w.show();
  w.focus();
}

function hideWindow(): void {
  if (!win || win.isDestroyed()) return;
  win.hide();
  if (process.platform === "darwin") app.dock?.hide();
  if (!getFlag("trayHintShown")) {
    setFlag("trayHintShown", true);
    notify(
      "Live Captions is still running",
      process.platform === "darwin"
        ? "Captions carry on. Open the window again from the menu bar icon."
        : "Captions carry on. Open the window again from the tray icon.",
    );
  }
}

async function showSplash(): Promise<void> {
  const w = ensureWindow();
  if (w.webContents.getURL().split(/[?#]/)[0] === splashUrl()) {
    w.webContents.send(IPC.splashState, splashState);
    return;
  }
  try {
    await w.loadURL(splashUrl());
  } catch (err) {
    // ERR_ABORTED: a newer navigation (usually the UI, the engine having
    // answered) replaced it. Anything else is worth a line.
    if (!String(err).includes("ERR_ABORTED")) log.error(`window: cannot load the splash page: ${err}`);
  }
}

async function loadUi(pathAndQuery = "/"): Promise<void> {
  const w = ensureWindow();
  const url = engineOrigin() + pathAndQuery;
  try {
    await w.loadURL(url);
  } catch (err) {
    // did-fail-load handles the fallback to the splash.
    if (!String(err).includes("ERR_ABORTED")) log.warn(`window: loading ${url} failed: ${err}`);
  }
}

/**
 * Move the window off the operator UI before the engine is stopped: the UI's
 * open /ws is one more connection the engine waits on while it shuts down.
 */
async function leaveUi(message: string): Promise<void> {
  splashState = { kind: "starting", message };
  if (onEnginePage()) await showSplash();
}

function setSplash(s: SplashState): void {
  splashState = s;
  if (win && !win.isDestroyed() && !onEnginePage()) win.webContents.send(IPC.splashState, s);
}

function notify(title: string, body: string): void {
  try {
    if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
  } catch (err) {
    log.warn(`notify failed: ${err}`);
  }
}

// ── Broadcasting to the page ─────────────────────────────────────────────────

function sendToUi(channel: string, payload: unknown): void {
  if (onEnginePage()) win!.webContents.send(channel, payload);
}

function trayState(): TrayState {
  if (!engine.isUp) return "down";
  return engine.capturing === true ? "capturing" : "idle";
}

function refreshTray(): void {
  tray?.update({
    state: trayState(),
    engineMessage: engine.status.message,
    updateReady: updater.ready ? updater.status.version : undefined,
    port: engine.isUp ? engine.port : undefined,
    preferredPort: engine.preferred,
    preferredFree: portStatus ? !portStatus.preferredBusy : null,
  });
}

// ── Native confirmations ─────────────────────────────────────────────────────

/** Shows a confirmation (dialogs.ts) and says whether to go ahead. Test hook there. */
async function confirm(spec: ConfirmSpec): Promise<boolean> {
  const test = testConfirmAnswer(process.env);
  log.info(`dialog: "${spec.title}" - ${spec.message}${test ? ` (answered by LIVE_CAPTIONS_TEST_CONFIRM=${test})` : ""}`);
  if (test) return test === "accept";
  const opts: Electron.MessageBoxOptions = {
    type: spec.type,
    buttons: spec.buttons,
    defaultId: spec.cancelIndex,
    cancelId: spec.cancelIndex,
    noLink: true,
    title: spec.title,
    message: spec.message,
    detail: spec.detail,
  };
  const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  const yes = r.response === spec.acceptIndex;
  log.info(`dialog: "${spec.title}" answered ${yes ? "yes" : "no"}`);
  return yes;
}

// ── The port fallback ────────────────────────────────────────────────────────
//
// A port conflict never blocks the app. The engine supervisor starts on the
// first free port above the preferred one when that is held (engine.ts); this
// part tells the operator without getting in the way (one notification, the
// tray line, the UI's banner through getPortStatus/onPortStatus), watches the
// preferred port every 5 s, and moves back by itself when it frees and
// captions are off. docs/desktop-architecture.md, "Attach before spawn".

let portStatus: PortStatus | null = null;
let portWatchTimer: NodeJS.Timeout | null = null;
let portLooking: Promise<void> | null = null;
let moving = false;
/** The fallback port the one-time notification was shown for. */
let fallbackNoticeFor: number | null = null;
let lastAutoMoveAt = 0;
let holderSeen: { at: number; found: HolderResult; legacy: boolean } | null = null;
/** The last "staying on the fallback port" state logged, so it is said once. */
let stayingSaid = "";
const PORT_WATCH_MS = 5_000;
/** PowerShell takes a second or more; on Windows the holder is looked up again at most this often. */
const HOLDER_REFRESH_MS = process.platform === "win32" ? 30_000 : 0;

type Answer = { ok: boolean; reason?: string };

function selfPids(): number[] {
  return [process.pid, engine.childPid, engine.appInfo?.pid].filter((n): n is number => typeof n === "number");
}

function currentPortStatus(): PortStatus {
  if (portStatus && portStatus.preferred === engine.preferred && portStatus.actual === engine.port) return portStatus;
  return buildPortStatus({
    preferred: engine.preferred,
    actual: engine.port,
    preferredBusy: false,
    holder: null,
    legacy: false,
    selfPids: selfPids(),
  });
}

function publishPortStatus(s: PortStatus): void {
  if (samePortStatus(s, portStatus)) return;
  portStatus = s;
  const who = s.holder ? `${s.holder.name}, PID ${s.holder.pid}` : s.preferredBusy ? "unidentified" : "-";
  log.info(
    `port status: preferred ${s.preferred}, actual ${s.actual}, preferred ${s.preferredBusy ? "busy" : "free"} ` +
      `(holder: ${who}${s.legacy ? ", older Live Captions" : ""}${s.canStop ? ", can stop" : ""})`,
  );
  sendToUi(IPC.portStatus, s);
  refreshTray();
}

/** Looks at the preferred port and publishes what it finds; may move back. */
function lookAtPreferredPort(fresh = false): Promise<void> {
  if (moving) return Promise.resolve();
  if (!portLooking) portLooking = lookNow(fresh).finally(() => (portLooking = null));
  return portLooking;
}

/** For getPortStatus: never answer from a status that has not looked yet. */
async function settledPortStatus(): Promise<PortStatus> {
  const s = currentPortStatus();
  if (portLooking) await portLooking;
  else if (s !== portStatus && engine.isUp && engine.port !== engine.preferred) await lookAtPreferredPort(true);
  return currentPortStatus();
}

async function lookNow(fresh: boolean): Promise<void> {
  try {
    const preferred = engine.preferred;
    const actual = engine.port;
    const base = { preferred, actual, legacy: false, holder: null, selfPids: selfPids() };
    if (!engine.isUp || actual === preferred) {
      holderSeen = null;
      publishPortStatus(buildPortStatus({ ...base, preferredBusy: false }));
      return;
    }
    if (await isPortFree(preferred)) {
      holderSeen = null;
      publishPortStatus(buildPortStatus({ ...base, preferredBusy: false }));
      const capturing = await engine.capturingNow();
      if (shouldAutoMoveBack({ actual, preferred, preferredFree: true, capturing, lastAutoMoveAt, now: Date.now() })) {
        lastAutoMoveAt = Date.now();
        log.info(`shell: port ${preferred} is free and captions are off; moving back from ${actual}`);
        void moveEngine(`port ${preferred} became free`, "auto");
      } else if (capturing !== false) {
        // This runs every few seconds: say it once per state, not per tick.
        const said = `${preferred}:${actual}:${capturing}`;
        if (said !== stayingSaid) {
          stayingSaid = said;
          log.info(`shell: port ${preferred} is free, but captions are ${capturing ? "on" : "unknown"}; staying on ${actual} until asked`);
        }
      }
      return;
    }
    const stale = !holderSeen || fresh || Date.now() - holderSeen.at >= HOLDER_REFRESH_MS;
    if (stale) {
      const [found, p] = await Promise.all([identifyHolder(preferred), probe(preferred)]);
      holderSeen = { at: Date.now(), found, legacy: p.kind === "foreign" && p.legacy };
    }
    const seen = holderSeen!;
    publishPortStatus(
      buildPortStatus({
        ...base,
        preferredBusy: true,
        holder: seen.found.holder,
        legacy: seen.legacy,
        unknownReason: seen.found.unknownReason,
      }),
    );
  } catch (err) {
    log.warn(`shell: looking at the preferred port failed: ${err}`);
  }
}

/** Watch the preferred port while running elsewhere; stop watching once back. */
function syncPortWatch(): void {
  const off = engine.isUp && engine.port !== engine.preferred;
  if (off && !portWatchTimer) {
    portWatchTimer = setInterval(() => void lookAtPreferredPort(), PORT_WATCH_MS);
  } else if (!off && portWatchTimer) {
    clearInterval(portWatchTimer);
    portWatchTimer = null;
  }
}

/**
 * Restart the engine, which starts from the preferred port again (engine.ts
 * launch). The window goes to the splash first and reloads at the new origin
 * when the engine is ready. The overlay in vMix reconnects by itself.
 */
async function moveEngine(why: string, kind: "auto" | "asked"): Promise<void> {
  if (moving) return;
  moving = true;
  const from = engine.port;
  try {
    log.info(`shell: ${why}; restarting the engine (now on ${from}, preferred ${engine.preferred})`);
    await leaveUi(`Moving Live Captions to port ${engine.preferred}…`);
    await engine.shutdown();
    await engine.start();
  } finally {
    moving = false;
  }
  if (engine.isUp && engine.port === engine.preferred && from !== engine.preferred) {
    const n = movedBackNotice(engine.preferred, from);
    if (kind === "auto") notify(n.title, n.body);
  }
  void lookAtPreferredPort(true);
}

function onEnginePortOrReady(): void {
  syncPortWatch();
  if (!engine.isUp) return;
  if (engine.port !== engine.preferred) {
    setLastFallbackPort(engine.port);
    if (fallbackNoticeFor !== engine.port) {
      fallbackNoticeFor = engine.port;
      const n = fallbackNotice(engine.preferred, engine.port);
      log.warn(`shell: running on port ${engine.port}, not ${engine.preferred}; notification shown`);
      notify(n.title, n.body);
    }
  } else {
    setLastFallbackPort(undefined);
    fallbackNoticeFor = null;
  }
  void lookAtPreferredPort(true);
}

async function reclaimPreferredPort(): Promise<Answer> {
  const preferred = engine.preferred;
  if (moving) return { ok: false, reason: "Live Captions is already moving." };
  if (engine.isUp && engine.port === preferred) return { ok: true };
  if (!(await isPortFree(preferred))) {
    await lookAtPreferredPort(true);
    return { ok: false, reason: reclaimRefusal(currentPortStatus()) ?? `Port ${preferred} is still in use.` };
  }
  void moveEngine(`moving back to ${preferred} as asked`, "asked");
  return { ok: true };
}

async function stopPortHolder(): Promise<Answer> {
  const s = currentPortStatus();
  const preferred = s.preferred;
  if (moving) return { ok: false, reason: "Live Captions is already moving." };
  if (!s.preferredBusy || !s.holder) return { ok: false, reason: `Nothing identified is holding port ${preferred}.` };
  const h = s.holder;
  const what = s.legacy ? `the older Live Captions (${h.name})` : h.name;
  if (!s.canStop) {
    return {
      ok: false,
      reason: h.ownedByUser === false ? `${h.name} belongs to another user, so this app cannot stop it.` : `This app cannot stop ${h.name}.`,
    };
  }
  // The window named this PID; stop exactly that one, and nothing else.
  const now = await identifyHolder(preferred);
  if (!now.holder || now.holder.pid !== h.pid) {
    await lookAtPreferredPort(true);
    return { ok: false, reason: `The program on port ${preferred} changed, so nothing was stopped. Details shows the current one.` };
  }
  if (selfPids().includes(h.pid)) return { ok: false, reason: "That is this app; it was not stopped." };
  log.info(`shell: stopping ${what} (PID ${h.pid}) to free port ${preferred}, as confirmed in the window`);
  let r = await stopProcess(h.pid, false);
  if (!r.ok && r.stillRunning) {
    // The window's confirmation says it ends the program; one that ignores a
    // polite stop for 3 s is forced, and the log says so.
    log.warn(`shell: PID ${h.pid} did not stop within 3 s; forcing it`);
    r = await stopProcess(h.pid, true);
  }
  if (!r.ok) {
    log.warn(`shell: could not stop PID ${h.pid}: ${r.message ?? "unknown"}`);
    return { ok: false, reason: r.message ?? `${h.name} could not be stopped.` };
  }
  log.info(`shell: PID ${h.pid} stopped (alive: ${isAlive(h.pid)})`);
  for (let i = 0; i < 15 && !(await isPortFree(preferred)); i++) await new Promise((res) => setTimeout(res, 200));
  if (!(await isPortFree(preferred))) {
    await lookAtPreferredPort(true);
    return { ok: false, reason: `${h.name} stopped, but port ${preferred} is still in use.` };
  }
  void moveEngine(`${what} stopped`, "asked");
  return { ok: true };
}

async function setPort(port: number): Promise<Answer> {
  const problem = portProblem(port);
  if (problem) return { ok: false, reason: problem };
  if (moving) return { ok: false, reason: "Live Captions is already moving." };
  if (port === engine.port && engine.isUp) {
    // Already running there (a fallback made the new preferred): nothing to restart.
    setPrefs({ port });
    engine.preferred = port;
    log.info(`shell: port pref set to ${port}, where the engine already runs`);
    onEnginePortOrReady();
    return { ok: true };
  }
  if (!(await isPortFree(port)) && (await probe(port, 800)).kind !== "ours") {
    const found = await identifyHolder(port);
    return {
      ok: false,
      reason: `Port ${port} is in use by ${found.holder ? `${found.holder.name} (PID ${found.holder.pid})` : "another program"}, so nothing was changed. Live Captions stays on ${engine.port}.`,
    };
  }
  setPrefs({ port });
  engine.preferred = port;
  if (effectivePort() !== port) log.warn(`shell: LIVE_CAPTIONS_PORT overrides the saved port at the next launch`);
  void moveEngine(`port set to ${port}`, "asked");
  return { ok: true };
}

/** Tray: move back to the preferred port, asking first if captions are (or may be) on. */
async function moveBackFromTray(): Promise<void> {
  const capturing = await engine.capturingNow();
  if (capturing !== false && engine.isUp) {
    if (!(await confirm(moveBackWhileCapturing(engine.preferred, engine.port, capturing)))) return;
  }
  const r = await reclaimPreferredPort();
  if (!r.ok) notify(`Still on port ${engine.port}`, r.reason ?? "");
}

function engineLogsExist(): boolean {
  const candidates = [engine.consoleLog, engine.appInfo?.log_path, path.join(defaultLogDir(), "live-captions.log")];
  return candidates.some((p) => {
    try {
      return !!p && fs.statSync(p).size > 0;
    } catch {
      return false;
    }
  });
}

// ── Quit ─────────────────────────────────────────────────────────────────────

async function requestQuit(): Promise<void> {
  if (quitInProgress) return;
  if (systemEnding) {
    finishQuit(false);
    return;
  }
  // A copy run from outside the install never stops an engine it did not
  // start (most likely the installed app's): it leaves it running.
  const leaveEngine = !INSTALLED_COPY && engine.isUp && !engine.ownsProcess && !process.env.LIVE_CAPTIONS_USER_DATA;
  const capturing = leaveEngine ? false : await engine.capturingNow();
  if (capturing === true || (capturing === null && engine.isUp)) {
    if (win && !win.isDestroyed() && !win.isVisible()) showWindow();
    if (!(await confirm(quitWhileCapturing(capturing)))) {
      log.info("shell: quit cancelled at the captions-are-on prompt");
      return;
    }
  }
  quitInProgress = true;
  log.info("shell: quitting; stopping the overlay gate and the engine");
  gate.stop();
  await leaveUi("Stopping the caption engine…");
  if (updater.ready) {
    const installing = await updater.installOnQuit();
    if (installing) return; // quitAndInstall takes it from here
  }
  if (leaveEngine) {
    log.info("shell: this copy is not the installed app and did not start this engine; leaving it running");
    engine.detach();
  } else {
    await engine.shutdown();
  }
  finishQuit(true);
}

function finishQuit(clean: boolean): void {
  allowQuit = true;
  log.info(`shell: exiting${clean ? "" : " (system logoff/shutdown; engine left to the OS)"}`);
  tray?.destroy();
  app.quit();
}

app.on("before-quit", (e) => {
  if (allowQuit) return;
  e.preventDefault();
  void requestQuit();
});

// The window being closed is not a reason to quit, on any platform.
app.on("window-all-closed", () => undefined);

app.on("second-instance", () => {
  log.info("shell: second launch; showing the window");
  if (app.isReady()) showWindow();
});

app.on("activate", () => showWindow()); // macOS dock click

// ── IPC: the window.desktop bridge and the splash page ───────────────────────

function fromEngine(e: IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  try {
    return new URL(e.senderFrame?.url ?? "").origin === engineOrigin();
  } catch {
    return false;
  }
}

function fromSplash(e: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean {
  return (e.senderFrame?.url ?? "").split(/[?#]/)[0] === splashUrl();
}

function guarded<A extends unknown[], R>(fn: (...a: A) => R | Promise<R>) {
  return async (e: IpcMainInvokeEvent, ...a: A): Promise<R> => {
    if (!fromEngine(e)) throw new Error("not allowed from this page");
    return fn(...a);
  };
}

function ensureDir(p: string): string {
  try {
    fs.mkdirSync(p, { recursive: true });
  } catch {
    /* openPath will report it */
  }
  return p;
}

async function openPathFor(which: "data" | "logs" | "config"): Promise<void> {
  const info = engine.appInfo;
  let err: string;
  if (which === "config") {
    const cfg = info?.config_path ?? path.join(defaultDataDir(), "config.json");
    if (fs.existsSync(cfg)) {
      shell.showItemInFolder(cfg);
      return;
    }
    err = await shell.openPath(ensureDir(path.dirname(cfg)));
  } else if (which === "data") {
    err = await shell.openPath(ensureDir(info?.data_dir ?? defaultDataDir()));
  } else if (which === "logs") {
    err = await shell.openPath(ensureDir(info?.log_path ? path.dirname(info.log_path) : defaultLogDir()));
  } else {
    throw new Error(`unknown path ${String(which)}`);
  }
  if (err) log.warn(`openPath(${which}): ${err}`);
}

function revealLogs(): void {
  const candidates = [engine.appInfo?.log_path, engine.consoleLog, logPath()].filter(Boolean) as string[];
  const f = candidates.find((p) => fs.existsSync(p));
  if (f) shell.showItemInFolder(f);
  else void shell.openPath(ensureDir(defaultLogDir()));
}

function applyPrefSideEffects(before: DesktopPrefs, after: DesktopPrefs): void {
  if (before.launchAtLogin !== after.launchAtLogin) applyLaunchAtLogin(after.launchAtLogin);
  if (before.runOverlayGate !== after.runOverlayGate) gate.setWanted(after.runOverlayGate);
  if (before.updateChannel !== after.updateChannel) updater.setChannel(after.updateChannel);
  if (before.autoCheckUpdates !== after.autoCheckUpdates) updater.schedule(after.autoCheckUpdates);
  if (before.port !== after.port) {
    log.info(`prefs: port ${before.port} -> ${after.port}; applies at the next engine restart`);
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.getPrefs, guarded(() => getPrefs()));
  ipcMain.handle(
    IPC.setPrefs,
    guarded((patch: Partial<DesktopPrefs>) => {
      if (!patch || typeof patch !== "object") throw new Error("prefs must be an object");
      const before = getPrefs();
      const after = setPrefs(patch);
      log.info(`prefs: ${JSON.stringify(patch)}`);
      applyPrefSideEffects(before, after);
      return after;
    }),
  );
  ipcMain.handle(
    IPC.restartEngine,
    guarded(async (opts?: { force?: boolean }) => {
      const force = opts?.force === true;
      // A saved port change applies here: the restart starts from the preferred port.
      const before = engine.preferred;
      engine.preferred = effectivePort();
      const r = await engine.restart(force);
      if (!r.ok && engine.isUp) engine.preferred = before;
      return r;
    }),
  );
  ipcMain.handle(
    IPC.openPath,
    guarded((which: "data" | "logs" | "config") => openPathFor(which)),
  );
  ipcMain.handle(IPC.revealLogs, guarded(() => revealLogs()));
  ipcMain.handle(
    IPC.copyText,
    guarded((text: string) => clipboard.writeText(String(text ?? "").slice(0, 100_000))),
  );
  ipcMain.handle(
    IPC.setTitleBarTheme,
    guarded((theme: WindowTheme) => {
      if (theme !== "dark" && theme !== "light" && theme !== "system") throw new Error("theme must be dark, light or system");
      if (theme === getWindowTheme() && nativeTheme.themeSource === theme) return;
      setWindowTheme(theme);
      // nativeTheme fires "updated", which re-colours the window.
      nativeTheme.themeSource = theme;
    }),
  );
  ipcMain.handle(IPC.getPortStatus, guarded(() => settledPortStatus()));
  ipcMain.handle(IPC.setPort, guarded((port: number) => setPort(Number(port))));
  ipcMain.handle(IPC.reclaimPreferredPort, guarded(() => reclaimPreferredPort()));
  ipcMain.handle(IPC.stopPortHolder, guarded(() => stopPortHolder()));
  ipcMain.handle(IPC.checkForUpdates, guarded(() => updater.check()));
  ipcMain.handle(IPC.installUpdate, guarded(() => updater.install()));

  ipcMain.on(IPC.getUiStateSync, (e) => {
    // The preload asks while the page loads; only the engine's page gets it.
    e.returnValue = fromEngine(e) && uiStore ? uiStore.snapshot() : {};
  });
  ipcMain.on(IPC.setUiState, (e, key: unknown, value: unknown) => {
    if (!fromEngine(e) || !uiStore) return;
    const r = uiStore.set(key, value);
    if (!r.ok) log.warn(`ui state: refused: ${r.reason}`);
  });
  ipcMain.on(IPC.splashReady, (e) => {
    if (fromSplash(e)) e.sender.send(IPC.splashState, splashState);
  });
  ipcMain.on(IPC.splashRetry, (e) => {
    if (!fromSplash(e)) return;
    setSplash({ kind: "starting", message: "Starting the caption engine…" });
    void engine.retry();
  });
  ipcMain.on(IPC.splashOpenLogs, (e) => {
    if (fromSplash(e)) revealLogs();
  });
}

// ── Menu (macOS needs one for Cmd+C/V/Q to work at all) ──────────────────────

function buildMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { label: "Preferences…", accelerator: "Cmd+,", click: () => openPreferences() },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { label: "Quit Live Captions", accelerator: "Cmd+Q", click: () => void requestQuit() },
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "togglefullscreen" }],
      },
      { role: "windowMenu" },
    ]),
  );
}

function openPreferences(): void {
  showWindow();
  if (engine.isUp) void loadUi(PREFERENCES_PATH);
}

// ── Boot ─────────────────────────────────────────────────────────────────────

async function boot(): Promise<void> {
  // The UI's last theme choice, before the first window is drawn: the splash
  // (prefers-color-scheme) and the title-bar symbols then match it.
  nativeTheme.themeSource = getWindowTheme();
  nativeTheme.on("updated", () => {
    if (win && !win.isDestroyed()) applyTheme(win);
  });
  const prefs = getPrefs();
  const port = effectivePort();
  log.info("=".repeat(64));
  log.info(
    `shell: Live Captions ${app.getVersion()} starting - pid ${process.pid}, ` +
      `${app.isPackaged ? "packaged" : "dev"}, ${process.platform}/${process.arch}, port ${port}`,
  );

  buildMenu();
  uiStore = new UiStateStore(path.join(app.getPath("userData"), UI_STATE_FILE), undefined, (m) => log.warn(m));
  engine = new EngineSupervisor(port, defaultLogDir(), getLastFallbackPort);
  gate = new OverlayGateSupervisor(path.join(app.getPath("userData"), "overlay-gate.pid"), engine.port);
  updater = new Updater({
    capturingNow: () => engine.capturingNow(),
    stopEngine: async () => {
      gate.stop();
      await leaveUi("Installing the update…");
      return engine.shutdown();
    },
    beforeInstallQuit: () => {
      allowQuit = true;
      quitInProgress = true;
    },
  });
  updater.setChannel(prefs.updateChannel);

  tray = new AppTray({
    open: () => showWindow(),
    copyOverlayUrl: () => {
      clipboard.writeText(overlayUrl());
      notify("Overlay URL copied", overlayUrl());
    },
    startCaptions: () => showWindow(), // the device and profile are chosen in the window
    stopCaptions: async () => {
      if (await confirm(stopCaptions())) await engine.stopCaptions();
    },
    preferences: () => openPreferences(),
    moveBack: () => void moveBackFromTray(),
    checkForUpdates: async () => {
      const s = await updater.check();
      if (s.state === "none") notify("Live Captions is up to date", `Version ${app.getVersion()}`);
      else if (s.state === "error") notify("Update check failed", s.message ?? "");
    },
    installUpdate: async () => {
      const r = await updater.install();
      if (!r.ok) notify("Update not installed", r.reason ?? "");
    },
    quit: () => void requestQuit(),
  });

  engine.on("status", (s: EngineStatus) => {
    sendToUi(IPC.engineStatus, s);
    refreshTray();
    syncPortWatch();
    if (!engine.lastFailure && (s.state === "starting" || s.state === "restarting")) {
      setSplash({ kind: "starting", message: s.message ?? "Starting the caption engine…" });
    }
  });
  engine.on("capturing", (c: boolean | null) => {
    refreshTray();
    void updater.capturingChanged(c);
  });
  engine.on("ready", () => {
    // onEnginePage compares with the CURRENT port: after a move it is false,
    // and the window reloads at the new origin.
    if (win && !win.isDestroyed() && !onEnginePage()) void loadUi();
    // The gate follows the port the engine actually listens on (the ready
    // line's); the first ready also starts it, if the pref is on.
    gate.setPort(engine.port);
    if (!gateStarted) {
      gateStarted = true;
      gate.setWanted(getPrefs().runOverlayGate);
    }
    onEnginePortOrReady();
  });
  engine.on("port", (p: number) => {
    // A fallback, a move back, setPort, reclaim: the gate restarts on the new port.
    gate.setPort(p);
    refreshTray();
    if (engine.isUp) onEnginePortOrReady();
  });
  engine.on("failed", (f: Failure) => {
    setSplash({
      kind: "failed",
      title: f.title,
      message: f.message,
      logLines: f.logLines,
      logPath: f.logPath,
      hasLogs: engineLogsExist(),
    });
    // While the UI is showing and the engine is merely restarting, the UI's own
    // offline banner says so; the failure page is for when it will not come back.
    if (engine.status.state === "down" || !onEnginePage()) void showSplash();
  });
  engine.on("unexpected-exit", (why: string) => notify("Caption engine restarting", why));

  updater.onStatus((s: UpdateStatus) => {
    sendToUi(IPC.updateStatus, s);
    refreshTray();
    if (s.state === "ready") notify("Update ready", s.message ?? "");
  });

  registerIpc();

  // Launch at login: make the OS match the pref (first run on Windows turns it on).
  if (app.isPackaged && isLaunchAtLogin() !== prefs.launchAtLogin) applyLaunchAtLogin(prefs.launchAtLogin);

  const startHidden = prefs.startHidden && launchedAtLogin();
  ensureWindow();
  if (startHidden) {
    log.info("shell: launched at login; starting hidden in the tray");
    if (process.platform === "darwin") app.dock?.hide();
  } else {
    win!.once("ready-to-show", () => showWindow());
  }

  // The gate starts at the engine's first ready (above), once its port is known.
  gate.reapOrphan();
  updater.schedule(prefs.autoCheckUpdates);

  // macOS/Linux logoff or shutdown (Windows: the window's session-end).
  powerMonitor.on("shutdown", () => onSystemEnding());

  await engine.start();
}

function onSystemEnding(): void {
  log.info("shell: the system is logging off or shutting down");
  systemEnding = true;
  engine?.detach();
}


process.on("uncaughtException", (err) => {
  // Logged, not fatal: a shell bug must not become "the shell exited", and the
  // engine runs on regardless.
  log.error(`shell: uncaught exception: ${err?.stack ?? err}`);
});
process.on("unhandledRejection", (r) => log.error(`shell: unhandled rejection: ${String(r)}`));

if (isPrimary) app.whenReady().then(boot, (err) => log.error(`shell: failed before ready: ${err}`));
