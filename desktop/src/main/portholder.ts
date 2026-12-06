// Who is on the port, and can we get it back?
//
// When the engine's port is taken, "another program" is not an answer anyone
// can act on. This finds the process listening on the port, names it the way
// a person would ("Python (http.server)", PID, since when), says whether it is
// the user's own (so it may be stopped from here), finds a free port to offer
// instead, and stops the holder when asked.
//
// Everything here is best effort and never throws: each OS command has a 3 s
// timeout, and a failure becomes an honest "could not tell" with the reason.
// The parsers are pure functions so they are tested against captured output
// (test/portholder.test.ts), on any OS.
//
// No Electron imports: this module also runs under `node --test`.

import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const HALL_PORT = 8765; // ADR 0002: vMix composites the overlay from this port
const CMD_TIMEOUT_MS = 3000;

export interface Holder {
  pid: number;
  /** What a person would call it: "Python (http.server)", "Live Captions", "Node.js". */
  name: string;
  /** The executable's own name, as the OS reports it ("Python", "python.exe"). */
  process: string;
  /** Full command line, when the OS would tell us. */
  commandLine?: string;
  /** When it started, as an ISO string, when known. */
  startedAt?: string;
  /** true: runs as the current user, so it may be stopped from here. null: unknown. */
  ownedByUser: boolean | null;
}

export interface HolderResult {
  holder: Holder | null;
  /** How it was found, or why it could not be: shown under "Details". */
  diagnostics: string[];
  /** When holder is null: a sentence for the screen. */
  unknownReason?: string;
}

export type Classification = "ours" | "older-live-captions" | "other";

// ── Running OS commands without ever throwing ────────────────────────────────

export interface RunResult {
  ok: boolean;
  stdout: string;
  error?: string;
}

export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

export const runCommand: Runner = (cmd, args) =>
  new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        {
          timeout: CMD_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          // Fixed, English formats (ps lstart, netstat) whatever the user's locale.
          env: { ...process.env, LC_ALL: "C", LANG: "C" },
        },
        (err, stdout) => {
          const out = String(stdout ?? "");
          if (err) {
            const e = err as NodeJS.ErrnoException & { killed?: boolean };
            const why = e.killed ? "timed out" : e.code === "ENOENT" ? "not installed" : e.message.split("\n")[0];
            // lsof exits 1 when it found nothing: still a valid (empty) answer.
            resolve({ ok: out.trim().length > 0, stdout: out, error: `${cmd}: ${why}` });
          } else {
            resolve({ ok: true, stdout: out });
          }
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: "", error: `${cmd}: ${String(err)}` });
    }
  });

// ── Parsers (pure) ───────────────────────────────────────────────────────────

/** `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpcn`: lines p<pid>, c<command>, f<fd>, n<addr>. */
export function parseLsof(out: string): { pid: number; process: string } | null {
  let pid = 0;
  let proc = "";
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      if (pid) break; // first process only
      pid = Number(line.slice(1));
    } else if (line.startsWith("c") && pid && !proc) {
      proc = line.slice(1);
    }
  }
  return pid > 0 ? { pid, process: proc } : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * `ps -o uid=,lstart=,command= -p <pid>`. lstart is "Wed Nov  4 08:43:56 2026"
 * (C locale) or "Wed  4 Nov 08:43:56 2026" (some locales); both are accepted.
 * The time is local, so the result is built in local time.
 */
export function parsePs(out: string): { uid?: number; startedAt?: string; commandLine?: string } | null {
  const line = out.split(/\r?\n/).find((l) => l.trim().length > 0);
  if (!line) return null;
  const m =
    /^\s*(?:(\d+)\s+)?\w{3}\s+(?:(\d{1,2})\s+([A-Za-z]{3})|([A-Za-z]{3})\s+(\d{1,2}))\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.*)$/.exec(
      line,
    );
  if (!m) return { commandLine: line.trim() };
  const [, uid, d1, mon1, mon2, d2, hh, mm, ss, yyyy, cmd] = m;
  const month = MONTHS.indexOf((mon1 ?? mon2 ?? "").toLowerCase());
  const day = Number(d1 ?? d2);
  let startedAt: string | undefined;
  if (month >= 0 && day > 0) {
    const d = new Date(Number(yyyy), month, day, Number(hh), Number(mm), Number(ss));
    if (!Number.isNaN(d.getTime())) startedAt = d.toISOString();
  }
  return { uid: uid !== undefined ? Number(uid) : undefined, startedAt, commandLine: cmd.trim() };
}

/** `ss -ltnpH`: `LISTEN 0 5 127.0.0.1:8765 0.0.0.0:* users:(("python3",pid=1234,fd=3))`. */
export function parseSs(out: string, port: number): { pid: number; process: string } | null {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    // Local address is the 4th column; it ends in :<port> (IPv4, [v6] or *).
    const local = cols[3];
    if (!local.endsWith(`:${port}`)) continue;
    const u = /users:\(\("([^"]*)",pid=(\d+)/.exec(line);
    if (u) return { pid: Number(u[2]), process: u[1] };
  }
  return null;
}

/** The JSON our PowerShell snippet prints (windowsScript). */
export function parsePowerShell(out: string): {
  pid: number;
  process: string;
  commandLine?: string;
  startedAt?: string;
  owner?: string;
} | null {
  const text = out.trim();
  if (!text.startsWith("{")) return null;
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const pid = Number(j.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const created = typeof j.created === "string" && j.created ? new Date(j.created) : null;
    return {
      pid,
      process: typeof j.name === "string" ? j.name : "",
      commandLine: typeof j.cmd === "string" && j.cmd ? j.cmd : undefined,
      startedAt: created && !Number.isNaN(created.getTime()) ? created.toISOString() : undefined,
      owner: typeof j.owner === "string" && j.owner ? j.owner : undefined,
    };
  } catch {
    return null;
  }
}

/** `netstat -ano` (Windows): `  TCP    127.0.0.1:8765    0.0.0.0:0    LISTENING    1234`. */
export function parseNetstat(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0].toUpperCase() !== "TCP") continue;
    if (!cols[1].endsWith(`:${port}`)) continue;
    if (!/^LISTEN/i.test(cols[3])) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

/** `tasklist /FI "PID eq n" /FO CSV /NH`: `"python.exe","1234","Console","1","12,345 K"`. */
export function parseTasklistCsv(out: string, pid: number): string | null {
  for (const line of out.split(/\r?\n/)) {
    const cells = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    if (cells.length >= 2 && Number(cells[1]) === pid) return cells[0];
  }
  return null;
}

/** /proc/<pid>/cmdline: NUL-separated argv. */
export function parseProcCmdline(raw: string): string | undefined {
  const parts = raw.split("\0").filter((p) => p.length > 0);
  return parts.length ? parts.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ") : undefined;
}

// ── Naming ───────────────────────────────────────────────────────────────────

function exeBase(s: string): string {
  return path.basename(s.replace(/\\/g, "/")).replace(/\.exe$/i, "");
}

/** Split a command line into argv, honouring double quotes (enough for naming). */
function argv(commandLine: string): string[] {
  return [...commandLine.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/** "Python (http.server)", "Live Captions", "Node.js", or the executable's own name. */
export function friendlyName(processName: string, commandLine?: string): string {
  const args = commandLine ? argv(commandLine) : [];
  const exe = exeBase(args[0] ?? processName ?? "");
  const proc = exeBase(processName ?? "");
  const both = `${proc} ${exe}`.toLowerCase();

  if (/live-captions|live captions/.test(both) || args.some((a) => /live_captions\.py$/.test(a))) return "Live Captions";
  if (/python|pythonw|^py$/.test(both) || / py$/.test(both)) {
    const m = args.indexOf("-m");
    if (m >= 0 && args[m + 1]) return `Python (${args[m + 1]})`;
    if (args.includes("-c")) return "Python"; // inline code: nothing worth naming
    const script = args.slice(1).find((a) => !a.startsWith("-"));
    if (script) return `Python (${path.basename(script.replace(/\\/g, "/"))})`;
    return "Python";
  }
  if (/^node$|\bnode\b/.test(both)) return "Node.js";
  if (/vmix/i.test(both)) return "vMix";
  const name = proc || exe;
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : "An unknown program";
}

// ── Classification ───────────────────────────────────────────────────────────

/**
 * What answered on the port: our 1.0+ engine (attach), an older Live Captions
 * from before the desktop app (no /api/app, but /api/config has appName and
 * sarvamLangs), or something else entirely.
 */
export function classify(answers: {
  app?: { status: number; body: unknown } | null;
  config?: { status: number; body: unknown } | null;
}): Classification {
  const a = answers.app;
  const b = a?.body as Record<string, unknown> | null | undefined;
  if (a && a.status === 200 && b && typeof b === "object") {
    if (b.name === "live-captions") return "ours";
    // The first 1.0 engines had /api/app before `name` was added.
    if (!("name" in b) && "version" in b && "mode" in b) return "ours";
  }
  const c = answers.config;
  const cb = c?.body as Record<string, unknown> | null | undefined;
  if (c && c.status === 200 && cb && typeof cb === "object" && "appName" in cb && "sarvamLangs" in cb) {
    return "older-live-captions";
  }
  return "other";
}

// ── Finding the holder ───────────────────────────────────────────────────────

function windowsScript(port: number): string {
  // One PowerShell run: listener -> owning process -> its details, as JSON.
  // CreationDate is formatted here because ConvertTo-Json's own date format
  // differs between PowerShell versions.
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    `$c = Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object -First 1`,
    "if ($c) {",
    "  $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$($c.OwningProcess)\"",
    "  $o = $null; if ($p) { $o = (Invoke-CimMethod -InputObject $p -MethodName GetOwner).User }",
    "  $d = $null; if ($p -and $p.CreationDate) { $d = $p.CreationDate.ToString('o') }",
    "  [pscustomobject]@{ pid = $c.OwningProcess; name = $p.Name; cmd = $p.CommandLine; created = $d; owner = $o } | ConvertTo-Json -Compress",
    "}",
  ].join("; ");
}

async function identifyWindows(port: number, run: Runner, diag: string[]): Promise<HolderResult> {
  const ps = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsScript(port)]);
  const parsed = parsePowerShell(ps.stdout);
  if (parsed) {
    diag.push(`Found with Get-NetTCPConnection / Win32_Process (PID ${parsed.pid}).`);
    const me = os.userInfo().username.toLowerCase();
    return {
      holder: {
        pid: parsed.pid,
        process: parsed.process,
        name: friendlyName(parsed.process, parsed.commandLine),
        commandLine: parsed.commandLine,
        startedAt: parsed.startedAt,
        ownedByUser: parsed.owner ? parsed.owner.toLowerCase() === me : null,
      },
      diagnostics: diag,
    };
  }
  diag.push(ps.error ? `PowerShell: ${ps.error}` : "PowerShell found no listener.");

  const ns = await run("netstat.exe", ["-ano", "-p", "TCP"]);
  const pid = parseNetstat(ns.stdout, port);
  if (!pid) {
    diag.push(ns.error ? `netstat: ${ns.error}` : "netstat found no listener.");
    return {
      holder: null,
      diagnostics: diag,
      unknownReason: "Couldn't tell which program it is. On Windows this can need administrator rights.",
    };
  }
  const tl = await run("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  const proc = parseTasklistCsv(tl.stdout, pid) ?? "";
  diag.push(`Found with netstat (PID ${pid})${proc ? ` and tasklist (${proc})` : ""}.`);
  return {
    holder: { pid, process: proc, name: friendlyName(proc), ownedByUser: null },
    diagnostics: diag,
  };
}

async function identifyPosix(port: number, run: Runner, diag: string[]): Promise<HolderResult> {
  const lsof = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpcn"]);
  let found: { pid: number; process: string } | null = parseLsof(lsof.stdout);
  if (found) diag.push(`Found with lsof (PID ${found.pid}).`);
  else diag.push(lsof.error && !/exit code 1|Command failed/.test(lsof.error) ? `lsof: ${lsof.error}` : "lsof found no listener it may see.");

  if (!found && process.platform === "linux") {
    const ss = await run("ss", ["-ltnpH"]);
    found = parseSs(ss.stdout, port);
    if (found) diag.push(`Found with ss (PID ${found.pid}).`);
    else diag.push(ss.error ? `ss: ${ss.error}` : "ss shows no process for it (it may belong to another user).");
  }
  if (!found) {
    return {
      holder: null,
      diagnostics: diag,
      unknownReason:
        "Couldn't tell which program it is. It may belong to another user or to the system, which this app is not allowed to see.",
    };
  }

  let info = parsePs((await run("ps", ["-o", "uid=,lstart=,command=", "-p", String(found.pid)])).stdout);
  if (!info?.commandLine && process.platform === "linux") {
    try {
      info = { ...info, commandLine: parseProcCmdline(fs.readFileSync(`/proc/${found.pid}/cmdline`, "latin1")) };
    } catch {
      /* gone, or not ours to read */
    }
  }
  const myUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return {
    holder: {
      pid: found.pid,
      process: found.process,
      name: friendlyName(found.process, info?.commandLine),
      commandLine: info?.commandLine,
      startedAt: info?.startedAt,
      ownedByUser: info?.uid !== undefined && myUid !== undefined ? info.uid === myUid : null,
    },
    diagnostics: diag,
  };
}

/** Which process listens on the port. Never throws; null holder with a reason when unknown. */
export async function identifyHolder(port: number, run: Runner = runCommand): Promise<HolderResult> {
  const diag: string[] = [];
  try {
    return process.platform === "win32" ? await identifyWindows(port, run, diag) : await identifyPosix(port, run, diag);
  } catch (err) {
    diag.push(`Unexpected error: ${String(err)}`);
    return { holder: null, diagnostics: diag, unknownReason: "Couldn't tell which program it is." };
  }
}

// ── Free ports ───────────────────────────────────────────────────────────────

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", (err: NodeJS.ErrnoException) => {
      // No IPv4 wildcard on this host is not "in use".
      resolve(err.code === "EADDRNOTAVAIL" && host !== "127.0.0.1");
    });
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * Free for the engine: binds on loopback AND on all interfaces (the engine
 * serves the LAN too), checked by binding briefly. The bind is released at once.
 */
export async function isPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return (await canBind(port, "127.0.0.1")) && (await canBind(port, "0.0.0.0"));
}

/** The first free port from `from` upward (skipping the hall port), or null. */
export async function firstFreePort(from: number, tries = 200): Promise<number | null> {
  for (let p = Math.max(1024, from); p < Math.min(65536, from + tries); p++) {
    if (p === HALL_PORT) continue;
    if (await isPortFree(p)) return p;
  }
  return null;
}

/** Validates a port someone typed. null = fine. */
export function portProblem(port: number): string | null {
  if (!Number.isInteger(port)) return "Enter a whole number.";
  if (port < 1024 || port > 65535) return "Use a port from 1024 to 65535.";
  return null;
}

// ── Stopping the holder ──────────────────────────────────────────────────────

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface StopResult {
  ok: boolean;
  /** Still running after the wait: offer to force it. */
  stillRunning?: boolean;
  message?: string;
}

/** Ask (or force) a process to stop and wait up to `waitMs` for it to go. */
export async function stopProcess(pid: number, force: boolean, run: Runner = runCommand, waitMs = 3000): Promise<StopResult> {
  if (process.platform === "win32") {
    const r = await run("taskkill.exe", force ? ["/PID", String(pid), "/F"] : ["/PID", String(pid)]);
    if (!r.ok && /denied/i.test(`${r.error} ${r.stdout}`)) {
      return { ok: false, message: "Windows refused: access is denied. It may need to be stopped as administrator." };
    }
  } else {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return { ok: true };
      if (code === "EPERM") return { ok: false, message: "Not allowed: it belongs to another user." };
      return { ok: false, message: String(err) };
    }
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (!isAlive(pid)) return { ok: true };
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ok: false, stillRunning: true, message: force ? "It is still running even after being forced." : undefined };
}
