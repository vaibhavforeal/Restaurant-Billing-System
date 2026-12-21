import type { Migration } from "../migrate.js";

export const barStock: Migration = {
  version: 69, name: "bar-stock",
  up(db) {
    db.exec(`
      ALTER TABLE bar_menu_servings ADD COLUMN recipe_json TEXT;
      ALTER TABLE bar_menu_servings ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1));
      ALTER TABLE order_items ADD COLUMN bar_disposition TEXT CHECK(bar_disposition IN ('unpoured','wasted'));
      CREATE INDEX open_bar_items ON order_items(order_id, status) WHERE bar_station_id IS NOT NULL;
      -- A saved live serving owns its recipe. Phase 3 orders only have the single stock link.
      CREATE VIEW bar_live_ingredients AS
        SELECT i.id AS item_id, i.order_id, i.status, i.qty,
          json_extract(j.value, '$.stockItemId') AS stock_item_id,
          json_extract(j.value, '$.qtyPerSale') AS qty_per_sale
        FROM order_items i JOIN json_each(COALESCE(json_extract(i.bar_snapshot, '$.recipe'),
          json_array(json(i.bar_snapshot)))) j
        WHERE i.bar_station_id IS NOT NULL AND json_extract(i.bar_snapshot, '$.policy') IS NOT NULL;
      CREATE TABLE bar_stock_events (
        client_ref TEXT PRIMARY KEY, request_json TEXT NOT NULL, stock_item_id TEXT NOT NULL REFERENCES stock_items(id),
        kind TEXT NOT NULL CHECK(kind IN ('count','return')), order_item_id TEXT REFERENCES order_items(id),
        quantity REAL NOT NULL, previous_qty REAL NOT NULL, move_id TEXT REFERENCES stock_moves(id),
        note TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX bar_event_move ON bar_stock_events(move_id) WHERE move_id IS NOT NULL;
      CREATE INDEX bar_returns_by_line ON bar_stock_events(order_item_id);
      CREATE INDEX bar_counts_by_stock ON bar_stock_events(stock_item_id, created_at);
    `);
  },
};
