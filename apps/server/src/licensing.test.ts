import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LicenseClaims, MIGRATIONS, PLANS, migrate, openDb, planModules, type DeviceInfo } from "@masalapos/domain";
import type { FastifyInstance } from "fastify";
import type { LicensingOptions } from "./licensing.js";
import { buildServer } from "./server.js";
import { requireModule } from "./modules.js";
import { ADMIN_LOGIN, SETUP, freshApp, testLogin } from "./test-helpers.js";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const installationId = randomUUID();
const scope = { installationId, licenseId: randomUUID(), organizationId: randomUUID(), outletId: randomUUID() };
const device = "a".repeat(64);
const apps: FastifyInstance[] = [];
afterEach(async () => { for (const app of apps.splice(0)) { await app.close(); app.db.close(); } });

function signed(input: LicenseClaims, privateKey = keys.privateKey) {
  const message = `ff1.${Buffer.from(JSON.stringify(input)).toString("base64url")}`;
  return `${message}.${sign(null, Buffer.from(message), privateKey).toString("base64url")}`;
}
const installationSecret = "0123456789abcdef".repeat(4);
/** The device list as the Devices area gets it, asked for by the fixture's administrator. */
const devicesOf = async (f: { app: FastifyInstance; headers: Record<string, string> }) =>
  (await f.app.inject({ url: "/api/devices", headers: f.headers })).json().devices as DeviceInfo[];
async function fixture(extra: { serviceUrl?: string; fetch?: typeof fetch; logs?: string[] } = {}) {
  let now = Date.now();
  const db = openDb(":memory:"); migrate(db, MIGRATIONS);
  const { logs, ...service } = extra;
  const app = buildServer({ db, ...(logs ? { logger: { level: "trace", stream: { write: (line: string) => { logs.push(line); } } } } : {}),
    licensing: { publicKey, installationId, installationSecret, now: () => now, ...service } });
  // Exercise the same permission + entitlement guard that future paid routes use.
  app.get("/api/test-recipes", { preHandler: [app.requirePermission("stock.manage"), requireModule(app, "recipes")] }, async () => ({ allowed: true }));
  app.get("/api/test-kds", { preHandler: [app.requirePermission("kots.read"), requireModule(app, "kds")] }, async () => ({ allowed: true }));
  apps.push(app);
  const setup = await app.inject({ method: "POST", url: "/api/setup", payload: SETUP, headers: { "x-masalapos-device": device } });
  expect(setup.statusCode).toBe(201);
  const headers = { authorization: `Bearer ${setup.json().token}`, "x-masalapos-device": device };
  const claims: LicenseClaims = { version: 1, ...scope, revision: 1, plan: "basic", features: PLANS.basic.features, modules: planModules("basic"), maxDevices: PLANS.basic.maxDevices,
    issuedAt: now - 1000, expiresAt: now + 60_000, graceUntil: now + 120_000 };
  const clean = LicenseClaims.parse(claims);
  const activate = (c: LicenseClaims = clean) => app.inject({ method: "PUT", url: "/api/license", payload: { license: signed(c) }, headers });
  /** Joins the browser behind `h` as a device, by a code the admin makes. The setup browser is the main counter already. */
  const register = async (h = headers, name = "Main counter") => {
    if (app.devices.findByCredential(h["x-masalapos-device"])) return { statusCode: 200, json: () => ({}) as Record<string, unknown>, body: "" };
    const made = await app.inject({ method: "POST", url: "/api/devices/join-codes", payload: { kind: "counter", name }, headers });
    if (made.statusCode !== 201) return made;
    return app.inject({ method: "POST", url: "/api/devices/join", payload: { code: made.json().code }, headers: { "x-masalapos-device": h["x-masalapos-device"] } });
  };
  const login = async (credential: string, pin = "1234") => {
    const res = await app.inject({ method: "POST", url: "/api/login", payload: pin === SETUP.pin ? ADMIN_LOGIN : testLogin({ name: "Cashier", pin }), headers: { "x-masalapos-device": credential } });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${res.json().token}`, "x-masalapos-device": credential };
  };
  return { app, headers, claims: clean, activate, register, login, setNow: (value: number) => { now = value; } };
}

describe("commercial licensing", () => {
  it("has no self-registration route", async () => {
    const f = await fixture(); await f.activate();
    expect((await f.app.inject({ method: "POST", url: "/api/license/devices", headers: f.headers, payload: { name: "Mine" } })).statusCode).toBe(404);
  });

  it("tells an unjoined browser to get a join code", async () => {
    const f = await fixture(); await f.activate();
    expect(f.app.licensing.status("b".repeat(64))).toMatchObject({ canOperate: false, deviceRegistered: false, message: "This device has not joined. Ask an administrator for a join code." });
  });

  it("previews signed changes without writing license state, devices or history", async () => {
    const f = await fixture();
    const state = f.app.db.prepare("SELECT * FROM license_state").get();
    // Setup already made this browser the main counter; the preview adds nothing to it.
    expect(f.app.db.prepare("SELECT count(*) AS n FROM devices").get()).toEqual({ n: 1 });
    const preview =await f.app.inject({ method: "POST", url: "/api/license/preview", headers: f.headers, payload: { license: signed(f.claims) } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ currentPlan: null, plan: "basic", revision: 1, maxDevices: 2, blockedDevices: [], alreadyInstalled: false });
    expect(preview.json().previewKey).toMatch(/^[a-f0-9]{64}$/);
    expect(f.app.db.prepare("SELECT * FROM license_state").get()).toEqual(state);
    expect(f.app.licensing.history().events).toEqual([]);
    expect(f.app.db.prepare("SELECT count(*) AS n FROM devices").get()).toEqual({ n: 1 });
    const bad = signed({ ...f.claims, installationId: randomUUID() });
    expect((await f.app.inject({ method: "POST", url: "/api/license/preview", headers: f.headers, payload: { license: bad } })).statusCode).toBe(400);
  });

  it("shows downgrade impact and rejects previews made before device or license changes", async () => {
    const f = await fixture(); await f.activate({ ...f.claims, plan: "pro", maxDevices: 5, features: PLANS.pro.features, modules: planModules("pro") }); await f.register();
    const second = await f.login("b".repeat(64)); await f.register(second, "Kitchen");
    const third = await f.login("c".repeat(64)); await f.register(third, "Waiter");
    const license = signed({ ...f.claims, revision: 3 });
    const before = f.app.licensing.preview(license);
    expect(before.blockedDevices).toEqual(f.app.devices.active().slice(2).map(({ id, name }) => ({ id, name })));
    const target = f.app.devices.active()[0]!;
    f.app.devices.rename(target.id, "New name", target.version, "Asha");
    const apply = (previewKey: string) => f.app.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license, previewKey } });
    expect((await apply(before.previewKey)).statusCode).toBe(409);
    const next = f.app.licensing.preview(license);
    await f.activate({ ...f.claims, revision: 2, plan: "pro", maxDevices: 5, features: PLANS.pro.features, modules: planModules("pro") });
    expect((await apply(next.previewKey)).statusCode).toBe(409);
    const fresh = f.app.licensing.preview(license);
    expect((await apply(fresh.previewKey)).statusCode).toBe(200);
    expect((await apply(fresh.previewKey)).statusCode).toBe(200);
    expect(f.app.licensing.preview(license).alreadyInstalled).toBe(true);
    expect(f.app.licensing.history().events.filter((e) => e.revision === 3)).toHaveLength(1);
  });

  it("rejects activation when a registration changes after preview", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const license = signed({ ...f.claims, revision: 2 });
    const preview = f.app.licensing.preview(license);
    const second = await f.login("b".repeat(64)); await f.register(second, "Kitchen");
    const result = await f.app.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license, previewKey: preview.previewKey } });
    expect(result.statusCode).toBe(409);
    expect(f.app.licensing.status(device).revision).toBe(1);
  });

  it("exports activation identity without a grant or device secrets and supports renewal after expiry", async () => {
    const f = await fixture();
    const initial = await f.app.inject({ url: "/api/license/activation-request", headers: f.headers });
    expect(initial.json()).toMatchObject({ format: "masalapos-activation-request", installationId, currentRevision: 0, licenseId: null });
    expect(initial.headers["cache-control"]).toBe("no-store");
    expect(initial.json().verificationKeyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    await f.activate(); await f.register(); f.setNow(f.claims.graceUntil);
    const request = (await f.app.inject({ url: "/api/license/activation-request", headers: f.headers })).json();
    expect(request).toMatchObject({ ...scope, currentRevision: 1 });
    expect(JSON.stringify(request)).not.toContain("ff1."); expect(JSON.stringify(request)).not.toContain(device);
    const renewal = signed({ ...f.claims, revision: 2, issuedAt: f.claims.graceUntil, expiresAt: f.claims.graceUntil + 60_000, graceUntil: f.claims.graceUntil + 120_000 });
    const preview = (await f.app.inject({ method: "POST", url: "/api/license/preview", headers: f.headers, payload: { license: renewal } })).json();
    expect((await f.app.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license: renewal, previewKey: preview.previewKey } })).statusCode).toBe(200);
    expect(f.app.licensing.status(device).canOperate).toBe(true);
  });

  it("renames any device with stale-write checks while preserving slot priority", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const second = await f.login("b".repeat(64)); await f.register(second, "Kitchen");
    const target = f.app.devices.active().find((d) => d.name === "Kitchen")!;
    const rename = (name: string, version: number) => f.app.inject({ method: "PATCH", url: `/api/devices/${target.id}`, headers: f.headers, payload: { name, version } });
    expect((await rename("  Kitchen screen  ", target.version)).statusCode).toBe(200);
    const updated = f.app.devices.active().find((d) => d.id === target.id)!;
    expect(updated).toMatchObject({ name: "Kitchen screen", version: 2, createdAt: target.createdAt });
    expect((await rename("Old name", target.version)).statusCode).toBe(409);
    expect((await f.app.inject({ method: "DELETE", url: `/api/devices/${target.id}`, headers: f.headers, payload: { version: target.version } })).statusCode).toBe(409);
    expect((await rename(" ", updated.version)).statusCode).toBe(400);
    expect((await rename("x".repeat(81), updated.version)).statusCode).toBe(400);
    expect((await f.app.inject({ url: "/api/products", headers: second })).statusCode).toBe(200);
  });

  it("removal retries are idempotent and cannot remove a later re-registration", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const second = await f.login("b".repeat(64)); await f.register(second, "Kitchen");
    const target = f.app.devices.active().find((d) => d.name === "Kitchen")!;
    const remove = () => f.app.inject({ method: "DELETE", url: `/api/devices/${target.id}`, headers: f.headers, payload: { version: target.version } });
    expect((await remove()).statusCode).toBe(204); expect((await remove()).statusCode).toBe(204);
    expect((await f.app.inject({ url: "/api/me", headers: second })).statusCode).toBe(401);
    const reconnected = await f.login("b".repeat(64)); await f.register(reconnected, "Kitchen again");
    // The browser came back as a new device, so a late retry of the old removal has nothing left to remove.
    expect((await remove()).statusCode).toBe(204);
    expect((await f.app.inject({ url: "/api/products", headers: reconnected })).statusCode).toBe(200);
    expect(f.app.devices.events().events.filter((e) => e.kind === "removed")).toHaveLength(1);
  });

  it("records successful changes once and pages history without leaking credentials", async () => {
    const f = await fixture(); await f.activate(); await f.activate(); await f.register(); await f.register();
    expect(f.app.licensing.history().events.map((e) => e.kind)).toEqual(["license_activated"]);
    expect(f.app.devices.events().events.map((e) => e.kind)).toEqual(["joined"]);
    expect(f.app.devices.events().events[0]!.actorName).toBe(SETUP.adminName);
    for (let i = 0; i < 25; i++) { const main = f.app.devices.main()!; f.app.devices.rename(main.id, `Counter ${i}`, main.version, SETUP.adminName); }
    const first = f.app.devices.events();
    expect(first.events).toHaveLength(20);
    const second = f.app.devices.events(first.nextBefore!);
    expect(second.events).toHaveLength(6); expect(second.nextBefore).toBeNull();
    expect(new Set([...first.events, ...second.events].map((e) => e.id)).size).toBe(26);
    const licence = await f.app.inject({ url: "/api/license/history", headers: f.headers });
    expect(licence.statusCode).toBe(200);
    expect(licence.json().events.map((e: { kind: string }) => e.kind)).toEqual(["license_activated"]);
    expect(licence.body).not.toContain(device); expect(licence.body).not.toContain("ff1.");
    expect((await f.app.inject({ url: "/api/license/history?before=nope", headers: f.headers })).statusCode).toBe(400);
  });

  it("keeps licence and device history apart", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const second = await f.login("b".repeat(64)); await f.register(second, "Kitchen");
    const target = f.app.devices.active().find((d) => d.name === "Kitchen")!;
    f.app.devices.rename(target.id, "Kitchen screen", target.version, "Asha");
    f.app.devices.remove(target.id, "Asha");
    expect(f.app.db.prepare("SELECT count(*) AS n FROM license_events WHERE device_id IS NOT NULL OR kind <> 'license_activated'").get()).toEqual({ n: 0 });
    expect(f.app.licensing.history().events.map((e) => e.kind)).toEqual(["license_activated"]);
    expect(f.app.devices.events().events.filter((e) => e.deviceId === target.id).map((e) => e.kind)).toEqual(["removed", "renamed", "joined"]);
  });

  it("keeps device and history APIs available after expiry and denies staff management", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    await f.app.inject({ method: "POST", url: "/api/users", headers: f.headers, payload: { name: "Cashier", role: "cashier", ...testLogin({ name: "Cashier", pin: "2345" }) } });
    const cashier = await f.login(device, "2345"), target = f.app.devices.active()[0]!;
    for (const [method, url, payload] of [
      ["GET", "/api/license/history", undefined], ["GET", "/api/license/activation-request", undefined],
      ["POST", "/api/license/preview", { license: signed(f.claims) }],
      ["PATCH", `/api/devices/${target.id}`, { name: "Changed", version: target.version }],
    ] as const) expect((await f.app.inject({ method, url, headers: cashier, ...(payload ? { payload } : {}) })).statusCode).toBe(403);
    f.setNow(f.claims.graceUntil);
    for (const url of ["/api/license", "/api/devices", "/api/license/history", "/api/license/activation-request"]) expect((await f.app.inject({ url, headers: f.headers })).statusCode).toBe(200);
    expect((await f.app.inject({ method: "PATCH", url: `/api/devices/${target.id}`, headers: f.headers, payload: { name: "Main PC", version: target.version } })).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(403);
    // The Devices area's own routes: an administrator can still see, rename and remove devices; adding and settings wait for the licence.
    for (const url of ["/api/devices", "/api/devices/events"]) expect((await f.app.inject({ url, headers: f.headers })).statusCode).toBe(200);
    const now = (await f.app.inject({ url: "/api/devices", headers: f.headers })).json().devices[0];
    expect((await f.app.inject({ method: "PATCH", url: `/api/devices/${now.id}`, headers: f.headers, payload: { name: "Front PC", version: now.version } })).statusCode).toBe(200);
    expect((await f.app.inject({ method: "PATCH", url: `/api/devices/${now.id}/settings`, headers: f.headers, payload: { version: now.version + 1, paymentStart: "cash" } })).statusCode).toBe(403);
    expect((await f.app.inject({ method: "POST", url: "/api/devices/join-codes", headers: f.headers, payload: { kind: "counter", name: "Two" } })).statusCode).toBe(403);
  });

  it("reports server time and throttles last-active writes without changing device versions", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    /** The device after one more licence check from its browser, which is what marks it as seen. */
    const seen = () => { f.app.licensing.status(device); return f.app.devices.active()[0]!; };
    const before = seen();
    expect(before.lastSeenAt).not.toBeNull();
    f.setNow(before.lastSeenAt! + 30_000);
    expect(seen()).toMatchObject({ lastSeenAt: before.lastSeenAt, version: before.version });
    f.setNow(before.lastSeenAt! + 60_000);
    expect(seen()).toMatchObject({ lastSeenAt: before.lastSeenAt! + 60_000, version: before.version });
    expect(f.app.licensing.status(device)).toMatchObject({ serverTime: before.lastSeenAt! + 60_000, registeredDevices: 1, revision: 1, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it("rejects unrenderable signed dates and alternate base64 signature encodings", async () => {
    const f = await fixture();
    expect((await f.activate({ ...f.claims, expiresAt: Number.MAX_SAFE_INTEGER - 1, graceUntil: Number.MAX_SAFE_INTEGER })).statusCode).toBe(400);
    const valid = signed(f.claims), alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const altered = valid.slice(0, -1) + alphabet[alphabet.indexOf(valid.at(-1)!) + 1];
    expect(Buffer.from(altered.split(".")[2]!, "base64url")).toEqual(Buffer.from(valid.split(".")[2]!, "base64url"));
    expect((await f.app.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license: altered } })).statusCode).toBe(400);
  });

  it("requires activation and device approval, then enforces Basic and Pro on the API", async () => {
    const f = await fixture();
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(403);
    expect((await f.activate()).statusCode).toBe(200);
    // The setup browser is the main counter already; any other browser waits for an administrator to register it.
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(200);
    const second = await f.login("b".repeat(64));
    expect((await f.app.inject({ url: "/api/products", headers: second })).statusCode).toBe(403);
    expect((await f.register(second, "Kitchen")).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/products", headers: second })).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/test-recipes", headers: f.headers })).statusCode).toBe(403);
    const pro = { ...f.claims, revision: 2, plan: "pro" as const, features: PLANS.pro.features, modules: planModules("pro"), maxDevices: 5 };
    expect((await f.activate(pro)).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/test-recipes", headers: f.headers })).statusCode).toBe(200);
    // Plan entitlement never substitutes for the staff permission.
    await f.app.inject({ method: "POST", url: "/api/users", headers: f.headers, payload: { name: "Cashier", role: "cashier", ...testLogin({ name: "Cashier", pin: "2345" }) } });
    const cashier = await f.login(device, "2345");
    expect((await f.app.inject({ url: "/api/test-recipes", headers: cashier })).statusCode).toBe(403);
    expect((await f.app.inject({ method: "PUT", url: "/api/license", headers: cashier, payload: { license: signed({ ...pro, revision: 3 }) } })).statusCode).toBe(403);
  });

  it("includes kds in Pro only", () => {
    expect(PLANS.pro.features.kds).toBe(true);
    expect(PLANS.basic.features.kds).toBe(false);
  });

  it("reports kds in development builds", async () => {
    const app = freshApp(); apps.push(app);
    expect(app.licensing.status().features).toEqual({ recipes: true, qrOrdering: true, kds: true });
  });

  it("reads grants issued before kds as not licensed for the kitchen display", async () => {
    const f = await fixture();
    const old = { ...f.claims, plan: "pro" as const, maxDevices: 5, features: { recipes: true, qrOrdering: true }, modules: planModules("pro") };
    expect(LicenseClaims.parse(old).features.kds).toBe(false);
    expect((await f.activate(old as unknown as LicenseClaims)).statusCode).toBe(200);
    expect(f.app.licensing.status().features.kds).toBe(false);
  });

  it("reads only verified legacy grants and preserves limits and signed flags", async () => {
    const f = await fixture();
    const { modules: _, ...terms } = f.claims;
    const old = { ...terms, plan: "pro", features: { recipes: false, qrOrdering: true } };
    const put = (input: unknown, key = keys.privateKey) => f.app.inject({
      method: "PUT", url: "/api/license", headers: f.headers, payload: { license: signed(input as LicenseClaims, key) },
    });
    expect((await put(old, generateKeyPairSync("ed25519").privateKey)).statusCode).toBe(400);
    expect((await put({ ...old, installationId: randomUUID() })).statusCode).toBe(400);
    expect((await put({ ...old, modules: {} })).statusCode).toBe(400);
    expect((await put({ ...old, features: PLANS.pro.features })).statusCode).toBe(400);
    expect((await put(old)).statusCode).toBe(200);
    expect(f.app.licensing.status(device)).toMatchObject({
      canOperate: true, maxDevices: terms.maxDevices, expiresAt: terms.expiresAt, revision: terms.revision,
      modules: { recipes: false, qrOrdering: true, kds: false, dynamicReports: false, costing: false },
    });
  });

  it("reports a trial licence as trial and older grants as paid", async () => {
    const f = await fixture();
    const pro = { ...f.claims, plan: "pro" as const, features: PLANS.pro.features, modules: planModules("pro"), maxDevices: 5 };
    const preview = await f.app.inject({ method: "POST", url: "/api/license/preview", headers: f.headers, payload: { license: signed({ ...pro, trial: true }) } });
    expect(preview.json().trial).toBe(true);
    expect((await f.activate({ ...pro, trial: true })).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/license", headers: f.headers })).json().trial).toBe(true);
    expect((await f.activate({ ...pro, revision: 2 })).statusCode).toBe(200);
    expect((await f.app.inject({ url: "/api/license", headers: f.headers })).json().trial).toBe(false);
    expect((await f.app.inject({ method: "POST", url: "/api/license/preview", headers: f.headers, payload: { license: signed({ ...pro, revision: 3 }) } })).json().trial).toBe(false);
    const dev = freshApp(); apps.push(dev);
    expect(dev.licensing.status().trial).toBe(false);
  });

  it("rejects a non-boolean trial claim", async () => {
    const f = await fixture();
    expect((await f.activate({ ...f.claims, trial: "yes" } as unknown as LicenseClaims)).statusCode).toBe(400);
  });

  it("names the module and the reason when the licence leaves it out", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const res = await f.app.inject({ url: "/api/test-kds", headers: f.headers });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "module_off", error: "Kitchen Display (KDS) is not available: Not included for this restaurant." });
  });

  it("rejects forged, altered, wrong-installation, stale, future and cross-outlet licenses", async () => {
    const f = await fixture();
    const put = (license: string) => f.app.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license } });
    const foreign = generateKeyPairSync("ed25519");
    expect((await put(signed(f.claims, foreign.privateKey))).statusCode).toBe(400);
    const parts = signed(f.claims).split(".");
    parts[1] = Buffer.from(JSON.stringify({ ...f.claims, maxDevices: 100 })).toString("base64url");
    expect((await put(parts.join("."))).statusCode).toBe(400);
    expect((await f.activate({ ...f.claims, installationId: randomUUID() })).statusCode).toBe(400);
    expect((await f.activate({ ...f.claims, issuedAt: f.claims.graceUntil + 1000 })).statusCode).toBe(400);
    expect((await f.activate()).statusCode).toBe(200);
    expect((await f.activate()).statusCode).toBe(200); // retry of the exact same grant
    expect((await f.activate({ ...f.claims, revision: 2, organizationId: randomUUID() })).statusCode).toBe(409);
    expect((await f.activate({ ...f.claims, revision: 2, maxDevices: 3 })).statusCode).toBe(200);
    expect((await f.activate()).statusCode).toBe(409);
    expect((await f.activate({ ...f.claims, revision: 2, maxDevices: 4 })).statusCode).toBe(409);
  });

  it("counts persistent registrations, shares a browser slot, and prevents bearer-only bypass", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const same = await f.login(device);
    expect((await f.register(same)).statusCode).toBe(200);
    const second = await f.login("b".repeat(64));
    expect((await f.register(second, "Kitchen")).statusCode).toBe(200);
    const third = await f.login("c".repeat(64));
    expect((await f.register(third, "Phone")).statusCode).toBe(409);
    expect((await f.app.inject({ url: "/api/products", headers: { authorization: f.headers.authorization } })).statusCode).toBe(401);
    expect((await f.app.inject({ url: "/api/products", headers: { ...f.headers, "x-masalapos-device": third["x-masalapos-device"] } })).statusCode).toBe(401);
    const listed = (await f.app.inject({ url: "/api/devices", headers: f.headers })).json();
    expect(listed.devices).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain("credential");
    const target = listed.devices.find((d: { name: string }) => d.name === "Kitchen");
    expect((await f.app.inject({ method: "DELETE", url: `/api/devices/${target.id}`, headers: f.headers })).statusCode).toBe(204);
    expect((await f.app.inject({ url: "/api/me", headers: second })).statusCode).toBe(401);
    expect((await f.register(third, "Phone")).statusCode).toBe(200);
  });

  it("honors the offline grace period and fails closed after expiry or clock rollback", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    f.setNow(f.claims.expiresAt);
    expect(f.app.licensing.status(device)).toMatchObject({ state: "grace", canOperate: true });
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(200);
    f.setNow(f.claims.graceUntil);
    expect(f.app.licensing.status(device)).toMatchObject({ state: "expired", canOperate: false });
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(403);
    expect((await f.app.inject({ url: "/api/license", headers: f.headers })).statusCode).toBe(200);
    f.setNow(f.claims.issuedAt - 600_000);
    expect(f.app.licensing.status(device).state).toBe("clock_error");
    expect((await f.activate({ ...f.claims, revision: 2 })).statusCode).toBe(409);
  });

  it("applies a reduced device allowance without deleting devices or restaurant data", async () => {
    const f = await fixture();
    await f.activate({ ...f.claims, plan: "pro", maxDevices: 5, features: PLANS.pro.features, modules: planModules("pro") });
    await f.register();
    for (const letter of ["b", "c"]) { const headers = await f.login(letter.repeat(64)); await f.register(headers, letter); }
    expect((await f.activate({ ...f.claims, revision: 2 })).statusCode).toBe(200);
    const devices = await devicesOf(f);
    expect(devices).toHaveLength(3);
    expect(devices.filter((d) => d.allowed)).toHaveLength(2);
    expect(f.app.db.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
    expect((await f.activate({ ...f.claims, revision: 3, plan: "pro", maxDevices: 5, features: PLANS.pro.features, modules: planModules("pro") })).statusCode).toBe(200);
    expect((await devicesOf(f)).every((d) => d.allowed)).toBe(true);
  });

  it("checks device and license authorization on WebSockets and closes revoked connections", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const denied = await f.app.injectWS("/api/ws");
    const deniedClosed = new Promise<number>((resolve) => denied.once("close", resolve));
    denied.send(JSON.stringify({ type: "auth", token: f.headers.authorization.slice(7), device: "b".repeat(64) }));
    expect(await deniedClosed).toBe(4403);
    const kitchen = await f.login("b".repeat(64)); await f.register(kitchen, "Kitchen");
    const ws = await f.app.injectWS("/api/ws");
    const authed = new Promise<string>((resolve) => ws.once("message", (raw: Buffer) => resolve(raw.toString())));
    ws.send(JSON.stringify({ type: "auth", token: kitchen.authorization.slice(7), device: "b".repeat(64) }));
    expect(JSON.parse(await authed).event).toBe("auth.ok");
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    const id = f.app.devices.active().find((d) => d.name === "Kitchen")!.id;
    await f.app.inject({ method: "DELETE", url: `/api/devices/${id}`, headers: f.headers });
    expect(await closed).toBe(4401);
  });

  it("refuses to remove the main counter", async () => {
    const f = await fixture(); await f.activate();
    const main = (await devicesOf(f))[0]!;
    expect(main).toMatchObject({ name: "Main counter", current: true, allowed: true });
    const res = await f.app.inject({ method: "DELETE", url: `/api/devices/${main.id}`, headers: f.headers, payload: { version: main.version } });
    expect([res.statusCode, res.json()]).toEqual([409, { error: "The main counter can't be removed." }]);
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(200);
    expect(f.app.devices.active()).toHaveLength(1);
  });

  it("retains licensing and device enforcement after the server restarts", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const db = f.app.db;
    await f.app.close(); apps.splice(apps.indexOf(f.app), 1);
    const restarted = buildServer({ db, licensing: { publicKey, installationId } }); apps.push(restarted);
    expect((await restarted.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(200);
    expect(restarted.devices.active()).toHaveLength(1);
    const altered = signed(f.claims).replace("ff1.", "ff2.");
    db.prepare("UPDATE license_state SET envelope = ? WHERE id = 1").run(altered);
    expect((await restarted.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(403);
    const renewed = signed({ ...f.claims, revision: 2 });
    expect((await restarted.inject({ method: "PUT", url: "/api/license", headers: f.headers, payload: { license: renewed } })).statusCode).toBe(200);
    expect((await restarted.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(200);
  });

  it("allocates the final device slot atomically across simultaneous requests", async () => {
    const f = await fixture(); await f.activate(); await f.register();
    const second = await f.login("b".repeat(64)), third = await f.login("c".repeat(64));
    const responses = await Promise.all([f.register(second, "Counter"), f.register(third, "Phone")]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(f.app.devices.active()).toHaveLength(2);
  });
});

describe("licence renewal from the licensing service", () => {
  const serviceUrl = "https://license.example.com";
  const unreachable = "Couldn't reach the licensing service. Billing continues on your current licence.";
  const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  // A fake service whose next answer the test chooses; every call is recorded by the spy.
  function service(answer: (url: string, init?: RequestInit) => Response | Promise<Response> = () => reply(200, { license: null })) {
    const spy = vi.fn(async (url: unknown, init?: RequestInit) => answer(String(url), init));
    return { spy, fetch: spy as unknown as typeof fetch };
  }
  afterEach(() => { vi.useRealTimers(); });

  it("installs a newer licence from the service", async () => {
    let next = "";
    const s = service(() => reply(200, { license: next }));
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate(); await f.register();
    next = `${signed({ ...f.claims, revision: 2, plan: "pro", maxDevices: 5, features: PLANS.pro.features, modules: planModules("pro") })}\n`;
    const result = await f.app.licensing.fetchLatest();
    expect(result).toEqual({ outcome: "installed", message: "A new licence was installed." });
    expect(f.app.licensing.status(device)).toMatchObject({ revision: 2, plan: "pro", canOperate: true });
    expect(f.app.licensing.history().events[0]).toMatchObject({ kind: "license_activated", actorName: "Automatic renewal", revision: 2 });
    const [url, init] = s.spy.mock.calls[0]!;
    expect(url).toBe(`${serviceUrl}/v1/activate`);
    expect(init).toMatchObject({ method: "POST", headers: { "content-type": "application/json", "X-MasalaPOS-Installation-Secret": installationSecret } });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init!.body as string)).toMatchObject({ format: "masalapos-activation-request", installationId, currentRevision: 1, licenseId: scope.licenseId });
    expect(init!.body).not.toContain(installationSecret);
  });

  it("a 401 from the service means the installation is not recognised", async () => {
    const f = await fixture({ serviceUrl, fetch: service(() => reply(401, { error: "unauthorized" })).fetch }); await f.activate(); await f.register();
    const before = f.app.licensing.status(device);
    expect(await f.app.licensing.fetchLatest()).toEqual({ outcome: "rejected", message: "The licensing service doesn't recognise this installation. Contact MasalaPOS support." });
    expect(f.app.licensing.status(device)).toEqual(before);
  });

  it("equal revision is up to date", async () => {
    const s = service(() => reply(200, { license: null }));
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate();
    expect(await f.app.licensing.fetchLatest()).toEqual({ outcome: "up_to_date", message: "Your licence is up to date." });
    // Re-sending the licence already installed changes nothing either.
    let installed = "";
    const g = await fixture({ serviceUrl, fetch: service(() => reply(200, { license: installed })).fetch }); await g.activate();
    installed = `${signed(g.claims)}\n`;
    expect((await g.app.licensing.fetchLatest()).outcome).toBe("up_to_date");
    expect(g.app.licensing.history().events).toHaveLength(1);
  });

  it("unreachable service leaves billing alone", async () => {
    let failure: () => Response | Promise<Response> = () => { throw new TypeError("fetch failed"); };
    const s = service(() => failure());
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate(); await f.register();
    const before = f.app.licensing.status(device);
    const outcomes = [];
    for (const next of [
      () => { throw new TypeError("fetch failed"); },
      () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
      () => reply(500, { error: "internal" }), () => reply(400, { error: "bad_request" }), () => reply(429, "slow down"),
      () => reply(200, "<html>captive portal</html>"), () => reply(200, { license: 42 }),
    ]) { failure = next; outcomes.push(await f.app.licensing.fetchLatest()); }
    expect(outcomes).toEqual(outcomes.map(() => ({ outcome: "unreachable", message: unreachable })));
    expect(f.app.licensing.status(device)).toEqual(before);
  });

  it("a licence for another installation is rejected", async () => {
    let next = "";
    const f = await fixture({ serviceUrl, fetch: service(() => reply(200, { license: next })).fetch }); await f.activate(); await f.register();
    const before = f.app.db.prepare("SELECT * FROM license_state").get();
    next = `${signed({ ...f.claims, revision: 2, installationId: randomUUID() })}\n`;
    expect(await f.app.licensing.fetchLatest()).toMatchObject({ outcome: "rejected", message: "The licensing service returned a licence this installation can't use." });
    expect(f.app.db.prepare("SELECT * FROM license_state").get()).toEqual(before);
    // A clock-skewed licence (issued in the future) and a stale revision are refused the same way.
    next = `${signed({ ...f.claims, revision: 2, issuedAt: f.claims.issuedAt + 3_600_000, expiresAt: f.claims.expiresAt + 3_600_000, graceUntil: f.claims.graceUntil + 3_600_000 })}\n`;
    expect((await f.app.licensing.fetchLatest()).outcome).toBe("rejected");
    next = "ff1.garbage.garbage\n";
    expect((await f.app.licensing.fetchLatest()).outcome).toBe("rejected");
    expect(f.app.db.prepare("SELECT * FROM license_state").get()).toEqual(before);
    expect(f.app.licensing.status(device)).toMatchObject({ revision: 1, canOperate: true });
  });

  it("a wrong-key refusal from the service is rejected", async () => {
    const f = await fixture({ serviceUrl, fetch: service(() => reply(409, { error: "wrong_key" })).fetch }); await f.activate();
    expect(await f.app.licensing.fetchLatest()).toMatchObject({ outcome: "rejected", message: "The licensing service returned a licence this installation can't use." });
    expect(f.app.licensing.status().revision).toBe(1);
  });

  it("no service URL makes no request", async () => {
    const s = service();
    const f = await fixture({ fetch: s.fetch });
    expect(await f.app.licensing.fetchLatest()).toEqual({ outcome: "disabled", message: "Automatic renewal is not set up for this installation." });
    const dev = freshApp(); apps.push(dev);
    expect((await dev.licensing.fetchLatest()).outcome).toBe("disabled");
    const stop = f.app.licensing.startRenewalChecks(() => {}); stop();
    expect(s.spy).not.toHaveBeenCalled();
  });

  it("two simultaneous checks share one request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const s = service(async () => { await gate; return reply(200, { license: null }); });
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate();
    const first = f.app.licensing.fetchLatest(), second = f.app.licensing.fetchLatest();
    release();
    const results = await Promise.all([first, second]);
    expect(s.spy).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual({ outcome: "up_to_date", message: "Your licence is up to date." });
    expect(results[1]).toBe(results[0]);
    await f.app.licensing.fetchLatest();
    expect(s.spy).toHaveBeenCalledTimes(2);
  });

  it("checks on start and every six hours until stopped, never logging the licence", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let next: string | null = null;
    const s = service(() => reply(200, { license: next }));
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate(); await f.register();
    const log: string[] = [];
    const stop = f.app.licensing.startRenewalChecks((m) => log.push(m));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1);
    expect(s.spy).toHaveBeenCalledTimes(1);
    next = `${signed({ ...f.claims, revision: 2 })}\n`;
    await vi.advanceTimersByTimeAsync(1);
    expect(s.spy).toHaveBeenCalledTimes(2);
    expect(f.app.licensing.status(device).revision).toBe(2);
    next = `${signed({ ...f.claims, revision: 3, installationId: randomUUID() })}\n`;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log.join("\n")).toContain("A new licence was installed.");
    expect(log.join("\n")).not.toContain("ff1.");
    stop();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
    expect(s.spy).toHaveBeenCalledTimes(3);
  });

  it("a failing post-install broadcast is logged, not an unhandled rejection", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let next: string | null = null;
    const s = service(() => reply(200, { license: next }));
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate(); await f.register();
    next = `${signed({ ...f.claims, revision: 2 })}\n`;
    vi.spyOn(f.app, "broadcast").mockImplementation(() => { throw new Error("socket exploded"); });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const log: string[] = [];
    try {
      const stop = f.app.licensing.startRenewalChecks((m) => log.push(m));
      await vi.advanceTimersByTimeAsync(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      stop();
    } finally { process.off("unhandledRejection", onUnhandled); }
    expect(unhandled).toEqual([]);
    expect(f.app.licensing.status(device).revision).toBe(2);
    expect(log.join("\n")).toContain("Renewal check failed");
    expect(log.join("\n")).not.toContain("ff1.");
  });

  it("check endpoint needs settings.manage", async () => {
    let next: string | null = null;
    const f = await fixture({ serviceUrl, fetch: service(() => reply(200, { license: next })).fetch }); await f.activate(); await f.register();
    await f.app.inject({ method: "POST", url: "/api/users", headers: f.headers, payload: { name: "Cashier", role: "cashier", ...testLogin({ name: "Cashier", pin: "2345" }) } });
    const cashier = await f.login(device, "2345");
    const broadcast = vi.spyOn(f.app, "broadcast");
    expect((await f.app.inject({ method: "POST", url: "/api/license/check", headers: cashier })).statusCode).toBe(403);
    const ok = await f.app.inject({ method: "POST", url: "/api/license/check", headers: f.headers });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ outcome: "up_to_date", message: "Your licence is up to date.", status: { revision: 1, state: "active", onlineActivation: true } });
    next = `${signed({ ...f.claims, revision: 2 })}\n`;
    expect(broadcast).not.toHaveBeenCalled(); // nothing changed, so nobody is told
    const installed = await f.app.inject({ method: "POST", url: "/api/license/check", headers: f.headers });
    expect(installed.json()).toMatchObject({ outcome: "installed", status: { revision: 2 } });
    expect(broadcast).toHaveBeenCalledWith("license.changed", {});
  });

  it("status says whether the counter can activate online, without exposing the secret", async () => {
    const f = await fixture({ serviceUrl });
    expect(f.app.licensing.status().onlineActivation).toBe(true);
    const body = (await f.app.inject({ url: "/api/license", headers: f.headers })).json();
    expect(body.onlineActivation).toBe(true);
    expect(JSON.stringify(body)).not.toContain(installationSecret);
    const without = await fixture(); expect(without.app.licensing.status().onlineActivation).toBe(false);
    const dev = freshApp(); apps.push(dev);
    expect(dev.licensing.status().onlineActivation).toBe(false);
  });

  it("refuses to start without a well-formed secret when a service URL is set", () => {
    const build = (options: Partial<LicensingOptions>) => { const db = openDb(":memory:"); migrate(db, MIGRATIONS); return buildServer({ db, licensing: { publicKey, installationId, ...options } }); };
    for (const bad of [undefined, "", "short", "A".repeat(64), "g".repeat(64)]) {
      expect(() => build({ serviceUrl, ...(bad === undefined ? {} : { installationSecret: bad }) }), String(bad)).toThrow();
    }
    apps.push(build({ serviceUrl, installationSecret }));
    apps.push(build({}));
  });
});

describe("activation with a Customer ID and Order ID", () => {
  const serviceUrl = "https://license.example.com";
  const CUSTOMER = "FC-7M3N-9QK", ORDER = "FO-2X8H-PDD";
  const notRecognised = "The licensing service doesn't recognise this installation. Contact MasalaPOS support.";
  const unreachable = "Couldn't reach the licensing service. Check the internet connection and try again.";
  const checkCodes = "Check the Customer ID and Order ID. They are on the setup card MasalaPOS gave you.";
  const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  function service(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const spy = vi.fn(async (url: unknown, init?: RequestInit) => answer(String(url), init));
    return { spy, fetch: spy as unknown as typeof fetch };
  }
  const now = Date.now();
  const licence = (over: Partial<LicenseClaims> = {}) => `${signed(LicenseClaims.parse({ version: 1, ...scope, revision: 1, plan: "pro", features: PLANS.pro.features,
    modules: planModules("pro"), maxDevices: 3, issuedAt: now - 1000, expiresAt: now + 30 * 86_400_000, graceUntil: now + 37 * 86_400_000,
    customerCode: CUSTOMER, orderCode: ORDER, ...over }))}\n`;
  const enrolled = (over: Partial<LicenseClaims> = {}) => reply(200, {
    license: licence(over), customer: { code: CUSTOMER, name: "Spice Route" }, order: { code: ORDER, plan: "pro", trial: false, expiresAt: now + 30 * 86_400_000 },
  });
  /** A counter before setup: no users yet. */
  function bare(extra: { serviceUrl?: string; fetch?: typeof fetch } = {}) {
    const db = openDb(":memory:"); migrate(db, MIGRATIONS);
    const app = buildServer({ db, licensing: { publicKey, installationId, installationSecret, ...extra } });
    apps.push(app);
    return app;
  }
  const valid = { customerId: "fc 7m3n 9qk", orderId: "2X8HPDD" };

  it("sends the activation request and the codes in canonical form with the secret, and installs the licence it gets back", async () => {
    const s = service(() => enrolled());
    const f = await fixture({ serviceUrl, fetch: s.fetch });
    const broadcast = vi.spyOn(f.app, "broadcast");
    expect(await f.app.licensing.enroll(valid, "Asha")).toEqual({
      customer: { code: CUSTOMER, name: "Spice Route" }, order: { code: ORDER, plan: "pro", trial: false, expiresAt: now + 30 * 86_400_000 },
    });
    const [url, init] = s.spy.mock.calls[0]!;
    expect(url).toBe(`${serviceUrl}/v1/enroll`);
    expect(init).toMatchObject({ method: "POST", headers: { "X-MasalaPOS-Installation-Secret": installationSecret } });
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({ customerId: CUSTOMER, orderId: ORDER, activation: { installationId, currentRevision: 0, outletName: SETUP.restaurantName } });
    expect(f.app.licensing.status(device)).toMatchObject({ plan: "pro", maxDevices: 3, customerCode: CUSTOMER, orderCode: ORDER, onlineActivation: true });
    expect(f.app.licensing.history().events[0]).toMatchObject({ kind: "license_activated", actorName: "Asha" });
    expect(broadcast).toHaveBeenCalledWith("license.changed", {});
  });

  it("reports the app version it runs to the service", async () => {
    const s = service(() => reply(200, { license: null, enrolled: true }));
    const db = openDb(":memory:"); migrate(db, MIGRATIONS);
    const app = buildServer({ db, appVersion: "0.7.0", licensing: { publicKey, installationId, installationSecret, serviceUrl, fetch: s.fetch } });
    apps.push(app);
    await app.licensing.fetchLatest();
    expect(JSON.parse(s.spy.mock.calls[0]![1]!.body as string)).toMatchObject({ appVersion: "0.7.0" });
  });

  it("catches a typo before going online", async () => {
    const s = service(() => enrolled());
    const f = await fixture({ serviceUrl, fetch: s.fetch });
    expect(await f.app.licensing.enroll({ customerId: "FC-7M3N-9QJ", orderId: ORDER }, "Asha")).toEqual({ error: checkCodes, status: 400 });
    expect(await f.app.licensing.enroll({ customerId: CUSTOMER, orderId: "nope" }, "Asha")).toEqual({ error: checkCodes, status: 400 });
    expect(s.spy).not.toHaveBeenCalled();
  });

  it("passes the service's refusals on in plain words, and maps everything else", async () => {
    let next: () => Response = () => reply(404, { error: "not_found", message: "ignored" });
    const f = await fixture({ serviceUrl, fetch: service(() => next()).fetch });
    const outcome = async (answer: () => Response) => { next = answer; return f.app.licensing.enroll(valid, "Asha"); };
    expect(await outcome(() => reply(404, { error: "not_found" }))).toEqual({ error: checkCodes, status: 400 });
    expect(await outcome(() => reply(409, { error: "not_paid", message: "This order hasn't been paid yet." }))).toEqual({ error: "This order hasn't been paid yet.", status: 409 });
    expect(await outcome(() => reply(409, { error: "wrong_key" }))).toMatchObject({ status: 409, error: expect.stringContaining("different key") });
    expect(await outcome(() => reply(401, { error: "unauthorized" }))).toEqual({ error: notRecognised, status: 409 });
    expect(await outcome(() => reply(429, { error: "rate_limited" }))).toEqual({ error: "The licensing service is busy. Try again in a minute.", status: 503 });
    for (const failure of [() => { throw new TypeError("fetch failed"); }, () => reply(500, {}), () => reply(200, "<html>captive portal</html>"), () => reply(200, { license: 42 })]) {
      expect(await outcome(failure)).toEqual({ error: unreachable, status: 503 });
    }
    expect(f.app.licensing.status(device).state).toBe("unactivated");
  });

  it("without a service URL nothing is fetched", async () => {
    const s = service(() => enrolled());
    const f = await fixture({ fetch: s.fetch });
    expect(await f.app.licensing.enroll(valid, "Asha")).toEqual({ error: "Automatic renewal is not set up for this installation.", status: 409 });
    expect(s.spy).not.toHaveBeenCalled();
  });

  it("the settings route needs settings.manage, is never cached, and works on an expired licence", async () => {
    const s = service(() => enrolled({ revision: 2 }));
    const f = await fixture({ serviceUrl, fetch: s.fetch }); await f.activate(); await f.register();
    await f.app.inject({ method: "POST", url: "/api/users", headers: f.headers, payload: { name: "Cashier", role: "cashier", ...testLogin({ name: "Cashier", pin: "2345" }) } });
    const cashier = await f.login(device, "2345");
    const post = (headers?: Record<string, string>) => f.app.inject({ method: "POST", url: "/api/license/enroll", payload: valid, ...(headers ? { headers } : {}) });
    expect((await post(cashier)).statusCode).toBe(403);
    expect((await post()).statusCode).toBe(401);
    expect(s.spy).not.toHaveBeenCalled();
    f.setNow(f.claims.graceUntil);
    expect((await f.app.inject({ url: "/api/products", headers: f.headers })).statusCode).toBe(403);
    const ok = await post(f.headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toMatchObject({ customer: { name: "Spice Route" }, status: { revision: 2, orderCode: ORDER } });
    const refused = service(() => reply(409, { error: "seats_full", message: "Every outlet on this order is already set up." }));
    const g = await fixture({ serviceUrl, fetch: refused.fetch });
    const res = await g.app.inject({ method: "POST", url: "/api/license/enroll", payload: valid, headers: g.headers });
    expect([res.statusCode, res.json()]).toEqual([409, { error: "Every outlet on this order is already set up." }]);
  });

  it("setup starts with activation: then the admin is created and this browser is registered without another step", async () => {
    const app = bare({ serviceUrl, fetch: service(() => enrolled()).fetch });
    expect((await app.inject({ url: "/api/needs-setup" })).json()).toEqual({ needsSetup: true, activation: "online", licensed: false });
    const activate = await app.inject({ method: "POST", url: "/api/setup/activate", payload: valid, headers: { "x-masalapos-device": device } });
    expect(activate.statusCode, activate.body).toBe(200);
    expect(activate.json()).toMatchObject({ customer: { code: CUSTOMER, name: "Spice Route" }, order: { code: ORDER } });
    expect((await app.inject({ url: "/api/needs-setup" })).json()).toMatchObject({ licensed: true });
    const setup = await app.inject({ method: "POST", url: "/api/setup", payload: SETUP, headers: { "x-masalapos-device": device } });
    expect(setup.statusCode).toBe(201);
    const status = app.licensing.status(device);
    expect(status).toMatchObject({ canOperate: true, deviceRegistered: true, registeredDevices: 1 });
    expect(app.devices.findByCredential(device)).toMatchObject({ name: "Main counter", isMain: true });
    // Once anyone can sign in, activation goes through Settings and its permission check instead.
    const again = await app.inject({ method: "POST", url: "/api/setup/activate", payload: valid, headers: { "x-masalapos-device": device } });
    expect([again.statusCode, again.json()]).toEqual([409, { error: "already set up" }]);
    expect((await app.inject({ url: "/api/needs-setup" })).json()).toEqual({ needsSetup: false });
  });

  it("setup activation needs a device credential, is throttled, and reports refusals", async () => {
    const s = service(() => reply(404, { error: "not_found" }));
    const app = bare({ serviceUrl, fetch: s.fetch });
    expect((await app.inject({ method: "POST", url: "/api/setup/activate", payload: valid })).statusCode).toBe(400);
    const tries = [];
    for (let i = 0; i < 6; i++) tries.push((await app.inject({ method: "POST", url: "/api/setup/activate", payload: valid, headers: { "x-masalapos-device": device } })).statusCode);
    expect(tries).toEqual([400, 400, 400, 400, 400, 429]);
    expect(s.spy).toHaveBeenCalledTimes(5);
    // Skipping activation (no internet) still lets setup finish; the licence comes later from Settings.
    const offline = bare({ serviceUrl, fetch: service(() => { throw new TypeError("fetch failed"); }).fetch });
    expect((await offline.inject({ method: "POST", url: "/api/setup", payload: SETUP, headers: { "x-masalapos-device": device } })).statusCode).toBe(201);
    expect(offline.licensing.status(device)).toMatchObject({ state: "unactivated", registeredDevices: 1 });
  });

  it("a build without the service sets up offline, and development builds need no activation", async () => {
    expect((await bare().inject({ url: "/api/needs-setup" })).json()).toEqual({ needsSetup: true, activation: "offline", licensed: false });
    const dev = freshApp(); apps.push(dev);
    expect((await dev.inject({ url: "/api/needs-setup" })).json()).toEqual({ needsSetup: true, activation: "none", licensed: true });
    expect((await dev.inject({ method: "POST", url: "/api/setup/activate", payload: valid, headers: { "x-masalapos-device": device } })).statusCode).toBe(409);
  });

  it("an unactivated counter's hourly check is quiet; a released one keeps its licence", async () => {
    const logs: string[] = [];
    const s = service(() => reply(200, { license: null, enrolled: false }));
    const f = await fixture({ serviceUrl, fetch: s.fetch });
    expect(await f.app.licensing.fetchLatest()).toMatchObject({ outcome: "not_enrolled", message: expect.stringContaining("Customer ID and Order ID") });
    const stop = f.app.licensing.startRenewalChecks((m) => logs.push(m));
    await new Promise<void>((resolve) => setImmediate(resolve)); stop();
    expect(logs).toEqual([]);
    await f.activate();
    expect((await f.app.licensing.fetchLatest()).outcome).toBe("up_to_date");
  });

  it("never lets the secret reach a browser response or a log line", async () => {
    const logs: string[] = [];
    let mode: "ok" | "unauthorized" = "ok";
    const f = await fixture({ serviceUrl, logs, fetch: service((url) => mode === "unauthorized" ? reply(401, { error: "unauthorized" })
      : url.endsWith("/v1/activate") ? reply(200, { license: null, enrolled: true }) : enrolled({ revision: 2 })).fetch });
    await f.activate(); await f.register();
    const responses = [
      await f.app.inject({ url: "/api/license", headers: f.headers }),
      await f.app.inject({ url: "/api/license/activation-request", headers: f.headers }),
      await f.app.inject({ method: "POST", url: "/api/license/enroll", payload: valid, headers: f.headers }),
      await f.app.inject({ method: "POST", url: "/api/license/check", headers: f.headers }),
      await f.app.inject({ url: "/api/license/history", headers: f.headers }),
      await f.app.inject({ url: "/api/devices", headers: f.headers }),
    ];
    mode = "unauthorized";
    responses.push(await f.app.inject({ method: "POST", url: "/api/license/enroll", payload: valid, headers: f.headers }),
      await f.app.inject({ method: "POST", url: "/api/license/check", headers: f.headers }));
    const stop = f.app.licensing.startRenewalChecks((m) => f.app.log.warn(m));
    await new Promise<void>((resolve) => setImmediate(resolve)); await new Promise<void>((resolve) => setImmediate(resolve)); stop();
    for (const r of responses) { expect(r.statusCode).toBeLessThan(500); expect(r.body).not.toContain(installationSecret); expect(JSON.stringify(r.headers)).not.toContain(installationSecret); }
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain(installationSecret);
    expect(logs.join("\n")).toContain(notRecognised);
  });
});
