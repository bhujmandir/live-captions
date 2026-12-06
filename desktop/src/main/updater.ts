// Updates from GitHub Releases (electron-updater).
//
// The rule: NEVER INSTALL WHILE CAPTURING. Installing replaces the engine
// binary, which means stopping the engine, which means the hall screen goes
// blank mid-katha. So:
//
//   * Checked at launch and every 6 h (pref autoCheckUpdates).
//   * Not even DOWNLOADED while capturing: a hall PC is usually also pushing the
//     YouTube stream, and 150 MB in the middle of it competes for the uplink.
//     The download starts once captions stop.
//   * Installed only when someone asks (installUpdate, refused while capturing
//     or when capturing cannot be determined), or at a deliberate Quit.
//   * autoInstallOnAppQuit is OFF: the engine runs out of the install folder and
//     has to be stopped before the installer runs, which only the quit path
//     in main.ts knows how to do.

import { app } from "electron";
import { autoUpdater } from "electron-updater";
import { log } from "./log";
import type { UpdateStatus } from "../shared/types";

const SIX_HOURS = 6 * 60 * 60 * 1000;

export interface UpdaterHooks {
  /** Fresh capturing state; null = unknown. */
  capturingNow(): Promise<boolean | null>;
  /** Stop the engine before the installer runs. Resolves true when it is gone. */
  stopEngine(): Promise<boolean>;
  /** Prepare the app to quit for an install (window close handlers off). */
  beforeInstallQuit(): void;
}

export class Updater {
  status: UpdateStatus = { state: "idle" };
  private listeners = new Set<(s: UpdateStatus) => void>();
  private timer: NodeJS.Timeout | null = null;
  private pendingDownload = false;
  private enabled: boolean;

  constructor(private hooks: UpdaterHooks) {
    // No updater in a dev run: there is no app-update.yml and nothing to replace.
    this.enabled = app.isPackaged && !process.env.LIVE_CAPTIONS_NO_UPDATES;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = {
      info: (m: unknown) => log.info(`updater: ${m}`),
      warn: (m: unknown) => log.warn(`updater: ${m}`),
      error: (m: unknown) => log.error(`updater: ${m}`),
      debug: () => undefined,
    };

    autoUpdater.on("checking-for-update", () => this.set({ state: "checking" }));
    autoUpdater.on("update-not-available", () => this.set({ state: "none", message: "Live Captions is up to date." }));
    autoUpdater.on("update-available", (info) => {
      this.set({ state: "available", version: info.version, message: `Version ${info.version} is available.` });
      void this.downloadWhenIdle();
    });
    autoUpdater.on("download-progress", (p) =>
      this.set({ state: "downloading", version: this.status.version, progress: Math.round(p.percent) }),
    );
    autoUpdater.on("update-downloaded", (info) =>
      this.set({
        state: "ready",
        version: info.version,
        message: `Version ${info.version} is ready. It installs when you restart Live Captions with captions off.`,
      }),
    );
    autoUpdater.on("error", (err) =>
      this.set({ state: "error", version: this.status.version, message: String(err?.message ?? err) }),
    );
  }

  setChannel(channel: "stable" | "beta"): void {
    autoUpdater.allowPrerelease = channel === "beta";
    autoUpdater.channel = channel === "beta" ? "beta" : "latest";
    // Setting `channel` turns allowDowngrade on as a side effect. Never step a
    // hall PC backwards: a machine moved from beta to stable waits for the next
    // stable release above the beta it has.
    autoUpdater.allowDowngrade = false;
  }

  onStatus(cb: (s: UpdateStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private set(s: UpdateStatus): void {
    this.status = s;
    log.info(`updater: ${s.state}${s.version ? " " + s.version : ""}${s.message ? " - " + s.message : ""}`);
    for (const cb of this.listeners) cb(s);
  }

  schedule(on: boolean): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!on || !this.enabled) return;
    setTimeout(() => void this.check(), 15_000).unref();
    this.timer = setInterval(() => void this.check(), SIX_HOURS);
  }

  async check(): Promise<UpdateStatus> {
    if (!this.enabled) {
      this.set({ state: "none", message: "Updates are checked only in an installed build." });
      return this.status;
    }
    if (this.status.state === "downloading" || this.status.state === "ready") return this.status;
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.set({ state: "error", message: String((err as Error)?.message ?? err) });
    }
    return this.status;
  }

  /** Called when capturing changes: a deferred download may start now. */
  async capturingChanged(capturing: boolean | null): Promise<void> {
    if (capturing === false && this.pendingDownload) await this.downloadWhenIdle();
  }

  private async downloadWhenIdle(): Promise<void> {
    if (this.status.state !== "available") return;
    const c = await this.hooks.capturingNow();
    if (c !== false) {
      this.pendingDownload = true;
      log.info("updater: download deferred until captions are off");
      this.set({
        ...this.status,
        message: `Version ${this.status.version} is available. It downloads once captions are off.`,
      });
      return;
    }
    this.pendingDownload = false;
    try {
      this.set({ state: "downloading", version: this.status.version, progress: 0 });
      await autoUpdater.downloadUpdate();
    } catch (err) {
      this.set({ state: "error", version: this.status.version, message: String((err as Error)?.message ?? err) });
    }
  }

  get ready(): boolean {
    return this.status.state === "ready";
  }

  /** Install now, relaunching after. Refused while capturing, or when that is unknown. */
  async install(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.ready) return { ok: false, reason: "No update has been downloaded." };
    const c = await this.hooks.capturingNow();
    if (c === true) return { ok: false, reason: "Captions are on. The update installs once they are stopped." };
    if (c === null) {
      return { ok: false, reason: "Cannot tell whether captions are on, so the update was not installed." };
    }
    return this.installAfterEngineStopped(true);
  }

  /** The quit path: the operator has already agreed to stop captions. */
  async installOnQuit(): Promise<boolean> {
    if (!this.ready) return false;
    const r = await this.installAfterEngineStopped(false);
    return r.ok;
  }

  private async installAfterEngineStopped(relaunch: boolean): Promise<{ ok: boolean; reason?: string }> {
    const gone = await this.hooks.stopEngine();
    if (!gone) {
      return { ok: false, reason: "The caption engine would not stop, so the update was not installed." };
    }
    log.info(`updater: installing ${this.status.version}${relaunch ? " and relaunching" : ""}`);
    this.hooks.beforeInstallQuit();
    // isSilent: per-user NSIS, no wizard on the hall PC. isForceRunAfter: relaunch.
    autoUpdater.quitAndInstall(true, relaunch);
    return { ok: true };
  }
}
