import { expect, it } from "vitest";
import { openDb } from "../db.js";
import { migrate } from "../migrate.js";
import { bar } from "./bar.js";
import { MIGRATIONS } from "./index.js";

it.each(["bar preview", "main"])("upgrades the %s database with both bar and device tables", (source) => {
  const db = openDb(":memory:");
  try {
    if (source === "bar preview") {
      migrate(db, [...MIGRATIONS.filter(m => m.version <= 65), { ...bar, version: 66 }]);
      db.prepare("INSERT INTO bar_requests VALUES (?, ?, ?)").run("ref", "fingerprint", "{}");
      db.prepare("INSERT INTO licensed_devices (id, credential_hash, name, created_at) VALUES (?, ?, ?, ?)").run("pc", "hash", "Counter", 1);
    } else {
      migrate(db, MIGRATIONS.filter(m => m.version <= 67));
    }
    migrate(db, MIGRATIONS);
    expect(db.prepare("SELECT id FROM device_join_codes").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM bar_tabs").all()).toEqual([]);
    if (source === "bar preview") {
      expect(db.prepare("SELECT id FROM devices").all()).toEqual([{ id: "pc" }]);
      expect(db.prepare("SELECT ref FROM bar_requests").all()).toEqual([{ ref: "ref" }]);
    }
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});
