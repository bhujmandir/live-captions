// The engine sidecar: find it, start it, watch it, stop it.
//
// The rules this file exists to keep (docs/desktop-architecture.md):
//
//  * Attach before spawn. If one of our 1.0+ engines already answers on the
//    preferred port (a previous shell that crashed, a CLI run), use it. Two
//    engines cannot share 8765 and vMix only knows that one.
//  * A port conflict never blocks. If the preferred port is held by anything
//    else (including a Live Captions from before the desktop app, whose UI
//    this shell cannot drive), the engine starts on the first free port above
//    it, and `port` says where. The shell tells the operator and moves back
//    when it can (main.ts, portstatus.ts). "Free" means it binds on 127.0.0.1
//    AND 0.0.0.0 (portholder.isPortFree); the engine exiting 3 (port in use)
//    while starting means it was taken meanwhile, and the next one is tried.
//  * The engine outlives the shell. It is spawned detached, and its stdout and
//    stderr go to a FILE, not a pipe: a pipe breaks when the shell dies, and
//    the next print() in the engine would then raise BrokenPipeError somewhere
//    in the caption path. A file never breaks.
//  * An unexpected exit restarts with backoff (1, 2, 5, 10, 30 s) and says so.
//  * Never report "running" without having heard it from the engine itself:
//    the ready line, or an HTTP answer that only our engine gives.

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { log } from "./log";
import { engineCommand, engineExists, defaultLogDir, type EngineCommand } from "./paths";
import { HALL_PORT, classify, isPortFree } from "./portholder";
import type { EngineStatus } from "../shared/types";

export interface AppInfo {
  name?: string;
  pid?: number;
  version?: string;
  commit?: string;
  mode?: string;
  data_dir?: string;
  log_path?: string;
  config_path?: string;
  first_run?: boolean;
  capturing?: boolean;
  restart_pending?: boolean;
  keyring_backend?: string;
  port?: number;
}

export type Probe =
  | { kind: "ours"; app: AppInfo | null }
  | { kind: "foreign"; detail: string; legacy: boolean }
  | { kind: "free" };

export interface Failure {
  title: string;
  message: string;
  logLines: string[];
  logPath?: string;
}

const BACKOFF_SEC = [1, 2, 5, 10, 30];
const READY_TIMEOUT_MS = 30_000;
const POLL_MS = 2_000;
const STABLE_MS = 60_000;
const SHUTDOWN_HEADER = "X-Captions-Control";
/** `serve` exits with this when its port is taken (live_captions.py EXIT_PORT_IN_USE). */
export const EXIT_PORT_IN_USE = 3;
/** How far above the preferred port to look for a free one (the engine's --port auto uses 100 too). */
export const FALLBACK_RANGE = 100;
const SPAWN_ATTEMPTS = 5;

type Pick = { kind: "attach"; port: number; app: AppInfo | null } | { kind: "spawn"; port: number } | { kind: "none" };
type SpawnResult = "ok" | "port-taken" | "failed";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function getJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

function isRefused(err: unknown): boolean {
  const e = err as { cause?: { code?: string }; code?: string };
  const code = e?.cause?.code ?? e?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EADDRNOTAVAIL";
}

/** Asks the port who is there. Never throws. */
export async function probe(port: number, timeoutMs = 1500): Promise<Probe> {
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = await getJson(`${base}/api/app`, timeoutMs);
    if (classify({ app: r }) === "ours") return { kind: "ours", app: r.body as AppInfo };
    // An engine from before GET /api/app existed still answers /api/config
    // with a shape nothing else would. It is ours in name only: its UI and API
    // are not the ones this shell drives, so it is a busy port, named as such.
    let c: { status: number; body: unknown } | null = null;
    try {
      c = await getJson(`${base}/api/config`, timeoutMs);
    } catch {
      /* answered /api/app, then not this: still a foreign listener */
    }
    const legacy = classify({ app: r, config: c }) === "older-live-captions";
    return {
      kind: "foreign",
      legacy,
      detail: legacy
        ? `GET /api/app: HTTP ${r.status}; GET /api/config answers as an older Live Captions`
        : `GET /api/app: HTTP ${r.status}${c ? `; GET /api/config: HTTP ${c.status}` : ""}`,
    };
  } catch (err) {
    if (isRefused(err)) return { kind: "free" };
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return { kind: "foreign", legacy: false, detail: "accepts connections but never answered HTTP" };
    }
    return { kind: "foreign", legacy: false, detail: String((err as Error)?.message ?? err) };
  }
}

/** The last n lines of a text file, reading only its tail. */
export function tailLines(file: string, n: number): string[] {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      const lines = buf.toString("utf8").split(/\r?\n/);
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      return lines.slice(-n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export class EngineSupervisor extends EventEmitter {
  status: EngineStatus = { state: "starting", message: "Starting the caption engine…" };
  appInfo: AppInfo | null = null;
  /** null = cannot tell (engine down, or too old to have GET /api/app). */
  capturing: boolean | null = null;
  lastFailure: Failure | null = null;
  /** Where the engine runs (or is being started): `preferred`, or a fallback above it. */
  port: number;

  private child: ChildProcess | null = null;
  private owned = false;
  private stopping = false;
  private backoffIdx = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private runningSince = 0;
  private missedPolls = 0;
  private spawning = false;
  readonly consoleLog: string;

  /**
   * @param preferred the port pref: where vMix looks.
   * @param lastPort where the engine last ran, if not on `preferred`: a shell
   *   that went away while on a fallback port left its engine there, and that
   *   one is attached to rather than a second started.
   */
  constructor(
    public preferred: number,
    private logDir = defaultLogDir(),
    private lastPort: () => number | undefined = () => undefined,
  ) {
    super();
    this.port = preferred;
    this.consoleLog = path.join(this.logDir, "engine-console.log");
  }

  /** The engine process we started, while it runs. */
  get childPid(): number | undefined {
    return this.ownsProcess ? this.child?.pid : undefined;
  }

  private setPort(p: number): void {
    if (p === this.port) return;
    log.info(`engine: port ${this.port} -> ${p}${p === this.preferred ? " (preferred)" : ` (preferred ${this.preferred})`}`);
    this.port = p;
    this.emit("port", p);
  }

  get isUp(): boolean {
    return this.status.state === "running" || this.status.state === "attached";
  }

  get ownsProcess(): boolean {
    return this.owned && this.child !== null && this.child.exitCode === null;
  }

  private setStatus(s: EngineStatus): void {
    const changed = s.state !== this.status.state || s.message !== this.status.message;
    this.status = s;
    if (changed) {
      log.info(`engine: ${s.state}${s.message ? " - " + s.message : ""}`);
      this.emit("status", s);
    }
  }

  private setCapturing(c: boolean | null): void {
    if (c !== this.capturing) {
      this.capturing = c;
      log.info(`engine: capturing = ${c === null ? "unknown" : c}`);
      this.emit("capturing", c);
    }
  }

  private fail(f: Omit<Failure, "logLines" | "logPath"> & { logLines?: string[]; logPath?: string }): void {
    const logPath = f.logPath ?? this.consoleLog;
    const failure: Failure = {
      title: f.title,
      message: f.message,
      logPath,
      logLines: f.logLines ?? this.lastLogLines(50),
    };
    this.lastFailure = failure;
    log.error(`engine: ${f.title} - ${f.message}`);
    this.emit("failed", failure);
  }

  /** The last lines of whatever the engine last said, from the best source we have. */
  lastLogLines(n: number): string[] {
    const fromConsole = tailLines(this.consoleLog, n);
    if (fromConsole.length) return fromConsole;
    const engineLog = this.appInfo?.log_path ?? path.join(this.logDir, "live-captions.log");
    return tailLines(engineLog, n);
  }

  /** Attach before spawn. Called once at launch, by Retry, and after every stop. */
  async start(): Promise<void> {
    this.stopping = false;
    this.clearRestart();
    this.setStatus({ state: "starting", message: "Looking for a running caption engine…" });
    await this.launch();
  }

  /** Choose a port (attach, preferred, or the first free above it) and start there. */
  private async launch(): Promise<void> {
    for (let attempt = 0; attempt < SPAWN_ATTEMPTS; attempt++) {
      if (this.stopping) return;
      const pick = await this.choosePort();
      if (this.stopping) return;
      if (pick.kind === "attach") {
        this.setPort(pick.port);
        this.attach(pick.app);
        return;
      }
      if (pick.kind === "none") {
        const top = this.preferred + FALLBACK_RANGE;
        this.setStatus({ state: "down", message: `No free port from ${this.preferred} to ${top}.` });
        this.fail({
          title: "No free port for the caption engine",
          message: `Port ${this.preferred} and the ${FALLBACK_RANGE} ports above it are all in use. Close some programs, then Retry.`,
          logLines: [],
        });
        return;
      }
      this.setPort(pick.port);
      const r = await this.spawnEngine();
      if (r !== "port-taken") return;
      log.warn(`engine: port ${pick.port} was taken before the engine could listen on it; choosing again`);
    }
    this.setStatus({ state: "down", message: "Every port tried was taken before the engine could use it." });
    this.fail({
      title: "The caption engine could not get a port",
      message: `It was started ${SPAWN_ATTEMPTS} times and each time its port was taken first. Retry tries again.`,
    });
  }

  private async choosePort(): Promise<Pick> {
    const pref = this.preferred;
    const p = await probe(pref);
    if (p.kind === "ours") return { kind: "attach", port: pref, app: p.app };
    const last = this.lastPort();
    if (last && last !== pref) {
      const q = await probe(last, 800);
      if (q.kind === "ours") {
        log.info(`engine: our engine is still running on port ${last} (a fallback from before); using it`);
        return { kind: "attach", port: last, app: q.app };
      }
    }
    if (p.kind === "free" && (await isPortFree(pref))) return { kind: "spawn", port: pref };
    if (p.kind === "free") {
      // Nothing answers HTTP on 127.0.0.1, yet it will not bind: held on the
      // other address only (macOS lets a wildcard bind sit over 127.0.0.1).
      log.warn(`engine: port ${pref} refuses connections but will not bind; treating it as busy`);
    } else {
      log.warn(`engine: port ${pref} is busy (${p.detail}); looking for a free one above it`);
    }
    for (let port = pref + 1; port <= Math.min(65535, pref + FALLBACK_RANGE); port++) {
      if (port === HALL_PORT) continue; // never take the overlay URL's port as somebody's fallback
      if (await isPortFree(port)) return { kind: "spawn", port };
    }
    return { kind: "none" };
  }

  private attach(app: AppInfo | null): void {
    this.owned = this.ownsProcess; // a respawned child of ours that just came up
    this.appInfo = app;
    this.runningSince = Date.now();
    this.missedPolls = 0;
    this.lastFailure = null;
    const v = app?.version ? ` ${app.version}` : "";
    if (this.owned) {
      this.setStatus({ state: "running", message: `Caption engine${v} running on port ${this.port}.` });
    } else {
      this.setStatus({
        state: "attached",
        message: `Using the caption engine${v} already running on port ${this.port}.`,
      });
    }
    this.setCapturing(app && typeof app.capturing === "boolean" ? app.capturing : null);
    this.emit("ready", app);
    this.startPolling();
  }

  private async spawnEngine(): Promise<SpawnResult> {
    if (this.spawning) return "failed";
    this.spawning = true;
    try {
      return await this.spawnOnce();
    } finally {
      this.spawning = false;
    }
  }

  private async spawnOnce(): Promise<SpawnResult> {
    const cmd: EngineCommand = engineCommand();
    if (!engineExists(cmd)) {
      this.setStatus({ state: "down", message: "The caption engine is missing from this install." });
      this.fail({
        title: "The caption engine is missing",
        message: `This install has no engine at ${cmd.describe}. Reinstall Live Captions.`,
        logLines: [],
      });
      return "failed";
    }

    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      try {
        fs.renameSync(this.consoleLog, this.consoleLog + ".prev");
      } catch {
        /* first run */
      }
    } catch (err) {
      log.warn(`engine: cannot prepare ${this.logDir}: ${err}`);
    }

    const args = [...cmd.prefix, "serve", "--port", String(this.port), "--supervised"];
    log.info(`engine: spawning ${cmd.command} ${args.join(" ")} (cwd ${cmd.cwd})`);
    this.setStatus({ state: "starting", message: "Starting the caption engine…" });

    let out: number | "ignore" = "ignore";
    try {
      out = fs.openSync(this.consoleLog, "w");
    } catch (err) {
      log.warn(`engine: cannot open ${this.consoleLog}, engine output is lost: ${err}`);
    }

    let child: ChildProcess;
    try {
      child = spawn(cmd.command, args, {
        cwd: cmd.cwd,
        env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
        stdio: ["ignore", out, out],
        // Detached: on Windows, libuv otherwise puts the child in a job object
        // that is killed with the shell; with it, the child gets no console at
        // all (DETACHED_PROCESS), so nothing flashes and nothing can be closed.
        detached: true,
        windowsHide: true,
      });
    } catch (err) {
      if (typeof out === "number") fs.closeSync(out);
      this.setStatus({ state: "down", message: "The caption engine could not be started." });
      this.fail({ title: "The caption engine could not be started", message: String(err) });
      this.scheduleRestart(`spawn failed: ${err}`);
      return "failed";
    }
    if (typeof out === "number") fs.closeSync(out); // the child has its own copy
    child.unref();
    this.child = child;
    this.owned = true;

    let spawnError: Error | null = null;
    child.once("error", (err) => {
      spawnError = err;
      log.error(`engine: spawn error: ${err.message}`);
    });
    child.once("exit", (code, signal) => this.onExit(child, code, signal));

    const ready = await this.waitForReady(child, () => spawnError);
    if (ready === "ready") return "ok";
    if (ready === "exited" && child.exitCode === EXIT_PORT_IN_USE && !this.stopping) return "port-taken";
    if (ready === "exited" || ready === "error") {
      // onExit has scheduled the restart; a spawn error may never reach onExit.
      const e = spawnError as Error | null;
      if (ready === "error" && this.child === child) {
        this.child = null;
        this.owned = false;
        this.scheduleRestart(`The caption engine could not be run (${e?.message ?? "unknown error"}).`);
      }
      this.fail({
        title: "The caption engine stopped while starting",
        message: e
          ? `It could not be run: ${e.message}`
          : `It exited with code ${child.exitCode ?? "unknown"} before it was ready. ` +
            `The log below usually says why. It will be tried again automatically.`,
      });
      return "failed";
    }
    // Timed out. Leave it running: a first start on a slow disk (or under an
    // antivirus scan of a fresh install) can take longer, and the poll will
    // attach the moment it answers.
    this.setStatus({ state: "down", message: "The caption engine did not start in 30 seconds." });
    this.fail({
      title: "The caption engine did not start",
      message:
        "It has not answered for 30 seconds. It is still being given the chance; " +
        "this window will continue as soon as it answers. Retry stops it and starts it again.",
    });
    this.startPolling();
    return "failed";
  }

  private async waitForReady(
    child: ChildProcess,
    spawnErr: () => Error | null,
  ): Promise<"ready" | "exited" | "error" | "timeout"> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastProbe = 0;
    while (Date.now() < deadline) {
      if (this.stopping) return "exited";
      if (spawnErr()) return "error";
      if (child.exitCode !== null || child.signalCode !== null) return "exited";

      // 1) The ready line, the engine's own word that it is listening.
      const ready = this.readReadyLine();
      if (ready) {
        log.info(`engine: ready line ${JSON.stringify(ready)}`);
        // The engine's own word on where it listens.
        if (typeof ready.port === "number" && Number.isInteger(ready.port)) this.setPort(ready.port);
        const p = await probe(this.port);
        this.attach(p.kind === "ours" ? p.app : null);
        return "ready";
      }
      // 2) Or an HTTP answer only our engine gives (an engine without --supervised).
      if (Date.now() - lastProbe > 1000) {
        lastProbe = Date.now();
        const p = await probe(this.port);
        if (p.kind === "ours") {
          this.attach(p.app);
          return "ready";
        }
      }
      await sleep(250);
    }
    return "timeout";
  }

  private readReadyLine(): Record<string, unknown> | null {
    for (const line of tailLines(this.consoleLog, 200)) {
      const t = line.trim();
      if (!t.startsWith("{") || !t.includes('"ready"')) continue;
      try {
        const o = JSON.parse(t) as Record<string, unknown>;
        if (o.event === "ready") return o;
      } catch {
        /* not our line */
      }
    }
    return null;
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return;
    this.child = null;
    this.owned = false;
    const how = signal ? `signal ${signal}` : `exit code ${code}`;
    if (code === EXIT_PORT_IN_USE && this.spawning && !this.stopping) {
      // Its port was taken between our check and its bind: launch() picks another.
      log.warn(`engine: exited ${EXIT_PORT_IN_USE} (port ${this.port} in use) while starting`);
      return;
    }
    if (this.stopping) {
      log.info(`engine: stopped (${how})`);
      this.setStatus({ state: "down", message: "The caption engine is stopped." });
      this.setCapturing(null);
      return;
    }
    log.error(`engine: exited unexpectedly (${how})`);
    this.setCapturing(null);
    this.scheduleRestart(`The caption engine stopped unexpectedly (${how}).`);
  }

  private scheduleRestart(why: string): void {
    if (this.stopping) return;
    this.clearRestart();
    if (this.runningSince && Date.now() - this.runningSince > STABLE_MS) this.backoffIdx = 0;
    this.runningSince = 0;
    const sec = BACKOFF_SEC[Math.min(this.backoffIdx, BACKOFF_SEC.length - 1)];
    this.backoffIdx = Math.min(this.backoffIdx + 1, BACKOFF_SEC.length - 1);
    this.setStatus({ state: "restarting", message: `${why} Restarting in ${sec} s.` });
    this.emit("unexpected-exit", why);
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      if (this.stopping) return;
      // From the preferred port again: someone may have started an engine
      // there meanwhile (attach), or freed it (move back), or taken ours.
      await this.launch();
    }, sec * 1000);
  }

  private clearRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.pollOnce(), POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private async pollOnce(): Promise<void> {
    if (this.stopping || this.spawning) return;
    const p = await probe(this.port);
    if (p.kind === "ours") {
      this.missedPolls = 0;
      if (!this.isUp) return this.attach(p.app); // came up late, or came back
      this.appInfo = p.app ?? this.appInfo;
      this.setCapturing(p.app && typeof p.app.capturing === "boolean" ? p.app.capturing : null);
      if (this.runningSince && Date.now() - this.runningSince > STABLE_MS) this.backoffIdx = 0;
      return;
    }
    if (!this.isUp) return;
    // Up, and now not answering. A child of ours reports its own exit; an
    // engine we attached to can only be noticed missing. Two misses in a row,
    // so one slow answer is not an outage.
    this.missedPolls++;
    if (this.ownsProcess) {
      if (this.missedPolls === 3) log.warn("engine: running but not answering HTTP");
      return;
    }
    if (p.kind === "free" && this.missedPolls >= 2) {
      log.error("engine: the engine we attached to has gone");
      this.setCapturing(null);
      this.scheduleRestart("The caption engine stopped.");
    }
  }

  /** Fresh answer to "are captions on?", for decisions that must not use a stale poll. */
  async capturingNow(): Promise<boolean | null> {
    const p = await probe(this.port);
    if (p.kind !== "ours") return p.kind === "free" ? false : null;
    const c = p.app && typeof p.app.capturing === "boolean" ? p.app.capturing : null;
    this.setCapturing(c);
    return c;
  }

  /** POST /api/stop: stops the capture, not the engine. */
  async stopCaptions(): Promise<boolean> {
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}/api/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
      log.info(`engine: stop captions -> HTTP ${r.status}`);
      await this.capturingNow();
      return r.ok;
    } catch (err) {
      log.error(`engine: stop captions failed: ${err}`);
      return false;
    }
  }

  async restart(force = false): Promise<{ ok: boolean; reason?: string }> {
    if (!force) {
      const c = await this.capturingNow();
      if (c === true) return { ok: false, reason: "Captions are on. Stop them first, or restart anyway." };
      if (c === null && this.isUp) {
        return { ok: false, reason: "Cannot tell whether captions are on, so the engine was not restarted." };
      }
    }
    log.info(`engine: restart requested${force ? " (forced)" : ""}`);
    await this.shutdown();
    this.backoffIdx = 0;
    await this.start();
    return { ok: this.isUp, reason: this.isUp ? undefined : this.status.message };
  }

  /** Retry from the failure screen: stop a child that never became ready, then start over. */
  async retry(): Promise<void> {
    log.info("engine: retry requested");
    if (this.ownsProcess && !this.isUp) await this.killChild();
    this.backoffIdx = 0;
    await this.start();
  }

  /**
   * Stop the engine on purpose: POST /api/shutdown (the engine's own clean
   * exit), wait, and only then kill a child of ours that would not go.
   * Returns true when nothing of ours is listening any more.
   */
  async shutdown(timeoutMs = 10_000): Promise<boolean> {
    this.stopping = true;
    this.clearRestart();
    this.stopPolling();
    const p = await probe(this.port);
    if (p.kind === "ours") {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/api/shutdown`, {
          method: "POST",
          // Writes need JSON (415 otherwise) and a loopback Host, which fetch
          // to 127.0.0.1 sends by itself.
          headers: { [SHUTDOWN_HEADER]: "shutdown", "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
        log.info(`engine: /api/shutdown -> HTTP ${r.status}`);
      } catch (err) {
        log.warn(`engine: /api/shutdown failed: ${err}`);
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const childGone = !this.ownsProcess;
      const portFree = (await probe(this.port)).kind !== "ours";
      if (childGone && portFree) break;
      await sleep(250);
    }
    if (this.ownsProcess) {
      log.warn("engine: did not exit after /api/shutdown; killing it");
      await this.killChild();
    }
    const gone = (await probe(this.port)).kind !== "ours";
    if (!gone) log.error("engine: still answering after shutdown (an engine we did not start?)");
    this.setStatus({ state: "down", message: "The caption engine is stopped." });
    this.setCapturing(null);
    return gone;
  }

  private async killChild(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const wasStopping = this.stopping;
    this.stopping = true; // so onExit does not schedule a restart
    child.kill();
    for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(150);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(150);
    this.stopping = wasStopping;
  }

  /** The shell is going away without stopping the engine (crash-like exit, OS logoff). */
  detach(): void {
    this.stopping = true;
    this.clearRestart();
    this.stopPolling();
  }
}
