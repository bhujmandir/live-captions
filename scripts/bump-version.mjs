#!/usr/bin/env node
// Sets the one version everywhere it lives:
//   node scripts/bump-version.mjs 1.1.0
// Rewrites pyproject.toml, version.py, desktop/package.json and web/package.json,
// reads every file back, re-locks uv.lock, and prints the commit/tag/push steps. It does not
// commit, tag or push: cutting a release is a decision, not a side effect.

import { spawnSync } from "node:child_process";
import { ROOT, SEMVER, readAll, writeAll } from "./versions.mjs";

const v = (process.argv[2] ?? "").replace(/^v/, "");
if (!SEMVER.test(v)) {
  console.error(`bump-version: "${process.argv[2] ?? ""}" is not a semver version (x.y.z, or x.y.z-beta.n).`);
  console.error("usage: node scripts/bump-version.mjs <x.y.z>");
  process.exit(1);
}

const before = readAll();
const broken = before.filter((r) => !r.version);
if (broken.length) {
  for (const r of broken) console.error(`bump-version: ${r.file}: ${r.error}`);
  process.exit(1);
}

writeAll(v);

// Read back: a rewrite that silently matched nothing is the failure to catch.
const after = readAll();
let bad = false;
for (const r of after) {
  const was = before.find((b) => b.file === r.file)?.version;
  const okay = r.version === v;
  if (!okay) bad = true;
  console.log(`  ${okay ? "OK " : "BAD"}  ${r.file.padEnd(22)} ${was} -> ${r.version}`);
}
if (bad) {
  console.error("bump-version: FAILED, not every file reads back the new version.");
  process.exit(1);
}

// uv.lock records the project's own version; left stale, the next `uv run`
// rewrites it and every CI build reports a dirty tree.
const lock = spawnSync("uv", ["lock"], { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
if (lock.error || lock.status !== 0) {
  console.error("bump-version: FAILED to run `uv lock`; run it yourself before committing.");
  process.exit(1);
}
console.log("  OK   uv.lock                re-locked");

const pre = v.includes("-");
console.log(`
Version is now ${v} in all four files. Next:

  git add pyproject.toml uv.lock version.py desktop/package.json web/package.json
  git commit -m "Release ${v}"
  git tag v${v}
  git push origin HEAD v${v}

The tag starts .github/workflows/release.yml, which builds every platform and
creates a DRAFT release${pre ? " (marked pre-release: the beta channel)" : ""}. Nothing reaches a hall PC until
someone publishes that draft. See docs/releasing.md.
`);
