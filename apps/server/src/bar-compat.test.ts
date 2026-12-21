import { afterEach, expect, it } from "vitest";
import { MIGRATIONS, migrate, openDb, type Database } from "@masalapos/domain";
import { auth, setupAdmin } from "./test-helpers.js";
import { buildServer } from "./server.js";
import { makeFakeSink } from "./print/sinks.js";

const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) if (db.open) db.close(); });

function standalone() {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db, MIGRATIONS.filter(m => m.version <= 68));
  db.exec(`
    INSERT INTO devices VALUES('main','counter','Counter','test-hash',1,'{}',10,NULL,20,4);
    INSERT INTO devices VALUES('old','counter','Old','old-hash',0,'{}',10,25,20,3);
    INSERT INTO devices VALUES('k','kitchen','Kitchen','k-hash',0,'{}',10,NULL,20,2);
    INSERT INTO device_events(occurred_at,actor_name,device_id,kind,summary) VALUES(10,'Test','main','joined','Joined');
    INSERT INTO bar_requests VALUES('ref','fp','{}');
  `);
  return db;
}

it("upgrades standalone v68 once, keeps pairing history and serves the pilot APIs with Bar off", async () => {
  const db = standalone();
  const devices = () => db.prepare("SELECT * FROM devices ORDER BY id").all();
  const before = devices();
  migrate(db, MIGRATIONS);
  migrate(db, MIGRATIONS);
  expect(devices()).toEqual(before);
  expect(db.prepare("SELECT id, device_id FROM device_events").all()).toEqual([{ id: 1, device_id: "main" }]);
  expect(db.prepare("SELECT removed_at AS revoked_at FROM devices WHERE id='old'").get()).toEqual({ revoked_at: 25 });
  expect(db.prepare("SELECT * FROM bar_live_ingredients").all()).toEqual([]);
  expect(db.pragma("foreign_key_check")).toEqual([]);
  const app = buildServer({ db, sinkSend: makeFakeSink().send });
  try {
    const { token } = await setupAdmin(app);
    const get = (url: string) => app.inject({ method: "GET", url, headers: auth(token) });
    expect((await get("/api/bar")).statusCode).toBe(409);
    expect((await app.inject({ method: "PATCH", url: "/api/integrations/barBilling", headers: auth(token), payload: { enabled: true } })).statusCode).toBe(200);
    expect((await get("/api/bar")).json()).toMatchObject({ enabled: false, drinks: [], billing: null });
    expect((await get("/api/bar/stock")).json().items).toEqual([]);
    expect((await get("/api/day-close")).statusCode).toBe(200);
    expect(db.prepare("SELECT ref FROM bar_requests").all()).toEqual([{ ref: "ref" }]);
    expect(db.prepare("SELECT * FROM bar_menu_servings").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM bar_servings").all()).toEqual([]);
  } finally { await app.close(); }
});

it.each([
  ["unknown layout", "DROP TABLE bar_requests", /Unrecognized/],
  ["late stock conflict", "CREATE TABLE bar_stock_events(id TEXT)", /already exists/],
] as const)("leaves the original schema intact on %s", (_, sql, error) => {
  const db = standalone();
  db.exec(sql);
  const schema = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
  const before = schema();
  expect(() => migrate(db, MIGRATIONS)).toThrow(error);
  expect(db.pragma("user_version", {simple:true})).toBe(68);
  expect(schema()).toEqual(before);
  expect(db.pragma("foreign_key_check")).toEqual([]);
});
