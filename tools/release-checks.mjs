import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { blake2b } from "@noble/hashes/blake2.js";
import { load, JSON_SCHEMA } from "js-yaml";
import { desktopBuildConfig } from "./desktop-build-config.mjs";

export function productionConfig(env, version, publish, signing = true) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Expected a numeric release version");
  const config = desktopBuildConfig(["--commercial"], env);
  if (config.serviceUrl) {
    const url = new URL(config.serviceUrl);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.username || url.password || url.search || url.hash || !host.includes(".") ||
        /(^|\.)(localhost|local|test|invalid|example|example\.(com|net|org))$/.test(host) ||
        /^(127\.|0\.)/.test(host)) throw new Error("Use a production licensing HTTPS endpoint or omit it for offline activation");
  }
  if (signing && !env.WIN_CSC_LINK?.trim() && !env.CSC_LINK?.trim()) throw new Error("Configure WIN_CSC_LINK or CSC_LINK for Windows signing");
  if (publish && !env.GH_TOKEN?.trim()) throw new Error("Publishing requires GH_TOKEN");
  return config;
}

export function verifyFeed(feed, packaged = false) {
  assert.equal(feed.provider, "github");
  assert.equal(feed.owner, "vaibhavforeal");
  assert.equal(feed.repo, "Restaurant-Billing-System");
  assert.ok(!feed.token && !feed.private && !feed.host, "Expected the public GitHub update feed");
  if (packaged) {
    const names = Array.isArray(feed.publisherName) ? feed.publisherName : [feed.publisherName];
    assert.ok(names.some(name => typeof name === "string" && name.trim()), "Missing Windows update publisher");
  }
}

// Verify the updater's modern and legacy fields and every differential download chunk.
export function verifyArtifacts(dir, version) {
  const name = "MasalaPOS-Setup-" + version + ".exe";
  const paths = [name, name + ".blockmap", "latest.yml"].map(file => join(dir, file));
  const [exe, blocks, metadata] = paths;
  const installer = readFileSync(exe);
  assert.equal(installer.toString("ascii", 0, 2), "MZ", "Invalid Windows installer");
  const sha512 = createHash("sha512").update(installer).digest("base64");
  const info = load(readFileSync(metadata, "utf8"), { schema: JSON_SCHEMA });
  assert.equal(info.version, version, "Wrong update version");
  assert.equal(info.path, name, "Wrong update path");
  assert.equal(info.sha512, sha512, "Installer hash mismatch");
  assert.ok(Number.isFinite(Date.parse(info.releaseDate)), "Missing update release date");
  assert.equal(info.files?.length, 1, "Expected one x64 installer");
  const file = info.files[0];
  assert.equal(file.url, name, "Wrong update URL");
  assert.equal(file.size, installer.length, "Wrong installer size");
  assert.equal(file.sha512, sha512, "Update hash mismatch");

  const map = JSON.parse(gunzipSync(readFileSync(blocks), { maxOutputLength: 32 * 1024 * 1024 }));
  assert.equal(map.version, "2");
  assert.equal(map.files.length, 1);
  const { name: blockName, offset, sizes, checksums } = map.files[0];
  assert.equal(blockName, "file");
  assert.equal(offset, 0);
  assert.ok(Array.isArray(sizes) && Array.isArray(checksums) && sizes.length === checksums.length);
  let start = 0;
  for (const [i, size] of sizes.entries()) {
    assert.ok(Number.isSafeInteger(size) && size > 0 && start + size <= installer.length, "Invalid block size");
    const hash = blake2b(installer.subarray(start, start + size), { dkLen: 18 });
    assert.equal(checksums[i], Buffer.from(hash).toString("base64"), "Wrong block checksum at " + start);
    start += size;
  }
  assert.equal(start, installer.length, "Incomplete block map");
  return paths;
}

export function verifySignatures(app, installer) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $env:PSModulePath = Join-Path $PSHOME 'Modules'
    foreach ($file in @($env:CHECK_APP, $env:CHECK_INSTALLER)) {
      $signature = Get-AuthenticodeSignature -LiteralPath $file
      if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate) {
        throw "Expected valid timestamped Authenticode signature on $file ($($signature.Status))"
      }
      if ($signer -and $signer -ne $signature.SignerCertificate.Thumbprint) { throw 'Signer mismatch' }
      $signer = $signature.SignerCertificate.Thumbprint
    }
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, stdio: "inherit", env: { ...process.env, CHECK_APP: app, CHECK_INSTALLER: installer } });
}
