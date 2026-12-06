// Unit tests for the shell's pure modules: bundles test/*.test.ts with esbuild
// (types stripped, nothing checked: `pnpm typecheck` does that) and runs them
// with Node's own test runner. No Electron, no display, any OS.

import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(root, "test");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "live-captions-desktop-test-"));

try {
  const entries = fs.readdirSync(testDir).filter((f) => f.endsWith(".test.ts"));
  if (!entries.length) throw new Error("no test/*.test.ts files");
  await build({
    entryPoints: entries.map((f) => path.join(testDir, f)),
    outdir: out,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    outExtension: { ".js": ".cjs" },
    external: ["electron"],
    logLevel: "warning",
  });
  const files = fs.readdirSync(out).filter((f) => f.endsWith(".cjs")).map((f) => path.join(out, f));
  const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
} finally {
  fs.rmSync(out, { recursive: true, force: true });
}
