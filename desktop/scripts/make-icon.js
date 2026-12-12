// Makes the Windows app icon (build/icon.ico, build/icon.png) from the Mac app's AppIcon.icns,
// so both apps share one icon. Run from desktop/:  npx.cmd electron scripts/make-icon.js [path-to-AppIcon.icns]
// Default source: the Mac repo cloned next to this one (..\..\classical-japanese-workbench\Resources\AppIcon.icns).

"use strict";

const { app, nativeImage } = require("electron");
const fs = require("fs");
const path = require("path");

const src = process.argv.find(a => /\.icns$/i.test(a)) ||
  path.resolve(__dirname, "..", "..", "..", "classical-japanese-workbench", "Resources", "AppIcon.icns");
const outDir = path.resolve(__dirname, "..", "build");
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

// Largest PNG inside the .icns (ic10 1024, ic09 512, ic08 256 …)
function largestPng(icns) {
  if (icns.toString("ascii", 0, 4) !== "icns") throw new Error("Not an .icns file");
  let best = null;
  for (let o = 8; o + 8 <= icns.length;) {
    const len = icns.readUInt32BE(o + 4);
    if (len < 8) break;
    const data = icns.subarray(o + 8, o + len);
    if (data.length > 24 && data[0] === 0x89 && data.toString("ascii", 1, 4) === "PNG") {
      const w = data.readUInt32BE(16);
      if (!best || w > best.w) best = { w, data };
    }
    o += len;
  }
  if (!best) throw new Error("No PNG images inside the .icns");
  return best.data;
}

// .ico with one PNG image per size (supported since Windows Vista)
function buildIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, data }, i) => {
    const e = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, e);
    dir.writeUInt8(size >= 256 ? 0 : size, e + 1);
    dir.writeUInt8(0, e + 2);
    dir.writeUInt8(0, e + 3);
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(data.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...pngs.map(p => p.data)]);
}

app.whenReady().then(() => {
  try {
    const master = nativeImage.createFromBuffer(largestPng(fs.readFileSync(src)));
    if (master.isEmpty()) throw new Error("Could not read the icon image");
    fs.mkdirSync(outDir, { recursive: true });
    const pngs = SIZES.map(size => ({ size, data: master.resize({ width: size, height: size, quality: "best" }).toPNG() }));
    fs.writeFileSync(path.join(outDir, "icon.ico"), buildIco(pngs));
    fs.writeFileSync(path.join(outDir, "icon.png"), master.resize({ width: 512, height: 512, quality: "best" }).toPNG());
    console.log(`Wrote ${path.join(outDir, "icon.ico")} (${SIZES.join(", ")} px) and icon.png from ${src}`);
    app.exit(0);
  } catch (err) {
    console.error(err.message || err);
    app.exit(1);
  }
});
