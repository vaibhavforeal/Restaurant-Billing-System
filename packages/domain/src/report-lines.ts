import type { ReceiptSnapshot } from "./billing.js";
import type { Database } from "./db.js";
import { orderItemPackaging } from "./packaging.js";

/** Largest-remainder allocation keeps every stored paise, including negative round-off. */
export function allocatePaise(total: number, weights: number[]): number[] {
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum) return weights.map((_, i) => i === 0 ? total : 0);
  const sign = total < 0 ? -1 : 1;
  const denominator = BigInt(sum);
  const parts = weights.map((weight, index) => {
    const numerator = BigInt(Math.abs(total)) * BigInt(weight);
    return { index, value: Number(numerator / denominator), remainder: numerator % denominator };
  });
  let remaining = Math.abs(total) - parts.reduce((sum, part) => sum + part.value, 0);
  for (const part of [...parts].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) {
    if (remaining-- > 0) part.value++;
  }
  return parts.map((part) => sign * part.value);
}

/** Called inside bill creation's transaction; reports never reprice historical sales. */
export function saveReportLines(db: Database, billId: string) {
  const bill = db.prepare("SELECT order_id, receipt_json, rounding_paise, json_extract(receipt_json, '$.gstMode') AS gst_mode FROM bills WHERE id = ?").get(billId) as {
    order_id: string; receipt_json: string | null; rounding_paise: number; gst_mode: string | null;
  };
  // With GST added on top the taxable value is the amount after discount; otherwise (a missing mode is "included") the tax is inside it.
  const taxOnTop = bill.gst_mode === "exclusive";
  const rows = db.prepare(`SELECT oi.id, oi.product_id, oi.variant_id, oi.name_snapshot, oi.qty, oi.parent_item_id AS parent_item_id,
    COALESCE(json_extract(oi.bar_snapshot, '$.alcoholRateBp'), json_extract(oi.bar_snapshot, '$.policy.rateBp')) AS bar_rate,
    json_extract(oi.bar_snapshot, '$.taxProfile') AS bar_profile, oi.price_paise_snapshot * oi.qty AS subtotal, oi.gst_rate_snapshot AS rate,
    c.id AS category_id, c.name AS category_name
    FROM order_items oi JOIN products p ON p.id = oi.product_id JOIN categories c ON c.id = p.category_id
    WHERE oi.order_id = ? AND oi.status != 'cancelled' ORDER BY oi.id`).all(bill.order_id) as Array<{
      id: string; product_id: string; variant_id: string | null; name_snapshot: string; qty: number; parent_item_id: string | null;
      bar_rate: number | null; bar_profile: string | null; subtotal: number; rate: number; category_id: string; category_name: string;
    }>;
  // The money is spread over billed lines only. A combo's items are kept as ₹0 lines that name the combo, so item
  // reports can count what was sold inside combos without counting the money twice.
  const items = rows.filter((row) => !row.parent_item_id);
  const receipt = JSON.parse(bill.receipt_json ?? "{}") as ReceiptSnapshot;
  const lines = items.map(item => ({ ...item, alcohol: item.bar_profile === "alcohol", alcoholTax: 0, discount: 0, taxable: 0, cgst: 0, sgst: 0, rounding: 0 }));
  const drinks = lines.filter(l => l.alcohol);
  if (receipt.alcohol) {
    // Keep each included menu amount exact. For added tax the full menu price is the base.
    const summary = receipt.alcohol;
    if (drinks.reduce((sum, line) => sum + line.subtotal, 0) !== summary.subtotalPaise)
      throw new Error("Alcohol lines do not match the bill");
    for (const band of summary.bands ?? [summary]) {
      const group = summary.bands ? drinks.filter(l => l.bar_rate === band.rateBp) : drinks;
      if (group.reduce((sum, line) => sum + line.subtotal, 0) !== band.subtotalPaise)
        throw new Error("Alcohol tax group does not match the bill");
      const shares = allocatePaise(band.taxPaise, group.map(l => l.subtotal));
      group.forEach((line, i) => {
        line.alcoholTax = shares[i]!;
        line.taxable = line.subtotal - (summary.mode === "included" ? line.alcoholTax : 0);
      });
    }
  }
  const taxes = db.prepare("SELECT gst_rate, taxable_paise, cgst_paise, sgst_paise FROM bill_taxes WHERE bill_id = ?").all(billId) as Array<{
    gst_rate: number; taxable_paise: number; cgst_paise: number; sgst_paise: number;
  }>;
  // Charges carry their own tax (and round-off only when no item has value): take it out of the rate's row so only the items' share is spread over item lines.
  const charges = db.prepare("SELECT kind, gst_rate, taxable_paise, cgst_paise, sgst_paise, rounding_paise FROM bill_charges WHERE bill_id = ?").all(billId) as Array<(typeof taxes)[number] & { kind: string; rounding_paise: number }>;
  for (const charge of charges) {
    // A charge's tax is always part of its rate's row; without one the lines could not add up to the bill, so stop.
    const row = taxes.find((tax) => tax.gst_rate === charge.gst_rate);
    if (!row) throw new Error(`The ${charge.kind} charge at ${charge.gst_rate}% has no tax row on this bill`);
    row.taxable_paise -= charge.taxable_paise; row.cgst_paise -= charge.cgst_paise; row.sgst_paise -= charge.sgst_paise;
  }
  // What offers took off each line: it stays on that line, and only the rest of the group's discount is spread.
  const offerPaise = new Map((db.prepare("SELECT order_item_id AS id, SUM(discount_paise) AS paise FROM bill_offer_lines WHERE bill_id = ? GROUP BY order_item_id").all(billId) as Array<{ id: string; paise: number }>)
    .map((row) => [row.id, row.paise]));
  for (const tax of taxes) {
    const group = lines.filter((line) => !line.alcohol && line.rate === tax.gst_rate);
    if (!group.length) continue;
    const weights = group.map((line) => line.subtotal);
    const offers = group.map((line) => offerPaise.get(line.id) ?? 0);
    const discount = weights.reduce((sum, n) => sum + n, 0) - tax.taxable_paise - (taxOnTop ? 0 : tax.cgst_paise + tax.sgst_paise);
    const afterOffers = weights.map((n, i) => n - offers[i]!);
    const rest = allocatePaise(discount - offers.reduce((sum, n) => sum + n, 0), afterOffers);
    const discounts = offers.map((n, i) => n + rest[i]!);
    const netWeights = weights.map((n, i) => n - discounts[i]!);
    const cgst = allocatePaise(tax.cgst_paise, netWeights);
    let sgst = allocatePaise(tax.sgst_paise, netWeights);
    // Both halves can round up on the same one-paisa item. In that case distribute
    // the second half over the remaining value so no item gets a negative base.
    if (!taxOnTop && netWeights.some((net, i) => cgst[i]! + sgst[i]! > net)) {
      sgst = allocatePaise(tax.sgst_paise, netWeights.map((net, i) => net - cgst[i]!));
    }
    // Included prices are also the refund amounts before bill round-off. Derive
    // the base as the remainder instead of rounding a third share independently.
    const taxable = taxOnTop ? netWeights : netWeights.map((net, i) => net - cgst[i]! - sgst[i]!);
    group.forEach((line, i) => Object.assign(line, { discount: discounts[i]!, taxable: taxable[i]!, cgst: cgst[i]!, sgst: sgst[i]! }));
  }
  // Each line keeps its share of the packaging charge, so a refund can credit it item by item.
  const packaging = orderItemPackaging(db, bill.order_id);
  const rounding = allocatePaise(bill.rounding_paise - charges.reduce((sum, c) => sum + c.rounding_paise, 0), lines.map((line) => line.taxable + line.alcoholTax + line.cgst + line.sgst));
  const insert = db.prepare(`INSERT INTO bill_report_lines (bill_id, order_item_id, product_id, variant_id, name,
    category_id, category_name, qty, subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, rounding_paise, total_paise, parent_order_item_id, packaging_paise, alcohol_tax_paise)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  lines.forEach((line, i) => insert.run(billId, line.id, line.product_id, line.variant_id, line.name_snapshot,
    line.category_id, line.category_name,
    line.qty, line.subtotal, line.discount, line.taxable, line.cgst, line.sgst, rounding[i]!, line.taxable + line.alcoholTax + line.cgst + line.sgst + rounding[i]!, null, packaging.get(line.id) ?? 0, line.alcohol ? line.alcoholTax : null));
  for (const item of rows.filter((row) => row.parent_item_id)) insert.run(billId, item.id, item.product_id, item.variant_id, item.name_snapshot,
    item.category_id, item.category_name, item.qty, 0, 0, 0, 0, 0, 0, 0, item.parent_item_id, 0, null);
}
