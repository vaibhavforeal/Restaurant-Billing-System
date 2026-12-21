import { GST_STATES, ReviewedBarPolicy, type Database } from "@masalapos/domain";
import { barScope } from "@masalapos/domain/bar-scope";
import type { LicensingOptions } from "./licensing.js";
import { outletState } from "./bar-compliance.js";
import { regulationStatus } from "./bar-regulations.js";

// Send only to the existing authenticated licensing origin, never a third-party calendar host.
export async function reportCalendar(db: Database, licensing?: LicensingOptions, failed = false) {
  const feed = process.env["MASALAPOS_BAR_FEED"];
  if (!feed || !licensing?.installationSecret || !licensing.serviceUrl) return;
  const base = new URL(licensing.serviceUrl);
  if (base.protocol !== "https:" || new URL(feed).origin !== base.origin) return;
  const stateCode = outletState(db);
  if (!Object.hasOwn(GST_STATES, stateCode)) return;
  const { bulletin, checkedAt, error } = regulationStatus(db, stateCode);
  const row = db.prepare("SELECT billing_json FROM bar_settings WHERE id=1 AND enabled=1").get() as { billing_json: string | null } | undefined;
  const profile = row?.billing_json ? ReviewedBarPolicy.safeParse(JSON.parse(row.billing_json)).data?.compliance : undefined;
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const scope = barScope(bulletin, profile);
  const status = failed ? "refresh_failed" : error || !bulletin ? "invalid" : !row?.billing_json ? "inactive"
    : !profile || profile.stateCode !== stateCode ? "unconfigured" : scope.missingDistrict ? "district_missing"
    : profile.validThrough < today ? "expired" : profile.validFrom > today ? "inactive"
    : scope.reviewRequired && profile.bulletinVersion !== bulletin.version ? "review" : "current";
  const response = await (licensing.fetch ?? fetch)(new URL("/v1/bar-regulations/report", base), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", "x-masalapos-installation-secret": licensing.installationSecret },
    body: JSON.stringify({ installationId: licensing.installationId, stateCode, status, checkedAt,
      version: bulletin?.version ?? null, reviewedVersion: profile?.bulletinVersion ?? null,
      district: profile?.district ?? null, licenceType: profile?.licenceType ?? null, policyUntil: profile?.validThrough ?? null }),
  });
  if (!response.ok) throw new Error("Calendar acknowledgement failed");
}
