import { barServiceBlock, ReviewedBarPolicy, type Database } from "@masalapos/domain";
import { httpError } from "./http-error.js";
import { regulationBlock } from "./bar-regulations.js";
import { moduleActive } from "./modules.js";

export function outletState(db: Database) {
  return (db.prepare("SELECT state_code FROM settings WHERE id = 1").get() as { state_code: string } | undefined)?.state_code ?? "";
}

export function serviceBlock(db: Database, policy: unknown) {
  const result = ReviewedBarPolicy.safeParse(policy);
  const state = outletState(db);
  return result.success ? barServiceBlock(result.data.compliance, state) ?? regulationBlock(db, state, result.data.compliance.bulletinVersion, result.data.compliance)
    : "Review the outlet licence and local rules before live bar service.";
}

export function checkBarDispatch(db: Database, policies: string[]) {
  if (!policies.length) return;
  const current = db.prepare("SELECT billing_json FROM bar_settings WHERE id = 1 AND enabled = 1")
    .get() as { billing_json: string | null } | undefined;
  if (!current?.billing_json || !moduleActive(db, "barBilling") || policies.some(p => p !== current.billing_json))
    throw httpError(409, "Live bar service is disabled or has changed. Review pending drinks.");
  const block = serviceBlock(db, JSON.parse(current.billing_json));
  if (block) throw httpError(409, block);
}
