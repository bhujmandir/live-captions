#!/usr/bin/env node
// Builds the caption engine with PyInstaller, then proves the build works.
//
//   node scripts/build-engine.mjs              build + smoke test
//   node scripts/build-engine.mjs --archive    ... + the CLI-only archive
//   node scripts/build-engine.mjs --smoke-only test an existing build
//   node scripts/build-engine.mjs --rebuild-web  rebuild web/dist even if present
//   node scripts/build-engine.mjs --yes        fetch uv into .tools/ without asking, if missing
//
// Usually run by scripts/dist.mjs, which also fetches uv when it is missing.
// The smoke test runs the frozen engine in a SANITIZED environment (no Python,
// no uv, no PATH beyond the bare system, a throwaway HOME), because the
// promise to end users is that nothing needs installing.
//
// Output: packaging/dist/live-captions/  (onedir; electron-builder takes it from here)
//         packaging/dist/live-captions-cli-<ver>-<os>-<arch>.(zip|tar.gz) with --archive
//
// Every step checks its own result and exits non-zero with the reason. An
// installer here once printed "OK" four times while failing; this script
// prints OK only for a thing it has just observed working.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, IS_WIN, PYTHON_VERSION, bootstrapUv, findUv, resolvePnpm, tarCommand, uvEnv } from "./lib/tools.mjs";

const args = new Set(process.argv.slice(2));
const OUT_DIR = path.join(ROOT, "packaging", "dist");
const WORK_DIR = path.join(ROOT, "packaging", "build");
const ENGINE_DIR = path.join(OUT_DIR, "live-captions");
const EXE = path.join(ENGINE_DIR, IS_WIN ? "live-captions.exe" : "live-captions");
const SMOKE_PORT = Number(process.env.SMOKE_PORT || 8793);

function die(msg) {
  console.error(`\nbuild-engine: FAILED - ${msg}`);
  process.exit(1);
}
function step(msg) {
  console.log(`\n== ${msg}`);
}
function ok(msg) {
  console.log(`   OK  ${msg}`);
}

function run(cmd, argv, opts = {}) {
  console.log(`   $ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit", shell: IS_WIN && !path.isAbsolute(cmd), ...opts });
  if (r.error) die(`${cmd} could not be run: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd} ${argv.join(" ")} exited with ${r.status}`);
}

function capture(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", shell: IS_WIN && !path.isAbsolute(cmd), ...opts });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, error: r.error };
}

function readVersion() {
  const src = fs.readFileSync(path.join(ROOT, "version.py"), "utf8");
  const m = /^VERSION = "([^"]+)"$/m.exec(src);
  if (!m) die('version.py has no line of the form VERSION = "x.y.z"');
  return m[1];
}

function osArch() {
  const osName = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform] ?? process.platform;
  const arch = { x64: "x64", arm64: "arm64" }[process.arch] ?? process.arch;
  return { osName, arch };
}

// ── 1. Web bundle ───────────────────────────────────────────────────────────
function ensureWeb() {
  step("Web bundle");
  const index = path.join(ROOT, "web", "dist", "index.html");
  if (fs.existsSync(index) && !args.has("--rebuild-web")) {
    ok(`web/dist present (built ${fs.statSync(index).mtime.toISOString()}); --rebuild-web to rebuild`);
    return;
  }
  const pnpm = resolvePnpm();
  if (!pnpm) die("pnpm is not available (and neither corepack nor npx could run it). Install Node 20+ from https://nodejs.org/");
  run(pnpm[0], [...pnpm.slice(1), "install", "--frozen-lockfile"], { cwd: path.join(ROOT, "web") });
  run(pnpm[0], [...pnpm.slice(1), "build"], { cwd: path.join(ROOT, "web") });
  if (!fs.existsSync(index)) die("pnpm build finished but web/dist/index.html is not there");
  ok("web/dist built");
}

// ── 2. build_info.json ──────────────────────────────────────────────────────
function writeBuildInfo(version) {
  step("build_info.json");
  // LIVE_CAPTIONS_BUILD_COMMIT: set by dist.mjs for a Docker build, whose
  // context has no .git.
  let commit = process.env.LIVE_CAPTIONS_BUILD_COMMIT;
  if (!commit) {
    const git = capture("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT });
    commit = git.status === 0 ? git.out.trim() : process.env.GITHUB_SHA?.slice(0, 7) || "unknown";
    const dirty = capture("git", ["status", "--porcelain"], { cwd: ROOT });
    if (git.status === 0 && dirty.status === 0 && dirty.out.trim()) commit += "-dirty";
  }
  const info = { version, commit, date: new Date().toISOString() };
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const file = path.join(WORK_DIR, "build_info.json");
  fs.writeFileSync(file, JSON.stringify(info, null, 2) + "\n");
  ok(`${JSON.stringify(info)}`);
  return file;
}

// ── 3. PyInstaller ──────────────────────────────────────────────────────────
function pyinstaller(buildInfo, uv) {
  step(`PyInstaller (uv-managed Python ${PYTHON_VERSION}; the system Python is not used)`);
  const env = { ...uvEnv(), LIVE_CAPTIONS_BUILD_INFO: buildInfo };
  run(uv, ["python", "install", PYTHON_VERSION], { cwd: ROOT, env });
  run(
    uv,
    [
      "run",
      "--extra",
      "build",
      "pyinstaller",
      "--noconfirm",
      "--clean",
      "--distpath",
      OUT_DIR,
      "--workpath",
      path.join(WORK_DIR, "work"),
      path.join(ROOT, "packaging", "live-captions.spec"),
    ],
    { cwd: ROOT, env },
  );
  checkLayout();
  fs.writeFileSync(
    path.join(ENGINE_DIR, "README.txt"),
    [
      "Live Captions engine (CLI)",
      "",
      "  live-captions serve           start the caption server (operator UI on http://127.0.0.1:8765/)",
      "  live-captions doctor          check keys, audio devices, port and data folder",
      "  live-captions config list     show settings; `config set KEY VALUE` changes one",
      "  live-captions config set GEMINI_API_KEY -    read a secret from stdin",
      "  live-captions version",
      "",
      "Overlay for vMix: http://127.0.0.1:8765/?overlay=1",
      "Everything it needs is in this folder: no Python or other install is required.",
      "",
    ].join(os.EOL),
  );
}

function checkLayout() {
  if (!fs.existsSync(EXE)) die(`PyInstaller finished but ${EXE} does not exist`);
  // PyInstaller 6 puts data under _internal/ next to the executable.
  const internal = path.join(ENGINE_DIR, "_internal");
  const base = fs.existsSync(internal) ? internal : ENGINE_DIR;
  const must = [
    "web/dist/index.html",
    "profiles.builtin.json",
    "rules.starter.json",
    "glossary.json",
    "overlay-gate.example.json",
    "tools/vmix/overlay_gate.py",
    "build_info.json",
  ];
  const missing = must.filter((f) => !fs.existsSync(path.join(base, f)));
  if (missing.length) die(`the engine is missing resources: ${missing.join(", ")} (looked in ${base})`);
  const pa = findFile(base, /^libportaudio.*\.(dylib|dll|so(\.\d+)*)$/i);
  if (!pa) die("PortAudio is not in the bundle: audio capture would need a system install");
  ok(`PortAudio bundled: ${path.relative(ENGINE_DIR, pa)}`);
  if (process.platform === "linux") {
    // Without it libasound aborts the engine on a machine that has no ALSA config.
    if (!fs.existsSync(path.join(base, "alsa", "alsa.conf"))) die("ALSA config (alsa/alsa.conf) is not in the bundle");
    ok("ALSA config bundled: _internal/alsa/alsa.conf (used only where the system has none)");
  }
  ok(`layout: ${path.relative(ROOT, EXE)} and ${must.length} resources present`);
}

function findFile(dir, re, depth = 0) {
  if (depth > 6) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && re.test(e.name)) return p;
    if (e.isDirectory() && !e.isSymbolicLink()) {
      const f = findFile(p, re, depth + 1);
      if (f) return f;
    }
  }
  return null;
}

// ── 4. Smoke test ───────────────────────────────────────────────────────────
// Set by the smoke test while the engine runs: what to print when a request fails.
let smokeDiagnostics = () => "";

async function fetchJson(url, init = {}) {
  let r;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    // fetch() reports every socket failure as "TypeError: fetch failed"; the
    // reason (ECONNREFUSED, ECONNRESET, ...) is on err.cause.
    const why =
      err.name === "TimeoutError"
        ? "did not answer within 10 s"
        : `failed: ${err.cause?.code ?? err.cause?.message ?? err.message ?? err}`;
    die(`${init.method ?? "GET"} ${url} ${why}${smokeDiagnostics()}`);
  }
  const text = await r.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, body, text };
}

// The environment of a machine where nobody installed anything: no inherited
// variables at all (so no PYTHONHOME, PYTHONPATH, VIRTUAL_ENV, keys), a PATH
// with no Python or uv on it, and HOME in a fresh temporary folder. Data and
// logs go to the scratch folder: the smoke test must not touch a real install.
function sanitizedEnv(scratch) {
  const home = path.join(scratch, "home");
  const bin = path.join(scratch, "empty-bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const env = {
    // macOS is the exception: the Keychain is found through the real HOME, and
    // with a fake one keyring blocks (and macOS may put up a "Keychain Not
    // Found" dialog). No user's machine has a fake HOME, so this hides nothing.
    HOME: process.platform === "darwin" ? os.homedir() : home,
    TMPDIR: path.join(scratch),
    LANG: "C.UTF-8",
    LIVE_CAPTIONS_DATA_DIR: path.join(scratch, "data"),
    LIVE_CAPTIONS_LOG_DIR: path.join(scratch, "logs"),
  };
  if (IS_WIN) {
    const sysroot = process.env.SystemRoot || "C:\\Windows";
    Object.assign(env, {
      SystemRoot: sysroot,
      windir: sysroot,
      PATH: `${bin};${path.join(sysroot, "System32")};${sysroot}`,
      TEMP: scratch,
      TMP: scratch,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
    });
  } else {
    // An empty folder, not /usr/bin: CI runners and Macs have a python3 there.
    env.PATH = bin;
  }
  for (const dir of env.PATH.split(path.delimiter)) {
    for (const exe of ["python", "python3", "python.exe", "python3.exe", "uv", "uv.exe"]) {
      if (fs.existsSync(path.join(dir, exe))) die(`the sanitized PATH still has ${path.join(dir, exe)}`);
    }
  }
  return env;
}

async function smoke(version) {
  step(`Smoke test (${path.relative(ROOT, EXE)}, port ${SMOKE_PORT})`);
  if (!fs.existsSync(EXE)) die(`no engine at ${EXE}; build it first`);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "live-captions-smoke-"));
  const env = sanitizedEnv(scratch);
  ok(`sanitized environment: ${Object.keys(env).sort().join(", ")}; PATH=${env.PATH}`);

  const v = capture(EXE, ["version"], { env, timeout: 60_000 });
  if (v.error) die(`\`live-captions version\` could not run: ${v.error.message}`);
  if (v.status !== 0) die(`\`live-captions version\` exited ${v.status}:\n${v.out}`);
  if (!v.out.includes(version)) die(`\`live-captions version\` printed ${JSON.stringify(v.out.trim())}, expected ${version}`);
  ok(`version: ${v.out.trim().split(/\r?\n/)[0]}`);

  const h = capture(EXE, ["overlay-gate", "--help"], { env, timeout: 60_000 });
  if (h.status !== 0) die(`\`live-captions overlay-gate --help\` exited ${h.status}:\n${h.out}`);
  ok("overlay-gate --help runs (the gate module is in the bundle)");

  const d = capture(EXE, ["devices"], { env, timeout: 60_000 });
  if (d.status !== 0) die(`\`live-captions devices\` exited ${d.status} (PortAudio failed to load?):\n${d.out}`);
  ok(`devices: PortAudio loads (${d.out.trim().split(/\r?\n/).length} line(s) of output)`);

  const consoleLog = path.join(scratch, "console.log");
  const fd = fs.openSync(consoleLog, "w");
  const child = spawn(EXE, ["serve", "--port", String(SMOKE_PORT), "--supervised"], {
    env,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  fs.closeSync(fd);
  let exited = null;
  child.on("exit", (code, sig) => (exited = { code, sig }));
  const showLog = () => fs.readFileSync(consoleLog, "utf8").split(/\r?\n/).slice(-50).join("\n");
  const kill = () => {
    if (exited === null) child.kill("SIGKILL");
  };
  // die() exits from inside the try below, which skips `finally`: kill on exit too.
  process.on("exit", kill);
  smokeDiagnostics = () =>
    `\n   engine ${exited ? `exited ${JSON.stringify(exited)}` : "still running"}; its console:\n${showLog()}`;

  try {
    // The ready line, within 60 s (a cold start on a CI runner is slow).
    let ready = null;
    const deadline = Date.now() + 60_000;
    while (!ready && Date.now() < deadline) {
      if (exited) die(`the engine exited (${JSON.stringify(exited)}) before it was ready:\n${showLog()}`);
      for (const line of fs.readFileSync(consoleLog, "utf8").split(/\r?\n/)) {
        if (line.trim().startsWith("{") && line.includes('"ready"')) {
          try {
            const o = JSON.parse(line.trim());
            if (o.event === "ready") ready = o;
          } catch {
            /* partial line */
          }
        }
      }
      if (!ready) await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) die(`no {"event":"ready"} line within 60 s:\n${showLog()}`);
    if (ready.port !== SMOKE_PORT) die(`ready line names port ${ready.port}, expected ${SMOKE_PORT}`);
    if (ready.version !== version) die(`ready line names version ${ready.version}, expected ${version}`);
    ok(`ready line: ${JSON.stringify(ready)}`);

    const base = `http://127.0.0.1:${SMOKE_PORT}`;
    const app = await fetchJson(`${base}/api/app`);
    if (app.status !== 200 || !app.body) die(`GET /api/app -> ${app.status}: ${app.text.slice(0, 300)}`);
    if (app.body.version !== version) die(`/api/app version ${app.body.version}, expected ${version}`);
    if (app.body.mode !== "desktop") die(`/api/app mode ${app.body.mode}, expected "desktop" under --supervised`);
    if (!app.body.commit || app.body.commit === "unknown") die(`/api/app commit is ${app.body.commit}: build_info.json not read`);
    ok(`/api/app: version ${app.body.version}, commit ${app.body.commit}, keyring ${app.body.keyring_backend}`);
    // keyring picks a backend through entry points that PyInstaller can drop.
    // Where an OS keychain exists, falling back to the file means the hidden
    // imports are wrong and keys would land on disk instead.
    if ((process.platform === "darwin" || IS_WIN) && /file/i.test(String(app.body.keyring_backend))) {
      die(`keyring fell back to "${app.body.keyring_backend}" on ${process.platform}: the OS keychain backend is not in the bundle`);
    }

    const ui = await fetchJson(`${base}/`);
    if (ui.status !== 200 || !/<div id="root"/.test(ui.text)) die(`GET / -> ${ui.status}, not the operator UI:\n${ui.text.slice(0, 300)}`);
    ok("GET / serves the operator UI from the bundled web/dist");

    const ov = await fetchJson(`${base}/?overlay=1`);
    if (ov.status !== 200) die(`GET /?overlay=1 -> ${ov.status}`);
    ok("GET /?overlay=1 answers 200 (the vMix URL)");

    const settings = await fetchJson(`${base}/api/settings`);
    if (settings.status !== 200 || !Array.isArray(settings.body?.settings)) {
      die(`GET /api/settings -> ${settings.status}: ${settings.text.slice(0, 300)}`);
    }
    ok(`/api/settings: ${settings.body.settings.length} settings described`);

    if (process.platform === "linux") {
      // Prove the PortAudio this process loaded is the bundled one, not the system's.
      const dev = await fetchJson(`${base}/api/devices`);
      if (dev.status !== 200) die(`GET /api/devices -> ${dev.status}`);
      const maps = fs.readFileSync(`/proc/${ready.pid}/maps`, "utf8");
      const libs = [...new Set(maps.split("\n").map((l) => l.split(/\s+/).slice(5).join(" ")).filter((p) => /libportaudio/.test(p)))];
      if (!libs.length) die("after GET /api/devices the engine has no libportaudio mapped");
      const real = fs.realpathSync(ENGINE_DIR);
      const outside = libs.filter((p) => !p.startsWith(real));
      if (outside.length) die(`the engine loaded a system PortAudio, not the bundled one: ${outside.join(", ")}`);
      ok(`PortAudio loaded from the bundle: ${libs.map((p) => path.relative(real, p)).join(", ")}`);
    }

    const stop = await fetchJson(`${base}/api/shutdown`, {
      method: "POST",
      headers: { "X-Captions-Control": "shutdown", "Content-Type": "application/json" },
      body: "{}",
    });
    if (stop.status !== 200) die(`POST /api/shutdown -> ${stop.status}: ${stop.text.slice(0, 300)}`);
    const stopBy = Date.now() + 20_000;
    while (exited === null && Date.now() < stopBy) await new Promise((r) => setTimeout(r, 200));
    if (exited === null) die(`the engine did not exit within 20 s of /api/shutdown:\n${showLog()}`);
    if (exited.code !== 0) die(`the engine exited ${JSON.stringify(exited)} after /api/shutdown, expected 0:\n${showLog()}`);
    ok("POST /api/shutdown stopped it cleanly (exit 0)");
  } finally {
    kill();
  }
  fs.rmSync(scratch, { recursive: true, force: true });
}

// ── 5. CLI-only archive ─────────────────────────────────────────────────────
function archive(version) {
  step("CLI archive");
  const { osName, arch } = osArch();
  const name = `live-captions-cli-${version}-${osName}-${arch}`;
  if (IS_WIN) {
    const out = path.join(OUT_DIR, `${name}.zip`);
    fs.rmSync(out, { force: true });
    // Windows 10+ ships bsdtar as tar.exe; -a picks zip from the extension.
    run(tarCommand(), ["-a", "-c", "-f", out, "-C", OUT_DIR, "live-captions"]);
    if (!fs.existsSync(out)) die(`${out} was not written`);
    ok(`${path.relative(ROOT, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
  } else {
    // tar.gz keeps the symlinks and exec bits that PyInstaller's layout relies on.
    const out = path.join(OUT_DIR, `${name}.tar.gz`);
    fs.rmSync(out, { force: true });
    run("tar", ["-czf", out, "-C", OUT_DIR, "live-captions"]);
    const list = capture("tar", ["-tzf", out]);
    if (list.status !== 0 || !list.out.includes("live-captions/live-captions")) die(`${out} does not contain the engine`);
    ok(`${path.relative(ROOT, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
  }
}

// ── main ────────────────────────────────────────────────────────────────────
const version = readVersion();
console.log(`build-engine: Live Captions ${version} on ${process.platform}/${process.arch}`);
if (!args.has("--smoke-only")) {
  let uv = findUv();
  if (!uv) {
    try {
      uv = await bootstrapUv({ yes: args.has("--yes") });
    } catch (err) {
      die(`${err.message}\n(uv: https://docs.astral.sh/uv/; or run with --yes to fetch it into .tools/)`);
    }
  }
  ensureWeb();
  const info = writeBuildInfo(version);
  pyinstaller(info, uv);
}
await smoke(version);
if (args.has("--archive")) archive(version);
console.log(`\nbuild-engine: engine ${version} built and smoke-tested: ${path.relative(ROOT, ENGINE_DIR)}`);
