// Signs a Windows installer for the updater: writes <installer>.sig (base64 Ed25519 signature of the
// installer's SHA-256 digest), exactly like the Mac's `--release-sign`.
//
//   CJW_SIGNING_KEY=<base64 private key> node scripts/sign-update.js <installer.exe>
//
// The private key comes only from the environment (the CJW_SIGNING_KEY GitHub secret) and is never
// printed or written anywhere. Refuses to sign if the key doesn't match the public key built into the
// app (update-key.js), so a wrong key can't produce updates nobody can install.

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const { PUBLIC_KEY, sha256File, verifyFile } = require("../update-key");

function fail(msg) {
  console.error("sign-update: " + msg);
  process.exit(1);
}

async function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) fail("give the installer to sign");
  const keyB64 = String(process.env.CJW_SIGNING_KEY || "").trim();
  if (!keyB64) fail("the CJW_SIGNING_KEY environment variable is empty");
  const raw = Buffer.from(keyB64, "base64");
  if (raw.length !== 32) fail("CJW_SIGNING_KEY is not a 32-byte base64 key");

  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw]);
  const priv = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pubRaw = crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  if (pubRaw !== PUBLIC_KEY) fail("the signing key doesn't match the public key built into the app (update-key.js)");

  const digest = await sha256File(file);
  const sig = crypto.sign(null, digest, priv).toString("base64");
  if (!(await verifyFile(file, sig))) fail("the new signature does not verify");
  fs.writeFileSync(file + ".sig", sig + "\n");
  console.log(`Signed ${file}`);
}

main().catch(err => fail(err.message));
