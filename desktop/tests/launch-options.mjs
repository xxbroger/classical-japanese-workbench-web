// How the tests start the app: the development copy (default), or with CJW_TEST_PACKAGED=1 the
// packaged app that the installer contains (dist\win-unpacked, made by `npm.cmd run dist`).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGED_EXE = path.join(appDir, "dist", "win-unpacked", "Classical Japanese Workbench.exe");

export function launchOptions(dataDir) {
  const env = { ...process.env, CJW_USER_DATA_DIR: dataDir, CJW_NO_UPDATE_CHECK: "1" };
  if (process.env.CJW_TEST_PACKAGED === "1") {
    if (!fs.existsSync(PACKAGED_EXE)) throw new Error("No packaged app: run `npm.cmd run dist` first");
    return { executablePath: PACKAGED_EXE, args: [], env };
  }
  return { args: [appDir], env };
}
