import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function packagedSmoke(executable, version, { serviceUrl, verificationKeyFingerprint }) {
  const scratch = mkdtempSync(join(tmpdir(), "masalapos-smoke-"));
  console.log("Packaged app scratch directory:", scratch);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(MASALAPOS_|ELECTRON_|NODE_OPTIONS$|CSC_|WIN_CSC_|GITHUB_|GH_|PROGRAMDATA$)/i.test(name)));
  const data = join(scratch, "data");
  const child = spawn(executable, ["--user-data-dir=" + join(scratch, "profile")], {
    cwd: scratch, windowsHide: true, stdio: "ignore", timeout: 60000,
    env: { ...env, ProgramData: join(scratch, "program-data"), MASALAPOS_DATA_DIR: data,
      MASALAPOS_PORT: String(port), MASALAPOS_PACKAGE_SMOKE: "1", MASALAPOS_DISABLE_AUTOSTART: "1" },
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, "Packaged app failed or timed out (" + (signal ?? code) + "). See " + join(data, "server.log"));
  const report = JSON.parse(readFileSync(join(data, "smoke.json"), "utf8"));
  const activation = serviceUrl ? "online" : "offline";
  assert.deepEqual(report, { version, setup: { needsSetup: true, activation, licensed: false },
    build: { edition: "commercial", version, verificationKeyFingerprint, serviceUrl: serviceUrl.replace(/\/+$/, "") } });
  assert.ok(statSync(join(data, "masalapos.db")).size > 0);
  console.log("Packaged Electron app passed: renderer, server, SQLite and clean commercial setup.");
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const config = JSON.parse(readFileSync("build/desktop/commercial/build-info.json", "utf8"));
  await packagedSmoke(resolve("dist/commercial/win-unpacked/MasalaPOS.exe"), version, config);
}
