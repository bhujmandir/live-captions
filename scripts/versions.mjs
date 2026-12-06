// The four places the version lives, and how to read and rewrite each. Used by
// bump-version.mjs and check-version.mjs so they cannot disagree about where to look.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Strict semver 2.0 (prerelease allowed, e.g. 1.1.0-beta.1; no leading "v").
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const jsonVersion = /^(\s*"version"\s*:\s*")([^"]*)(")/m;

export const FILES = [
  {
    file: "pyproject.toml",
    // The [project] table's version: the first `version = "..."` at line start.
    re: /^(version\s*=\s*")([^"]*)(")/m,
  },
  { file: "version.py", re: /^(VERSION = ")([^"]*)(")$/m },
  { file: "desktop/package.json", re: jsonVersion },
  { file: "web/package.json", re: jsonVersion },
];

export function readAll() {
  return FILES.map(({ file, re }) => {
    const p = path.join(ROOT, file);
    if (!fs.existsSync(p)) return { file, version: null, error: "file missing" };
    const m = re.exec(fs.readFileSync(p, "utf8"));
    return m ? { file, version: m[2] } : { file, version: null, error: "no version line found" };
  });
}

export function writeAll(version) {
  for (const { file, re } of FILES) {
    const p = path.join(ROOT, file);
    const src = fs.readFileSync(p, "utf8");
    if (!re.test(src)) throw new Error(`${file}: no version line to rewrite`);
    fs.writeFileSync(p, src.replace(re, `$1${version}$3`));
  }
}
