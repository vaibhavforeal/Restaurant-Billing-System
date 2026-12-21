import type { FastifyInstance } from "fastify";
import { type Database } from "@masalapos/domain";
import { barReport } from "./bar-report.js";
import { userCan } from "./auth.js";
import { moduleActive } from "./modules.js";
import { z } from "zod";
import { httpError } from "./http-error.js";
import { businessBounds, businessToday, dayStartHour } from "./business-day.js";

interface ModeAmount { mode: string; amountPaise: number }

/**
 * SQL for a bill (`b`, with its order `o`) issued while the restaurant charged no GST. Zomato bills also record
 * `gstMode: none` but are section 9(5) supplies with their own report line, so they are not counted here.
 */
const NO_GST_BILL = "(o.type <> 'zomato' AND COALESCE(json_extract(b.receipt_json, '$.gstMode'), 'included') = 'none')";

/** The server-local start and end (ms) of a `YYYY-MM-DD` business date, which starts at the restaurant's day-start hour. */
export function dayBounds(db: Database, date: string): [number, number] {
  return businessBounds(date, dayStartHour(db));
}

export function registerReports(app: FastifyInstance) {
  app.get("/api/reports/day-end", { preHandler: app.requirePermission("reports.read") }, async (req) => {
    const { date } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    return { report: dayEndReport(app.db, date ?? businessToday(app.db), userCan(req.user, "stock.read") && moduleActive(app.db, "inventory")) };
  });
}

/** The day-end / GST report for one business date. Shared by the report screen and day close, which saves it. */
export function dayEndReport(db: Database, date: string, includeStock = false) {
  const bounds = dayBounds(db, date);
  // Gross figures are every bill issued this day (void ones too) and every payment received; voids and refunds
  // are credit notes subtracted on their own date, so a closed day never changes. One read transaction keeps
  // every section on the same snapshot.
  return db.transaction(() => {
    const sales = db.prepare(`SELECT COUNT(*) AS billCount, COALESCE(SUM(subtotal_paise),0) AS subtotalPaise,
      COALESCE(SUM(discount_paise),0) AS discountPaise, COALESCE(SUM(offer_discount_paise),0) AS offerDiscountPaise, COALESCE(SUM(charges_paise),0) AS chargesPaise, COALESCE(SUM(cgst_paise),0) AS cgstPaise,
      COALESCE(SUM(sgst_paise),0) AS sgstPaise, COALESCE(SUM(rounding_paise),0) AS roundingPaise,
      COALESCE(SUM(total_paise),0) AS totalPaise,
      COALESCE(SUM(CASE WHEN status = 'unpaid' THEN total_paise ELSE 0 END),0) AS outstandingPaise
      FROM bills WHERE created_at >= ? AND created_at < ?`).get(...bounds) as { cgstPaise: number; sgstPaise: number; totalPaise: number };
    // Zomato bills are supplies under section 9(5): Zomato pays their GST, so they are not the restaurant's own
    // taxable value. They stay out of the GST breakdown (and so net taxable) and are reported as one figure.
    // Bills issued while the restaurant charged no GST carry no tax either: they are reported as sales without GST.
    const alcohol = db.prepare(`SELECT SUM(base) AS basePaise, SUM(tax) AS taxPaise, SUM(credit) AS creditBasePaise,
      SUM(reversed) AS creditTaxPaise FROM (
        SELECT l.taxable_paise AS base, l.alcohol_tax_paise AS tax, 0 AS credit, 0 AS reversed
        FROM bill_report_lines l JOIN bills b ON b.id = l.bill_id
        WHERE b.created_at >= ? AND b.created_at < ? AND l.alcohol_tax_paise IS NOT NULL
        UNION ALL
        SELECT 0, 0, l.taxable_paise, l.alcohol_tax_paise FROM credit_note_lines l JOIN credit_notes c ON c.id = l.credit_note_id
        WHERE c.created_at >= ? AND c.created_at < ? AND l.alcohol_tax_paise IS NOT NULL
      )`).get(...bounds, ...bounds) as { basePaise: number | null; taxPaise: number; creditBasePaise: number; creditTaxPaise: number };
    const taxes = db.prepare(`SELECT t.gst_rate AS gstRate, SUM(t.taxable_paise) AS taxablePaise,
      SUM(t.cgst_paise) AS cgstPaise, SUM(t.sgst_paise) AS sgstPaise FROM bill_taxes t JOIN bills b ON b.id = t.bill_id
      JOIN orders o ON o.id = b.order_id
      WHERE b.created_at >= ? AND b.created_at < ? AND o.type <> 'zomato' AND NOT ${NO_GST_BILL} GROUP BY t.gst_rate ORDER BY t.gst_rate`).all(...bounds) as Array<{ taxablePaise: number }>;
    const noGstSalesPaise = (db.prepare(`SELECT COALESCE(SUM(b.total_paise),0) AS valuePaise FROM bills b JOIN orders o ON o.id = b.order_id
      WHERE ${NO_GST_BILL} AND b.created_at >= ? AND b.created_at < ?`).get(...bounds) as { valuePaise: number }).valuePaise;
    const zomatoSuppliesPaise = (db.prepare(`SELECT COALESCE(SUM(b.total_paise),0) AS valuePaise FROM bills b JOIN orders o ON o.id = b.order_id
      WHERE o.type = 'zomato' AND b.created_at >= ? AND b.created_at < ?`).get(...bounds) as { valuePaise: number }).valuePaise;
    // A `zomato` payment is a receivable from Zomato, not money in the drawer: it is reported on its own line and
    // kept out of every cash, UPI and card figure.
    const payments = db.prepare(`SELECT mode, SUM(amount_paise) AS amountPaise FROM payments
      WHERE created_at >= ? AND created_at < ? AND mode <> 'zomato' GROUP BY mode ORDER BY mode`).all(...bounds) as ModeAmount[];
    const zomatoReceivablePaise = (db.prepare("SELECT COALESCE(SUM(amount_paise),0) AS amountPaise FROM payments WHERE mode = 'zomato' AND created_at >= ? AND created_at < ?")
      .get(...bounds) as { amountPaise: number }).amountPaise;
    // Credit notes on a no-GST bill reduce the total only: they have no taxable value or tax to give back.
    const credit = db.prepare(`SELECT COUNT(*) AS count,
      COALESCE(SUM(CASE WHEN NOT ${NO_GST_BILL} THEN c.taxable_paise - COALESCE((SELECT SUM(l.taxable_paise) FROM credit_note_lines l WHERE l.credit_note_id = c.id AND l.alcohol_tax_paise IS NOT NULL), 0) ELSE 0 END),0) AS taxablePaise,
      COALESCE(SUM(CASE WHEN NOT ${NO_GST_BILL} THEN c.cgst_paise ELSE 0 END),0) AS cgstPaise,
      COALESCE(SUM(CASE WHEN NOT ${NO_GST_BILL} THEN c.sgst_paise ELSE 0 END),0) AS sgstPaise, COALESCE(SUM(c.total_paise),0) AS totalPaise
      FROM credit_notes c JOIN bills b ON b.id = c.bill_id JOIN orders o ON o.id = b.order_id
      WHERE c.created_at >= ? AND c.created_at < ?`).get(...bounds) as { count: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number };
    const creditTaxes = db.prepare(`SELECT t.gst_rate AS gstRate, SUM(t.taxable_paise) AS taxablePaise,
      SUM(t.cgst_paise) AS cgstPaise, SUM(t.sgst_paise) AS sgstPaise FROM credit_note_taxes t JOIN credit_notes c ON c.id = t.credit_note_id
      JOIN bills b ON b.id = c.bill_id JOIN orders o ON o.id = b.order_id
      WHERE c.created_at >= ? AND c.created_at < ? AND NOT ${NO_GST_BILL} GROUP BY t.gst_rate ORDER BY t.gst_rate`).all(...bounds);
    const refunds = db.prepare(`SELECT mode, SUM(amount_paise) AS amountPaise FROM refund_payments
      WHERE created_at >= ? AND created_at < ? GROUP BY mode ORDER BY mode`).all(...bounds) as ModeAmount[];
    const cancellations = db.prepare("SELECT COUNT(*) AS orderCount FROM orders WHERE status = 'cancelled' AND merged_into IS NULL AND closed_at >= ? AND closed_at < ?").get(...bounds);
    const grossTaxable = taxes.reduce((sum, t) => sum + t.taxablePaise, 0);
    const net = { totalPaise: sales.totalPaise - credit.totalPaise, taxablePaise: grossTaxable - credit.taxablePaise,
      cgstPaise: sales.cgstPaise - credit.cgstPaise, sgstPaise: sales.sgstPaise - credit.sgstPaise };
    const netByMode = new Map<string, number>();
    for (const p of payments) netByMode.set(p.mode, (netByMode.get(p.mode) ?? 0) + p.amountPaise);
    for (const r of refunds) netByMode.set(r.mode, (netByMode.get(r.mode) ?? 0) - r.amountPaise);
    const netPayments = [...netByMode].sort(([a], [b]) => a.localeCompare(b)).map(([mode, amountPaise]) => ({ mode, amountPaise }));
    const bar = barReport(db, bounds, includeStock);
    return { date, ...(bar ? { bar } : {}), ...(alcohol.basePaise === null ? {} : { alcohol }), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, sales, taxes, payments, cancellations,
      creditNotes: { ...credit, taxes: creditTaxes }, refunds, net, netPayments, noGstSalesPaise, zomatoReceivablePaise, zomatoSuppliesPaise };
  })();
}
