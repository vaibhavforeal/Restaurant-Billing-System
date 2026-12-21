import type { Migration } from "../migrate.js";

export const barMenu: Migration = {
  version: 66, name: "bar-menu",
  up(db) {
    db.exec(`
      CREATE TABLE bar_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
        station_id TEXT REFERENCES kot_stations(id),
        revision INTEGER NOT NULL DEFAULT 0,
        CHECK (enabled = 0 OR station_id IS NOT NULL)
      );
      INSERT INTO bar_settings (id) VALUES (1);
      -- Drafts are deliberately outside the saleable product and guest catalogues.
      CREATE TABLE bar_drinks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        category TEXT NOT NULL,
        tax_profile TEXT NOT NULL,
        stock_item_id TEXT NOT NULL REFERENCES stock_items(id)
      );
      CREATE TABLE bar_menu_servings (
        drink_id TEXT NOT NULL REFERENCES bar_drinks(id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
        price_paise INTEGER NOT NULL CHECK (price_paise > 0),
        qty_per_sale REAL NOT NULL CHECK (qty_per_sale > 0),
        PRIMARY KEY (drink_id, name)
      );
    `);
  },
};
