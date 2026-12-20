// Only disposable test keys and unpublished artifacts. Never sign a QA build.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { packagedSmoke } from "./packaged-smoke.mjs";
import { desktopBuildConfig } from "../desktop-build-config.mjs";
import { verifyArtifacts, verifyFeed } from "../release-checks.mjs";

if (process.platform !== "win32") throw new Error("Run on a Windows build PC");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
mkdirSync(".e2e-scratch", { recursive: true });
const scratch = mkdtempSync(resolve(".e2e-scratch/release-"));
const key = join(scratch, "test.pem");
const pair = generateKeyPairSync("ed25519");
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(MASALAPOS_|ELECTRON_|CSC_|WIN_CSC_|GITHUB_|GH_|NODE_OPTIONS$)/i.test(name)));
env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
env.MASALAPOS_LICENSE_PUBLIC_KEY = pair.publicKey.export({ type: "spki", format: "pem" });
const run = (...args) => execFileSync(process.execPath, args, { env, stdio: "inherit", windowsHide: true });
run("tools/build-desktop.mjs", "--demo");
try {
  writeFileSync(key, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  for (const endpoint of ["", "https://127.0.0.1:65530"]) {
    env.MASALAPOS_LICENSE_SERVICE_URL = endpoint;
    run("tools/build-desktop.mjs", "--commercial");
    run("tools/e2e/distribution-smoke.mjs", key);
  }
} finally {
  rmSync(key, { force: true });
}
const output = join(scratch, "unsigned");
run("node_modules/electron-builder/cli.js", "--config", "electron-builder.yml", "--win", "--x64",
  "--publish", "never", "-c.forceCodeSigning=false", "-c.directories.output=" + output);
verifyArtifacts(output, version);
verifyFeed(load(readFileSync(join(output, "win-unpacked/resources/app-update.yml"), "utf8")));
await packagedSmoke(join(output, "win-unpacked/MasalaPOS.exe"), version, desktopBuildConfig(["--commercial"], env));
console.log("QA passed. Do not distribute these unsigned files:", output);
