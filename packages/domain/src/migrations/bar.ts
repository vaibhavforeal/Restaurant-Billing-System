import type { Migration } from "../migrate.js";

export const bar: Migration = {
  version: 68,
  name: "bar-tabs",
  up(db) {
    // Both previews used bar_servings with different columns. Keep standalone SQL unchanged.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bar_settings'").get() &&
        db.prepare("SELECT 1 FROM pragma_table_info('bar_servings') WHERE name='drink_id'").get())
      db.exec("ALTER TABLE bar_servings RENAME TO bar_menu_servings");
    // The standalone preview created these tables together at version 66.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bar_tabs'").get()) return;
    db.exec(`
      CREATE TABLE bar_products (
        id TEXT PRIMARY KEY REFERENCES stock_items(id), capacity INTEGER NOT NULL CHECK(capacity > 0),
        tax_name TEXT NOT NULL, tax_bp INTEGER NOT NULL CHECK(tax_bp BETWEEN 0 AND 10000)
      );
      CREATE TABLE bar_servings (
        id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES bar_products(id),
        name TEXT NOT NULL, units INTEGER NOT NULL CHECK(units > 0), price INTEGER NOT NULL CHECK(price >= 0),
        UNIQUE(product_id,name)
      );
      CREATE TABLE bar_tabs (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, table_id TEXT REFERENCES dining_tables(id),
        actor TEXT NOT NULL REFERENCES users(id), opened INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','transferring','paid','cancelled')),
        target_order TEXT, bill_id TEXT
      );
      CREATE TABLE bar_lines (
        id TEXT PRIMARY KEY, tab_id TEXT NOT NULL REFERENCES bar_tabs(id), serving_id TEXT NOT NULL REFERENCES bar_servings(id),
        name TEXT NOT NULL, units INTEGER NOT NULL, qty INTEGER NOT NULL, price INTEGER NOT NULL,
        tax_name TEXT NOT NULL, tax_bp INTEGER NOT NULL, move_id TEXT UNIQUE REFERENCES stock_moves(id)
      );
      CREATE INDEX bar_lines_tab ON bar_lines(tab_id);
      CREATE TABLE bar_requests (ref TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE bar_rejections (tab_id TEXT NOT NULL, order_id TEXT NOT NULL, PRIMARY KEY(tab_id,order_id));
      CREATE TABLE bar_transfers (tab_id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), payload TEXT NOT NULL);
      CREATE INDEX bar_transfers_order ON bar_transfers(order_id);
      CREATE TRIGGER bar_keep_transferred_order BEFORE UPDATE OF status ON orders
        WHEN NEW.status='cancelled' AND EXISTS(SELECT 1 FROM bar_transfers WHERE order_id=OLD.id)
        BEGIN SELECT RAISE(ABORT,'Settle the linked bar tab on this order'); END;
    `);
  },
};
