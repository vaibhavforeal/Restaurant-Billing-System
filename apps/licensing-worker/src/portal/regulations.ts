import { BarBulletin } from "@masalapos/domain/bar-regulations";
import { webCryptoSigner } from "@masalapos/license-issuer";
import { z } from "zod";
import type { D1Like } from "../env.js";
import type { RegulationPage, RegulationRecord } from "./api-types.js";
import { path, type Ctx, type Route } from "./context.js";
import { conflict, HttpError, json, notFound, readBody } from "./http.js";
import { GST_STATES } from "./shared.js";

const indiaDay = (at: number) => new Date(at + 330 * 60_000).toISOString().slice(0, 10);
const permission = "regulations.manage";
const submission = z.object({
  bulletin: BarBulletin,
  sourceUrl: z.url({ protocol: /^https$/ }).max(1000).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password;
  }, "Use a public source link without credentials"),
}).strict();
const decision = z.discriminatedUnion("action", [
  z.object({ action: z.literal("publish"), verified: z.literal(true) }).strict(),
  z.object({ action: z.literal("reject"), reason: z.string().trim().min(1).max(500) }).strict(),
]);

async function signer(ctx: Ctx) {
  const key = ctx.env.BAR_SIGNING_KEY;
  if (!key) return null;
  const pair = await webCryptoSigner(key).catch(() => null);
  return pair && pair.fingerprint !== ctx.deps.signer.fingerprint ? pair : null;
}

// Choose the highest version already in effect, then check its expiry.
// An expired replacement must never make a superseded calendar live again.
async function effective(db: D1Like, state: string, today: string) {
  const row = await db.prepare(`SELECT id, payload, signature FROM bar_bulletins
    WHERE state_code = ? AND status = 'published' AND json_extract(payload, '$.validFrom') <= ?
    ORDER BY version DESC LIMIT 1`).bind(state, today).first<{ id: string; payload: string; signature: string }>();
  return row && BarBulletin.parse(JSON.parse(row.payload)).validThrough >= today ? row : null;
}

export async function serveBulletin(db: D1Like, state: string, now: number) {
  const record = await effective(db, state, indiaDay(now));
  return record ? json({ payload: record.payload, signature: record.signature }) : json({ error: "no_current_bulletin" }, 404);
}

async function overview(ctx: Ctx) {
  const { db } = ctx.deps;
  const stateCode = ctx.url.searchParams.get("state") ?? "";
  if (!Object.hasOwn(GST_STATES, stateCode)) throw new HttpError(400, "Choose a state or union territory");
  const today = indiaDay(ctx.deps.now());
  const [current, pending, key, monitors] = await Promise.all([
    effective(db, stateCode, today),
    db.prepare("SELECT state_code FROM bar_bulletins WHERE status = 'pending' ORDER BY state_code").all<{ state_code: string }>(),
    signer(ctx),
    db.prepare(`SELECT DISTINCT s.state_code FROM bar_sources s WHERE (s.enabled=1 AND s.error IS NOT NULL)
      OR EXISTS(SELECT 1 FROM bar_findings f WHERE f.source_id=s.id AND f.resolved_at IS NULL) ORDER BY s.state_code`).all<{ state_code: string }>(),
  ]);
  const rows = await db.prepare(`SELECT b.id, b.payload, b.source_url AS sourceUrl, b.status, b.author_id AS authorId,
      a.name AS author, b.created_at AS createdAt, r.name AS reviewer, b.decided_at AS decidedAt, b.reason, b.fingerprint
    FROM bar_bulletins b JOIN staff_users a ON a.id = b.author_id LEFT JOIN staff_users r ON r.id = b.reviewer_id
    WHERE b.id IN (SELECT id FROM bar_bulletins WHERE state_code = ? ORDER BY version DESC LIMIT 30)
      OR b.id = ? ORDER BY b.version DESC`).bind(stateCode, current?.id ?? null)
    .all<Omit<RegulationRecord, "bulletin"> & { payload: string }>();
  return json({ stateCode, today, signingFingerprint: key?.fingerprint ?? null,
    monitorStates: monitors.results.map(r => r.state_code),
    pendingStates: pending.results.map(r => r.state_code), currentId: current?.id ?? null,
    records: rows.results.map(({ payload, ...row }) => ({ ...row, bulletin: BarBulletin.parse(JSON.parse(payload)) })),
  } satisfies RegulationPage);
}

async function submit(ctx: Ctx) {
  const { bulletin, sourceUrl } = await readBody(ctx.request, submission);
  const { db, now, uuid } = ctx.deps;
  const id = uuid(), at = now();
  if (bulletin.validThrough < indiaDay(at)) throw new HttpError(400, "This calendar has already expired");
  if (new Set(bulletin.dryDates).size !== bulletin.dryDates.length ||
      bulletin.dryDates.some(day => day < bulletin.validFrom || day > bulletin.validThrough))
    throw new HttpError(400, "List each dry date once within the calendar's validity period");
  bulletin.dryDates.sort();
  const payload = JSON.stringify(bulletin);
  if (payload.length > 24000) throw new HttpError(400, "Shorten the bulletin");
  const saved = await db.prepare(`INSERT INTO bar_bulletins(id,state_code,version,payload,source_url,author_id,created_at)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS
    (SELECT 1 FROM bar_bulletins WHERE state_code = ? AND (status = 'pending' OR version >= ?))`)
    .bind(id, bulletin.stateCode, bulletin.version, payload, sourceUrl, ctx.user.id, at, bulletin.stateCode, bulletin.version).run();
  if (!saved.meta.changes) throw conflict("Refresh the calendar. Resolve pending reviews and use a higher version.");
  return json({ id }, 201);
}

async function review(ctx: Ctx) {
  const body = await readBody(ctx.request, decision);
  const db = ctx.deps.db, id = ctx.params[0]!;
  const row = await db.prepare("SELECT author_id, status, payload FROM bar_bulletins WHERE id = ?")
    .bind(id).first<{ author_id: string; status: string; payload: string }>();
  if (!row) throw notFound("Bulletin");
  if (row.status !== "pending") throw conflict("This version already has a decision.");
  let fingerprint = null, signature = null;
  if (body.action === "publish") {
    if (row.author_id === ctx.user.id) throw new HttpError(403, "A different administrator must approve this bulletin.");
    const key = await signer(ctx);
    if (!key) throw new HttpError(503, "Configure a dedicated regulatory signing key before publishing.");
    const bulletin = BarBulletin.parse(JSON.parse(row.payload));
    if (bulletin.validThrough < indiaDay(ctx.deps.now())) throw conflict("This submission expired. Reject it and submit a new version.");
    fingerprint = key.fingerprint;
    signature = btoa(String.fromCharCode(...await key.sign(new TextEncoder().encode(row.payload))));
  }
  const status = body.action === "publish" ? "published" : "rejected";
  const saved = await db.prepare(`UPDATE bar_bulletins SET status=?, reviewer_id=?, decided_at=?, reason=?, signature=?, fingerprint=?
    WHERE id=? AND status='pending' AND payload=?`)
    .bind(status, ctx.user.id, ctx.deps.now(), body.action === "reject" ? body.reason : null, signature, fingerprint, id, row.payload).run();
  if (!saved.meta.changes) throw conflict("Another administrator already reviewed this version.");
  return json({ status });
}

export const regulationRoutes: Route[] = [
  { method: "GET", path: path("/regulations"), permission, handler: overview },
  { method: "POST", path: path("/regulations"), permission, handler: submit },
  { method: "POST", path: path("/regulations/:id/review"), permission, handler: review },
];
