import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, MIGRATIONS, migrate } from "@masalapos/domain";
import { upgradeForkFlow } from "./upgrade-forkflow.js";
import { lockDataDirectory } from "../apps/server/src/data-lock.js";

const root = mkdtempSync(join(tmpdir(), "forkflow-test-"));
const original = join(root, "forkflow.db");
const next = root + "-new";
const identity = JSON.stringify({ installationId: "f59a34d1-bcbf-4a94-814d-d854e46b551d" });
afterEach(() => {
  for (const dir of [root, next]) rmSync(dir, { recursive: true, force: true });
});

it("upgrades a populated 0.7 store on a copy and refuses live or existing destinations", async () => {
  writeFileSync(join(root, "installation.json"), identity);
  const old = openDb(original);
  try {
    old.exec(readFileSync(new URL("./fixtures/forkflow-v25.sql", import.meta.url), "utf8"));
    old.exec(`
      INSERT INTO users(id,name,pin_hash,role,created_at) VALUES ('owner','Asha K','hash','admin',1);
      INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES ('old','owner',1,2);
      INSERT INTO categories(id,name) VALUES ('food','Food');
      INSERT INTO orders(id,client_ref,type,status,opened_by,opened_at) VALUES ('o1','ref','parcel','settled','owner',1);
      INSERT INTO bills(id,bill_no,order_id,subtotal_paise,cgst_paise,sgst_paise,total_paise,status,created_at,created_by)
        VALUES ('b1',123,'o1',10000,250,250,10500,'paid',2,'owner');
      INSERT INTO payments(id,bill_id,mode,amount_paise,created_at) VALUES ('p1','b1','cash',10500,3);
      UPDATE sequences SET value=123 WHERE name='bill_no';
      UPDATE license_state SET envelope='original',revision=2;
      INSERT INTO licensed_devices(id,credential_hash,name,created_at) VALUES ('counter','devicehash','Counter',1);
    `);
    const release = await lockDataDirectory(root, "forkflow");
    try {
      await expect(upgradeForkFlow(root, next)).rejects.toThrow();
    } finally {
      await release();
    }
    old.pragma("user_version=24");
    await expect(upgradeForkFlow(root, next)).rejects.toThrow("Unsupported");
    expect(existsSync(next)).toBe(false);
    old.pragma("user_version=25");
    await upgradeForkFlow(root, next);
    expect(old.pragma("user_version", { simple: true })).toBe(25);
    expect(old.prepare("SELECT token FROM sessions").get()).toEqual({ token: "old" });
  } finally {
    old.close();
  }
  await expect(upgradeForkFlow(root, next)).rejects.toThrow("already exists");
  expect(readFileSync(join(next, "installation.json"), "utf8")).toBe(identity);
  const db = openDb(join(next, "masalapos.db"));
  try {
    expect(db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.at(-1)!.version);
    migrate(db, MIGRATIONS);
    expect(db.prepare("SELECT username,password_hash FROM users").get()).toEqual({ username: "ashak", password_hash: "hash" });
    expect(db.prepare("SELECT * FROM sessions").all()).toHaveLength(0);
    expect(db.prepare("SELECT name FROM categories WHERE id='food'").get()).toEqual({ name: "Food" });
    expect(db.prepare("SELECT value FROM sequences WHERE name='bill_no'").get()).toEqual({ value: 123 });
    expect(db.prepare("SELECT amount_paise FROM payments JOIN bills ON bills.id=payments.bill_id WHERE bill_no=123").get())
      .toEqual({ amount_paise: 10500 });
    expect(db.prepare("SELECT envelope,revision FROM license_state").get()).toEqual({ envelope: "original", revision: 2 });
    expect(db.prepare("SELECT id FROM devices WHERE id='counter'").get()).toBeTruthy();
  } finally {
    db.close();
  }
});
