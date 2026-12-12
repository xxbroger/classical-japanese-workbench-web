// Downloads the official NDL古典籍OCR-Lite PARSeq crop model (CC BY 4.0, National Diet Library)
// into desktop/models/ndlkotenocr-lite/, where the app serves it as
// app://workbench/vendor/models/ndlkotenocr-lite/… and the installer will include it.
//
// Pinned to one commit of github.com/ndl-lab/ndlkotenocr-lite and checked by SHA-256, so every
// build ships exactly the same file. Runs automatically before `npm start` and `npm test`;
// does nothing when the files are already there.
//
//   node scripts/fetch-ocr-model.js

"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");

const COMMIT = "0f80dcef7a605032ec1c784689c69969013a43ae";
const BASE = `https://raw.githubusercontent.com/ndl-lab/ndlkotenocr-lite/${COMMIT}/`;
const OUT_DIR = path.join(__dirname, "..", "models", "ndlkotenocr-lite");
const FILES = [
  { src: "src/model/parseq-ndl-32x384-tiny-10.onnx", name: "parseq-ndl-32x384-tiny-10.onnx",
    sha256: "fd75b2c435d053fab9f9e563393ee5b6654a41434b2358b50fb63498a2c85b79" },
  { src: "LICENCE", name: "LICENCE",
    sha256: "12538e73c4a1e05fc0c0b75d9d4de657f139d94ebc5f44b03a84cc1f793358f0" }
];

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { "User-Agent": "cjw-build" } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).href, dest, redirects + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on("finish", () => out.close(resolve));
      out.on("error", reject);
    }).on("error", reject);
  });
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const f of FILES) {
    const dest = path.join(OUT_DIR, f.name);
    if (fs.existsSync(dest) && sha256(dest) === f.sha256) continue;
    console.log(`Downloading the NDL Lite OCR model file ${f.name}…`);
    const tmp = dest + ".part";
    await download(BASE + f.src, tmp);
    const got = sha256(tmp);
    if (got !== f.sha256) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`${f.name}: checksum mismatch (got ${got})`);
    }
    fs.renameSync(tmp, dest);
  }
}

main().catch(err => {
  console.error("Could not download the NDL Lite OCR model: " + err.message);
  process.exit(1);
});
