// The overlay gate follows the engine's port (overlaygate.ts), with a fake
// spawner: what is spawned with which --captions-port, and that two gates are
// never alive at once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rollIfLarge } from "../src/main/overlaygate";
import { OverlayGateCore, gateArgs, type GateChild, type GateDeps } from "../src/main/overlaygate";
import type { EngineCommand } from "../src/main/paths";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed: string[] = [];
  constructor(public pid: number) {
    super();
  }
  kill(sig: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.killed.push(String(sig));
    return true;
  }
  /** The process ends (after a kill, or by itself). */
  die(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

const CMD: EngineCommand = { command: "/app/engine/live-captions", prefix: [], cwd: "/app/engine", describe: "engine" };

function harness(port = 8765) {
  const spawned: { args: string[]; child: FakeChild }[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const pids: (number | null)[] = [];
  let nextPid = 100;
  const deps: GateDeps = {
    command: () => CMD,
    exists: () => true,
    spawn: (_cmd, args) => {
      const child = new FakeChild(nextPid++);
      spawned.push({ args, child });
      return child as unknown as GateChild;
    },
    pidChanged: (p) => pids.push(p),
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  };
  const gate = new OverlayGateCore(deps, port);
  const alive = () => spawned.filter((s) => s.child.exitCode === null && s.child.signalCode === null).length;
  return { gate, spawned, timers, pids, alive };
}

test("gateArgs always passes the captions port, 8765 included", () => {
  assert.deepEqual(gateArgs(CMD, 8765), ["overlay-gate", "--captions-port", "8765"]);
  assert.deepEqual(gateArgs({ ...CMD, prefix: ["run", "live_captions.py"] }, 8766), [
    "run", "live_captions.py", "overlay-gate", "--captions-port", "8766",
  ]);
});

test("enabled: spawned with the engine's current port", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  assert.equal(h.spawned.length, 1);
  assert.deepEqual(h.spawned[0].args, ["overlay-gate", "--captions-port", "8765"]);
  assert.deepEqual(h.pids, [100]);
});

test("a port change stops the gate and starts the next only after the old one exits", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  const first = h.spawned[0].child;

  h.gate.setPort(8766); // fallback
  assert.deepEqual(first.killed, ["SIGTERM"]);
  assert.equal(h.spawned.length, 1, "no second gate while the first is alive");

  first.die(0);
  assert.equal(h.spawned.length, 2);
  assert.deepEqual(h.spawned[1].args, ["overlay-gate", "--captions-port", "8766"]);
  assert.equal(h.alive(), 1);

  h.gate.setPort(8765); // move back
  h.spawned[1].child.die(null, "SIGTERM");
  assert.equal(h.spawned.length, 3);
  assert.deepEqual(h.spawned[2].args, ["overlay-gate", "--captions-port", "8765"]);
  assert.equal(h.alive(), 1);
  assert.deepEqual(h.pids, [100, null, 101, null, 102]);
});

test("the same port again changes nothing", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  h.gate.setPort(8765);
  assert.equal(h.spawned.length, 1);
  assert.deepEqual(h.spawned[0].child.killed, []);
});

test("not wanted: a port change only records the port, and enabling uses it", () => {
  const h = harness(8765);
  h.gate.setPort(8766);
  assert.equal(h.spawned.length, 0);
  assert.equal(h.gate.captionsPort, 8766);
  h.gate.setWanted(true);
  assert.deepEqual(h.spawned[0].args, ["overlay-gate", "--captions-port", "8766"]);
});

test("a gate that was waiting out its backoff starts at once on the new port", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  h.spawned[0].child.die(1); // crashed: a respawn is scheduled
  const backoff = h.timers.find((t) => t.ms === 1000)!;
  assert.ok(backoff, "1 s backoff scheduled");
  h.gate.setPort(8766);
  assert.equal(backoff.cleared, true);
  assert.equal(h.spawned.length, 2);
  assert.deepEqual(h.spawned[1].args, ["overlay-gate", "--captions-port", "8766"]);
});

test("an unexpected exit respawns on the current port after the backoff", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  h.gate.setPort(8766);
  h.spawned[0].child.die(0);
  h.spawned[1].child.die(1); // the 8766 gate crashed by itself
  const backoff = h.timers.filter((t) => t.ms === 1000 && !t.cleared).pop()!;
  backoff.fn();
  assert.deepEqual(h.spawned[2].args, ["overlay-gate", "--captions-port", "8766"]);
});

test("stop() kills the gate, never respawns, and a pending port restart is dropped", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  h.gate.setPort(8766); // restart pending on exit
  h.gate.stop();
  h.spawned[0].child.die(0);
  assert.equal(h.spawned.length, 1);
  const backoffs = h.timers.filter((t) => t.ms !== 3000 && !t.cleared); // 3000: the SIGKILL grace timer
  assert.equal(backoffs.length, 0, "no respawn scheduled");
});

test("a gate that ignores SIGTERM is killed after the grace period", () => {
  const h = harness(8765);
  h.gate.setWanted(true);
  h.gate.setPort(8766);
  const grace = h.timers.find((t) => t.ms === 3000)!;
  grace.fn();
  assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM", "SIGKILL"]);
  h.spawned[0].child.die(null, "SIGKILL");
  assert.deepEqual(h.spawned[1].args, ["overlay-gate", "--captions-port", "8766"]);
});

// ── The gate's console log never fills the disk ─────────────────────────────


test("the gate's console log moves to .prev past its size, and not before", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-log-"));
  const file = path.join(dir, "overlay-gate-console.log");
  try {
    assert.equal(rollIfLarge(file, 100), false, "missing file: nothing to do");
    fs.writeFileSync(file, "x".repeat(100));
    assert.equal(rollIfLarge(file, 100), false, "at the limit: kept");
    fs.appendFileSync(file, "y");
    assert.equal(rollIfLarge(file, 100), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.statSync(file + ".prev").size, 101);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
