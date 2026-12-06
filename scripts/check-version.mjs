#!/usr/bin/env node
// Verifies the version is the same in all four files, and (given a tag) that
// the tag names it:
//   node scripts/check-version.mjs            files agree with each other
//   node scripts/check-version.mjs v1.1.0     ... and with the tag
// The release workflow runs it first, so a tag that disagrees with the code
// fails before an hour of builds rather than after.

import { SEMVER, readAll } from "./versions.mjs";

const tagArg = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
const rows = readAll();
let failed = false;

for (const r of rows) {
  if (!r.version) {
    console.error(`check-version: ${r.file}: ${r.error}`);
    failed = true;
  } else {
    console.log(`  ${r.file.padEnd(22)} ${r.version}`);
  }
}
const versions = [...new Set(rows.map((r) => r.version).filter(Boolean))];
if (versions.length > 1) {
  console.error(`check-version: the files disagree (${versions.join(", ")}). Run scripts/bump-version.mjs <x.y.z>.`);
  failed = true;
}
const v = versions[0];
if (v && !SEMVER.test(v)) {
  console.error(`check-version: "${v}" is not semver.`);
  failed = true;
}
if (tagArg && tagArg.startsWith("v")) {
  if (tagArg !== `v${v}`) {
    console.error(`check-version: tag ${tagArg} does not match the version in the files (${v}).`);
    failed = true;
  } else {
    console.log(`  tag                    ${tagArg}`);
  }
}
if (failed) process.exit(1);
console.log(`check-version: OK, ${v}${tagArg.startsWith("v") ? ` matches ${tagArg}` : ""}`);
