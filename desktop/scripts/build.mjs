// Bundles the main process and the preload into dist/ with esbuild, and copies
// the splash page and icons beside them. Everything the app needs at runtime is
// in dist/, so the packaged app ships no node_modules at all (electron-updater
// and electron-store are bundled in): nothing for pnpm's layout to break.
//
// Typecheck is separate (`pnpm typecheck`): esbuild strips types, it does not check them.

import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const production = process.env.NODE_ENV !== "development";

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: production ? false : "inline",
  minify: false, // readable stack traces in desktop.log are worth more than bytes
  external: ["electron"],
  logLevel: "warning",
};

await build({ ...common, entryPoints: [path.join(root, "src/main/main.ts")], outfile: path.join(dist, "main.js") });
await build({
  ...common,
  entryPoints: [path.join(root, "src/preload/preload.ts")],
  outfile: path.join(dist, "preload.js"),
});

fs.copyFileSync(path.join(root, "src/splash/splash.html"), path.join(dist, "splash.html"));
fs.mkdirSync(path.join(dist, "tray"), { recursive: true });
for (const f of fs.readdirSync(path.join(root, "build/tray"))) {
  if (f.endsWith(".png")) fs.copyFileSync(path.join(root, "build/tray", f), path.join(dist, "tray", f));
}
fs.copyFileSync(path.join(root, "build/icons/512x512.png"), path.join(dist, "icon.png"));
// The UI's fonts, for the splash and port screen (shown while the engine, which serves the UI, is down).
fs.mkdirSync(path.join(dist, "fonts"), { recursive: true });
for (const f of fs.readdirSync(path.join(root, "build/fonts"))) {
  fs.copyFileSync(path.join(root, "build/fonts", f), path.join(dist, "fonts", f));
}

const need = [
  "main.js",
  "preload.js",
  "splash.html",
  "icon.png",
  "tray/tray-idleTemplate.png",
  "tray/tray-down-16.png",
  "fonts/instrument-sans-latin-wght-normal.woff2",
]
const missing = need.filter((f) => !fs.existsSync(path.join(dist, f)));
if (missing.length) {
  console.error(`build: FAILED, missing from dist/: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`build: dist/ ready (${need.length} checked files present)`);
