import { chargeLabel, type Bill } from "@masalapos/domain/billing";
import { billChargesGst } from "@masalapos/domain/gst";
import { billShowOf, billTextLines } from "@masalapos/domain/bill-print";
import { resolveReceiptStyle } from "@masalapos/domain/receipt-styles";
import type { PrintProfileInput } from "@masalapos/domain/printer-schemas";
import { DEFAULT_PROFILE, finishSlip } from "./profile.js";
import { EscPos, CHARS_PER_LINE } from "./escpos.js";
import { contextLine } from "./templates.js";
import { RESTAURANT_RECEIPT_CSS } from "./restaurant-receipt-style.js";
import { billUpiPayment, upiQrRaster, upiQrSvg } from "./upi.js";

export const money = (n: number) => (n / 100).toFixed(2);
export const dateTime = (ms: number) => new Date(ms).toLocaleString("en-IN", {
  day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});
// User text must never be interpreted as printer commands or HTML.
export const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, " ");
export const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
const statusLabel = (bill: Bill) => bill.status === "paid" ? "PAID" : bill.status === "void" ? "VOID" : "PAYMENT DUE";
const paidAmount = (bill: Bill) => bill.payments.reduce((sum, p) => sum + p.amountPaise, 0);
const quantity = (bill: Bill) => bill.receipt.items.reduce((sum, item) => sum + item.qty, 0);
/** The offers that took money off the bill; a bill issued without any (or before Offers existed) has none. */
const appliedOffers = (bill: Bill) => bill.receipt.offers ?? [];
/** What the Discount line shows: the discount the offers do not account for (the staff's, the customer's slab, points). */
const otherDiscountPaise = (bill: Bill) => bill.discountPaise - appliedOffers(bill).reduce((sum, offer) => sum + offer.discountPaise, 0);
/** Who the bill is for and their loyalty points, when a customer was attached. */
function customerLines(bill: Bill): string[] {
  const c = bill.receipt.customer;
  if (!c || !billShowOf(bill.receipt).customer) return [];
  const lines = [`Customer: ${c.name} (${c.phone})${c.typeName ? ` - ${c.typeName}` : ""}${c.tierName ? ` - ${c.tierName} member` : ""}`];
  if (c.pointsRedeemed) lines.push(`Points redeemed: ${c.pointsRedeemed} (Rs.${money(c.pointsValuePaise ?? 0)})`);
  if (c.pointsBalance !== undefined) lines.push(`Points earned: ${c.pointsEarned ?? 0} | Balance: ${c.pointsBalance}`);
  return lines;
}
/** The registered business a tax invoice is issued to, and the place of supply (Rule 46). */
export function buyerLines(r: Bill["receipt"]): string[] {
  const b = r.buyer;
  if (!b) return [];
  return [`Billed to: ${b.name}`, `GSTIN: ${b.gstin}`, ...(b.address ? [b.address] : []), `Place of supply: ${b.stateName} (${b.stateCode})`];
}
const DEFAULT_FOOTER = "Thank you for visiting. Please come again.";
/**
 * The footer's printable lines. A bill issued before Bill settings has no receiptHeader (new bills always carry it) and
 * reprints its footer exactly as it always did, raw; newer bills print trimmed, non-blank lines.
 */
const footerLines = (bill: Bill) => {
  if (bill.receipt.receiptHeader === undefined) return [bill.receipt.receiptFooter || DEFAULT_FOOTER];
  const lines = billTextLines(bill.receipt.receiptFooter ?? "");
  return lines.length ? lines : [DEFAULT_FOOTER];
};
const paymentModes = (bill: Bill) => [...new Set(bill.payments.map((p) => p.mode.toUpperCase()))].join(" + ");
// The declaration a composition-scheme bill of supply must carry.
const compositionNote = "Composition taxable person, not eligible to collect tax on supplies";

/**
 * What the bill is called. A GST bill is a tax invoice; a bill that charges no GST is a bill of supply when the restaurant
 * has a GSTIN (it is a composition taxable person) and a plain restaurant bill otherwise. A Zomato bill is always a restaurant
 * bill: the platform collects and pays the GST.
 */
function billHeading(r: Bill["receipt"]): { thermal: string; html: string; declaration: string | null } {
  if (r.alcohol && r.items.every(i => i.alcohol)) return { thermal: "BAR BILL", html: "Bar bill", declaration: null };
  if (r.gstPaidBy === "zomato") return { thermal: "RESTAURANT BILL", html: "Restaurant bill", declaration: null };
  if (billChargesGst(r)) return { thermal: "TAX INVOICE", html: "Tax invoice", declaration: null };
  if (r.gstin.trim()) return { thermal: "BILL OF SUPPLY", html: "Bill of supply", declaration: compositionNote };
  return { thermal: "RESTAURANT BILL", html: "Restaurant bill", declaration: null };
}
/** A charge line's printed label: its name, plus the percentage when it is a percent of the subtotal. */
export { chargeLabel };
/** The per-rate GST the prices already contain, shown after the total. */
const includedGst = (bill: Bill) => billChargesGst(bill.receipt) && bill.receipt.gstMode === "included" ? bill.taxes : [];
/** The per-rate GST added on top of the prices, shown as additions before round-off and the total. */
const addedGst = (bill: Bill) => billChargesGst(bill.receipt) && bill.receipt.gstMode === "exclusive" ? bill.taxes : [];

function wrapText(value: string, width: number): string[] {
  return value.split(/\r?\n/).flatMap((part) => {
    let safe = clean(part);
    const lines: string[] = [];
    while (safe.length > width) {
      const space = safe.lastIndexOf(" ", width);
      const end = space > 0 ? space : width;
      lines.push(safe.slice(0, end).trimEnd());
      safe = safe.slice(end).trimStart();
    }
    return [...lines, safe];
  });
}

/** Wrapping text and label/value lines for one slip; user text is cleaned of control bytes first. */
export function slipWriter(pos: EscPos, width: number): { line: (value: string) => void; pair: (label: string, value: string) => void } {
  function line(value: string) {
    for (const part of wrapText(value, width)) pos.line(part);
  }
  function pair(label: string, value: string) {
    const key = clean(label), text = clean(value);
    if (key.length + text.length + 1 > width) { line(key); line(text.padStart(width)); }
    else line(key + " ".repeat(width - key.length - text.length) + text);
  }
  return { line, pair };
}

export function receiptSlip(bill: Bill, paperWidth: 58 | 80, profile: PrintProfileInput = DEFAULT_PROFILE): Uint8Array {
  const pos = new EscPos().init();
  const width = CHARS_PER_LINE[paperWidth];
  const { line, pair } = slipWriter(pos, width);
  const r = bill.receipt;
  const style = resolveReceiptStyle(r.receiptStyle);
  const zomatoGst = r.gstPaidBy === "zomato";
  const heading = billHeading(r);
  const show = billShowOf(r);
  const itemGst = show.itemGst && billChargesGst(r) && (!r.alcohol || bill.taxes.length > 0);
  const rule = () => pos.line((style === "classic" ? "." : style === "heritage" ? "=" : "-").repeat(width));
  // Fixed numeric columns keep regular rows compact. Oversize values fall back
  // to label/value lines so a large quantity or amount is never truncated.
  const numericWidths = paperWidth === 80 ? [4, 8, 10] : [4, 10];
  const nameWidth = width - numericWidths.reduce((sum, n) => sum + n + 1, 0);
  const row = (name: string, values: string[]) => {
    wrapText(name, nameWidth).forEach((part, index) => line(part.padEnd(nameWidth) +
      (index === 0 ? values.map((value, i) => " " + value.padStart(numericWidths[i]!)).join("") : "")));
  };
  pos.align(style === "modern" || style === "compact" ? "left" : "center").bold(true).size(1, style === "compact" ? 1 : 2);
  line(r.restaurantName);
  pos.size(1, 1).bold(false);
  for (const text of billTextLines(r.receiptHeader ?? "")) line(text);
  if (r.address) line(r.address);
  if (r.phone) line(`Ph: ${r.phone}`);
  if (r.gstin) line(`GSTIN: ${r.gstin}`);
  if (r.fssai && show.fssai) line(`FSSAI: ${r.fssai}`);
  if (style !== "compact") pos.line();
  pos.bold(true);
  line(heading.thermal);
  if (heading.declaration) { pos.bold(false); line(heading.declaration); }
  if (style !== "compact") pos.line();
  if (r.token !== undefined) {
    pos.align("center").bold(true).size(2, 2);
    line(`TOKEN ${r.token}`);
    pos.size(1, 1).bold(false);
  }
  pos.bold(false).align("left");
  line(`Date: ${dateTime(bill.createdAt)}`);
  pair(`Bill ${bill.invoiceNo}`, statusLabel(bill));
  line(r.orderType === "zomato" ? contextLine(r.orderType, null, null, r.zomatoOrderId) :
    r.orderType === "parcel" ? (r.orderTypeName ? r.orderTypeName.toUpperCase() : "TAKEAWAY / Parcel") : show.table ? `DINE-IN: ${contextLine(r.orderType, r.tableName, r.splitLabel)}` : "DINE-IN");
  if (r.deliveryNote) line(`Deliver to: ${r.deliveryNote}`);
  if (show.servedBy && r.servedBy) line(`Served by: ${r.servedBy}`);
  if (bill.payments.length) line(`Payment mode: ${paymentModes(bill)}`);
  for (const text of buyerLines(r)) line(text);
  if (r.sacCode) line(`SAC: ${r.sacCode} (restaurant service)`);
  line("All amounts in Rs.");
  rule().bold(true);
  row("Item", paperWidth === 80 ? ["Qty", "Rate", "Amount"] : ["Qty", "Amount"]);
  pos.bold(false); rule();
  r.items.forEach((item) => {
    // An add-on is printed under the dish it was picked for.
    const name = item.alcohol ? `[Bar] ${item.name}${r.alcohol?.bands && item.alcoholRateBp != null ? " (" + item.alcoholRateBp / 100 + "%)" : ""}` : item.addon ? `+ ${item.name}` : item.name;
    const values = paperWidth === 80 ? [String(item.qty), money(item.pricePaise), money(item.pricePaise * item.qty)] :
      [String(item.qty), money(item.pricePaise * item.qty)];
    if (values.some((value, i) => value.length > numericWidths[i]!)) {
      line(name);
      pair(`${item.qty} x ${money(item.pricePaise)}`, money(item.pricePaise * item.qty));
    } else {
      row(name, values);
      if (paperWidth === 58) line(`  @ ${money(item.pricePaise)} each`);
    }
    if (itemGst && !item.alcohol && !r.barTaxes?.some(t => t.lineId === item.orderItemId)) line(`  GST ${item.gstRate}%`);
    for (const held of item.contents ?? []) line(`  - ${held}`);
  });
  rule();
  if (r.alcohol) {
    pair(r.barTaxes?.length ? "Other items" : "Restaurant items", money(bill.subtotalPaise - r.alcohol.subtotalPaise));
    pair("Alcohol", money(r.alcohol.subtotalPaise));
  }
  pair(`Subtotal (${quantity(bill)} qty)`, money(bill.subtotalPaise));
  for (const offer of appliedOffers(bill)) pair(`Offer: ${offer.name}`, `-${money(offer.discountPaise)}`);
  if (otherDiscountPaise(bill) > 0) pair("Discount", `-${money(otherDiscountPaise(bill))}`);
  for (const c of bill.charges ?? []) pair(clean(chargeLabel(c)), money(c.amountPaise));
  if (zomatoGst) line("GST paid by Zomato (section 9(5))");
  for (const t of addedGst(bill)) {
    pair(`CGST ${t.gstRate / 2}% on ${money(t.taxablePaise)}`, money(t.cgstPaise));
    pair(`SGST ${t.gstRate / 2}% on ${money(t.taxablePaise)}`, money(t.sgstPaise));
  }
  for (const tax of bill.receipt.barTaxes ?? []) pair(clean(tax.name) + " " + tax.rateBp / 100 + "%", money(tax.amountPaise));
  if (r.alcohol) {
    pair("Alcohol base", money(r.alcohol.taxablePaise));
    for (const band of r.alcohol.bands ?? [r.alcohol])
      pair(`Alcohol tax ${band.rateBp! / 100}% ${r.alcohol.mode === "included" ? "incl." : "added"}`, money(band.taxPaise));
  }
  if (bill.roundingPaise) pair("Round off", money(bill.roundingPaise));
  rule().bold(true).size(1, 2);
  pair("TOTAL Rs.", money(bill.totalPaise));
  pos.size(1, 1).bold(false); rule();
  // A tax invoice must show the rate and amount of tax; when the prices already contain it, it follows the total.
  const taxes = includedGst(bill);
  if (taxes.length) {
    line("Includes GST:");
    for (const t of taxes) {
      pair(`Taxable @ ${t.gstRate}%`, money(t.taxablePaise));
      pair(`CGST ${t.gstRate / 2}%`, money(t.cgstPaise));
      pair(`SGST ${t.gstRate / 2}%`, money(t.sgstPaise));
    }
    rule();
  }
  if (bill.discountNote) line(`Discount reason: ${bill.discountNote}`);
  for (const text of customerLines(bill)) line(text);
  if (bill.payments.length) {
    for (const p of bill.payments) pair(p.mode.toUpperCase(), money(p.amountPaise));
  }
  pos.bold(true);
  if (bill.status === "unpaid") pair("AMOUNT DUE Rs.", money(Math.max(0, bill.totalPaise - paidAmount(bill))));
  else line(bill.status === "paid" ? "PAID IN FULL" : "VOID - NOT PAYABLE");
  pos.bold(false); rule().align("center");
  const payment = billUpiPayment(bill);
  if (payment) {
    pos.bold(true); line(payment.sample ? "SAMPLE QR - NO PAYMENT" : `SCAN & PAY Rs. ${money(payment.amountPaise)}`); pos.bold(false);
    const qr = upiQrRaster(payment.uri, paperWidth);
    // The bitmap already includes centered padding across the full print width.
    pos.align("left").raster(qr.widthBytes, qr.height, qr.data).align("center");
    line(`UPI: ${payment.upiId}`);
    line(`Bill ${bill.invoiceNo}`);
    rule();
  }
  if (bill.feedbackUrl) {
    pos.bold(true); line("RATE YOUR VISIT"); pos.bold(false);
    const qr = upiQrRaster(bill.feedbackUrl, paperWidth);
    pos.align("left").raster(qr.widthBytes, qr.height, qr.data).align("center");
    line("Scan on the restaurant Wi-Fi");
    rule();
  }
  for (const text of footerLines(bill)) line(text);
  return finishSlip(pos, profile);
}

/** Script-free, offline A4 HTML; the UI prints a sandboxed same-origin frame. */
export function receiptHtml(bill: Bill): string {
  const r = bill.receipt;
  const style = resolveReceiptStyle(r.receiptStyle);
  const e = escape;
  const due = Math.max(0, bill.totalPaise - paidAmount(bill));
  const service = r.orderType === "zomato" ? "Zomato" : r.orderType === "parcel" ? e(r.orderTypeName ?? "Takeaway / Parcel") : "Dine-in";
  const order = r.orderType === "zomato" ? `Zomato #${e(r.zomatoOrderId ?? "")}` : "Parcel";
  // Zomato collects and pays the GST on its orders (section 9(5)): the bill shows the note, never per-rate GST lines.
  const zomatoGst = r.gstPaidBy === "zomato";
  const heading = billHeading(r);
  const show = billShowOf(r);
  const itemGst = show.itemGst && billChargesGst(r) && (!r.alcohol || bill.taxes.length > 0);
  const taxes = includedGst(bill);
  const payment = billUpiPayment(bill);
  const offerRows = appliedOffers(bill).map((offer) => `<tr><td>Offer: ${e(offer.name)}</td><td class="amount">-₹${money(offer.discountPaise)}</td></tr>`).join("\n    ");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Bill ${escape(bill.invoiceNo)}</title><style>${RESTAURANT_RECEIPT_CSS}
  @page{@bottom-left{content:"Bill ${escape(bill.invoiceNo)}";font:9px Arial,sans-serif;color:#71717a}}
  </style></head><body><main class="bill bill--${style}" aria-label="Restaurant bill">
  <header class="bill-header"><h1>${e(r.restaurantName)}</h1>
    ${billTextLines(r.receiptHeader ?? "").map((text) => `<p class="header-line">${e(text)}</p>`).join("")}
    ${r.address ? `<p class="address">${e(r.address)}</p>` : ""}${r.phone ? `<p class="phone">Ph: ${e(r.phone)}</p>` : ""}
    <div class="registration">${r.gstin ? `<span>GSTIN: ${e(r.gstin)}</span>` : ""}${r.fssai && show.fssai ? `<span>FSSAI: ${e(r.fssai)}</span>` : ""}</div>
    <h2>${heading.declaration ? `${heading.html}<small class="supply-note">${heading.declaration}</small>` : heading.html}</h2></header>
  <dl class="bill-meta"><div class="date"><dt>Date</dt><dd>${e(dateTime(bill.createdAt))}</dd></div>
    <div><dt>Bill no.</dt><dd><strong>${escape(bill.invoiceNo)}</strong> <span class="status">${statusLabel(bill)}</span></dd></div>
    <div><dt>Service</dt><dd>${service}</dd></div>
    ${r.orderType !== "dine_in" || show.table ? `<div><dt>${r.orderType === "dine_in" ? "Table / Group" : "Order"}</dt><dd>${r.orderType === "dine_in" ? e(contextLine(r.orderType, r.tableName, r.splitLabel)) : order}</dd></div>` : ""}
    ${show.servedBy && r.servedBy ? `<div><dt>Served by</dt><dd>${e(r.servedBy)}</dd></div>` : ""}
    ${bill.payments.length ? `<div><dt>Payment mode</dt><dd>${e(paymentModes(bill))}</dd></div>` : ""}
    ${r.sacCode ? `<div><dt>SAC</dt><dd>${e(r.sacCode)}</dd></div>` : ""}</dl>
  ${r.deliveryNote ? `<p class="delivery-note">Deliver to: ${e(r.deliveryNote)}</p>` : ""}
  ${r.buyer ? `<section class="buyer" aria-label="Billed to">${buyerLines(r).map((text) => `<p class="discount-note">${e(text)}</p>`).join("")}</section>` : ""}
  <p class="currency-note">All amounts in INR (₹)</p>
  <table class="items${itemGst ? " items--gst" : ""}" aria-label="Bill items"><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Rate</th>${itemGst ? `<th scope="col">GST</th>` : ""}<th scope="col">Amount</th></tr></thead><tbody>
    ${r.items.map((i) => `<tr${i.addon ? ' class="addon-line"' : ""}><td>${i.alcohol ? "[Bar] " : i.addon ? "+ " : ""}${e(i.name)}${r.alcohol?.bands && i.alcoholRateBp != null ? " (" + i.alcoholRateBp / 100 + "%)" : ""}${i.contents?.length ? `<small class="combo-contents">${i.contents.map(e).join(", ")}</small>` : ""}</td><td>${i.qty}</td><td class="amount">${money(i.pricePaise)}</td>${itemGst ? `<td>${i.alcohol || r.barTaxes?.some(t => t.lineId === i.orderItemId) ? "—" : i.gstRate + "%"}</td>` : ""}<td class="amount">${money(i.pricePaise * i.qty)}</td></tr>`).join("")}
  </tbody></table>
  <section class="summary" aria-label="Bill totals"><table class="totals"><tbody>
    ${r.alcohol ? `<tr><td>${r.barTaxes?.length ? "Other items" : "Restaurant items"}</td><td class="amount">₹${money(bill.subtotalPaise - r.alcohol.subtotalPaise)}</td></tr>
    <tr><td>Alcohol</td><td class="amount">₹${money(r.alcohol.subtotalPaise)}</td></tr>` : ""}
    <tr class="subtotal"><td>Subtotal <span class="quantity">${quantity(bill)} qty</span></td><td class="amount">₹${money(bill.subtotalPaise)}</td></tr>
    ${r.alcohol ? `<tr><td>Alcohol base</td><td class="amount">₹${money(r.alcohol.taxablePaise)}</td></tr>
    ${(r.alcohol.bands ?? [r.alcohol]).map(band => `<tr><td>Alcohol tax ${band.rateBp! / 100}% (${r.alcohol!.mode === "included" ? "included" : "added"})</td><td class="amount">₹${money(band.taxPaise)}</td></tr>`).join("")}` : ""}
    ${offerRows}${otherDiscountPaise(bill) > 0 ? `<tr><td>Discount</td><td class="amount">-₹${money(otherDiscountPaise(bill))}</td></tr>` : ""}
    ${(bill.charges ?? []).map((c) => `<tr><td>${e(chargeLabel(c))}</td><td class="amount">₹${money(c.amountPaise)}</td></tr>`).join("")}
    ${zomatoGst ? `<tr><td colspan="2" class="tax-note">GST paid by Zomato (section 9(5))</td></tr>` : ""}
    ${addedGst(bill).map((t) => `<tr class="tax"><td>CGST ${t.gstRate / 2}% on ${money(t.taxablePaise)}</td><td class="amount">₹${money(t.cgstPaise)}</td></tr>
    <tr class="tax"><td>SGST ${t.gstRate / 2}% on ${money(t.taxablePaise)}</td><td class="amount">₹${money(t.sgstPaise)}</td></tr>`).join("")}
    ${(r.barTaxes ?? []).map(t => `<tr class="tax"><td>${e(t.name)} ${t.rateBp / 100}%</td><td class="amount">₹${money(t.amountPaise)}</td></tr>`).join("")}
    ${bill.roundingPaise ? `<tr><td>Round off</td><td class="amount">₹${money(bill.roundingPaise)}</td></tr>` : ""}
    <tr class="grand-total"><td>TOTAL</td><td class="amount">₹${money(bill.totalPaise)}</td></tr>
    ${taxes.length ? `<tr><td colspan="2" class="tax-note">Includes GST</td></tr>` + taxes.map((t) => `<tr class="taxable"><td>Taxable @ ${t.gstRate}%</td><td class="amount">₹${money(t.taxablePaise)}</td></tr>
    <tr class="tax"><td>CGST ${t.gstRate / 2}%</td><td class="amount">₹${money(t.cgstPaise)}</td></tr>
    <tr class="tax"><td>SGST ${t.gstRate / 2}%</td><td class="amount">₹${money(t.sgstPaise)}</td></tr>`).join("") : ""}
  </tbody></table></section>
  <section class="payments" aria-label="Payment details">
    ${bill.payments.length ? `<dl>${bill.payments.map((p) => `<div><dt>${e(p.mode.toUpperCase())}</dt><dd>₹${money(p.amountPaise)}</dd></div>`).join("")}</dl>` : `<p class="tax-note">${bill.status === "paid" ? "No payment required." : bill.status === "void" ? "This bill is void." : "Payment not yet received."}</p>`}
    <p class="payment-state"><strong>${bill.status === "paid" ? "PAID IN FULL" : bill.status === "void" ? "VOID - NOT PAYABLE" : `AMOUNT DUE ₹${money(due)}`}</strong></p></section>
  ${bill.discountNote ? `<p class="discount-note">Discount reason: ${e(bill.discountNote)}</p>` : ""}
  ${customerLines(bill).map((text) => `<p class="discount-note">${e(text)}</p>`).join("")}
  ${payment ? `<section class="upi-payment" aria-label="UPI payment"><h2>${payment.sample ? "Sample payment QR" : "Scan &amp; pay with UPI"}</h2><p class="upi-amount">₹${money(payment.amountPaise)}</p><div class="upi-qr">${upiQrSvg(payment.uri)}</div><p class="upi-id">${e(payment.upiId)}</p><p class="tax-note">Bill ${e(bill.invoiceNo)} · ${payment.sample ? "Payments are simulated" : "Amount filled in automatically"}</p></section>` : ""}
  ${bill.feedbackUrl ? `<section class="upi-payment" aria-label="Feedback"><h2>Rate your visit</h2><div class="upi-qr">${upiQrSvg(bill.feedbackUrl)}</div><p class="tax-note">Scan on the restaurant Wi-Fi</p></section>` : ""}
  <footer>${e(footerLines(bill).join("\n"))}</footer></main></body></html>`;
}
