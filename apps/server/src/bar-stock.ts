import { appendStockMove, stockMilli, StockQuantity, type Database, type StockRow } from "@masalapos/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { priorRequest } from "./client-ref.js";
import { httpError } from "./http-error.js";
import { requireModule } from "./modules.js";
import { publishStock, versionCheck } from "./stock.js";
import { businessToday } from "./business-day.js";
import { dayBounds } from "./reports.js";

type Ingredient = { item_id: string; stock_item_id: string; qty_per_sale: number; qty: number };

/** The caller owns the cancellation or bill transaction. Each line uses its
 * original serving, including cocktails whose recipe has since changed. */
function record(db: Database, rows: Ingredient[], reason: "sale" | "wastage", actorId: string, note?: string) {
  const changed = new Set<string>();
  for (const row of rows) {
    const milli = stockMilli(row.qty_per_sale) * row.qty;
    if (!Number.isSafeInteger(milli) || milli <= 0) throw httpError(409, "Invalid saved bar recipe.");
    appendStockMove(db, { stockItemId: row.stock_item_id, delta: -milli / 1000, reason,
      orderItemId: row.item_id, actorId, note: note ?? null });
    changed.add(row.stock_item_id);
  }
  return [...changed];
}

export function consumeBarStock(db: Database, orderId: string, actorId: string) {
  const rows = db.prepare("SELECT * FROM bar_live_ingredients WHERE order_id = ? AND status = 'sent'").all(orderId) as Ingredient[];
  return record(db, rows, "sale", actorId);
}

export function cancelBarStock(db: Database, itemId: string, actorId: string, canWaste: boolean,
  disposition: "unpoured" | "wasted" | undefined, reason: string) {
  const rows = db.prepare("SELECT * FROM bar_live_ingredients WHERE item_id = ?").all(itemId) as Ingredient[];
  if (!rows.length) return [];
  if (!disposition) throw httpError(400, "Choose unpoured or discarded for this drink.");
  if (disposition === "wasted" && !canWaste) throw httpError(403, "A stock manager must record discarded pours.");
  db.prepare("UPDATE order_items SET bar_disposition = ? WHERE id = ?").run(disposition, itemId);
  return disposition === "wasted" ? record(db, rows, "wastage", actorId, reason) : [];
}

export function hasOpenPours(db: Database, stockId: string) {
  return !!db.prepare(`SELECT 1 FROM bar_live_ingredients i JOIN orders o ON o.id = i.order_id
    WHERE i.stock_item_id = ? AND o.status = 'open' AND i.status = 'sent' LIMIT 1`).get(stockId);
}

const event = z.object({
  clientRef: z.string().min(8).max(64), expectedVersion: z.number().int().nonnegative(),
  note: z.string().trim().min(1).max(160), quantity: StockQuantity.refine(n => n >= 0),
  orderItemId: z.string().min(1).optional(),
}).strict();

export function registerBarStock(app: FastifyInstance) {
  const db = app.db;
  const read = [app.requirePermission("stock.read"), requireModule(app, "barBilling")];
  const manage = [app.requirePermission("stock.manage"), requireModule(app, "barBilling")];

  app.get("/api/bar/stock", { preHandler: read }, async () => {
    const date = businessToday(db);
    const bounds = dayBounds(db, date);
    const items = db.prepare(`WITH pours AS (
      SELECT i.stock_item_id, SUM(i.qty * i.qty_per_sale) AS open_qty FROM bar_live_ingredients i
      JOIN orders o ON o.id = i.order_id WHERE o.status = 'open' AND i.status = 'sent' GROUP BY i.stock_item_id
    ), movements AS (
      SELECT m.stock_item_id,
        SUM(CASE WHEN m.reason = 'sale' AND oi.bar_station_id IS NOT NULL THEN -m.delta ELSE 0 END) AS sold,
        SUM(CASE WHEN m.reason = 'wastage' THEN -m.delta ELSE 0 END) AS waste,
        SUM(CASE WHEN m.reason = 'purchase' THEN m.delta ELSE 0 END) AS received,
        SUM(CASE WHEN e.kind = 'return' THEN m.delta ELSE 0 END) AS returned
      FROM stock_moves m LEFT JOIN order_items oi ON oi.id = m.order_item_id
      LEFT JOIN bar_stock_events e ON e.move_id = m.id
      WHERE m.created_at >= ? AND m.created_at < ? GROUP BY m.stock_item_id
    ), linked AS (
      SELECT stock_item_id FROM bar_drinks UNION
      SELECT json_extract(j.value, '$.stockItemId') FROM bar_menu_servings s, json_each(s.recipe_json) j UNION
      SELECT stock_item_id FROM pours UNION
      SELECT stock_item_id FROM movements WHERE sold > 0 OR returned > 0 UNION
      SELECT m.stock_item_id FROM stock_moves m JOIN order_items i ON i.id = m.order_item_id
        WHERE i.bar_station_id IS NOT NULL AND m.created_at >= ? AND m.created_at < ?
    )
    SELECT s.id, s.name, s.unit, s.version, s.qty, ROUND(COALESCE(p.open_qty,0),3) AS openQty,
      ROUND(s.qty - COALESCE(p.open_qty,0),3) AS expected,
      ROUND(COALESCE(m.sold,0),3) AS sold, ROUND(COALESCE(m.waste,0),3) AS waste,
      ROUND(COALESCE(m.received,0),3) AS received, ROUND(COALESCE(m.returned,0),3) AS returned
    FROM stock_items s JOIN linked l ON l.stock_item_id = s.id LEFT JOIN pours p ON p.stock_item_id = s.id
    LEFT JOIN movements m ON m.stock_item_id = s.id WHERE s.is_active = 1 ORDER BY s.name COLLATE NOCASE`).all(...bounds, ...bounds);
    const counts = db.prepare(`SELECT s.name, s.unit, e.previous_qty AS previous, e.quantity, e.note, u.name AS actor,
      e.created_at AS at FROM bar_stock_events e JOIN stock_items s ON s.id = e.stock_item_id JOIN users u ON u.id = e.actor_id
      WHERE e.kind = 'count' AND e.created_at >= ? AND e.created_at < ? ORDER BY e.created_at DESC`).all(...bounds);
    return { date, items, counts };
  });

  // Only actual, single-stock sales can be physically returned. A refund or a void on its own never changes stock.
  app.get("/api/bar/returns", { preHandler: manage }, async req => {
    const { invoice } = z.object({ invoice: z.string().trim().min(1).max(100) }).parse(req.query);
    const lines = db.prepare(`SELECT i.id AS orderItemId, i.name_snapshot AS name, s.id AS stockItemId, s.version, s.unit,
      -m.delta / i.qty AS perServing, i.qty - COALESCE((SELECT SUM(e.quantity) FROM bar_stock_events e
        WHERE e.order_item_id = i.id AND e.kind = 'return'),0) AS remaining
      FROM bills b JOIN order_items i ON i.order_id = b.order_id JOIN stock_moves m ON m.order_item_id = i.id
      JOIN stock_items s ON s.id = m.stock_item_id
      WHERE b.invoice_no = ? AND i.bar_station_id IS NOT NULL AND m.reason = 'sale'
        AND json_extract(i.bar_snapshot, '$.sealed') = 1 AND json_extract(i.bar_snapshot, '$.recipe') IS NULL AND s.is_active = 1`).all(invoice);
    return { lines };
  });

  app.post("/api/bar/stock/:id", { preHandler: manage }, async req => {
    const { id } = req.params as { id: string };
    const body = event.parse(req.body);
    const request = JSON.stringify({ id, actor: req.user.id, ...body });
    const changed = db.transaction(() => {
      if (priorRequest(db, "bar_stock_events", body.clientRef, request, "Stock request already used.")) return false;
      const stock = db.prepare("SELECT * FROM stock_items WHERE id = ? AND is_active = 1").get(id) as StockRow | undefined;
      if (!stock) throw httpError(404, "Active stock item not found.");
      versionCheck(stock.version, body.expectedVersion);
      const kind = body.orderItemId ? "return" : "count";
      let delta = stockMilli(body.quantity) - stockMilli(stock.qty);
      if (body.orderItemId) {
        const sale = db.prepare(`SELECT i.qty, m.delta, COALESCE((SELECT SUM(e.quantity) FROM bar_stock_events e
            WHERE e.order_item_id = i.id AND e.kind = 'return'),0) AS returned
          FROM stock_moves m JOIN order_items i ON i.id = m.order_item_id JOIN bills b ON b.order_id = i.order_id
          WHERE i.id = ? AND i.bar_station_id IS NOT NULL AND json_extract(i.bar_snapshot, '$.sealed') = 1 AND json_extract(i.bar_snapshot, '$.recipe') IS NULL
            AND m.stock_item_id = ? AND m.reason = 'sale'`).get(body.orderItemId, id) as { qty: number; delta: number; returned: number } | undefined;
        if (!sale || !Number.isInteger(body.quantity) || body.quantity < 1 || body.quantity > sale.qty - sale.returned)
          throw httpError(409, "Choose whole, unreturned servings from the original invoice.");
        delta = -stockMilli(sale.delta) / sale.qty * body.quantity;
      } else {
        if (stock.unit === "pcs" && !Number.isInteger(body.quantity)) throw httpError(400, "Count whole pieces.");
        if (hasOpenPours(db, id)) throw httpError(409, "Bill or cancel open pours before recording a physical count.");
      }
      try { stockMilli(delta / 1000); stockMilli((stockMilli(stock.qty) + delta) / 1000); }
      catch { throw httpError(400, "Stock quantity outside the supported range."); }
      const moveId = delta ? appendStockMove(db, { stockItemId: id, delta: delta / 1000, reason: "adjustment",
        actorId: req.user.id, note: (kind === "return" ? "Sealed return: " : "Bar count: ") + body.note,
        orderItemId: body.orderItemId ?? null }) : null;
      db.prepare(`INSERT INTO bar_stock_events (client_ref, request_json, stock_item_id, kind, order_item_id, quantity,
        previous_qty, move_id, note, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(body.clientRef, request, id, kind, body.orderItemId ?? null, body.quantity, stock.qty, moveId, body.note, req.user.id, Date.now());
      return true;
    })();
    if (changed) publishStock(app, [id]);
    return { saved: true };
  });
}
