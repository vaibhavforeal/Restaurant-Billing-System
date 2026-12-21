import { nextSplitLabel, uuidv7 } from "@masalapos/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { priorRequest } from "./client-ref.js";
import { httpError } from "./http-error.js";
import { loadOrderJson, type OrderRow } from "./mappers.js";

// Keep each invoice on its own order so settlement, stock, reprints and credits
// go through the regular bill pipeline exactly once per order.
export function registerBarInvoices(app: FastifyInstance) {
  const db = app.db;
  app.post("/api/orders/:id/separate-alcohol", {
    preHandler: [app.requirePermission("orders.create"), app.requirePermission("orders.update")],
  }, async req => {
    const { id } = req.params as { id: string };
    const { clientRef, itemIds } = z.object({ clientRef: z.uuid(), itemIds: z.array(z.uuid()).min(1) }).strict().parse(req.body);
    const fingerprint = JSON.stringify({ separateAlcohol: id, actor: req.user.id, itemIds: itemIds.sort() });
    const targetId = db.transaction(() => {
      const previous = priorRequest<{ target_order_id: string }>(db, "order_item_transfers", clientRef, fingerprint,
        "This transfer reference was already used.", "target_order_id");
      if (previous) return previous.target_order_id;
      const source = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
      if (!source?.table_id || source.type !== "dine_in" || source.status !== "open" || source.merged_into ||
          db.prepare("SELECT 1 FROM bills WHERE order_id = ?").get(id))
        throw httpError(409, "Choose an open dine-in tab without a bill.");
      const active = loadOrderJson(db, id)!.items.filter(i => i.status !== "cancelled");
      const drinks = active.filter(i => i.alcohol && i.barPolicy?.separateInvoices);
      if (!active.some(i => !i.alcohol) || active.some(i => i.bar && !i.barPolicy) ||
          JSON.stringify(drinks.map(i => i.id).sort()) !== JSON.stringify(itemIds))
        throw httpError(409, "The tab changed. Refresh before separating alcohol.");
      if (drinks.some(i => i.status !== "sent" || !i.kotId))
        throw httpError(409, "Send all alcohol tickets before separating the invoices.");
      const label = nextSplitLabel(db, source.table_id);
      if (!label) throw httpError(409, "This table has no more splits available.");
      const target = uuidv7(), now = Date.now();
      db.prepare(`INSERT INTO orders (id, client_ref, type, table_id, split_label, opened_by, opened_at, price_tier,
        captain_id, captain_name, sold_by_id, sold_by_name, customer_id)
        VALUES (?, ?, 'dine_in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(target, uuidv7(), source.table_id, label, req.user.id, now, source.price_tier, source.captain_id,
          source.captain_name, source.sold_by_id, source.sold_by_name, source.customer_id);
      // Dispatch keeps these tickets separate even when mixers use the same printer.
      // Move cancelled portions with their original ticket for audit and reprints.
      const selected = new Set(itemIds);
      for (const ticket of new Set(drinks.map(i => i.kotId!))) {
        if (active.some(i => i.kotId === ticket && !selected.has(i.id)) ||
            !db.prepare("UPDATE kots SET order_id = ? WHERE id = ? AND order_id = ? AND live_bar = 1").run(target, ticket, id).changes)
          throw httpError(409, "Cannot separate a shared or changed ticket.");
        db.prepare("UPDATE order_items SET order_id = ? WHERE order_id = ? AND kot_id = ?").run(target, id, ticket);
      }
      db.prepare("INSERT INTO order_item_transfers (client_ref, request_json, order_id, target_order_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(clientRef, fingerprint, id, target, req.user.id, now);
      return target;
    })();
    const order = loadOrderJson(db, id)!, alcoholOrder = loadOrderJson(db, targetId)!;
    for (const current of [order, alcoholOrder]) app.broadcast("order.updated", { order: current });
    app.broadcast("table.changed", { tableId: order.tableId });
    return { order, alcoholOrder };
  });
}
