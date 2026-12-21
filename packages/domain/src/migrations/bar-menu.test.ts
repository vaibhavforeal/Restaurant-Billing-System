import { expect, it } from "vitest";
import { openDb } from "../db.js";
import { migrate } from "../migrate.js";
import { MIGRATIONS } from "./index.js";

it("upgrades an existing menu with Bar off and retains products and variant pricing", () => {
  const db = openDb(":memory:");
  try {
    migrate(db, MIGRATIONS.filter(m => m.version < 66));
    db.exec(`
      INSERT INTO categories (id, name) VALUES ('c', 'Drinks');
      INSERT INTO products (id, category_id, name, price_paise, created_at) VALUES ('p', 'c', 'Lassi', 6000, 0);
      INSERT INTO variants (id, product_id, name, price_paise) VALUES ('v', 'p', 'Large', 8500);
    `);
    const menu = () => db.prepare("SELECT * FROM products p JOIN variants v ON v.product_id = p.id").all();
    const before = menu();
    migrate(db, MIGRATIONS);
    expect(menu()).toEqual(before);
    expect(db.prepare("SELECT id, enabled, station_id, revision FROM bar_settings").all()).toEqual([{ id: 1, enabled: 0, station_id: null, revision: 0 }]);
    expect(db.prepare("SELECT * FROM bar_drinks").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
});
