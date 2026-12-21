import { createPublicKey, verify } from "node:crypto";
import { BarBulletin, GST_STATES, type BarMenuState, type Database } from "@masalapos/domain";
import { barScope } from "@masalapos/domain/bar-scope";
import { z } from "zod";

const envelope = z.object({ payload: z.string().max(24000), signature: z.base64().length(88) }).strict();
const limit = 65536;
const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
export const feedEnabled = () => !!(process.env["MASALAPOS_BAR_FEED"] || process.env["MASALAPOS_BAR_PUBLIC_KEY"]);

function verified(raw: string, state: string) {
  const { payload, signature } = envelope.parse(JSON.parse(raw));
  const key = createPublicKey({ format: "der", type: "spki",
    key: Buffer.from(process.env["MASALAPOS_BAR_PUBLIC_KEY"] ?? "", "base64") });
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")))
    throw new Error("Invalid regulatory signature");
  const bulletin = BarBulletin.parse(JSON.parse(payload));
  if (bulletin.stateCode !== state) throw new Error("Wrong bulletin jurisdiction");
  return bulletin;
}

function current(b: BarBulletin) {
  const date = today();
  return b.validFrom <= date && date <= b.validThrough;
}

export function regulationStatus(db: Database, state: string): BarMenuState["regulations"] {
  const configured = feedEnabled();
  const row = db.prepare("SELECT envelope, checked_at FROM bar_regulations WHERE state_code = ?").get(state) as
    { envelope: string; checked_at: number } | undefined;
  if (!row) return { configured, checkedAt: null, bulletin: null,
    error: configured ? "A verified regulatory calendar is required. Check for updates." : null };
  try {
    const bulletin = verified(row.envelope, state);
    return { configured, bulletin, checkedAt: row.checked_at,
      error: current(bulletin) ? null : "Regulatory calendar is outside its validity dates. Check for updates." };
  } catch {
    return { configured, bulletin: null, checkedAt: null, error: "Cannot verify the saved regulatory calendar. Check the publisher key." };
  }
}

export function regulationBlock(db: Database, state: string, accepted?: number, profile?: { district?: string | undefined; licenceType: string }) {
  const { error, bulletin } = regulationStatus(db, state);
  if (error || !bulletin) return error;
  const scope = barScope(bulletin, profile);
  if (scope.missingDistrict) return "Confirm the outlet district in Bar setup before service.";
  if (scope.dryDates.includes(today())) return "Bar service is blocked by a published dry day.";
  if (scope.reviewRequired && bulletin.version !== accepted) return "Review the updated regulatory notice in Bar setup.";
  return null;
}

export async function refreshRegulations(db: Database, state: string, signal: AbortSignal, request = fetch) {
  if (!Object.hasOwn(GST_STATES, state)) throw new Error("Missing outlet state");
  const url = new URL(process.env["MASALAPOS_BAR_FEED"] ?? "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Invalid feed URL");
  url.pathname = url.pathname.replace(/\/$/, "") + "/" + state + ".json";
  const response = await request(url, { signal, redirect: "error", headers: { "cache-control": "no-cache" } });
  if (!response.ok || !response.body) throw new Error("Regulatory feed unavailable");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.length;
    if (bytes > limit) { await reader.cancel(); throw new Error("Bulletin too large"); }
    chunks.push(Buffer.from(chunk.value));
  }
  signal.throwIfAborted();
  const raw = Buffer.concat(chunks).toString("utf8");
  const bulletin = verified(raw, state);
  if (!current(bulletin)) throw new Error("Inactive regulatory calendar");
  const saved = db.prepare(`INSERT INTO bar_regulations (state_code, version, envelope, checked_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(state_code) DO UPDATE SET version=excluded.version, envelope=excluded.envelope, checked_at=excluded.checked_at
    WHERE excluded.version > version OR (excluded.version = version AND json_extract(excluded.envelope, '$.payload') = json_extract(envelope, '$.payload'))`)
    .run(state, bulletin.version, raw, Date.now());
  if (!saved.changes) throw new Error("Outdated or conflicting bulletin");
}
