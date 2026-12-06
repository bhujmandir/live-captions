// The build toolchain, found or fetched. Shared by dist.mjs and build-engine.mjs.
//
// The rule (docs/releasing.md): to build, a machine needs Node 20+ and nothing
// else. pnpm comes through corepack (or npx); uv is used from PATH or fetched
// into the repo-local, gitignored .tools/ (official standalone release, checked
// against checksums pinned below); uv then fetches its own pinned Python. The
// system Python is never used, and the developer's .venv is never touched: the
// build has its own environment under .tools/.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TOOLS_DIR = path.join(ROOT, ".tools");
export const IS_WIN = process.platform === "win32";

export const NODE_MIN_MAJOR = 20;
export const PNPM_VERSION = "9.15.0";
export const PYTHON_VERSION = "3.12";

// uv standalone releases: https://github.com/astral-sh/uv/releases
// Checksums copied from the release's own .sha256 files for this version.
// To move to a newer uv: change UV_VERSION and every hash, from that release.
export const UV_VERSION = "0.12.5";
const UV_ASSETS = {
  "darwin-arm64": ["uv-aarch64-apple-darwin.tar.gz", "5bb0e5fe008a773c3dbcb97ff79cd89e1241464fe9d2f986d52ad8f1b037bd62"],
  "darwin-x64": ["uv-x86_64-apple-darwin.tar.gz", "b3b2137477cf96c9686ebfb71524614cec780c673fd73e59bce099aef02e70e8"],
  "linux-x64": ["uv-x86_64-unknown-linux-musl.tar.gz", "a4742988791c9aeae68c78150d6cba762062ad2a47e53738c2779d2b596bfcdb"],
  "linux-arm64": ["uv-aarch64-unknown-linux-musl.tar.gz", "8767a0e77f2cd45436401b1b42bf7e9ed5a4a91a74a5305d6fe93249d0f6dbc5"],
  "win32-x64": ["uv-x86_64-pc-windows-msvc.zip", "4c4d49d8738847d9b71ba319e49a5688c93eac0fe6204b1df24e98528dddf39a"],
  "win32-arm64": ["uv-aarch64-pc-windows-msvc.zip", "724279317fee6e5fa8ad1908e4eba2bbe764ef1ece5b3f4597927b62b1fe562a"],
};

// Windows' own bsdtar (System32\tar.exe) unpacks zips and writes them with -a.
// Spelled out in full because Git for Windows puts GNU tar.exe earlier on PATH,
// and GNU tar reads "C:\..." as a remote host ("Cannot connect to C:").
export function tarCommand() {
  if (!IS_WIN) return "tar";
  const sys = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "tar.exe");
  return fs.existsSync(sys) ? sys : "tar.exe";
}

export function hostKey() {
  return `${process.platform}-${process.arch}`;
}

/** Run a command; Windows needs a shell for .cmd shims (pnpm, corepack, npx). */
export function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    shell: IS_WIN && !path.isAbsolute(cmd),
    ...opts,
  });
}

function works(cmd, args = ["--version"], env) {
  const r = sh(cmd, args, { env: env ?? process.env, timeout: 120_000 });
  return r.status === 0 ? (r.stdout || r.stderr || "").trim() : null;
}

export function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < NODE_MIN_MAJOR) {
    return `Node ${process.versions.node} is too old; Node ${NODE_MIN_MAJOR}+ is needed. Install the LTS from https://nodejs.org/`;
  }
  return null;
}

/**
 * How to run pnpm here, as [command, ...prefixArgs]. Prefers a pnpm already on
 * PATH, then corepack (ships with Node 20-24), then npx. Cached in
 * LIVE_CAPTIONS_PNPM so child scripts do not resolve it again.
 */
export function resolvePnpm() {
  if (process.env.LIVE_CAPTIONS_PNPM) return JSON.parse(process.env.LIVE_CAPTIONS_PNPM);
  const env = { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
  const candidates = [
    ["pnpm"],
    ["corepack", `pnpm@${PNPM_VERSION}`],
    ["npx", "--yes", `pnpm@${PNPM_VERSION}`],
  ];
  for (const c of candidates) {
    const v = works(c[0], [...c.slice(1), "--version"], env);
    if (v && /^\d+\./.test(v.split(/\s+/).pop()) && Number(v.split(/\s+/).pop().split(".")[0]) >= 9) {
      process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
      process.env.LIVE_CAPTIONS_PNPM = JSON.stringify(c);
      return c;
    }
  }
  return null;
}

/**
 * env with a `pnpm` on PATH. electron-builder runs a bare `pnpm list` (because
 * desktop/package.json names pnpm in packageManager), which fails with ENOENT
 * when pnpm only exists through corepack or npx, as on a fresh machine or a
 * setup-node CI runner. A two-line shim in .tools/shims forwards to whichever
 * pnpm resolvePnpm() found.
 */
export function envWithPnpmOnPath(base = process.env) {
  const p = resolvePnpm();
  if (!p || (p.length === 1 && p[0] === "pnpm")) return base;
  const dir = path.join(TOOLS_DIR, "shims");
  fs.mkdirSync(dir, { recursive: true });
  const fwd = p.join(" ");
  fs.writeFileSync(path.join(dir, "pnpm"), `#!/bin/sh\nexec ${fwd} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "pnpm.cmd"), `@call ${fwd} %*\r\n@exit /b %errorlevel%\r\n`);
  const key = Object.keys(base).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...base, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", [key]: `${dir}${path.delimiter}${base[key] ?? ""}` };
}

function localUvPath() {
  return path.join(TOOLS_DIR, `uv-${UV_VERSION}`, IS_WIN ? "uv.exe" : "uv");
}

/** uv from LIVE_CAPTIONS_UV, PATH, or .tools/. null when none works. */
export function findUv() {
  const candidates = [process.env.LIVE_CAPTIONS_UV, localUvPath(), "uv"].filter(Boolean);
  for (const c of candidates) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    if (works(c)) return c;
  }
  return null;
}

/** Download the pinned uv into .tools/, verify its checksum, unpack. Returns its path. */
export async function bootstrapUv({ yes = false } = {}) {
  const asset = UV_ASSETS[hostKey()];
  if (!asset) throw new Error(`no standalone uv is pinned for ${hostKey()}; install uv yourself: https://docs.astral.sh/uv/`);
  const [file, sha] = asset;
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${file}`;
  if (!yes) {
    if (!process.stdin.isTTY) {
      throw new Error("uv is not installed, and this is not an interactive terminal to ask in. Re-run with --yes to fetch it into .tools/.");
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question(
      `uv is not installed. Fetch uv ${UV_VERSION} (official release, checksum-verified) into\n  ${TOOLS_DIR}\n` +
        `? This touches nothing outside the repo. [y/N] `,
    );
    rl.close();
    if (!/^y(es)?$/i.test(a.trim())) throw new Error("uv is needed to build the engine. Install it (https://docs.astral.sh/uv/) or re-run and answer y.");
  }
  console.log(`   fetching ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash("sha256").update(buf).digest("hex");
  if (got !== sha) throw new Error(`checksum mismatch for ${file}: expected ${sha}, got ${got}. Not using it.`);
  console.log(`   OK  sha256 ${got}`);

  const dest = path.dirname(localUvPath());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "uv-"));
  const archive = path.join(tmp, file);
  fs.writeFileSync(archive, buf);
  const x = sh(tarCommand(), ["-xf", archive, "-C", tmp]);
  if (x.status !== 0) throw new Error(`could not unpack ${file}: ${x.stderr}`);
  const exe = IS_WIN ? "uv.exe" : "uv";
  const found = findFileNamed(tmp, exe);
  if (!found) throw new Error(`${file} has no ${exe} inside`);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(path.dirname(found))) {
    fs.copyFileSync(path.join(path.dirname(found), name), path.join(dest, name));
    if (!IS_WIN) fs.chmodSync(path.join(dest, name), 0o755);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!works(localUvPath())) throw new Error(`${localUvPath()} does not run`);
  return localUvPath();
}

function findFileNamed(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const f = findFileNamed(p, name);
      if (f) return f;
    }
  }
  return null;
}

/**
 * Environment for every uv call in a build: uv's own pinned Python (never the
 * system one), installed under .tools/, and a build environment of its own so
 * the developer's .venv is left exactly as it was.
 */
export function uvEnv(base = process.env) {
  return {
    ...base,
    UV_PYTHON: PYTHON_VERSION,
    UV_PYTHON_PREFERENCE: "only-managed",
    UV_PYTHON_INSTALL_DIR: path.join(TOOLS_DIR, "python"),
    UV_PROJECT_ENVIRONMENT: path.join(TOOLS_DIR, `build-venv-${hostKey()}`),
  };
}
