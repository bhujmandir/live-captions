// Launch at login. Windows and macOS through Electron; Linux through an XDG
// autostart entry, which Electron does not manage.
//
// Start hidden is a separate pref: the login launch carries --hidden on
// Windows and Linux, and macOS reports wasOpenedAtLogin. The window's absence
// is not the signal that captions are up; the tray icon and the overlay are.

import { app } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "./log";

export const HIDDEN_FLAG = "--hidden";

function linuxAutostartFile(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "autostart", "live-captions.desktop");
}

function linuxExecPath(): string {
  // An AppImage's execPath is inside a temporary mount; the stable path is $APPIMAGE.
  return process.env.APPIMAGE || process.execPath;
}

export function applyLaunchAtLogin(enabled: boolean): void {
  if (!app.isPackaged) {
    log.info(`autostart: not changed in a dev run (would set ${enabled})`);
    return;
  }
  try {
    if (process.platform === "linux") {
      const file = linuxAutostartFile();
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const exec = linuxExecPath().replace(/(["\\`$])/g, "\\$1");
        fs.writeFileSync(
          file,
          [
            "[Desktop Entry]",
            "Type=Application",
            "Name=Live Captions",
            "Comment=Live captions for the hall",
            `Exec="${exec}" ${HIDDEN_FLAG}`,
            "Terminal=false",
            "X-GNOME-Autostart-enabled=true",
            "",
          ].join("\n"),
        );
      } else if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } else if (process.platform === "win32") {
      app.setLoginItemSettings({ openAtLogin: enabled, args: [HIDDEN_FLAG] });
    } else {
      app.setLoginItemSettings({ openAtLogin: enabled });
    }
    log.info(`autostart: launch at login ${enabled ? "on" : "off"}; reads back ${isLaunchAtLogin()}`);
  } catch (err) {
    log.error(`autostart: could not set launch at login to ${enabled}: ${err}`);
  }
}

/** Read back what the OS has, rather than trusting what was asked for. */
export function isLaunchAtLogin(): boolean {
  try {
    if (process.platform === "linux") return fs.existsSync(linuxAutostartFile());
    if (process.platform === "win32") return app.getLoginItemSettings({ args: [HIDDEN_FLAG] }).openAtLogin;
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

export function launchedAtLogin(): boolean {
  if (process.argv.includes(HIDDEN_FLAG)) return true;
  if (process.platform === "darwin") {
    try {
      return app.getLoginItemSettings().wasOpenedAtLogin === true;
    } catch {
      return false;
    }
  }
  return false;
}
