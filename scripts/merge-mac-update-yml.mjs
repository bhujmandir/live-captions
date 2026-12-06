#!/usr/bin/env node
// Merges the macOS updater metadata from the two mac builds into one file.
//
//   node scripts/merge-mac-update-yml.mjs <arm64-dir> <x64-dir> <out-dir>
//
// arm64 and x64 are built on separate runners, and each writes its own
// latest-mac.yml listing only its own zip. A release can carry only one
// latest-mac.yml, and electron-updater picks the file for its architecture
// from that one list, so the release needs both lists merged. Uploading
// either file alone silently strands the other architecture on its old version.
//
// Every *-mac.yml present in either dir (latest, beta, ...) is merged.
// js-yaml comes from desktop/node_modules (electron-builder depends on it).

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const yaml = createRequire(path.join(ROOT, "desktop", "package.json"))("js-yaml");

const [armDir, x64Dir, outDir] = process.argv.slice(2);
if (!armDir || !x64Dir || !outDir) {
  console.error("usage: node scripts/merge-mac-update-yml.mjs <arm64-dir> <x64-dir> <out-dir>");
  process.exit(1);
}

const names = new Set(
  [armDir, x64Dir].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])).filter((f) => /-mac\.yml$/.test(f)),
);
if (!names.has("latest-mac.yml")) {
  console.error("merge-mac-update-yml: FAILED, no latest-mac.yml in either input");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
for (const name of names) {
  const read = (d) => {
    const p = path.join(d, name);
    return fs.existsSync(p) ? yaml.load(fs.readFileSync(p, "utf8")) : null;
  };
  const arm = read(armDir);
  const x64 = read(x64Dir);
  if (!arm || !x64) {
    console.error(`merge-mac-update-yml: FAILED, ${name} exists for only one architecture`);
    process.exit(1);
  }
  if (arm.version !== x64.version) {
    console.error(`merge-mac-update-yml: FAILED, ${name}: arm64 is ${arm.version}, x64 is ${x64.version}`);
    process.exit(1);
  }
  const seen = new Set();
  const files = [...(arm.files ?? []), ...(x64.files ?? [])].filter((f) => !seen.has(f.url) && seen.add(f.url));
  const hasArm = files.some((f) => /arm64/.test(f.url));
  const hasX64 = files.some((f) => /x64/.test(f.url));
  if (!hasArm || !hasX64) {
    console.error(`merge-mac-update-yml: FAILED, ${name} does not list both an arm64 and an x64 file`);
    process.exit(1);
  }
  // Top-level path/sha512 are for very old updaters; point them at x64, which
  // is the architecture an updater too old to read `files` would be running.
  const merged = { ...x64, files, releaseDate: arm.releaseDate > x64.releaseDate ? arm.releaseDate : x64.releaseDate };
  fs.writeFileSync(path.join(outDir, name), yaml.dump(merged, { lineWidth: -1 }));
  console.log(`merge-mac-update-yml: ${name} -> ${files.map((f) => f.url).join(", ")}`);
}
