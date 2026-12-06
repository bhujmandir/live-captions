// Desktop preferences live in the shell (electron-store), not the engine: they
// are about this machine's window, login item and updater, and the engine runs
// headless too, where none of them mean anything.
//
// ⚠️ The store file is named desktop-prefs.json and userData is moved to its own
// folder in main.ts. Electron's default userData for productName "Live Captions"
// on macOS is ~/Library/Application Support/Live Captions, which is ALSO the
// engine's data dir, and electron-store's default name is config.json, which is
// ALSO the engine's settings file. Left at the defaults, the shell would
// overwrite the engine's configuration with window prefs.

import Store from "electron-store";
import { DEFAULT_PREFS, type DesktopPrefs, type WindowTheme } from "../shared/types";

interface Bounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

interface Schema {
  prefs: DesktopPrefs;
  windowBounds: Bounds | null;
  /** The one-time "still running in the tray" notice has been shown. */
  trayHintShown: boolean;
  /** The UI's last theme choice, so the next launch's splash and chrome match it. */
  windowTheme: WindowTheme;
  /** Where the engine ran when it was not on the preferred port; 0 when it was. */
  lastFallbackPort: number;
}

let store: Store<Schema> | null = null;

function s(): Store<Schema> {
  if (!store) {
    store = new Store<Schema>({
      name: "desktop-prefs",
      defaults: { prefs: DEFAULT_PREFS, windowBounds: null, trayHintShown: false, windowTheme: "system", lastFallbackPort: 0 },
      // A corrupt prefs file must not stop the shell (and so the engine) from
      // starting on a hall PC with nobody at it. These are re-creatable.
      clearInvalidConfig: true,
    });
  }
  return store;
}

export function getPrefs(): DesktopPrefs {
  return { ...DEFAULT_PREFS, ...s().get("prefs") };
}

/** Validates each key; an invalid value is refused rather than stored. */
export function setPrefs(patch: Partial<DesktopPrefs>): DesktopPrefs {
  const cur = getPrefs();
  const next: DesktopPrefs = { ...cur };
  const bools = ["launchAtLogin", "startHidden", "runOverlayGate", "autoCheckUpdates"] as const;
  for (const k of bools) {
    if (k in patch) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false`);
      next[k] = patch[k] as boolean;
    }
  }
  if ("updateChannel" in patch) {
    if (patch.updateChannel !== "stable" && patch.updateChannel !== "beta") {
      throw new Error(`updateChannel must be "stable" or "beta"`);
    }
    next.updateChannel = patch.updateChannel;
  }
  if ("port" in patch) {
    const p = patch.port;
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1024 || p > 65535) {
      throw new Error("port must be a whole number from 1024 to 65535");
    }
    next.port = p;
  }
  s().set("prefs", next);
  return next;
}

export function getBounds(): Bounds | null {
  return s().get("windowBounds");
}

export function setBounds(b: Bounds): void {
  s().set("windowBounds", b);
}

export function prefsPath(): string {
  return s().path;
}

/**
 * The port the shell uses. LIVE_CAPTIONS_PORT overrides the pref for testing a
 * build beside a running hall engine without touching saved prefs.
 */
export function effectivePort(): number {
  const env = Number(process.env.LIVE_CAPTIONS_PORT);
  if (Number.isInteger(env) && env > 0 && env < 65536) return env;
  return getPrefs().port;
}

export function getFlag(key: "trayHintShown"): boolean {
  return s().get(key) === true;
}

export function setFlag(key: "trayHintShown", v: boolean): void {
  s().set(key, v);
}

export function getWindowTheme(): WindowTheme {
  const t = s().get("windowTheme");
  return t === "dark" || t === "light" ? t : "system";
}

export function setWindowTheme(t: WindowTheme): void {
  s().set("windowTheme", t);
}

/** Where the engine last ran off the preferred port, so a new shell finds an engine left there. */
export function getLastFallbackPort(): number | undefined {
  const p = s().get("lastFallbackPort");
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : undefined;
}

export function setLastFallbackPort(p: number | undefined): void {
  if ((s().get("lastFallbackPort") || 0) !== (p ?? 0)) s().set("lastFallbackPort", p ?? 0);
}
