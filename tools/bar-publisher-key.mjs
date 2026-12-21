// Run on the intended publisher only. The output directory must already be private.
import { createPublicKey, createHash, generateKeyPairSync, createPrivateKey, sign, verify } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = process.argv[2];
if (!dir || !lstatSync(dir).isDirectory()) throw new Error("Supply a private publisher directory");
const windows = process.platform === "win32";
if (!windows && (lstatSync(dir).mode & 0o077)) throw new Error("Publisher directory must be owner-only");
if (windows && process.argv[3] !== "--acl-checked") throw new Error("Verify owner-only Windows ACLs, then pass --acl-checked");
const file = resolve(dir, "bar-signing.pem"), pub = join(dir, "bar-public.spki");
if (!existsSync(file)) {
  if (existsSync(pub)) throw new Error("Restore the existing private key before continuing");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
}
if (!lstatSync(file).isFile() || (!windows && (lstatSync(file).mode & 0o077))) throw new Error("Check private key permissions");
const key = createPrivateKey(readFileSync(file));
if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519");
const publicKey = createPublicKey(key);
const bytes = publicKey.export({ type: "spki", format: "der" });
const probe = Buffer.from("MasalaPOS bar publisher key check");
if (!verify(null, probe, publicKey, sign(null, probe, key))) throw new Error("Signature self-test failed");
if (!existsSync(pub)) writeFileSync(pub, bytes.toString("base64") + "\n", { flag: "wx", mode: 0o600 });
if (readFileSync(pub, "utf8").trim() !== bytes.toString("base64")) throw new Error("Public key mismatch");
console.log("Verified Ed25519 fingerprint", createHash("sha256").update(bytes).digest("hex"));
