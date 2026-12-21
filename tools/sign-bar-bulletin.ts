// Offline publisher utility. The private key stays off outlet machines.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { BarBulletin } from "@masalapos/domain";

const [, , source, keyFile] = process.argv;
if (!source || !keyFile) throw new Error("Supply a bulletin JSON path and an Ed25519 private key PEM path.");
const key = createPrivateKey(readFileSync(keyFile));
if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 key.");
const payload = JSON.stringify(BarBulletin.parse(JSON.parse(readFileSync(source, "utf8"))));
const signature = sign(null, Buffer.from(payload), key).toString("base64");
process.stdout.write(JSON.stringify({ payload, signature }) + "\n");
