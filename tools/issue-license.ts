// Operator-only helper. This file and the private key are never bundled into POS builds.
// node --import tsx tools/issue-license.ts private.pem claims.json license.txt
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { moduleOverrides, operatorClaims, signClaims } from "./license-claims.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { allow: { type: "string" }, deny: { type: "string" } },
});
const [keyPath, claimsPath, outputPath] = positionals;
if (positionals.length !== 3 || !keyPath || !claimsPath || !outputPath) {
  throw new Error("Usage: issue-license.ts private.pem claims.json license.txt [--allow ids] [--deny ids]");
}
const input = JSON.parse(readFileSync(claimsPath, "utf8").replace(/^\uFEFF/, ""));
const claims = operatorClaims(input, moduleOverrides(values.allow, values.deny));
writeFileSync(outputPath, await signClaims(claims, readFileSync(keyPath, "utf8")), { flag: "wx" });
console.log("Signed license written. Import it in Settings > Plan.");
