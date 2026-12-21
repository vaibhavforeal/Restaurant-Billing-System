import type { Migration } from "../migrate.js";

export const barOrders: Migration = {
  version: 67, name: "bar-orders",
  up(db) {
    db.exec(`
      ALTER TABLE bar_settings ADD COLUMN test_orders INTEGER NOT NULL DEFAULT 0 CHECK (test_orders IN (0,1));
      ALTER TABLE bar_menu_servings ADD COLUMN serving_id TEXT;
      UPDATE bar_menu_servings SET serving_id = lower(hex(randomblob(16)));
      CREATE UNIQUE INDEX bar_serving_identity ON bar_menu_servings(serving_id);
      ALTER TABLE order_items ADD COLUMN bar_station_id TEXT REFERENCES kot_stations(id);
      ALTER TABLE order_items ADD COLUMN bar_snapshot TEXT;
      ALTER TABLE kots ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0 CHECK (is_bot IN (0,1));
    `);
  },
};
