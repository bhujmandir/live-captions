// Regenerates every icon from SVG: `pnpm icons`. The outputs are committed, so
// a release build never depends on this running; run it after editing
// build/icon.svg or the tray glyphs below, and commit the result.
//
//   build/icon.svg            master (full-bleed tile; Windows and Linux)
//   build/icon.icns           macOS, from a padded copy (Apple's 824/1024 grid)
//   build/icon.ico            Windows, 16-256
//   build/icon.png            1024, for electron-builder
//   build/icons/<n>x<n>.png   Linux hicolor sizes
//   build/tray/*.png          tray: macOS Template images (alpha only, the
//                             menu bar tints them) and coloured 16/24/32 px
//                             variants for Windows and Linux, one per state.

import sharp from "sharp";
import pngToIco from "png-to-ico";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const b = (...p) => path.join(root, "build", ...p);
const master = fs.readFileSync(b("icon.svg"), "utf8");

// Rasterise at the target size (density is relative to the SVG's own width),
// so small sizes are drawn small rather than shrunk from a huge bitmap.
async function png(svg, size) {
  const intrinsic = Number(/width="(\d+)"/.exec(svg)?.[1] ?? /viewBox="0 0 (\d+)/.exec(svg)?.[1] ?? 16);
  return sharp(Buffer.from(svg), { density: (72 * size * 2) / intrinsic })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// macOS: the tile sits inside the canvas at 824 px with transparent margin, so
// it lines up with every other icon in the Dock.
const inner = master.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
const macSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <g transform="translate(100 100) scale(0.8046875)">${inner}</g></svg>`;

// ICNS: a header and one PNG per entry. Written by hand so this runs on any OS.
function icns(entries) {
  const chunks = entries.map(([type, data]) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, "ascii");
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(chunks);
  const h = Buffer.alloc(8);
  h.write("icns", 0, "ascii");
  h.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([h, body]);
}

// ── Tray glyphs (16-unit grid) ───────────────────────────────────────────────
const LINES = (fill, cursor) => `
  <rect x="1.5" y="5" width="13" height="2.6" rx="1.3" fill="${fill}"/>
  <rect x="1.5" y="9.4" width="7.4" height="2.6" rx="1.3" fill="${fill}"/>
  <rect x="10.2" y="9.4" width="2.6" height="2.6" rx="1.3" fill="${cursor}"/>`;

const traySvg = {
  // Template: black + alpha. Capturing adds a solid dot; down is the mark at low alpha.
  template: {
    idle: LINES("black", "black"),
    capturing: `${LINES("black", "black")}<circle cx="13.4" cy="2.4" r="2.2" fill="black"/>`,
    down: `<g opacity="0.38">${LINES("black", "black")}</g>`,
  },
  // Coloured: the app tile, so it reads on light and dark taskbars alike, with a
  // corner badge: red = captions on (the on-air convention), amber = engine down.
  colour: {
    idle: `<rect width="16" height="16" rx="3.6" fill="#16181d"/>
      <g transform="translate(1.6 0.4) scale(0.8)">${LINES("#f2f3f6", "#ff8c00")}</g>`,
    capturing: `<rect width="16" height="16" rx="3.6" fill="#16181d"/>
      <g transform="translate(1.6 0.4) scale(0.8)">${LINES("#f2f3f6", "#ff8c00")}</g>
      <circle cx="12.6" cy="12.6" r="3.4" fill="#16181d"/><circle cx="12.6" cy="12.6" r="2.5" fill="#e5484d"/>`,
    down: `<rect width="16" height="16" rx="3.6" fill="#16181d"/>
      <g transform="translate(1.6 0.4) scale(0.8)">${LINES("#6b7180", "#6b7180")}</g>
      <circle cx="12.6" cy="12.6" r="3.4" fill="#16181d"/><circle cx="12.6" cy="12.6" r="2.5" fill="#f5a524"/>`,
  },
};
const wrap16 = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">${body}</svg>`;

async function main() {
  fs.mkdirSync(b("icons"), { recursive: true });
  fs.mkdirSync(b("tray"), { recursive: true });

  const big = await png(master, 1024);
  fs.writeFileSync(b("icon.png"), big);
  for (const n of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    fs.writeFileSync(b("icons", `${n}x${n}.png`), await png(master, n));
  }

  const ico = await pngToIco(await Promise.all([16, 24, 32, 48, 64, 128, 256].map((n) => png(master, n))));
  fs.writeFileSync(b("icon.ico"), ico);

  const mac = async (n) => png(macSvg, n);
  fs.writeFileSync(
    b("icon.icns"),
    icns([
      ["icp4", await mac(16)],
      ["icp5", await mac(32)],
      ["icp6", await mac(64)],
      ["ic07", await mac(128)],
      ["ic08", await mac(256)],
      ["ic09", await mac(512)],
      ["ic10", await mac(1024)],
      ["ic11", await mac(32)],
      ["ic12", await mac(64)],
      ["ic13", await mac(256)],
      ["ic14", await mac(512)],
    ]),
  );

  for (const state of ["idle", "capturing", "down"]) {
    const t = wrap16(traySvg.template[state]);
    fs.writeFileSync(b("tray", `tray-${state}Template.png`), await png(t, 16));
    fs.writeFileSync(b("tray", `tray-${state}Template@2x.png`), await png(t, 32));
    const c = wrap16(traySvg.colour[state]);
    for (const n of [16, 24, 32]) fs.writeFileSync(b("tray", `tray-${state}-${n}.png`), await png(c, n));
  }

  const written = fs.readdirSync(b("tray")).length + fs.readdirSync(b("icons")).length;
  console.log(`icons: wrote icon.png, icon.ico, icon.icns and ${written} sized PNGs`);
}

main().catch((err) => {
  console.error(`icons: FAILED - ${err?.stack ?? err}`);
  process.exit(1);
});
