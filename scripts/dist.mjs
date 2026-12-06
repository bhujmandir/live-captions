#!/usr/bin/env node
// Build everything for THIS machine's OS and architecture, end to end, and
// collect the outputs in release/<version>/:
//
//   node scripts/dist.mjs                 web -> engine -> smoke test -> desktop app -> CLI archive
//   node scripts/dist.mjs --yes           same, and fetch uv into .tools/ without asking
//   node scripts/dist.mjs --linux-docker  Linux AppImage + deb + CLI tarball, built in Docker
//                         [--arch x64|arm64]   (default: this machine's arch; the other one is emulated, slowly)
//
// The only prerequisite is Node 20+. pnpm comes through corepack (or npx); uv is
// fetched into .tools/ if missing (checksum-verified, after asking); uv fetches
// its own Python. PyInstaller cannot cross-compile, so this builds only for the
// OS it runs on: for every platform at once, push a tag or run the Release
// workflow by hand (docs/releasing.md).
//
// Every step checks its result and stops with the reason. The summary at the
// end names what was NOT done (unsigned, self-test not run) as plainly as what was.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ROOT,
  IS_WIN,
  NODE_MIN_MAJOR,
  PYTHON_VERSION,
  UV_VERSION,
  bootstrapUv,
  checkNode,
  findUv,
  envWithPnpmOnPath,
  resolvePnpm,
  sh,
  tarCommand,
} from "./lib/tools.mjs";

// ── Arguments ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (flag("--help") || flag("-h")) {
  console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 17).join("\n").replace(/^\/\/ ?/gm, ""));
  process.exit(0);
}
const YES = flag("--yes") || flag("-y");
const IN_DOCKER = flag("--in-docker");
const gaps = []; // things this build did not do or prove, printed at the end

function die(msg) {
  console.error(`\ndist: FAILED - ${msg}`);
  process.exit(1);
}
function step(msg) {
  console.log(`\n━━ ${msg}`);
}
function ok(msg) {
  console.log(`   OK  ${msg}`);
}
function run(cmd, args, opts = {}) {
  console.log(`   $ ${[cmd, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: IS_WIN && !path.isAbsolute(cmd), ...opts });
  if (r.error) die(`${cmd} could not be run: ${r.error.message}`);
  if (r.status !== 0) die(`\`${[cmd, ...args].join(" ")}\` exited with ${r.status}`);
}

function readVersions() {
  const py = /^VERSION = "([^"]+)"$/m.exec(fs.readFileSync(path.join(ROOT, "version.py"), "utf8"))?.[1];
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, "desktop", "package.json"), "utf8")).version;
  if (!py) die('version.py has no line VERSION = "x.y.z"');
  return { py, desk };
}

function gitCommit() {
  const r = sh("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT });
  if (r.status !== 0) return null;
  const dirty = sh("git", ["status", "--porcelain"], { cwd: ROOT });
  return r.stdout.trim() + (dirty.status === 0 && dirty.stdout.trim() ? "-dirty" : "");
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// ── Preflight: say everything that is missing, before building anything ──────
async function preflight({ needUv = true, docker = false } = {}) {
  step("Checking what this machine has");
  const problems = [];
  const report = (name, value, fix) => {
    if (value) ok(`${name.padEnd(9)} ${value}`);
    else {
      console.log(`   --  ${name.padEnd(9)} MISSING`);
      problems.push(`${name}: ${fix}`);
    }
  };

  const nodeProblem = checkNode();
  report("node", nodeProblem ? null : `${process.versions.node} (${process.execPath})`, nodeProblem ?? "");

  if (docker) {
    const d = sh("docker", ["info", "--format", "{{.ServerVersion}}"]);
    report(
      "docker",
      d.status === 0 ? `${d.stdout.trim()} (daemon running)` : null,
      d.error ? "install Docker Desktop (https://docs.docker.com/get-docker/)" : "start Docker: the daemon is not answering",
    );
  } else {
    const pnpm = resolvePnpm();
    report(
      "pnpm",
      pnpm ? `${pnpm.join(" ")}` : null,
      `corepack (part of Node ${NODE_MIN_MAJOR}-24) and npx could not run pnpm. Install Node LTS from https://nodejs.org/`,
    );

    if (needUv) {
      let uv = findUv();
      if (!uv) {
        try {
          uv = await bootstrapUv({ yes: YES });
        } catch (err) {
          report("uv", null, err.message);
        }
      }
      if (uv) {
        process.env.LIVE_CAPTIONS_UV = uv;
        report("uv", `${sh(uv, ["--version"]).stdout.trim()} (${uv}); Python ${PYTHON_VERSION} will be uv-managed`, "");
      }
    }

    if (process.platform === "linux") {
      const pa = ["x86_64", "aarch64"].map((a) => `/usr/lib/${a}-linux-gnu/libportaudio.so.2`).find((p) => fs.existsSync(p));
      report(
        "portaudio",
        pa ?? null,
        "the engine bundles this machine's PortAudio so users need nothing installed. `sudo apt install libportaudio2`, or build with --linux-docker",
      );
      const od = sh("objdump", ["--version"]);
      report("binutils", od.status === 0 ? "objdump present" : null, "PyInstaller needs objdump: `sudo apt install binutils`");
      if (process.arch !== "x64" && !process.env.USE_SYSTEM_FPM) {
        gaps.push("deb on non-x64 Linux needs a system fpm (`gem install fpm`, USE_SYSTEM_FPM=true); the Docker build has it");
      }
    }
    if (IS_WIN) {
      const t = sh(tarCommand(), ["--version"]);
      const line = t.status === 0 ? t.stdout.split("\n")[0].trim() : "";
      report("tar.exe", /bsdtar/i.test(line) ? line : null, "Windows 10 1803 or later ships bsdtar in System32\\tar.exe");
    }
  }

  if (problems.length) {
    console.error("\nNothing was built. Missing:");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}

// ── The native build ─────────────────────────────────────────────────────────
function pnpmRun(args, cwd) {
  const p = resolvePnpm();
  run(p[0], [...p.slice(1), ...args], { cwd });
}

function electronBuilderArgs() {
  const arch = `--${process.arch}`;
  const env = { ...process.env };
  // GitHub passes a secret that is not set as an EMPTY string, and
  // electron-builder reads CSC_LINK="" as a path: it resolves to the working
  // directory and fails with "desktop not a file". Empty means absent here, so
  // it must mean absent to electron-builder too.
  for (const k of ["CSC_LINK", "CSC_KEY_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD",
                   "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]) {
    if (!env[k]) delete env[k];
  }
  let flags = [];
  if (process.platform === "darwin") {
    flags = ["--mac", arch];
    if (!process.env.CSC_LINK) {
      flags.push("-c.mac.identity=-", "-c.mac.notarize=false");
      env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
      gaps.push("macOS app is ad-hoc signed, not notarized: right-click > Open on other Macs, no auto-update (set CSC_LINK to sign)");
    }
  } else if (IS_WIN) {
    flags = ["--win", arch];
    if (!process.env.WIN_CSC_LINK && !process.env.CSC_LINK) {
      env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
      gaps.push("Windows installer is unsigned: SmartScreen will warn (set WIN_CSC_LINK to sign)");
    }
  } else {
    flags = ["--linux", arch];
    gaps.push("Linux packages are not signed (none are); SHA256SUMS is the integrity check");
  }
  return { flags, env };
}

function selftest() {
  step("Packaged app self-test");
  const rel = path.join(ROOT, "desktop", "release");
  let cmd;
  let args = ["--selftest"];
  if (process.platform === "darwin") {
    const dir = fs.readdirSync(rel).find((d) => d.startsWith("mac") && fs.existsSync(path.join(rel, d, "Live Captions.app")));
    if (!dir) die(`no unpacked "Live Captions.app" under ${rel}`);
    cmd = path.join(rel, dir, "Live Captions.app", "Contents", "MacOS", "Live Captions");
  } else if (IS_WIN) {
    const dir = fs.readdirSync(rel).find((d) => /^win.*unpacked$/.test(d));
    if (!dir) die(`no win-unpacked folder under ${rel}`);
    cmd = path.join(rel, dir, "Live Captions.exe");
  } else {
    const dir = fs.readdirSync(rel).find((d) => /^linux.*unpacked$/.test(d));
    if (!dir) die(`no linux-unpacked folder under ${rel}`);
    const exe = path.join(rel, dir, "live-captions-desktop");
    args = ["--selftest", "--no-sandbox"];
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) cmd = exe;
    else if (sh("sh", ["-c", "command -v xvfb-run"]).status === 0) {
      cmd = "xvfb-run";
      args = ["-a", exe, ...args];
    } else {
      gaps.push("packaged-app self-test NOT RUN: no display and no xvfb-run (`sudo apt install xvfb`)");
      console.log("   --  skipped: no display and no xvfb-run");
      return;
    }
  }
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.status !== 0) die(`the packaged app's self-test failed (exit ${r.status}):\n${out}`);
  const line = out.split(/\r?\n/).find((l) => l.includes('"selftest"'));
  ok(line ?? "exit 0 (Windows GUI apps print nothing to a console)");
}

function collect(outDir, version) {
  step(`Collecting into ${outDir}`);
  fs.mkdirSync(outDir, { recursive: true });
  const rel = path.join(ROOT, "desktop", "release");
  const picked = [];
  for (const f of fs.readdirSync(rel)) {
    if (/\.(exe|dmg|zip|AppImage|deb|blockmap)$/.test(f) || /^latest.*\.yml$/.test(f) || /^beta.*\.yml$/.test(f)) {
      picked.push(path.join(rel, f));
    }
  }
  const pk = path.join(ROOT, "packaging", "dist");
  for (const f of fs.readdirSync(pk)) {
    if (f.startsWith(`live-captions-cli-${version}-`)) picked.push(path.join(pk, f));
  }
  if (!picked.length) die("electron-builder and build-engine produced nothing to collect");
  for (const f of picked) fs.copyFileSync(f, path.join(outDir, path.basename(f)));
  writeSums(outDir);
  ok(`${picked.length} files`);
}

function writeSums(outDir) {
  const files = fs.readdirSync(outDir).filter((f) => f !== "SHA256SUMS" && fs.statSync(path.join(outDir, f)).isFile()).sort();
  fs.writeFileSync(path.join(outDir, "SHA256SUMS"), files.map((f) => `${sha256(path.join(outDir, f))}  ${f}`).join("\n") + "\n");
}

function summary(outDir) {
  const main = fs
    .readdirSync(outDir)
    .filter((f) => /\.(exe|dmg|AppImage|deb)$/.test(f) || /^live-captions-cli-/.test(f) || (/\.zip$/.test(f) && /mac/.test(f)))
    .sort();
  console.log(`\n━━ Built (${outDir})\n`);
  for (const f of main) {
    const p = path.join(outDir, f);
    console.log(`  ${p}\n    sha256 ${sha256(p)}  ${(fs.statSync(p).size / 1e6).toFixed(1)} MB`);
  }
  console.log(`\n  ${path.join(outDir, "SHA256SUMS")} lists every file in the folder.`);
  if (gaps.length) {
    console.log("\n━━ Not done / not proven by this build");
    for (const g of [...new Set(gaps)]) console.log(`  - ${g}`);
  }
}

async function nativeBuild(outDir) {
  await preflight();
  const { py, desk } = readVersions();
  if (py !== desk) {
    die(`version.py says ${py} but desktop/package.json says ${desk}. Run \`node scripts/bump-version.mjs <x.y.z>\` first.`);
  }
  const version = py;
  outDir ??= path.join(ROOT, "release", version);
  console.log(`\ndist: Live Captions ${version} for ${process.platform}/${process.arch}`);

  step("Web bundle (always rebuilt: a stale web/dist is the classic wrong build)");
  pnpmRun(["install", "--frozen-lockfile"], path.join(ROOT, "web"));
  pnpmRun(["build"], path.join(ROOT, "web"));

  step("Engine: PyInstaller, smoke test in a sanitized environment, CLI archive");
  run(process.execPath, [path.join(ROOT, "scripts", "build-engine.mjs"), "--archive"], { cwd: ROOT });

  step("Desktop shell: install, typecheck, bundle");
  const desktop = path.join(ROOT, "desktop");
  pnpmRun(["install", "--frozen-lockfile"], desktop);
  pnpmRun(["typecheck"], desktop);
  pnpmRun(["test"], desktop);
  pnpmRun(["build"], desktop);

  step("Installers (electron-builder)");
  fs.rmSync(path.join(desktop, "release"), { recursive: true, force: true });
  const { flags, env } = electronBuilderArgs();
  const p = resolvePnpm();
  run(p[0], [...p.slice(1), "exec", "electron-builder", ...flags, "--publish", "never"], { cwd: desktop, env: envWithPnpmOnPath(env) });

  selftest();
  collect(outDir, version);
  if (IN_DOCKER && process.env.HOST_UID) {
    // Files written from the container belong to root otherwise.
    sh("chown", ["-R", `${process.env.HOST_UID}:${process.env.HOST_GID ?? process.env.HOST_UID}`, outDir]);
  }
  summary(outDir);
}

// ── The Docker build of the Linux packages ───────────────────────────────────
async function dockerBuild() {
  await preflight({ docker: true });
  const { py, desk } = readVersions();
  if (py !== desk) die(`version.py says ${py} but desktop/package.json says ${desk}. Run scripts/bump-version.mjs first.`);
  const arch = opt("--arch") ?? (process.arch === "arm64" ? "arm64" : "x64");
  if (!["x64", "arm64"].includes(arch)) die(`--arch must be x64 or arm64, not ${arch}`);
  const platform = arch === "arm64" ? "linux/arm64" : "linux/amd64";
  const outDir = path.resolve(opt("--out") ?? path.join(ROOT, "release", py));
  fs.mkdirSync(outDir, { recursive: true });
  const tag = `live-captions-build:linux-${arch}`;
  if ((arch === "arm64") !== (process.arch === "arm64")) {
    gaps.push(`linux-${arch} was built under emulation on a ${process.arch} host`);
  }

  step(`Docker image ${tag} (${platform})`);
  run("docker", ["build", "--platform", platform, "-f", path.join("packaging", "linux.Dockerfile"), "-t", tag, "."], { cwd: ROOT });

  step("Building inside the container");
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  const gid = typeof process.getgid === "function" ? String(process.getgid()) : "";
  run("docker", [
    "run", "--rm", "--platform", platform,
    "-e", `LIVE_CAPTIONS_BUILD_COMMIT=${gitCommit() ?? "unknown"}`,
    ...(uid ? ["-e", `HOST_UID=${uid}`, "-e", `HOST_GID=${gid}`] : []),
    "-v", `${outDir}:/out`,
    tag,
  ]);

  // The proof that matters for end users: the CLI build runs on a bare Ubuntu
  // with nothing installed (no Python, no PortAudio, no ALSA config, empty PATH).
  step("Self-contained check: the CLI tarball and the installed deb on a bare ubuntu:22.04");
  const tarball = path.join(outDir, `live-captions-cli-${py}-linux-${arch}.tar.gz`);
  if (!fs.existsSync(tarball)) die(`${path.basename(tarball)} is not in ${outDir}`);
  // electron-builder's own arch words: amd64 for the x64 deb.
  const debName = fs.readdirSync(outDir).find((f) => f.startsWith(`Live-Captions-${py}-linux-`) && f.endsWith(".deb") && f.includes(arch === "x64" ? "amd64" : "arm64"));
  if (!debName) die(`no Live-Captions-${py}-linux-*.deb for ${arch} in ${outDir}`);
  const deb = path.join(outDir, debName);
  run(process.execPath, [path.join(ROOT, "scripts", "check-bare-linux.mjs"), tarball, deb]);

  writeSums(outDir);
  gaps.push("Linux packages are not signed (none are); SHA256SUMS is the integrity check");
  gaps.push("the desktop app (AppImage or deb) was not launched with a display on a desktop Linux; its engine was run from the installed deb");
  summary(outDir);
}

// ── main ─────────────────────────────────────────────────────────────────────
console.log(`dist: uv ${UV_VERSION} / Python ${PYTHON_VERSION} pinned; repo ${ROOT}; ${os.platform()}/${os.arch()}`);
if (flag("--linux-docker")) await dockerBuild();
else await nativeBuild(opt("--out") ? path.resolve(opt("--out")) : undefined);
