// Isolated staging and host-side preflight. Never operates on an existing production database.
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicKey, createPrivateKey, randomUUID, verify } from "node:crypto";
import { join, resolve } from "node:path";
import { webCryptoSigner } from "@masalapos/license-issuer";
import { GST_STATES } from "@masalapos/domain/restaurant-profile";
import { fileD1 } from "../apps/licensing-node/src/sqlite-d1.js";
import { aiEnv } from "../apps/licensing-node/src/secrets.js";
import { DEFAULT_OPENROUTER_MODEL } from "../apps/licensing-worker/src/ai/openrouter.js";
import { barCatalog } from "../apps/licensing-worker/src/portal/bar-catalog.js";
import { indexWarning } from "../apps/licensing-worker/src/portal/bar-index.js";
import { downloadBarSource, sourceInput } from "../apps/licensing-worker/src/portal/bar-monitor.js";

if (!process.argv[2]) throw new Error("Supply an isolated private staging directory");
const dir = resolve(process.argv[2]);
if (!lstatSync(dir).isDirectory() || (process.platform !== "win32" && (lstatSync(dir).mode & 0o077))) throw new Error("Use a private directory");
const file = join(dir, "bar-signing.pem");
const pem = readFileSync(file, "utf8");
const signer = await webCryptoSigner(pem);
const publicKey = createPublicKey(createPrivateKey(pem));
const publicText = readFileSync(join(dir, "bar-public.spki"), "utf8").trim();
if (publicKey.export({ type: "spki", format: "der" }).toString("base64") !== publicText)
  throw new Error("Wrong verification key");
const challenge = new TextEncoder().encode("MasalaPOS regulatory staging " + randomUUID());
if (!verify(null, challenge, publicKey, await signer.sign(challenge))) throw new Error("Worker signature verification failed");
if (process.env.LICENSE_SIGNING_KEY && (await webCryptoSigner(process.env.LICENSE_SIGNING_KEY)).fingerprint === signer.fingerprint)
  throw new Error("The licence key must not sign regulatory bulletins");
const provider = aiEnv(process.env);
const model = provider.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
const configured = !!provider.OPENROUTER_API_KEY?.trim();
const database = join(dir, "regulatory-staging.db");
const marker = join(dir, "staging-only");
if (existsSync(database) && !existsSync(marker)) throw new Error("Refusing to open an unidentified database");
if (!existsSync(marker)) writeFileSync(marker, "Isolated source preflight", { flag: "wx", mode: 0o600 });
const { db } = fileD1(database, resolve("apps/licensing-worker/migrations"));
try {
  if (db.prepare("SELECT 1 FROM installations LIMIT 1").get() || db.prepare("SELECT 1 FROM staff_users WHERE active=1 LIMIT 1").get())
    throw new Error("Staging requires a database without active users or installations");
  const actor = "bar-source-preflight";
  db.prepare("INSERT OR IGNORE INTO staff_users(id,email,name,role,password_hash,active,created_at,updated_at) VALUES(?,?,?,'admin','disabled',0,?,?)")
    .run(actor, "preflight@invalid.example", "Staging only", Date.now(), Date.now());
  const checks: Array<Record<string,unknown>> = [];
  const list = [...barCatalog];
  await Promise.all(Array.from({length: 5}, async () => {
    for (;;) {
      const item = list.shift();
      if (!item) return;
      const source = sourceInput.parse({ url: item.url, stateCode: item.stateCode, label: item.label, ai: false });
      const url = new URL(source.url).href;
      let fallback: string | null = null, primaryError: string | null = null, sample: string | null = null;
      let digest: string | null = null, error: string | null = null;
      try {
        const result = await downloadBarSource(url, 15000, item.stateCode);
        fallback = result.fallback;
        primaryError = result.primaryError;
        if (fallback || "listing" in item) sample = result.excerpt.slice(0, 550);
        if (!fallback && result.excerpt.length < 160 && !result.pdf) throw new Error("No readable listing");
        digest = result.digest;
      } catch (e) {
        error = String(e.cause?.code ?? e.message ?? "Failed").slice(0,100);
      }
      const now = Date.now();
      const ai = !fallback && configured && item.kind === "excise" && !!digest;
      db.prepare(`INSERT INTO bar_sources (id,state_code,url,label,ai,enabled,creator,next_check,checked_at,error,digest)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(state_code,url) DO UPDATE SET
        label=excluded.label,ai=excluded.ai,enabled=excluded.enabled,checked_at=excluded.checked_at,
        next_check=excluded.next_check,error=excluded.error,digest=COALESCE(excluded.digest,bar_sources.digest)`)
        .run(randomUUID(), source.stateCode, url, source.label, Number(ai), Number(!!digest), actor, now + 21600000, now, fallback ? indexWarning : error, digest);
      checks.push({ ...item, checkedAt: new Date(now).toISOString(), status: fallback ? "Index only" : digest ? "Readable" : "Paused", error, ai, fallback, primaryError, sample });
    }
  }));
  checks.sort((a,b) => String(a.stateCode).localeCompare(String(b.stateCode)) || String(a.label).localeCompare(String(b.label)));
  const ready = checks.filter(c => c.status !== "Paused");
  const missing = Object.keys(GST_STATES).filter(c => !ready.some(r => r.stateCode === c)).map(c => GST_STATES[c]);
  const indexOnlyJurisdictions = Object.keys(GST_STATES).filter(code =>
    ready.some(r => r.stateCode === code && r.fallback) && !ready.some(r => r.stateCode === code && !r.fallback)
  ).map(code => GST_STATES[code]);
  const supplemental = ready.filter(c => c.listing);
  const summary = { supplemental: supplemental.length, targeted: supplemental.filter(c => !["home","elections"].includes(String(c.listing))).length, indexOnlyJurisdictions, checkedAt: new Date().toISOString(), signingFingerprint: signer.fingerprint, aiModel: model, providerCredentialPresent: configured,
    total: checks.length, readable: ready.length, direct: ready.filter(c => !c.fallback).length, indexOnly: ready.filter(c => c.fallback).length, paused: checks.length-ready.length, noReadablePage: missing };
  writeFileSync(join(dir, "preflight.json"), JSON.stringify({summary,checks},null,2) + "\n");
  writeFileSync(join(dir, "publisher.env"), "BAR_SIGNING_KEY_FILE=" + file + "\nOPENROUTER_MODEL=" + model + "\n", {mode:0o600});
  console.log(JSON.stringify(summary));
} finally { db.close(); }
