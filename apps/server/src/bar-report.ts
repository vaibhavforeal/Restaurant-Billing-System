import type { BarReport, Database } from "@masalapos/domain";

export function hasBarHistory(db: Database) {
  return !!db.prepare("SELECT 1 FROM order_items WHERE bar_station_id IS NOT NULL LIMIT 1").get();
}

/** Called inside the report transaction. Use original line snapshots even after bar service is disabled. */
export function barReport(db: Database, bounds: [number, number], includeStock: boolean): BarReport | undefined {
  if (!hasBarHistory(db)) return;
  const tabs = db.prepare(`SELECT COUNT(DISTINCT CASE WHEN o.status='open' THEN o.id END) AS openTabs,
      COALESCE(SUM(CASE WHEN o.status='open' AND i.status='pending' THEN i.qty ELSE 0 END),0) AS pendingServings,
      COUNT(DISTINCT CASE WHEN o.status='billed' THEN o.id END) AS unpaidBills
    FROM orders o JOIN order_items i ON i.order_id=o.id
    WHERE o.opened_at < ? AND o.status IN ('open','billed') AND i.status <> 'cancelled'
      AND i.bar_station_id IS NOT NULL AND json_extract(i.bar_snapshot,'$.policy') IS NOT NULL`)
    .get(bounds[1]) as Pick<BarReport, "openTabs" | "pendingServings" | "unpaidBills">;
  const sales = db.prepare(`WITH lines AS (
    SELECT l.order_item_id, l.name, l.qty, l.total_paise, l.taxable_paise,
      COALESCE(l.alcohol_tax_paise,l.cgst_paise+l.sgst_paise) AS tax, 1 AS sign
    FROM bills b JOIN bill_report_lines l ON l.bill_id=b.id WHERE b.created_at>=? AND b.created_at<?
    UNION ALL
    SELECT l.order_item_id, l.name, l.qty, l.total_paise, l.taxable_paise,
      COALESCE(l.alcohol_tax_paise,l.cgst_paise+l.sgst_paise), -1
    FROM credit_notes c JOIN credit_note_lines l ON l.credit_note_id=c.id WHERE c.created_at>=? AND c.created_at<?
  )
  SELECT i.product_id AS productId, l.name, json_extract(i.bar_snapshot,'$.taxProfile') AS profile,
    SUM(IIF(sign=1,l.qty,0)) AS sold, SUM(IIF(sign=-1,l.qty,0)) AS credited,
    SUM(IIF(sign=1,l.total_paise,0)) AS grossPaise, SUM(IIF(sign=-1,l.total_paise,0)) AS creditPaise,
    SUM(sign*l.taxable_paise) AS basePaise, SUM(sign*l.tax) AS taxPaise
  FROM lines l JOIN order_items i ON i.id=l.order_item_id WHERE i.bar_station_id IS NOT NULL
  GROUP BY productId,l.name,profile ORDER BY l.name,productId,profile`).all(...bounds,...bounds) as BarReport["sales"];

  // A discarded round may be the only activity. Training tickets never move stock.
  if (!sales.length && !tabs.openTabs && !tabs.unpaidBills &&
      !db.prepare(`SELECT 1 FROM stock_moves m JOIN order_items i ON i.id=m.order_item_id
        WHERE m.created_at>=? AND m.created_at<? AND i.bar_station_id IS NOT NULL LIMIT 1`).get(...bounds)) return;
  const report: BarReport = { ...tabs, sales };
  if (!includeStock) return report;

  // Only stock used by bar service or counted on this date. Shared ingredients include
  // other outlet movements in their ledger balance. A recount must not hide earlier losses.
  report.stock = db.prepare(`WITH moves AS (
    SELECT m.*, i.bar_station_id, e.kind,
      ROW_NUMBER() OVER (PARTITION BY m.stock_item_id ORDER BY m.rowid DESC) AS rn
    FROM stock_moves m LEFT JOIN order_items i ON i.id=m.order_item_id
      LEFT JOIN bar_stock_events e ON e.move_id=m.id WHERE m.created_at>=? AND m.created_at<?
  ), counts AS (
    SELECT e.*, ROW_NUMBER() OVER (PARTITION BY stock_item_id ORDER BY rowid DESC) AS rn,
      SUM(quantity-previous_qty) OVER (PARTITION BY stock_item_id) AS variance,
      SUM(quantity<>previous_qty) OVER (PARTITION BY stock_item_id) AS differences
    FROM bar_stock_events e WHERE kind='count' AND created_at>=? AND created_at<?
  ), linked AS (
    SELECT stock_item_id FROM moves WHERE bar_station_id IS NOT NULL UNION SELECT stock_item_id FROM counts
  )
  SELECT s.id,s.name,s.unit,
    ROUND(SUM(IIF(m.reason='sale' AND m.bar_station_id IS NOT NULL,-m.delta,0)),3) AS sold,
    ROUND(SUM(IIF(m.reason='wastage',-m.delta,0)),3) AS waste,
    ROUND(SUM(IIF(m.kind='return',m.delta,0)),3) AS returned,
    ROUND(COALESCE(last.balance_after,c.previous_qty)-COALESCE(c.variance,0),3) AS expected,
    c.quantity AS counted, c.created_at AS countedAt, ROUND(COALESCE(c.variance,0),3) AS variance,
    COALESCE(c.differences,0) AS differences,
    (c.created_at IS NULL OR COALESCE(last.created_at,0)>c.created_at
      OR (COALESCE(last.created_at,0)=c.created_at AND last.id IS NOT c.move_id AND last.balance_after<>c.quantity)) AS needsCount
  FROM linked a JOIN stock_items s ON s.id=a.stock_item_id LEFT JOIN moves m ON m.stock_item_id=s.id
    LEFT JOIN moves last ON last.stock_item_id=s.id AND last.rn=1
    LEFT JOIN counts c ON c.stock_item_id=s.id AND c.rn=1
  GROUP BY s.id ORDER BY s.name,s.id`).all(...bounds,...bounds) as NonNullable<BarReport["stock"]>;
  return report;
}
