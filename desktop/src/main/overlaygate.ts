// The vMix overlay gate's supervisor, without Electron: what is spawned, with
// which port, and when it is restarted. gate.ts supplies the real spawner and
// paths; test/overlaygate.test.ts a fake one.
//
// Unlike the engine, the gate is NOT meant to outlive the shell, and two gates
// must never run at once: both would follow the desk's overlay button and both
// would send starts and stops. So a port change stops the running gate and
// starts the new one only once the old one has exited. The gate keeps no
// state across a restart.
//
// The gate is told the port the engine actually listens on
// (`overlay-gate --captions-port N`, always passed; 8765 is a no-op), so it
// follows the engine to a fallback port and back. docs/desktop-architecture.md.

import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import type { EngineCommand } from "./paths";

export const GATE_BACKOFF_SEC = [1, 2, 5, 10, 30];
const STABLE_MS = 60_000;

/** The part of a ChildProcess the supervisor uses. */
export type GateChild = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill" | "once">;

export interface GateDeps {
  command(): EngineCommand;
  exists(cmd: EngineCommand): boolean;
  /** Spawn the gate with the given args; output and pid-file handling are the caller's. */
  spawn(cmd: EngineCommand, args: string[]): GateChild;
  /** Called with the pid of a fresh gate, and with null when it has gone. */
  pidChanged(pid: number | null): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  /** Escalate to SIGKILL if a stopped gate has not gone after this long. */
  killAfterMs?: number;
}

export function gateArgs(cmd: EngineCommand, port: number): string[] {
  return [...cmd.prefix, "overlay-gate", "--captions-port", String(port)];
}

export class OverlayGateCore {
  private child: GateChild | null = null;
  private wanted = false;
  private backoffIdx = 0;
  private startedAt = 0;
  private timer: unknown = null;
  /** The running gate was stopped for a port change: start the next as soon as it exits. */
  private restartOnExit = false;

  constructor(
    private deps: GateDeps,
    private port: number,
  ) {}

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get captionsPort(): number {
    return this.port;
  }

  setWanted(on: boolean): void {
    if (on === this.wanted) return;
    this.wanted = on;
    this.deps.info(`gate: ${on ? "enabled" : "disabled"} by preference`);
    if (on) {
      this.backoffIdx = 0;
      this.spawnGate();
    } else {
      this.halt();
    }
  }

  /** The engine is on another port now: restart the gate there (if it is wanted). */
  setPort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === this.port) return;
    const from = this.port;
    this.port = port;
    if (!this.wanted) return;
    this.deps.info(`gate: the engine moved from port ${from} to ${port}; restarting the gate there`);
    this.clearTimer();
    this.backoffIdx = 0;
    if (this.running) {
      this.restartOnExit = true;
      this.kill(this.child!);
    } else {
      this.spawnGate();
    }
  }

  /** Stop for good (quit, update): the gate is not wanted any more. */
  stop(): void {
    this.wanted = false;
    this.halt();
  }

  private halt(): void {
    this.restartOnExit = false;
    this.clearTimer();
    if (this.child && this.running) this.kill(this.child);
  }

  private kill(child: GateChild): void {
    child.kill();
    const t = this.deps.setTimer(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, this.deps.killAfterMs ?? 3000);
    (t as { unref?: () => void })?.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private spawnGate(): void {
    if (!this.wanted || this.running) return;
    const cmd = this.deps.command();
    if (!this.deps.exists(cmd)) {
      this.deps.error(`gate: no engine at ${cmd.describe}; the overlay gate cannot run`);
      return;
    }
    const args = gateArgs(cmd, this.port);
    this.deps.info(`gate: spawning ${cmd.command} ${args.join(" ")}`);
    let child: GateChild;
    try {
      child = this.deps.spawn(cmd, args);
    } catch (err) {
      this.deps.error(`gate: could not be started: ${err}`);
      this.scheduleRespawn(`spawn failed: ${err}`);
      return;
    }
    this.child = child;
    this.startedAt = Date.now();
    if (child.pid) this.deps.pidChanged(child.pid);
    child.once("error", (err: Error) => this.deps.error(`gate: spawn error: ${err.message}`));
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.child = null;
      this.deps.pidChanged(null);
      if (this.restartOnExit) {
        this.restartOnExit = false;
        this.spawnGate();
        return;
      }
      if (!this.wanted) {
        this.deps.info("gate: stopped");
        return;
      }
      this.scheduleRespawn(`exited unexpectedly (${signal ?? `exit code ${code}`})`);
    });
  }

  private scheduleRespawn(why: string): void {
    if (Date.now() - this.startedAt > STABLE_MS) this.backoffIdx = 0;
    const sec = GATE_BACKOFF_SEC[Math.min(this.backoffIdx, GATE_BACKOFF_SEC.length - 1)];
    this.backoffIdx = Math.min(this.backoffIdx + 1, GATE_BACKOFF_SEC.length - 1);
    this.deps.error(`gate: ${why}; restarting in ${sec} s`);
    this.clearTimer();
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.spawnGate();
    }, sec * 1000);
  }
}

/** The gate's console log is appended to across restarts; past this size it
 *  is moved to `.prev` at the next spawn, so it can never fill the disk. Not
 *  on every spawn: a gate in a restart loop would lose the last crash's lines. */
export const GATE_LOG_MAX_BYTES = 2 * 1024 * 1024;

export function rollIfLarge(file: string, max = GATE_LOG_MAX_BYTES): boolean {
  try {
    if (fs.statSync(file).size <= max) return false;
    fs.renameSync(file, file + ".prev");
    return true;
  } catch {
    return false; // missing (first run) or unreadable: append as before
  }
}
