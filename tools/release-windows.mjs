// Build without publishing. Only the exact files checked below may be uploaded.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { packagedSmoke } from "./e2e/packaged-smoke.mjs";
import { productionConfig, verifyArtifacts, verifySignatures, verifyFeed } from "./release-checks.mjs";

const mode = process.argv[2];
assert.ok(["check", "package", "verify", "stable", "patch"].includes(mode), "Unknown release command");
assert.equal(process.platform, "win32", "Windows release checks require Windows");
const publish = mode === "stable" || mode === "patch";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const config = productionConfig(process.env, version, publish, mode !== "verify");
const builder = load(readFileSync("electron-builder.yml", "utf8"));
assert.equal(builder.forceCodeSigning, true, "Production requires forceCodeSigning");
assert.equal(builder.appId, "in.masalapos.pos");
assert.equal(builder.publish.releaseType, "draft");
verifyFeed(builder.publish);
const dir = resolve(builder.directories.output);
const executable = join(dir, "win-unpacked/MasalaPOS.exe");
console.log("Release configuration OK:", version, config.serviceUrl ? "online" : "offline", config.verificationKeyFingerprint);
if (mode !== "check") {
  if (mode !== "verify") {
    execFileSync(process.execPath, [process.env.npm_execpath, "run", "build:commercial"], { stdio: "inherit" });
    execFileSync(process.execPath, ["node_modules/electron-builder/cli.js", "--config", "electron-builder.yml",
      "--win", "--x64", "--publish", "never"], { stdio: "inherit" });
  }
  const files = verifyArtifacts(dir, version);
  verifySignatures(executable, files[0]);
  verifyFeed(load(readFileSync(join(dir, "win-unpacked/resources/app-update.yml"), "utf8")), true);
  await packagedSmoke(executable, version, config);
  console.log("Signed Windows release verified:", version);
  if (publish) {
    const { publishArtifactsWithOptions } = await import("electron-builder");
    const target = { ...builder.publish, releaseType: mode === "patch" ? "prerelease" : "draft" };
    const uploads = await publishArtifactsWithOptions(files.map(file => ({ file })), version,
      "electron-builder.yml", target, { publish: "always" });
    assert.equal(uploads?.length, files.length, "Release upload failed");
  }
}
