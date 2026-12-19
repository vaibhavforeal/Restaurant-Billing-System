// Operator-only licensing helpers. This file and the private key are never bundled into POS builds.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { buildClaims as buildClaimsFromTerms, encodeEnvelope, type ActivationRequest } from "../packages/license-issuer/src/index.js";
import { LicenseClaims, PLANS, featuresFromModules, type Plan } from "../packages/domain/src/licensing.js";
import { isModuleId, ModuleMapSchema, resolveModules, type ModuleOverrides } from "../packages/domain/src/modules.js";

export { ActivationRequest, parseActivationRequest } from "../packages/license-issuer/src/index.js";

/** `modules` are the owner's choices for this restaurant; anything left out follows the plan. */
export interface LicenseTerms { plan: Plan; months: number; graceDays: number; modules?: ModuleOverrides }

/** Comma-separated module ids from --allow / --deny, e.g. "kds,crm". */
export function moduleOverrides(allow = "", deny = ""): ModuleOverrides {
  const overrides: ModuleOverrides = {};
  for (const [list, value] of [[allow, true], [deny, false]] as const) {
    for (const id of list.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!isModuleId(id)) throw new Error(`Unknown module "${id}"`);
      if (overrides[id] !== undefined && overrides[id] !== value) throw new Error(`"${id}" is both allowed and denied`);
      overrides[id] = value;
    }
  }
  return overrides;
}

/** Adds calendar months in UTC, keeping the time of day; the 31st of January plus one month is the last day of February. */
export function addMonths(ms: number, months: number): number {
  const date = new Date(ms);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime();
}

export function buildClaims(request: ActivationRequest, terms: LicenseTerms, now: number, uuid?: () => string): LicenseClaims {
  if (!Number.isInteger(terms.months) || terms.months < 1 || terms.months > 120) throw new Error("Choose a whole number of months from 1 to 120");
  if (!Number.isInteger(terms.graceDays) || terms.graceDays < 0 || terms.graceDays > 90) throw new Error("Choose grace days from 0 to 90");
  const expiresAt = addMonths(now, terms.months);
  return buildClaimsFromTerms(request, { plan: terms.plan, expiresAt, graceUntil: expiresAt + terms.graceDays * 24 * 60 * 60 * 1000, ...(terms.modules ? { modules: terms.modules } : {}) }, now, uuid);
}

/** Resolve an operator's hand-written terms before passing them to the strict issuer. */
export function operatorClaims(input: unknown, overrides: ModuleOverrides = {}): LicenseClaims {
  if (!input || typeof input !== "object" || !("plan" in input) || (input.plan !== "basic" && input.plan !== "pro")) {
    throw new Error("Choose basic or pro");
  }
  const plan = input.plan;
  const provided = "modules" in input ? ModuleMapSchema.parse(input.modules) : undefined;
  const flags = "features" in input ? LicenseClaims.shape.features.parse(input.features) : undefined;
  if (provided && flags && Object.entries(featuresFromModules(provided)).some(([key, value]) => flags[key as keyof typeof flags] !== value)) {
    throw new Error("License features must agree with modules");
  }
  const modules = resolveModules(plan, { ...(provided ?? flags), ...overrides });
  return LicenseClaims.parse({ maxDevices: PLANS[plan].maxDevices, ...input, modules, features: featuresFromModules(modules) });
}

function ed25519PrivateKey(privatePem: string) {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 private key");
  return key;
}

/** Same fingerprint the installed app puts in its activation request. */
export function keyFingerprint(privatePem: string): string {
  const publicKey = createPublicKey(ed25519PrivateKey(privatePem));
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

export async function signClaims(claims: LicenseClaims, privatePem: string): Promise<string> {
  const key = ed25519PrivateKey(privatePem);
  return encodeEnvelope(claims, async (message) => new Uint8Array(sign(null, message, key)));
}
