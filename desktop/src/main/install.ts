// Is this the installed app, or a copy run from somewhere else (a build in
// desktop/release/, a downloaded zip, `electron .`)? No Electron imports:
// tested under `node --test` (test/install.test.ts).
//
// Only the installed app uses the real "Live Captions Desktop" folder, which
// holds the shell's prefs AND its single-instance lock. Any other copy gets a
// folder of its own, so trying a build never rewrites the hall machine's
// settings, and the two never fight over (or share) the lock.

import path from "node:path";

export const USER_DATA_NAME = "Live Captions Desktop";
export const OTHER_COPY_USER_DATA_NAME = "Live Captions Desktop (other copy)";

function under(child: string, parent: string | undefined, sep: string, caseless: boolean): boolean {
  if (!parent) return false;
  const norm = (p: string) => {
    const t = p.replace(/[\\/]+$/, "") + sep;
    return caseless ? t.toLowerCase() : t;
  };
  return norm(child).startsWith(norm(parent));
}

/**
 * Where an installer puts the app:
 *   macOS    /Applications or ~/Applications (the .app dragged there)
 *   Windows  %LOCALAPPDATA%\Programs (NSIS per-user), Program Files (per-machine)
 *   Linux    an AppImage ($APPIMAGE set by its runtime), /opt or /usr (.deb)
 */
export function isInstalledCopy(
  execPath: string,
  platform: string,
  env: Record<string, string | undefined>,
  home: string,
): boolean {
  if (platform === "darwin") {
    return under(execPath, "/Applications", "/", false) || under(execPath, path.posix.join(home, "Applications"), "/", false);
  }
  if (platform === "win32") {
    const programs = env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Programs") : undefined;
    return [programs, env.ProgramFiles ?? env.PROGRAMFILES, env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"]].some(
      (p) => under(execPath, p, "\\", true),
    );
  }
  if (env.APPIMAGE) return true;
  return under(execPath, "/opt", "/", false) || under(execPath, "/usr", "/", false);
}

/**
 * The shell's userData folder: the test switch if given, the real folder for
 * the installed app, a separate one for every other copy.
 */
export function userDataDir(o: {
  appData: string;
  packaged: boolean;
  installed: boolean;
  override?: string;
}): string {
  if (o.override) return o.override;
  return path.join(o.appData, o.packaged && o.installed ? USER_DATA_NAME : OTHER_COPY_USER_DATA_NAME);
}
