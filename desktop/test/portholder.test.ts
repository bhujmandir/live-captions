// Parsers and classification for "who is on the port", against output captured
// from the real commands. Runs on any OS: nothing here calls lsof, ps, ss,
// PowerShell, netstat or tasklist; the free-port checks bind real sockets.

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {
  classify,
  firstFreePort,
  friendlyName,
  identifyHolder,
  isPortFree,
  parseLsof,
  parseNetstat,
  parsePowerShell,
  parsePs,
  parseProcCmdline,
  parseSs,
  parseTasklistCsv,
  portProblem,
  type Runner,
} from "../src/main/portholder";

// ── lsof ─────────────────────────────────────────────────────────────────────

test("lsof -F: pid and command of the listener (macOS, captured)", () => {
  const out = "p44363\ncPython\nf3\nn127.0.0.1:8765\n";
  assert.deepEqual(parseLsof(out), { pid: 44363, process: "Python" });
});

test("lsof -F: the first process when two listen (IPv4 and IPv6)", () => {
  const out = "p100\ncnode\nf20\nn*:8765\np200\ncother\nf3\nn[::1]:8765\n";
  assert.deepEqual(parseLsof(out), { pid: 100, process: "node" });
});

test("lsof -F: nothing listening (empty output, exit 1)", () => {
  assert.equal(parseLsof(""), null);
});

// ── ps ───────────────────────────────────────────────────────────────────────

test("ps: day-first lstart (macOS, en_GB locale, captured)", () => {
  const out =
    "  502 Wed  4 Nov 08:43:56 2026     /Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1\n";
  const r = parsePs(out)!;
  assert.equal(r.uid, 502);
  assert.match(r.commandLine!, /Python -m http\.server 8765 --bind 127\.0\.0\.1$/);
  const d = new Date(r.startedAt!);
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2026, 10, 4, 8, 43]);
});

test("ps: month-first lstart (C locale, Linux procps)", () => {
  const out = " 1000 Wed Nov  4 08:43:56 2026 python3 -m http.server 8765\n";
  const r = parsePs(out)!;
  assert.equal(r.uid, 1000);
  assert.equal(r.commandLine, "python3 -m http.server 8765");
  assert.equal(new Date(r.startedAt!).getDate(), 4);
});

test("ps: an unparseable line still gives the command, without a date", () => {
  assert.deepEqual(parsePs("something odd\n"), { commandLine: "something odd" });
  assert.equal(parsePs("\n"), null);
});

// ── ss ───────────────────────────────────────────────────────────────────────

const SS = [
  'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=612,fd=14))',
  'LISTEN 0      5          127.0.0.1:8765       0.0.0.0:*    users:(("python3",pid=4242,fd=3))',
  'LISTEN 0      511             [::]:87650         [::]:*    users:(("node",pid=9,fd=20))',
  "LISTEN 0      128          0.0.0.0:22         0.0.0.0:*",
].join("\n");

test("ss -ltnpH: the process on exactly this port", () => {
  assert.deepEqual(parseSs(SS, 8765), { pid: 4242, process: "python3" });
});

test("ss -ltnpH: no match for a port that only shares a prefix, or with no users column", () => {
  assert.equal(parseSs(SS, 8766), null);
  assert.equal(parseSs(SS, 22), null); // another user's listener: ss shows no process
});

test("ss -ltnpH: IPv6 wildcard listener", () => {
  const out = 'LISTEN 0 511 [::]:8765 [::]:* users:(("node",pid=77,fd=20))';
  assert.deepEqual(parseSs(out, 8765), { pid: 77, process: "node" });
});

// ── Windows ──────────────────────────────────────────────────────────────────

test("PowerShell JSON: pid, name, command line, creation date and owner", () => {
  const out =
    '{"pid":5120,"name":"python.exe","cmd":"\\"C:\\\\Python312\\\\python.exe\\" -m http.server 8765","created":"2026-11-04T08:43:56.1234567+00:00","owner":"Hall"}\r\n';
  const r = parsePowerShell(out)!;
  assert.equal(r.pid, 5120);
  assert.equal(r.process, "python.exe");
  assert.equal(r.commandLine, '"C:\\Python312\\python.exe" -m http.server 8765');
  assert.equal(r.startedAt, "2026-11-04T08:43:56.123Z");
  assert.equal(r.owner, "Hall");
});

test("PowerShell JSON: no access to the process details (System, no admin)", () => {
  const r = parsePowerShell('{"pid":4,"name":null,"cmd":null,"created":null,"owner":null}')!;
  assert.deepEqual(r, { pid: 4, process: "", commandLine: undefined, startedAt: undefined, owner: undefined });
});

test("PowerShell: nothing listening, or an error message, is not a holder", () => {
  assert.equal(parsePowerShell(""), null);
  assert.equal(parsePowerShell("Get-NetTCPConnection : Access is denied."), null);
  assert.equal(parsePowerShell('{"pid":0}'), null);
});

const NETSTAT = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1012",
  "  TCP    127.0.0.1:8765         0.0.0.0:0              LISTENING       5120",
  "  TCP    127.0.0.1:8765         127.0.0.1:50110        ESTABLISHED     5120",
  "  TCP    [::]:87650             [::]:0                 LISTENING       33",
  "  TCP    [::]:8766              [::]:0                 LISTENING       44",
].join("\r\n");

test("netstat -ano: the listening PID on exactly this port", () => {
  assert.equal(parseNetstat(NETSTAT, 8765), 5120);
  assert.equal(parseNetstat(NETSTAT, 8766), 44); // IPv6
  assert.equal(parseNetstat(NETSTAT, 8767), null);
});

test("tasklist CSV: the image name for the PID", () => {
  const out = '"python.exe","5120","Console","1","12,345 K"\r\n';
  assert.equal(parseTasklistCsv(out, 5120), "python.exe");
  assert.equal(parseTasklistCsv("INFO: No tasks are running which match the specified criteria.\r\n", 5120), null);
});

test("/proc/<pid>/cmdline: NUL-separated, arguments with spaces quoted", () => {
  assert.equal(parseProcCmdline("python3\x00-m\x00http.server\x008765\x00"), "python3 -m http.server 8765");
  assert.equal(parseProcCmdline("/opt/Live Captions/live-captions\x00serve\x00"), '"/opt/Live Captions/live-captions" serve');
  assert.equal(parseProcCmdline(""), undefined);
});

// ── Names ────────────────────────────────────────────────────────────────────

test("friendly names", () => {
  const py = "/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1";
  assert.equal(friendlyName("Python", py), "Python (http.server)");
  assert.equal(friendlyName("python.exe", '"C:\\Python312\\python.exe" -m http.server 8765'), "Python (http.server)");
  assert.equal(friendlyName("python3", "python3 /home/hall/serve.py --port 8765"), "Python (serve.py)");
  assert.equal(friendlyName("python3"), "Python");
  assert.equal(friendlyName("python3", "python3 -c import http.server; serve()"), "Python");
  assert.equal(friendlyName("Python", "uv run live_captions.py"), "Live Captions");
  assert.equal(friendlyName("live-captions", "/opt/Live Captions/resources/engine/live-captions serve"), "Live Captions");
  assert.equal(friendlyName("node", "node server.js"), "Node.js");
  assert.equal(friendlyName("Mixer64.exe"), "Mixer64");
  assert.equal(friendlyName("nginx", "nginx: master process"), "Nginx");
  assert.equal(friendlyName(""), "An unknown program");
});

// ── Classification ───────────────────────────────────────────────────────────

test("classify: a 1.0 engine says its name in /api/app", () => {
  assert.equal(classify({ app: { status: 200, body: { name: "live-captions", version: "1.0.0" } } }), "ours");
});

test("classify: the first 1.0 engines had /api/app without name", () => {
  assert.equal(classify({ app: { status: 200, body: { version: "1.0.0", mode: "cli" } } }), "ours");
});

test("classify: an older Live Captions has no /api/app but a telling /api/config", () => {
  assert.equal(
    classify({
      app: { status: 404, body: null },
      config: { status: 200, body: { appName: "Live Captions", sarvamLangs: ["gu-IN"], other: 1 } },
    }),
    "older-live-captions",
  );
});

test("classify: anything else (http.server's 404s, JSON from another app, no answer)", () => {
  assert.equal(classify({ app: { status: 404, body: null }, config: { status: 404, body: null } }), "other");
  assert.equal(classify({ app: { status: 200, body: { name: "something-else" } }, config: { status: 200, body: { appName: "x" } } }), "other");
  assert.equal(classify({}), "other");
});

// ── identifyHolder with a fake runner (the POSIX path) ───────────────────────

test("identifyHolder: lsof then ps, named and owned", { skip: process.platform === "win32" }, async () => {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const run: Runner = async (cmd) => {
    if (cmd === "lsof") return { ok: true, stdout: "p44363\ncPython\nf3\nn127.0.0.1:8765\n" };
    if (cmd === "ps") return { ok: true, stdout: ` ${uid} Wed Nov  4 08:43:56 2026 /usr/bin/python3 -m http.server 8765\n` };
    return { ok: false, stdout: "", error: `${cmd}: not installed` };
  };
  const r = await identifyHolder(8765, run);
  assert.equal(r.holder?.pid, 44363);
  assert.equal(r.holder?.name, "Python (http.server)");
  assert.equal(r.holder?.ownedByUser, true);
  assert.ok(r.holder?.startedAt);
});

test("identifyHolder: nothing visible gives an honest reason, never a throw", { skip: process.platform === "win32" }, async () => {
  const run: Runner = async (cmd) => ({ ok: false, stdout: "", error: `${cmd}: not installed` });
  const r = await identifyHolder(8765, run);
  assert.equal(r.holder, null);
  assert.match(r.unknownReason!, /Couldn't tell/);
});

// ── Free ports (real sockets) ────────────────────────────────────────────────

test("isPortFree / firstFreePort against a real listener", async () => {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const taken = (srv.address() as net.AddressInfo).port;
  try {
    assert.equal(await isPortFree(taken), false);
    const next = await firstFreePort(taken);
    assert.ok(next !== null && next > taken);
    assert.equal(await isPortFree(next!), true);
  } finally {
    srv.close();
  }
});

test("portProblem: range and whole numbers", () => {
  assert.equal(portProblem(8766), null);
  assert.match(portProblem(80)!, /1024/);
  assert.match(portProblem(70000)!, /65535/);
  assert.match(portProblem(87.5)!, /whole/);
});

// ── Stopping a real process (POSIX signals) ──────────────────────────────────

test("stopProcess: a process that ignores SIGTERM is reported still running, then forced", { skip: process.platform === "win32" }, async () => {
  const { spawn } = await import("node:child_process");
  const { stopProcess, isAlive } = await import("../src/main/portholder");
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  const pid = child.pid!;
  try {
    const polite = await stopProcess(pid, false, undefined, 800);
    assert.equal(polite.ok, false);
    assert.equal(polite.stillRunning, true);
    assert.equal(isAlive(pid), true);
    const forced = await stopProcess(pid, true, undefined, 3000);
    assert.equal(forced.ok, true);
    assert.equal(isAlive(pid), false);
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

test("stopProcess: a process that honours SIGTERM stops without force", { skip: process.platform === "win32" }, async () => {
  const { spawn } = await import("node:child_process");
  const { stopProcess } = await import("../src/main/portholder");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  const r = await stopProcess(child.pid!, false, undefined, 3000);
  assert.equal(r.ok, true);
});

test("stopProcess: a process that is already gone counts as stopped", { skip: process.platform === "win32" }, async () => {
  const { stopProcess } = await import("../src/main/portholder");
  assert.equal((await stopProcess(2 ** 22 + 12345, false)).ok, true);
});
