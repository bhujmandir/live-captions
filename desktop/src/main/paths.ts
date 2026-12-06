// Where things are. Two worlds:
//
//   packaged  the PyInstaller engine sits in <resources>/engine/ (electron-builder
//             extraResources), and is run directly.
//   dev       `uv run live_captions.py ...` from the repo root, or a built engine
//             named by LIVE_CAPTIONS_ENGINE (useful to test dist/engine without
//             packaging the whole app).
//
// The engine's directories are the engine's business (it reports them on
// GET /api/app). The fallbacks below mirror platformdirs' defaults for
// appname "Live Captions", appauthor=False, so "Open logs" still opens the right
// folder when the engine is down, which is exactly when someone needs it.

import { app } from "electron";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const APP_DIR_NAME = "Live Captions";

export interface EngineCommand {
  command: string;
  /** Arguments that precede the subcommand (e.g. ["run", "live_captions.py"]). */
  prefix: string[];
  cwd: string;
  /** What to show a human when it fails to start. */
  describe: string;
}

function exeName(): string {
  return process.platform === "win32" ? "live-captions.exe" : "live-captions";
}

export function repoRoot(): string {
  // desktop/ is the app path in dev; the repo root is one up.
  return path.resolve(app.getAppPath(), "..");
}

export function engineCommand(): EngineCommand {
  const override = process.env.LIVE_CAPTIONS_ENGINE;
  if (override) {
    return { command: override, prefix: [], cwd: path.dirname(override), describe: override };
  }
  if (app.isPackaged) {
    const dir = path.join(process.resourcesPath, "engine");
    const exe = path.join(dir, exeName());
    return { command: exe, prefix: [], cwd: dir, describe: exe };
  }
  const root = repoRoot();
  return {
    command: process.platform === "win32" ? "uv.exe" : "uv",
    prefix: ["run", "live_captions.py"],
    cwd: root,
    describe: `uv run live_captions.py (in ${root})`,
  };
}

export function engineExists(cmd: EngineCommand): boolean {
  if (!path.isAbsolute(cmd.command)) return true; // on PATH; spawn will say if not
  return fs.existsSync(cmd.command);
}

/** platformdirs.user_data_dir("Live Captions", appauthor=False) */
export function defaultDataDir(): string {
  const home = os.homedir();
  if (process.env.LIVE_CAPTIONS_DATA_DIR) return process.env.LIVE_CAPTIONS_DATA_DIR;
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support", APP_DIR_NAME);
    case "win32":
      return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), APP_DIR_NAME);
    default:
      return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), APP_DIR_NAME);
  }
}

/** platformdirs.user_log_dir("Live Captions", appauthor=False) */
export function defaultLogDir(): string {
  const home = os.homedir();
  if (process.env.LIVE_CAPTIONS_LOG_DIR) return process.env.LIVE_CAPTIONS_LOG_DIR;
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Logs", APP_DIR_NAME);
    case "win32":
      return path.join(defaultDataDir(), "Logs");
    default:
      return path.join(process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), APP_DIR_NAME, "log");
  }
}

/** The bundled assets (icons, splash page) inside the app. */
export function assetPath(...parts: string[]): string {
  return path.join(app.getAppPath(), "dist", ...parts);
}
