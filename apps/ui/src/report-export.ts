import { toCsv } from "@masalapos/domain/csv";
import type { BarReport, TaxLine } from "@masalapos/domain";
import { paiseToRupees } from "./money";

/** The day-end line for Zomato bills, whose GST Zomato pays under section 9(5). */
export const ZOMATO_SUPPLIES_LABEL = "Supplies under section 9(5) (GST paid by Zomato)";

/** The day-end line for bills issued without GST (restaurant in "No GST charged" mode): gross value, before credit notes. */
export const NO_GST_SALES_LABEL = "Sales without GST";

export interface DayEndReport {
  bar?: BarReport;
  date: string;
  timezone: string;
  sales: {
    billCount: number; subtotalPaise: number; discountPaise: number; chargesPaise: number; cgstPaise: number;
    sgstPaise: number; roundingPaise: number; totalPaise: number; outstandingPaise: number;
  };
  taxes: TaxLine[];
  payments: Array<{ mode: string; amountPaise: number }>;
  cancellations: { orderCount: number };
  /** Voids and refunds dated this day. `taxes` are the credited GST per rate. */
  creditNotes: { count: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; totalPaise: number; taxes: TaxLine[] };
  refunds: Array<{ mode: string; amountPaise: number }>;
  net: { totalPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number };
  netPayments: Array<{ mode: string; amountPaise: number }>;
  /** Zomato payments received this day: money Zomato still owes, not cash in the drawer. */
  zomatoReceivablePaise: number;
  /** Gross value of the restaurant's own bills issued this day without GST: Zomato bills are not counted, and credit notes are not subtracted. */
  alcohol?: { basePaise: number; taxPaise: number; creditBasePaise: number; creditTaxPaise: number };
  noGstSalesPaise: number;
  /** Zomato bills issued this day: supplies under section 9(5), whose GST Zomato pays. Kept out of `taxes` and `net.taxablePaise`. */
  zomatoSuppliesPaise: number;
}

/** GST per rate after credit notes (the server does not return it): gross minus credited, for every rate on either side. */
export function netTaxes(gross: TaxLine[], credited: TaxLine[]): TaxLine[] {
  const byRate = new Map<number, TaxLine>();
  for (const t of gross) byRate.set(t.gstRate, { ...t });
  for (const c of credited) {
    const t = byRate.get(c.gstRate) ?? { gstRate: c.gstRate, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0 };
    byRate.set(c.gstRate, { gstRate: c.gstRate, taxablePaise: t.taxablePaise - c.taxablePaise, cgstPaise: t.cgstPaise - c.cgstPaise, sgstPaise: t.sgstPaise - c.sgstPaise });
  }
  return [...byRate.values()].sort((a, b) => a.gstRate - b.gstRate);
}

/** Export the loaded snapshot so the file matches the date and totals on screen. */
export function dayEndCsv(report: DayEndReport): string {
  type Cell = string | number;
  const rows: Cell[][] = [["Business date", "Server timezone", "Section", "Metric", "GST rate (%)", "Value", "Unit"]];
  const row = (section: string, metric: string, value: number, unit: string, rate: number | "" = "") => {
    rows.push([report.date, report.timezone, section, metric, rate, value, unit]);
  };
  const amount = (section: string, metric: string, paise: number, rate: number | "" = "") => {
    row(section, metric, Number(paiseToRupees(paise)), "INR", rate);
  };
  const sales = "Bills issued on this date";
  row(sales, "Number of bills", report.sales.billCount, "count");
  amount(sales, "Subtotal before discount", report.sales.subtotalPaise);
  amount(sales, "Discounts", report.sales.discountPaise);
  amount(sales, "Service and packaging charges", report.sales.chargesPaise);
  amount(sales, "CGST", report.sales.cgstPaise);
  amount(sales, "SGST", report.sales.sgstPaise);
  amount(sales, "Round off", report.sales.roundingPaise);
  amount(sales, "Sales including GST and rounding", report.sales.totalPaise);
  amount(sales, "Still unpaid (current)", report.sales.outstandingPaise);
  row("Cancellations", "Orders cancelled on this date", report.cancellations.orderCount, "count");
  for (const tax of report.taxes) {
    amount("GST breakdown", "Taxable", tax.taxablePaise, tax.gstRate);
    amount("GST breakdown", "CGST", tax.cgstPaise, tax.gstRate);
    amount("GST breakdown", "SGST", tax.sgstPaise, tax.gstRate);
  }
  const payments = "Payments received on this date (includes older bills)";
  for (const mode of ["cash", "upi", "card"]) {
    amount(payments, mode.toUpperCase(), report.payments.find((p) => p.mode === mode)?.amountPaise ?? 0);
  }
  amount(payments, "Total received", report.payments.reduce((sum, payment) => sum + payment.amountPaise, 0));
  const credits = "Credit notes (voids and refunds)";
  row(credits, "Credit notes issued", report.creditNotes.count, "count");
  amount(credits, "Taxable", report.creditNotes.taxablePaise);
  amount(credits, "CGST", report.creditNotes.cgstPaise);
  amount(credits, "SGST", report.creditNotes.sgstPaise);
  amount(credits, "Credit note total", report.creditNotes.totalPaise);
  for (const tax of report.creditNotes.taxes) {
    amount("Credit notes GST breakdown", "Taxable", tax.taxablePaise, tax.gstRate);
    amount("Credit notes GST breakdown", "CGST", tax.cgstPaise, tax.gstRate);
    amount("Credit notes GST breakdown", "SGST", tax.sgstPaise, tax.gstRate);
  }
  const refunds = "Refunds paid on this date";
  for (const mode of ["cash", "upi", "card"]) amount(refunds, mode.toUpperCase(), report.refunds.find((r) => r.mode === mode)?.amountPaise ?? 0);
  amount(refunds, "Total refunded", report.refunds.reduce((sum, refund) => sum + refund.amountPaise, 0));
  const net = "Net sales (after credit notes)";
  amount(net, "Net taxable", report.net.taxablePaise);
  amount(net, "Net CGST", report.net.cgstPaise);
  amount(net, "Net SGST", report.net.sgstPaise);
  amount(net, "Net sales including GST and rounding", report.net.totalPaise);
  for (const tax of netTaxes(report.taxes, report.creditNotes.taxes)) {
    amount("Net GST breakdown", "Taxable", tax.taxablePaise, tax.gstRate);
    amount("Net GST breakdown", "CGST", tax.cgstPaise, tax.gstRate);
    amount("Net GST breakdown", "SGST", tax.sgstPaise, tax.gstRate);
  }
  const netPay = "Net payments received (after refunds)";
  for (const mode of ["cash", "upi", "card"]) amount(netPay, mode.toUpperCase(), report.netPayments.find((p) => p.mode === mode)?.amountPaise ?? 0);
  amount(netPay, "Total received", report.netPayments.reduce((sum, payment) => sum + payment.amountPaise, 0));
  if (report.bar) {
    row("Bar", "Open tabs", report.bar.openTabs, "count");
    row("Bar", "Unsent servings", report.bar.pendingServings, "count");
    row("Bar", "Unpaid bills", report.bar.unpaidBills, "count");
    for (const s of report.bar.sales) {
      const label = `Bar · ${s.name} · ${s.profile}`;
      row(label, "Sold", s.sold, "count");
      row(label, "Credited", s.credited, "count");
      amount(label, "Gross sales", s.grossPaise);
      amount(label, "Credits", s.creditPaise);
      amount(label, "Net base", s.basePaise);
      amount(label, "Net tax", s.taxPaise);
      amount(label, "Net sales", s.grossPaise-s.creditPaise);
    }
    for (const s of report.bar.stock ?? []) {
      const label = "Bar stock · " + s.name;
      row(label, "Bar sold", s.sold, s.unit);
      row(label, "Outlet waste", s.waste, s.unit);
      row(label, "Returned", s.returned, s.unit);
      row(label, "Expected", s.expected, s.unit);
      if (s.counted !== null) {
        row(label, "Last count", s.counted, s.unit);
        row(label, "Variance", s.variance, s.unit);
      }
      row(label, "Count differences", s.differences, "count");
      row(label, "Needs count", s.needsCount, "count");
    }
  }
  if (report.alcohol) {
    const a = report.alcohol;
    amount("Alcohol", "Sales before tax", a.basePaise);
    amount("Alcohol", "Tax", a.taxPaise);
    amount("Alcohol", "Credits before tax", a.creditBasePaise);
    amount("Alcohol", "Tax credited", a.creditTaxPaise);
    amount("Alcohol", "Net alcohol tax", a.taxPaise - a.creditTaxPaise);
  }
  amount("Bills issued without GST", NO_GST_SALES_LABEL, report.noGstSalesPaise);
  // Never money received, and not the restaurant's own taxable value: always on their own two rows.
  amount("Zomato", ZOMATO_SUPPLIES_LABEL, report.zomatoSuppliesPaise);
  amount("Zomato", "Zomato receivable (outstanding)", report.zomatoReceivablePaise);
  // INR values use two decimals; counts and rates are integers. toCsv keeps numbers numeric, including negative rounding.
  return toCsv(rows.map((cells) => cells.map((cell, column) => column === 5 && cells[6] === "INR" && typeof cell === "number" ? cell.toFixed(2) : cell)));
}
