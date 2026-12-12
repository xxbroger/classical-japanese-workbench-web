// Where updates come from, and the key that proves they are genuine. Shared by the updater
// (updater.js) and the release signing script (scripts/sign-update.js).
//
// PUBLIC_KEY is the Mac app's CJWUpdatePublicKey (Resources/Info.plist in the Mac repo): base64 of the
// raw 32-byte Ed25519 key. Mac and Windows releases are signed with the same private key, which only
// exists on the Mac and as the CJW_SIGNING_KEY GitHub secret. Never change it here alone.

"use strict";

const crypto = require("crypto");
const fs = require("fs");

const RELEASES_REPO = "xxbroger/classical-japanese-workbench-releases";
const PUBLIC_KEY = "G1O/VjiI5axmXv3FixqUU2J35EpSSMZbI11YSWYhHjg=";
const TAG_PREFIX = "windows-v";

function installerName(version) {
  return `Classical-Japanese-Workbench-${version}-windows-setup.exe`;
}

function publicKeyObject(b64 = PUBLIC_KEY) {
  const raw = Buffer.from(String(b64).trim(), "base64");
  if (raw.length !== 32) throw new Error("bad public key");
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
}

// SHA-256 of a file, read in pieces (the installer is ~160 MB)
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", d => h.update(d)).on("error", reject).on("end", () => resolve(h.digest()));
  });
}

// The .sig is the base64 Ed25519 signature of the 32-byte SHA-256 digest (the digest is what is signed)
async function verifyFile(file, sigB64, publicKeyB64 = PUBLIC_KEY) {
  const sig = Buffer.from(String(sigB64 || "").trim(), "base64");
  if (sig.length !== 64) return false;
  const digest = await sha256File(file);
  try {
    return crypto.verify(null, digest, publicKeyObject(publicKeyB64), sig);
  } catch (_) {
    return false;
  }
}

module.exports = { RELEASES_REPO, PUBLIC_KEY, TAG_PREFIX, installerName, publicKeyObject, sha256File, verifyFile };
