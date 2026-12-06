// The vMix overlay gate (tools/vmix/overlay_gate.py), supervised when the
// runOverlayGate pref is on: `live-captions overlay-gate --captions-port N`.
// The supervising logic (one gate at a time, restart on a port change,
// backoff) is overlaygate.ts; this file gives it the real spawner, its console
// log, and the pid file, so a shell that crashed and came back stops the
// orphan before starting a fresh one.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "./log";
import { engineCommand, engineExists, defaultLogDir } from "./paths";
import { OverlayGateCore, rollIfLarge } from "./overlaygate";

function processCommandLine(pid: number): string | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
      });
      return out.includes(`"${pid}"`) ? out : null;
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

export class OverlayGateSupervisor extends OverlayGateCore {
  constructor(
    private pidFile: string,
    port: number,
    logDir = defaultLogDir(),
  ) {
    const consoleLog = path.join(logDir, "overlay-gate-console.log");
    super(
      {
        command: engineCommand,
        exists: engineExists,
        spawn: (cmd, args) => {
          let out: number | "ignore" = "ignore";
          try {
            fs.mkdirSync(logDir, { recursive: true });
            rollIfLarge(consoleLog);
            out = fs.openSync(consoleLog, "a");
          } catch (err) {
            log.warn(`gate: cannot open ${consoleLog}: ${err}`);
          }
          try {
            return spawn(cmd.command, args, {
              cwd: cmd.cwd,
              env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
              stdio: ["ignore", out, out],
              windowsHide: true,
            });
          } finally {
            if (typeof out === "number") fs.closeSync(out);
          }
        },
        pidChanged: (pid) => {
          try {
            if (pid === null) {
              fs.unlinkSync(pidFile);
            } else {
              fs.mkdirSync(path.dirname(pidFile), { recursive: true });
              fs.writeFileSync(pidFile, String(pid));
            }
          } catch (err) {
            if (pid !== null) log.warn(`gate: cannot write ${pidFile}: ${err}`);
          }
        },
        info: (m) => log.info(m),
        warn: (m) => log.warn(m),
        error: (m) => log.error(m),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (t) => clearTimeout(t as NodeJS.Timeout),
      },
      port,
    );
  }

  /** Stop a gate left behind by a previous shell, if the pid is still a gate. */
  reapOrphan(): void {
    let pid: number;
    try {
      pid = Number(fs.readFileSync(this.pidFile, "utf8").trim());
    } catch {
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0) return;
    const cmdline = processCommandLine(pid);
    if (cmdline && /live-captions|overlay.gate|live_captions/i.test(cmdline)) {
      log.warn(`gate: stopping an orphaned overlay gate (pid ${pid}) left by a previous run`);
      try {
        process.kill(pid);
      } catch (err) {
        log.warn(`gate: could not stop pid ${pid}: ${err}`);
      }
    }
    try {
      fs.unlinkSync(this.pidFile);
    } catch {
      /* already gone */
    }
  }
}
