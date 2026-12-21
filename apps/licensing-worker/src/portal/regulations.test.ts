import { createPublicKey } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MIGRATIONS, migrate, openDb } from "@masalapos/domain";
import { refreshRegulations, regulationBlock } from "../../../server/src/bar-regulations.js";
import { keyPair, ORIGIN, send, testEnv } from "../testing/harness.js";
import { as } from "../testing/portal.js";
import type { RegulationPage } from "./api-types.js";

const licence = keyPair(), publisher = keyPair();
const envForTest = () => testEnv(licence.privatePem, { BAR_SIGNING_KEY: publisher.privatePem });
const draft = (version = 1, changes: object = {}) => ({ sourceUrl: "https://example.test/order",
  bulletin: { version, stateCode: "07", validFrom: "2030-01-01", validThrough: "2030-12-31", notice: "Simulation",
    reference: "Test only", dryDates: ["2030-01-01"], reviewRequired: false, ...changes } });
const publish = { action: "publish", verified: true };
const route = (id: string) => "/regulations/" + id + "/review";
const feed = "/v1/bar-regulations/07.json";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2030-01-01T10:00:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("distributes only independently approved calendars and verifies the exact response on a migrated POS", async () => {
  const env = envForTest();
  const author = await as(env, "admin"), reviewer = await as(env, "admin"), staff = await as(env, "sales");
  expect((await staff.call("GET", "/regulations?state=07")).status).toBe(403);
  expect((await staff.call("POST", "/regulations", draft())).status).toBe(403);
  expect((await author.call("POST", "/regulations", { ...draft(), sourceUrl: "javascript:alert(1)" })).status).toBe(400);
  expect((await author.call("POST", "/regulations", draft(1, { dryDates: ["2031-01-01"] }))).status).toBe(400);
  const { id } = await author.ok<{ id: string }>("POST", "/regulations", draft());
  expect((await author.call("POST", "/regulations", draft(2))).status).toBe(409);
  expect((await send(env, "GET", feed)).status).toBe(404);
  expect((await author.call("POST", route(id), publish)).status).toBe(403);
  expect((await staff.call("POST", route(id), publish)).status).toBe(403);
  expect((await reviewer.call("POST", route(id), { action: "publish" })).status).toBe(400);
  const overview = await reviewer.ok<RegulationPage>("GET", "/regulations?state=07");
  expect(overview.pendingStates).toEqual(["07"]);
  expect(overview.signingFingerprint).toBe(await publisher.fingerprint());
  const race = await Promise.all([reviewer.call("POST", route(id), publish), reviewer.call("POST", route(id), publish)]);
  expect(race.map(r => r.status).sort()).toEqual([200, 409]);
  const raw = await (await send(env, "GET", feed)).json() as { payload: string };
  expect(Object.keys(raw).sort()).toEqual(["payload", "signature"]);
  expect(JSON.parse(raw.payload)).toEqual(draft().bulletin);
  expect((await send(env, "GET", "/v1/bar-regulations/29.json")).status).toBe(404);
  const logs = await env.DB.prepare("SELECT action, actor_id FROM activity_log WHERE entity_id=? ORDER BY id").bind(id).all();
  expect(logs.results).toEqual([{ action: "regulation.submitted", actor_id: author.staff.id },
    { action: "regulation.published", actor_id: reviewer.staff.id }]);
  vi.stubEnv("MASALAPOS_BAR_FEED", ORIGIN + "/v1/bar-regulations");
  vi.stubEnv("MASALAPOS_BAR_PUBLIC_KEY", createPublicKey(publisher.publicPem).export({ type: "spki", format: "der" }).toString("base64"));
  const db = openDb(":memory:");
  try {
    migrate(db, MIGRATIONS);
    await refreshRegulations(db, "07", new AbortController().signal, async url => send(env, "GET", new URL(String(url)).pathname));
    expect(regulationBlock(db, "07")).toMatch(/dry day/);
  } finally { db.close(); }
});

it("keeps the previous release until midnight IST, then never rolls back on expiry", async () => {
  const env = envForTest();
  const a = await as(env, "admin"), b = await as(env, "admin");
  const release = async (body: ReturnType<typeof draft>) => {
    const { id } = await a.ok<{ id: string }>("POST", "/regulations", body);
    await b.ok("POST", route(id), publish);
  };
  await release(draft());
  await release(draft(2, { validFrom: "2030-01-02", validThrough: "2030-01-02", dryDates: [] }));
  const version = async () => JSON.parse((await (await send(env, "GET", feed)).json() as { payload: string }).payload).version;
  vi.setSystemTime(new Date("2030-01-01T18:29:59Z"));
  expect(await version()).toBe(1);
  vi.setSystemTime(new Date("2030-01-01T18:30:00Z"));
  expect(await version()).toBe(2);
  vi.setSystemTime(new Date("2030-01-02T18:30:00Z"));
  expect((await send(env, "GET", feed)).status).toBe(404);
});

it("keeps unsigned or rejected versions private and requires a higher version for corrections", async () => {
  const env = testEnv(licence.privatePem);
  const a = await as(env, "admin"), b = await as(env, "admin");
  const { id } = await a.ok<{ id: string }>("POST", "/regulations", draft(9));
  expect((await b.call("POST", route(id), publish)).status).toBe(503);
  env.BAR_SIGNING_KEY = licence.privatePem;
  expect((await b.call("POST", route(id), publish)).status).toBe(503);
  await b.ok("POST", route(id), { action: "reject", reason: "Wrong scope" });
  expect((await b.call("POST", route(id), publish)).status).toBe(409);
  expect((await a.call("POST", "/regulations", draft(9))).status).toBe(409);
  await a.ok("POST", "/regulations", draft(10));
  expect((await send(env, "GET", feed)).status).toBe(404);
});
