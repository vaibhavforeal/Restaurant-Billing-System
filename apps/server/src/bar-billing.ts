import { z } from "zod";
import { uuidv7, type Database } from "@masalapos/domain";
import { httpError } from "./http-error.js";

export const barLine = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(250),
  qty: z.int().min(1).max(1000),
  price: z.int().min(0).max(1_000_000),
  tax_name: z.string().min(1).max(60),
  tax_bp: z.int().min(0).max(10000),
});
export const transferSchema = z.object({
  tabId: z.uuid(),
  orderId: z.uuid(),
  lines: z.array(barLine).min(1).max(1000),
});
export type BarLine = z.infer<typeof barLine>;

export function barAmounts(line: BarLine) {
  const net = line.qty * line.price;
  const tax = Math.round((net * line.tax_bp) / 10000);
  return { net, tax, gross: net + tax };
}

export function attachedBarLines(db: Database, orderId: string): BarLine[] {
  const rows = db
    .prepare("SELECT payload FROM bar_transfers WHERE order_id=? ORDER BY tab_id")
    .all(orderId) as { payload: string }[];
  return rows.flatMap((row) => transferSchema.parse(JSON.parse(row.payload)).lines);
}

// Insert after food reports are frozen. Food discounts, packaging, GST and stock do not apply to imported drinks.
export function recordBilledDrinks(db: Database, billId: string, orderId: string, lines: BarLine[]) {
  if (!lines.length) return;
  db.prepare(
    "INSERT OR IGNORE INTO categories(id,name,is_active) VALUES ('bar-drinks','Bar drinks',0)",
  ).run();
  db.prepare(
    "INSERT OR IGNORE INTO products(id,category_id,name,price_paise,is_active,created_at) VALUES('bar-serving','bar-drinks','Bar serving',0,0,?)",
  ).run(Date.now());
  const item =
    db.prepare(`INSERT INTO order_items(id,order_id,product_id,name_snapshot,price_paise_snapshot,gst_rate_snapshot,qty,status)
    VALUES(?,?,'bar-serving',?,?,0,?,'sent')`);
  const report =
    db.prepare(`INSERT INTO bill_report_lines(bill_id,order_item_id,product_id,name,category_id,category_name,
    qty,subtotal_paise,discount_paise,taxable_paise,cgst_paise,sgst_paise,rounding_paise,total_paise)
    VALUES(?,?,'bar-serving',?,'bar-drinks','Bar drinks',?,?,0,?,0,0,0,?)`);
  for (const line of lines) {
    const { net, gross } = barAmounts(line);
    item.run(line.id, orderId, line.name, line.price, line.qty);
    report.run(billId, line.id, line.name, line.qty, net, net, gross);
  }
}

export function acceptTransfer(db: Database, payload: z.infer<typeof transferSchema>) {
  const json = JSON.stringify(payload);
  const prior = db.prepare("SELECT payload FROM bar_transfers WHERE tab_id=?").get(payload.tabId) as
    | { payload: string }
    | undefined;
  if (prior) {
    if (prior.payload !== json) throw httpError(409, "This bar tab is already linked to another checkout");
    return;
  }
  const order = db.prepare("SELECT type,status FROM orders WHERE id=?").get(payload.orderId) as
    | { type: string; status: string }
    | undefined;
  if (!order || order.status !== "open" || order.type === "zomato")
    throw httpError(409, "Choose an open local restaurant order");
  const combined = [...attachedBarLines(db, payload.orderId), ...payload.lines];
  if (new Set(combined.map((line) => line.id)).size !== combined.length)
    throw httpError(409, "This order already contains one of the transferred lines");
  if (combined.reduce((sum, line) => sum + barAmounts(line).gross, 0) > 1_000_000_000)
    throw httpError(409, "Linked tabs exceed the supported bill amount");
  db.prepare("INSERT INTO bar_transfers(tab_id,order_id,payload) VALUES(?,?,?)").run(
    payload.tabId,
    payload.orderId,
    json,
  );
}

export function localBarOrder(db: Database, actor: string, tabName: string) {
  const id = uuidv7();
  db.prepare(
    "INSERT INTO orders(id,client_ref,type,opened_by,opened_at,order_type_name) VALUES(?,?,'parcel',?,?,?)",
  ).run(id, uuidv7(), actor, Date.now(), tabName);
  return id;
}
