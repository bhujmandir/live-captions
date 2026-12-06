// The shell's own log. Everything the shell decides about the engine is
// written here, so a hall PC that misbehaved overnight can be read the next
// morning: which engine it attached to, every restart and why, every update
// offered and refused. Flushed per line (appendFileSync): the property that
// matters is that a crash leaves the line before it on disk.

import fs from "node:fs";
import path from "node:path";

let file: string | null = null;
const MAX_BYTES = 5 * 1024 * 1024;

export function initLog(dir: string): string | null {
  try {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, "desktop.log");
    // One generation of rollover is enough for a shell log.
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + ".1");
    } catch {
      /* no file yet */
    }
  } catch {
    file = null;
  }
  return file;
}

export function logPath(): string | null {
  return file;
}

function write(level: string, msg: string): void {
  const line = `${new Date().toISOString()} ${level.padEnd(5)} ${msg}`;
  if (level === "ERROR" || level === "WARN") console.error(line);
  else console.log(line);
  if (!file) return;
  try {
    fs.appendFileSync(file, line + "\n");
  } catch {
    /* a full disk must not take the shell down with it */
  }
}

export const log = {
  info: (m: string) => write("INFO", m),
  warn: (m: string) => write("WARN", m),
  error: (m: string) => write("ERROR", m),
};
