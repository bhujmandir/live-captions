#!/usr/bin/env node
// Runs the Linux builds on a bare ubuntu:22.04 container: no Python, no
// PortAudio, no ALSA config, empty PATH, no inherited environment. It is the
// end-user proof for Linux. It has caught two real faults a build machine can
// never show: the bundled libasound aborting without /usr/share/alsa, and the
// same abort when the install path has a space in it (/opt/Live Captions/).
//
//   node scripts/check-bare-linux.mjs <live-captions-cli-…-linux-<arch>.tar.gz> [<…-linux-<arch>.deb>]
//
// The tarball is unpacked under a folder with a space in its name. The deb,
// when given, is installed with apt (which may fetch Electron's own libraries,
// and nothing for audio) and its bundled engine is run the same way.
// Needs Docker. Used by `dist.mjs --linux-docker`, ci.yml and release.yml.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [tarArg, debArg] = process.argv.slice(2);
function need(file, re, what) {
  if (!file || !fs.existsSync(file)) {
    console.error(`check-bare-linux: give the path of ${what} (got ${file ?? "nothing"})`);
    process.exit(2);
  }
  const m = re.exec(path.basename(file));
  if (!m) {
    console.error(`check-bare-linux: ${path.basename(file)} does not look like ${what}`);
    process.exit(2);
  }
  // electron-builder names the x64 deb "amd64" (Debian's word); the CLI archive says x64.
  return { abs: path.resolve(file), name: path.basename(file), arch: m[1] === "amd64" ? "x64" : m[1] };
}
const tar = need(tarArg, /^live-captions-cli-.+-linux-(x64|arm64)\.tar\.gz$/, "a live-captions-cli-<ver>-linux-<arch>.tar.gz");
const deb = debArg ? need(debArg, /-linux-(amd64|x64|arm64)\.deb$/, "a Live-Captions-<ver>-linux-<arch>.deb") : null;
if (deb && deb.arch !== tar.arch) {
  console.error("check-bare-linux: the tarball and the deb are for different architectures");
  process.exit(2);
}
const platform = tar.arch === "arm64" ? "linux/arm64" : "linux/amd64";

const ready = `'"event": ?"ready"'`;
const bare = [
  "set -e",
  "command -v python3 >/dev/null 2>&1 && { echo 'python3 present: not a bare image'; exit 1; } || true",
  "ls /usr/lib/*/libportaudio* >/dev/null 2>&1 && { echo 'system PortAudio present: not a bare image'; exit 1; } || true",
  "[ -e /usr/share/alsa/alsa.conf ] && { echo 'system ALSA config present: not a bare image'; exit 1; } || true",
  "mkdir -p /tmp/h",
  "X='env -i HOME=/tmp/h PATH=/nonexistent LIVE_CAPTIONS_DATA_DIR=/tmp/d LIVE_CAPTIONS_LOG_DIR=/tmp/l'",
];
const exercise = (label) => [
  `echo "-- ${label}: $E"`,
  '$X "$E" version',
  '$X "$E" devices',
  '$X "$E" serve --port 8793 --supervised > /tmp/serve.log 2>&1 &',
  `pid=$!; i=0; while [ $i -lt 120 ]; do grep -Eq ${ready} /tmp/serve.log && break; kill -0 $pid 2>/dev/null || break; sleep 0.5; i=$((i+1)); done`,
  `grep -E ${ready} /tmp/serve.log || { echo 'no ready line'; tail -40 /tmp/serve.log; exit 1; }`,
  "kill $pid; wait $pid 2>/dev/null || true",
];

const tarScript = [
  ...bare,
  `mkdir -p "/t/Live Captions" && tar -xzf "/in/${tar.name}" -C "/t/Live Captions"`,
  'E="/t/Live Captions/live-captions/live-captions"',
  ...exercise("CLI tarball"),
  "echo BARE-UBUNTU-OK",
].join("\n");

const debScript = deb && [
  ...bare,
  "export DEBIAN_FRONTEND=noninteractive",
  "apt-get update -qq >/dev/null",
  `apt-get install -y -qq --no-install-recommends "/in/${deb.name}" > /tmp/apt.log 2>&1 || { tail -30 /tmp/apt.log; exit 1; }`,
  // Electron's libraries may come with it; nothing for the engine's audio should.
  "dpkg -l | grep -Eq '^ii +libportaudio' && { echo 'apt installed PortAudio: the deb depends on it'; exit 1; } || true",
  'E="$(dpkg -L live-captions-desktop | grep "/resources/engine/live-captions$")"',
  '[ -x "$E" ] || { echo "no engine in the installed deb"; exit 1; }',
  ...exercise("installed deb"),
  "echo BARE-UBUNTU-DEB-OK",
].join("\n");

function inContainer(dir, script) {
  const r = spawnSync("docker", ["run", "--rm", "--platform", platform, "-v", `${dir}:/in:ro`, "ubuntu:22.04", "sh", "-c", script], {
    stdio: "inherit",
  });
  if (r.error) {
    console.error(`check-bare-linux: docker could not be run: ${r.error.message}`);
    process.exit(1);
  }
  return r.status;
}

console.log(`check-bare-linux: ${tar.name} on a bare ubuntu:22.04 (${platform}), under a path with a space`);
if (inContainer(path.dirname(tar.abs), tarScript) !== 0) {
  console.error("check-bare-linux: FAILED. The CLI build does not run on a machine with nothing installed.");
  process.exit(1);
}
if (deb) {
  console.log(`check-bare-linux: ${deb.name} installed with apt on a bare ubuntu:22.04`);
  if (inContainer(path.dirname(deb.abs), debScript) !== 0) {
    console.error("check-bare-linux: FAILED. The engine inside the installed deb does not run without system audio packages.");
    process.exit(1);
  }
}
console.log(
  `check-bare-linux: OK  version, devices and serve --supervised work with no Python, no PortAudio, no ALSA config and an empty PATH (${deb ? "CLI tarball and installed deb" : "CLI tarball"})`,
);
