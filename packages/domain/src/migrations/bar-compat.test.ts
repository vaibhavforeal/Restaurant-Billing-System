import { expect, it } from "vitest";
import { openDb } from "../db.js";
import { migrate } from "../migrate.js";
import { MIGRATIONS } from "./index.js";
import { barMenu } from "./bar-menu.js";
import { barOrders } from "./bar-orders.js";
import { barBilling } from "./bar-billing.js";
import { barStock } from "./bar-stock.js";
import { barRegulations } from "./bar-regulations.js";

it.each([66, 67, 68, 69, 70])("preserves an integrated pilot v%i menu and device on upgrade", version => {
  const db = openDb(":memory:");
  try {
    migrate(db, MIGRATIONS.filter(m => m.version <= 65));
    db.exec("INSERT INTO licensed_devices(id, name, credential_hash, created_at) VALUES('pc','Till','hash',1)");
    migrate(db, [barMenu, barOrders, barBilling, barStock, barRegulations].filter(m => m.version <= version));
    // The pilot used the name now owned by the standalone checkout.
    db.exec(`ALTER TABLE bar_menu_servings RENAME TO bar_servings;
      UPDATE bar_settings SET revision=12;
      INSERT INTO stock_items(id,name,unit) VALUES('bottle','Bottle','ml');
      INSERT INTO bar_drinks VALUES('drink','Test drink','Test','test','bottle');
      INSERT INTO bar_servings(drink_id,name,volume_ml,price_paise,qty_per_sale)
        VALUES('drink','Small',30,12500,30);`);
    if (version >= 67) db.exec("UPDATE bar_servings SET serving_id='small'");
    migrate(db, MIGRATIONS);
    migrate(db, MIGRATIONS);
    expect(db.prepare("SELECT * FROM bar_menu_servings").get()).toMatchObject({
      drink_id: "drink", name: "Small", price_paise: 12500, serving_id: version >= 67 ? "small" : expect.any(String),
    });
    expect(db.prepare("SELECT revision FROM bar_settings").get()).toEqual({revision: 12});
    expect(db.prepare("SELECT * FROM bar_servings").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM devices").all()).toEqual([{id: "pc"}]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});

it("preserves both serving tables when the pilot used the standalone device compatibility view", () => {
  const db = openDb(":memory:");
  try {
    migrate(db, MIGRATIONS.filter(m => m.version <= 68));
    db.exec(`ALTER TABLE bar_servings RENAME TO legacy_bar_servings;
      CREATE VIEW licensed_devices AS SELECT id, name FROM devices;
      INSERT INTO bar_requests VALUES('existing','fp','{}');`);
    for (const step of [barMenu, barOrders, barBilling, barStock, barRegulations]) step.up(db);
    db.exec("ALTER TABLE bar_menu_servings RENAME TO bar_servings; PRAGMA user_version=70");
    migrate(db, MIGRATIONS);
    expect(db.prepare("SELECT ref FROM bar_requests").get()).toEqual({ref:"existing"});
    expect(db.prepare("SELECT product_id FROM bar_servings").all()).toEqual([]);
    expect(db.prepare("SELECT drink_id FROM bar_menu_servings").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});
