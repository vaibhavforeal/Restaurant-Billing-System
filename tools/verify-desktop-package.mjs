import { readFileSync } from "node:fs";
import { join } from "node:path";
import { productionConfig } from "./release-checks.mjs";

// Runs even when electron-builder is called directly, so an old development
// stage cannot accidentally be shipped through the customer installer config.
/** @param {import("app-builder-lib").PackContext} context */
export default function verifyDesktopPackage({ packager }) {
  const appDir = packager.info.appDir;
  const edition = { "in.masalapos.pos": "commercial", "in.masalapos.demo": "demo", "in.masalapos.dev": "development" }[packager.config.appId];
  if (!edition) throw new Error("Unknown POS installer identity");
  let info;
  try { info = JSON.parse(readFileSync(join(appDir, "build-info.json"), "utf8")); }
  catch { throw new Error(`Missing build identity. Run ${edition === "development" ? "npm run build:desktop" : `npm run build:${edition}`} before packaging`); }
  const manifest = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  if (info.edition !== edition || info.version !== manifest.version ||
      manifest.name !== (edition === "demo" ? "masalapos-demo" : "masalapos-desktop")) {
    throw new Error(`Refusing to package a mismatched build as ${edition}`);
  }
  if (edition === "commercial" && !/^[a-f0-9]{64}$/.test(info.verificationKeyFingerprint ?? "")) {
    throw new Error("Customer installers require an embedded license verification key");
  }
  // The setup wizard's activation script is generated next to the stage; it must come from the same build as the app it installs.
  if (edition === "commercial") {
    if (packager.config.forceCodeSigning) {
      const config = productionConfig(process.env, manifest.version, false);
      if (config.verificationKeyFingerprint !== info.verificationKeyFingerprint ||
          config.serviceUrl.replace(/\/+$/, "") !== info.serviceUrl) {
        throw new Error("Staged licensing configuration differs from the signing environment. Rebuild the customer app.");
      }
    }
    let script;
    try { script = readFileSync(join(appDir, "..", "installer", "installer-activate.ps1"), "utf8"); }
    catch { throw new Error("Missing the installer activation script. Run npm run build:commercial before packaging"); }
    const expected = [`$ServiceUrl = '${(info.serviceUrl ?? "").replaceAll("'", "''")}'`, `$Fingerprint = '${info.verificationKeyFingerprint}'`, `$AppVersion = '${info.version}'`];
    if (!expected.every((line) => script.includes(line))) throw new Error("The installer activation script is from another build. Run npm run build:commercial before packaging");
  }
  if (edition === "demo" && info.verificationKeyFingerprint !== null) {
    throw new Error("Demo installers must not use customer licensing");
  }
  if (edition === "development" && info.verificationKeyFingerprint !== null) {
    throw new Error("Development installers must not carry a customer licensing key");
  }
}
