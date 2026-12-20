import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { blake2b } from "@noble/hashes/blake2.js";
import { dump, load } from "js-yaml";
import { productionConfig, verifyArtifacts, verifyFeed } from "./release-checks.mjs";

const version = "0.8.0";
const env = { MASALAPOS_LICENSE_PUBLIC_KEY: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }),
  WIN_CSC_LINK: "test.pfx" };

test("production signing is mandatory and uploads also require credentials", () => {
  assert.throws(() => productionConfig({}, version), /PUBLIC_KEY/);
  assert.throws(() => productionConfig({ ...env, WIN_CSC_LINK: "" }, version), /CSC_LINK/);
  assert.throws(() => productionConfig(env, version, true), /GH_TOKEN/);
  assert.throws(() => productionConfig(env, "0.8.0-dev"), /version/);
  assert.equal(productionConfig(env, version).serviceUrl, "");
  assert.ok(productionConfig({ ...env, GH_TOKEN: "dummy" }, version, true).commercial);
});

test("production activation refuses test and credential-bearing endpoints", () => {
  const config = url => productionConfig({ ...env, MASALAPOS_LICENSE_SERVICE_URL: url }, version);
  for (const url of ["http://licenses.masala.in", "https://127.0.0.1:8888", "https://localhost", "https://example.org",
    "https://licensing.test", "https://name:password@pos.in", "https://lic.pos.in?token=test"]) assert.throws(() => config(url));
  assert.equal(config("https://licenses.masala.in").serviceUrl, "https://licenses.masala.in");
});

test("commercial config enforces signing and the GitHub feed has a Windows publisher", () => {
  const builder = load(readFileSync("electron-builder.yml", "utf8"));
  assert.equal(builder.forceCodeSigning, true);
  assert.equal(builder.publish.releaseType, "draft");
  verifyFeed(builder.publish);
  assert.throws(() => verifyFeed(builder.publish, true), /publisher/);
  assert.throws(() => verifyFeed({ ...builder.publish, repo: "other" }));
  verifyFeed({ ...builder.publish, publisherName: ["Test Publisher"] }, true);
  for (const edition of ["demo", "dev"]) {
    assert.equal(load(readFileSync("electron-builder." + edition + ".yml", "utf8")).forceCodeSigning, false);
  }
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = "MasalaPOS-Setup-" + version + ".exe";
  const exe = join(dir, name);
  const bytes = Buffer.from("MZsample");
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const info = { version, path: name, sha512, files: [{ url: name, size: bytes.length, sha512 }], releaseDate: "2026-01-01T00:00:00Z" };
  const checksum = Buffer.from(blake2b(bytes, { dkLen: 18 })).toString("base64");
  const chunk = { name: "file", offset: 0, sizes: [bytes.length], checksums: [checksum] };
  const metadata = value => writeFileSync(join(dir, "latest.yml"), dump(value));
  const block = value => writeFileSync(exe + ".blockmap", gzipSync(JSON.stringify({ version: "2", files: [value] })));
  writeFileSync(exe, bytes);
  metadata(info);
  block(chunk);
  return { exe, info, metadata, block, chunk, verify: () => verifyArtifacts(dir, version) };
}

test("only matching installer, block map and update metadata are returned", t => {
  const { verify, exe, info, metadata } = fixture(t);
  assert.deepEqual(verify(), [exe, exe + ".blockmap", join(exe, "..", "latest.yml")]);
  for (const wrong of [{ version: "0.7.0" }, { path: "stale.exe" }, { sha512: "bad" }, { files: [] }, { releaseDate: "" }]) {
    metadata({ ...info, ...wrong });
    assert.throws(verify);
  }
  for (const wrong of [{ url: "../other.exe" }, { size: 1 }, { sha512: "bad" }]) {
    metadata({ ...info, files: [{ ...info.files[0], ...wrong }] });
    assert.throws(verify);
  }
});

test("detects installer and differential update corruption", t => {
  const { verify, exe, block, chunk } = fixture(t);
  block({ ...chunk, checksums: ["wrong"] });
  assert.throws(verify, /checksum/);
  block({ ...chunk, sizes: [], checksums: [] });
  assert.throws(verify, /Incomplete/);
  rmSync(exe + ".blockmap");
  assert.throws(verify, /ENOENT/);
  writeFileSync(exe, "MZchanged");
  assert.throws(verify, /hash/);
});
