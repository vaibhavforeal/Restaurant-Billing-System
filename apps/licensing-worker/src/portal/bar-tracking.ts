import { z } from "zod";
import type { D1Like } from "../env.js";
import { getInstallation } from "../store.js";
import { SECRET_HEADER, verifyInstallationSecret } from "../secret.js";
import { GST_STATES } from "./shared.js";
import { json } from "./http.js";
import type { OutletReport } from "./api-types.js";

const report = z.object({
  installationId: z.uuid(), stateCode: z.string().refine(s => Object.hasOwn(GST_STATES, s)),
  district: z.string().max(120).nullable(), licenceType: z.string().max(120).nullable(),
  version: z.number().int().positive().nullable(), reviewedVersion: z.number().int().positive().nullable(),
  policyUntil: z.iso.date().nullable(), checkedAt: z.number().int().positive().nullable(),
  status: z.enum(["current", "review", "unconfigured", "invalid", "refresh_failed", "district_missing", "expired", "inactive"]),
}).strict();

export async function receiveBarReport(db: D1Like, request: Request) {
  const body = report.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: "invalid_report" }, 400);
  const r = body.data;
  const installation = await getInstallation(db, r.installationId);
  // Reports cannot claim a new installation secret.
  if (!installation?.secretHash || !await verifyInstallationSecret(db, installation, request.headers.get(SECRET_HEADER)))
    return json({ error: "invalid_installation" }, 403);
  await db.prepare(`INSERT INTO bar_outlet_reports
    (installation_id,state_code,district,licence_type,version,reviewed_version,policy_until,checked_at,received_at,status)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(installation_id) DO UPDATE SET
    state_code=excluded.state_code, district=excluded.district, licence_type=excluded.licence_type,
    version=excluded.version, reviewed_version=excluded.reviewed_version, policy_until=excluded.policy_until,
    checked_at=excluded.checked_at, received_at=excluded.received_at, status=excluded.status`)
    .bind(r.installationId, r.stateCode, r.district, r.licenceType, r.version, r.reviewedVersion,
      r.policyUntil, r.checkedAt, Date.now(), r.status).run();
  return json({ received: true });
}

export async function outletReports(db: D1Like, state: string) {
  return (await db.prepare(`SELECT i.installation_id AS id, COALESCE(i.outlet_name,c.business_name,i.outlet_id) AS name,
    r.district, r.licence_type AS licenceType, r.version, r.reviewed_version AS reviewedVersion, r.policy_until AS policyUntil,
    r.checked_at AS checkedAt, r.received_at AS receivedAt, r.status
    FROM installations i LEFT JOIN customers c ON c.id=i.customer_id
    LEFT JOIN bar_outlet_reports r ON r.installation_id=i.installation_id
    WHERE COALESCE(r.state_code,c.state_code)=? ORDER BY r.received_at, name`).bind(state).all<OutletReport>()).results;
}
