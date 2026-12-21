import { attachedBarLines, barAmounts, recordBilledDrinks } from "./bar-billing.js";
import { consumeBarStock } from "./bar-stock.js";
import { tradingShift } from "./cash-custody.js";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { BillCreate, BillPreview, BillSettle, BillPrint, calculateBill, calculateMixedBill, nextSequence, uuidv7, roleFor,
  localDateKey, pointsEarned, nextInvoiceNo, GST_STATES, applyOffers, offerClock, type OfferLine, type OfferResult, type BillShow, type BuyerDetailsInput, type Bill, type ChargeInput, type ChargeLine, type Database, type GstMode, type PaymentMode, type ReceiptCustomer, type ReceiptSnapshot, type TaxLine } from "@masalapos/domain";
import { orderSettings } from "./order-settings.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { httpError } from "./http-error.js";
import { receiptPrinter, type ReceiptPrinterRow } from "./print/target.js";
import { loadBillCreditNotes } from "./credit-notes.js";
import { readBillingSettings } from "./gst-settings.js";
import { loadOrderJson } from "./mappers.js";
import { linkedTableIds, orderTableLabel } from "./table-label.js";
import { receiptSlip, receiptHtml, billUpiPayment, upiQrSvg, readProfile } from "@masalapos/print";
import { allocatePaise, consumeStock, formatRestaurantAddress, orderItemPackaging, saveReportLines } from "@masalapos/domain";
import { publishStock } from "./stock.js";
import { bestEffortPrint } from "./print/best-effort.js";
import { effectiveDiscountCap } from "./discount-caps.js";
import { resolveApprover } from "./credit-notes.js";
import { customerSlab } from "./customers.js";
import { earnExpiry, loyaltySettings, sweepExpiry } from "./loyalty.js";
import { billFeedbackUrl } from "./feedback.js";


import { crmEnabled, integrationEnabled } from "./integrations.js";
import { pointsBalance } from "./mappers.js";
import { moduleActive } from "./modules.js";
import { loadOffers } from "./offers.js";

interface BillRow {
  id: string; bill_no: number; invoice_no: string | null; order_id: string; status: Bill["status"];
  subtotal_paise: number; discount_paise: number; offer_discount_paise: number; discount_note: string | null;
  cgst_paise: number; sgst_paise: number; rounding_paise: number; total_paise: number;
  created_at: number; client_ref: string | null; request_json: string | null; receipt_json: string | null;
}
type PrinterRow = ReceiptPrinterRow;

const feedbackOf = (db: Database, id: string) => { const url = billFeedbackUrl(db, id); return url ? { feedbackUrl: url } : {}; };

/** A bill's JSON, including its credit notes. */
export function loadBill(db: Database, id: string): Bill {
  const r = db.prepare("SELECT * FROM bills WHERE id = ?").get(id) as BillRow | undefined;
  if (!r) throw httpError(404, "bill not found");
  if (!r.receipt_json) throw httpError(409, "This legacy bill has no saved receipt");
  const taxes = db.prepare("SELECT gst_rate AS gstRate, taxable_paise AS taxablePaise, cgst_paise AS cgstPaise, sgst_paise AS sgstPaise FROM bill_taxes WHERE bill_id = ? ORDER BY gst_rate").all(id) as TaxLine[];
  const charges = (db.prepare("SELECT kind, label, percent_bp AS percentBp, gst_rate AS gstRate, amount_paise AS amountPaise, taxable_paise AS taxablePaise, cgst_paise AS cgstPaise, sgst_paise AS sgstPaise FROM bill_charges WHERE bill_id = ? ORDER BY CASE kind WHEN 'service' THEN 0 ELSE 1 END").all(id) as Array<Omit<ChargeLine, "percentBp"> & { percentBp: number | null }>)
    .map(({ percentBp, ...rest }): ChargeLine => ({ ...rest, ...(percentBp !== null ? { percentBp } : {}) }));
  const payments = db.prepare("SELECT mode, amount_paise AS amountPaise, ref_note AS refNote, created_at AS createdAt FROM payments WHERE bill_id = ? ORDER BY id").all(id) as Bill["payments"];
  const receipt = JSON.parse(r.receipt_json) as ReceiptSnapshot;
  return { id, billNo: r.bill_no, invoiceNo: r.invoice_no ?? String(r.bill_no), orderId: r.order_id, status: r.status, subtotalPaise: r.subtotal_paise,
    discountPaise: r.discount_paise, ...(r.offer_discount_paise > 0 ? { offerDiscountPaise: r.offer_discount_paise } : {}), discountNote: r.discount_note, cgstPaise: r.cgst_paise, sgstPaise: r.sgst_paise,
    roundingPaise: r.rounding_paise, totalPaise: r.total_paise, createdAt: r.created_at,
    receipt, ...(receipt.alcohol ? { alcohol: receipt.alcohol } : {}), taxes, charges, payments, ...loadBillCreditNotes(db, id, r.total_paise), ...feedbackOf(db, id) };
}

type IssueRole = Parameters<typeof roleFor>[0];
/** Who is billing, and the admin (if any) who approved a discount above their limit. */
interface BillActor { id: string; role: IssueRole; approvedBy?: string | null }
/** The staff-entered discount, the loyalty points the customer spends, and the offers the cashier took off this bill. */
interface BillDiscount { manualPaise: number; redeemPoints?: number; removedOfferIds?: string[] }
const isDiscountCapError = (err: unknown) => typeof err === "object" && err !== null && "code" in err && err.code === "discount_cap";

/**
 * Validates an order for billing and prices it. Shared by the preview and by `issueBill` so both see the same bill.
 * `now` is the one clock reading the offers' windows and the customer's slab date are judged on; a caller that prices an
 * order twice for one bill passes the same value both times.
 */
function priceOrder(db: Database, orderId: string, discount: BillDiscount, actor: BillActor, gstMode: GstMode | undefined, receiptExtra?: Partial<ReceiptSnapshot>, buyer: BuyerDetailsInput | null = null, serviceCharge = true, now = Date.now()) {
  const order = loadOrderJson(db, orderId);
  if (!order) throw httpError(404, "order not found");
  if (order.status !== "open") throw httpError(409, "order is not open");
  const active = order.items.filter((item) => item.status !== "cancelled");
  if (active.some(item => item.bar && !item.barPolicy)) throw httpError(409, "Bar test orders cannot be billed. Cancel test drinks before checkout.", "bar_test_order");
  // A combo's items are ₹0 lines under it: the bill shows the combo, with what it held.
  const items = active.filter((item) => !item.parentItemId);
  const drinks = attachedBarLines(db, orderId);
  if (!items.length && !drinks.length) throw httpError(409, "Add items before billing");
  if (items.some(i => i.bar && i.status === "pending")) throw httpError(409, "Send bar items before billing.");
  const restaurant = items.filter(i => !i.alcohol);
  const alcohol = items.filter(i => i.alcohol);
  const policy = alcohol[0]?.barPolicy;
  if (restaurant.length && alcohol.some(i => i.barPolicy?.separateInvoices))
    throw httpError(409, "Separate alcohol into its own tab before billing.", "separate_alcohol");
  if (alcohol.some(i => i.barPolicy?.mode !== policy?.mode))
    throw httpError(409, "These servings have different alcohol tax rules. Review the tab.");
  const alcoholAmounts = alcohol.map(i => ({ rateBp: i.barPolicy!.rateBp, subtotalPaise: i.qty * i.pricePaise }));
  const restaurantPaise = restaurant.reduce((sum, i) => sum + i.qty * i.pricePaise, 0);
  const contents = (combo: (typeof items)[number]) => active.filter((item) => item.parentItemId === combo.id)
    .map((item) => item.qty > combo.qty ? `${item.qty / combo.qty} x ${item.name}` : item.name);
  const unsent = db.prepare("SELECT oi.id FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? AND oi.status = 'pending' AND p.kot_station_id IS NOT NULL LIMIT 1").get(orderId);
  if (unsent) throw httpError(409, "Send kitchen items before billing");
  let totals;
  // The restaurant's setting, unless the caller overrides it (Zomato bills charge no GST).
  const settings = readBillingSettings(db);
  const mode = gstMode ?? settings.gstMode;
  const { type: orderType, kind: orderTypeKind } = db.prepare("SELECT o.type, t.kind FROM orders o LEFT JOIN order_types t ON t.id = COALESCE(o.order_type_id, o.type) WHERE o.id = ?").get(orderId) as { type: string; kind: NonNullable<ReceiptSnapshot["orderTypeKind"]> | null };
  // Offers come off first; the slab, points and manual discount then work on what is left.
  const offers = restaurant.length ? orderOffers(db, restaurant, orderType, order.orderTypeId, orderTypeKind, discount.removedOfferIds ?? [], now) : NO_OFFERS;
  const offerPaise = offers.applied.reduce((sum, offer) => sum + offer.discountPaise, 0);
  // With CRM & Loyalty off in the Marketplace a customer left on the order gives no discount, points or receipt line.
  const customer = crmEnabled(db) ? order.customer : null;
  const loyalty = customerDiscounts(db, customer, restaurantPaise - offerPaise, discount, now);
  // Service applies to dine-in; packaging to takeaway and delivery parcels. Zomato orders get neither.
  const serviceDue = restaurant.length > 0 && orderType === "dine_in" && settings.serviceChargeBp > 0;
  const charges: ChargeInput[] = [];
  if (serviceDue && serviceCharge) charges.push({ kind: "service", label: settings.serviceChargeLabel, gstRate: settings.gstRate, bp: settings.serviceChargeBp });
  if (items.length && orderType === "parcel" && (orderTypeKind === "takeaway" || orderTypeKind === "delivery")) {
    // The flat amount per bill plus, with "Charge packaging per item" on, each line's packaging; one charge line either way.
    const perItem = [...orderItemPackaging(db, orderId).values()].reduce((sum, paise) => sum + paise, 0);
    charges.push({ kind: "packaging", label: settings.packagingChargeLabel, gstRate: settings.gstRate, amountPaise: settings.packagingChargePaise + perItem });
  }
  const priced = restaurant.map((item) => {
    const offerDiscountPaise = offers.lineDiscounts.get(item.id) ?? 0;
    return offerDiscountPaise > 0 ? { ...item, offerDiscountPaise } : item;
  });
  const reduction = discount.manualPaise + loyalty.customerDiscountPaise + loyalty.pointsValuePaise;
  if (policy && reduction + offerPaise > restaurantPaise) throw httpError(400, "Discounts cannot exceed the restaurant subtotal.");
  try { totals = policy ? calculateMixedBill(priced, alcoholAmounts, policy, reduction, mode, settings.roundOff, charges)
    : calculateBill(priced.length ? priced : [{ pricePaise: 0, qty: 1, gstRate: 0 }], reduction, mode, settings.roundOff, charges); }
  catch (err) { throw httpError(400, err instanceof Error ? err.message.replace("Discount exceeds subtotal", "The discounts are more than the bill") : "Invalid bill"); }
  // The limit is on what staff choose to give; slab discounts are set by an admin and points were earned.
  const limit = effectiveDiscountCap(db, actor);
  if (limit !== null && !actor.approvedBy && discount.manualPaise * 100 > restaurantPaise * limit) throw httpError(403, `Your discount limit is ${limit}%; an admin PIN is needed for more`, "discount_cap");
  const earned = customer && loyalty.enabled ? pointsEarned(totals.alcohol ? totals.totalPaise - totals.roundingPaise - totals.alcohol.taxablePaise - totals.alcohol.taxPaise : totals.totalPaise, loyalty.pointsPer100, customer.tier?.earnMultiplier ?? 1) : 0;
  for (const line of drinks) {
    const { net, gross } = barAmounts(line);
    totals.subtotalPaise += net;
    totals.totalPaise += gross;
  }
  if (totals.totalPaise > 1_000_000_000) throw httpError(400, "Bill exceeds supported amount");
  const { city, stateCode, pincode, showFssai, showCustomer, showTable, showServedBy, showItemGst, ...profile } = db.prepare("SELECT restaurant_name AS restaurantName, address, city, state_code AS stateCode, pincode, phone, gstin, fssai, receipt_footer AS receiptFooter, upi_id AS upiId, receipt_style AS receiptStyle, receipt_header AS receiptHeader, bill_show_fssai AS showFssai, bill_show_customer AS showCustomer, bill_show_table AS showTable, bill_show_served_by AS showServedBy, bill_show_item_gst AS showItemGst FROM settings WHERE id = 1").get() as
    Pick<ReceiptSnapshot, "restaurantName" | "address" | "gstin" | "fssai" | "receiptFooter" | "upiId" | "receiptStyle"> & { receiptHeader: string; phone: string; city: string; stateCode: string; pincode: string;
      showFssai: number; showCustomer: number; showTable: number; showServedBy: number; showItemGst: number };
  // Print choices are frozen with the bill like the rest of the profile, so changing them later never alters an issued bill.
  const billShow: BillShow = { fssai: !!showFssai, customer: !!showCustomer, table: !!showTable, servedBy: !!showServedBy, itemGst: !!showItemGst };
  // The bill keeps the address as one printed line, so later changes to the restaurant's details never alter an issued bill.
  profile.address = formatRestaurantAddress({ address: profile.address, city, stateCode, pincode });
  const gst = gstInvoiceDetails(db, profile.gstin, restaurant.length ? mode : "none", stateCode, buyer);
  const receipt: ReceiptSnapshot = { ...profile, ...gst, gstMode: mode, billShow, ...(order.soldByName ? { servedBy: order.soldByName } : {}), orderType: order.type, ...(orderTypeKind ? { orderTypeKind } : {}), ...(serviceDue && !serviceCharge ? { serviceChargeRemoved: true as const } : {}), tableName: orderTableLabel(db, orderId), splitLabel: order.splitLabel,
    ...(order.orderTypeName ? { orderTypeName: order.orderTypeName } : {}),
    ...(customer ? { customer: receiptCustomer(customer, loyalty, earned) } : {}),
    ...(totals.alcohol ? { alcohol: totals.alcohol } : {}),
    items: items.map((item) => {
      const held = contents(item);
      return { name: item.name, qty: item.qty, pricePaise: item.pricePaise, gstRate: item.gstRate, ...(item.alcohol ? { alcohol: true, alcoholRateBp: item.barPolicy!.rateBp } : {}), ...(held.length ? { contents: held } : {}),
        ...(item.addonOfItemId ? { addon: true } : {}) };
    }), ...(offers.applied.length ? { offers: offers.applied.map(({ name, discountPaise }) => ({ name, discountPaise })) } : {}), ...receiptExtra };
  if (drinks.length) {
    receipt.barTaxes = drinks.map(line => ({ lineId: line.id, name: line.tax_name, rateBp: line.tax_bp, amountPaise: barAmounts(line).tax }));
    receipt.items.push(...drinks.map(line => ({ orderItemId: line.id, name: line.name, qty: line.qty, pricePaise: line.price, gstRate: 0 })));
  }
  return { items, drinks, totals, receipt, offers, loyalty: { ...loyalty, customerId: customer?.id ?? null, pointsEarned: earned } };
}

const NO_OFFERS: OfferResult = { lineDiscounts: new Map(), applied: [], removed: [] };

/**
 * The offers running on this order right now, worked out on its billed lines (a combo counts as its own product, an
 * add-on as an ordinary line). None while the Offers module is off, and none on a Zomato order.
 */
function orderOffers(db: Database, items: Array<{ id: string; productId: string; variantId: string | null; pricePaise: number; qty: number }>,
  orderType: string, orderTypeId: string, orderTypeKind: NonNullable<ReceiptSnapshot["orderTypeKind"]> | null, removedOfferIds: string[], now: number): OfferResult {
  if (orderType === "zomato" || !moduleActive(db, "offers")) return NO_OFFERS;
  const offers = loadOffers(db);
  if (!offers.length) return NO_OFFERS;
  const category = db.prepare("SELECT category_id FROM products WHERE id = ?");
  const lines = items.map((item): OfferLine => ({ id: item.id, productId: item.productId, variantId: item.variantId,
    categoryId: (category.get(item.productId) as { category_id: string }).category_id, pricePaise: item.pricePaise, qty: item.qty }));
  return applyOffers(lines, offers, { ...offerClock(now), orderTypeId, orderTypeKind, removedOfferIds });
}

/**
 * The SAC code a tax invoice prints, and the business buyer of a B2B bill. A buyer needs the restaurant to be GST-registered, and
 * can't be the restaurant itself. Restaurant service is supplied where the restaurant is, so the place of supply is its state.
 */
function gstInvoiceDetails(db: Database, ownGstin: string, mode: GstMode, stateCode: string, buyer: BuyerDetailsInput | null): Pick<ReceiptSnapshot, "buyer" | "sacCode"> {
  const registered = ownGstin.trim() !== "";
  if (buyer && !registered) throw httpError(400, "Add the restaurant's GSTIN in Settings before issuing a GST invoice to a business");
  if (buyer && buyer.gstin === ownGstin.trim().toUpperCase()) throw httpError(400, "That is your own GSTIN; enter the buyer's GSTIN");
  const { sac_code: sacCode } = db.prepare("SELECT sac_code FROM settings WHERE id = 1").get() as { sac_code: string };
  return {
    ...(registered && mode !== "none" ? { sacCode } : {}),
    ...(buyer ? { buyer: { gstin: buyer.gstin, name: buyer.name, address: buyer.address, stateCode, stateName: GST_STATES[stateCode] ?? "" } } : {}),
  };
}

type OrderCustomer = NonNullable<NonNullable<ReturnType<typeof loadOrderJson>>["customer"]>;

/**
 * The customer's slab discount and the points they spend. Points need loyalty turned on and enough unexpired balance,
 * and may pay at most `maxRedeemPercent` of what is left of the subtotal after the other discounts.
 */
function customerDiscounts(db: Database, customer: OrderCustomer | null, subtotalPaise: number, discount: BillDiscount, now: number) {
  const settings = loyaltySettings(db);
  const slab = customer ? customerSlab(db, customer.id, subtotalPaise, localDateKey(now)) : null;
  const points = discount.redeemPoints ?? 0;
  const balance = customer && settings.enabled ? pointsBalance(db, customer.id) : 0;
  const payable = Math.max(0, subtotalPaise - discount.manualPaise - (slab?.discountPaise ?? 0));
  const capPoints = Math.floor(payable * settings.maxRedeemPercent / 100 / settings.pointValuePaise);
  if (points > 0) {
    if (!customer) throw httpError(400, "Add the customer to the order to redeem points");
    if (!settings.enabled) throw httpError(400, "Loyalty points are turned off");
    if (points < settings.minRedeemPoints) throw httpError(400, `At least ${settings.minRedeemPoints} points can be redeemed at a time`);
    if (points > balance) throw httpError(400, `${customer.name} has ${balance} points`);
    if (points > capPoints) throw httpError(400, `Points can pay up to ${settings.maxRedeemPercent}% of this bill: at most ${capPoints} points`);
  }
  return { enabled: settings.enabled, pointsPer100: settings.pointsPer100, slab, maxRedeemPoints: Math.max(0, Math.min(balance, capPoints)),
    customerDiscountPaise: slab?.discountPaise ?? 0, pointsRedeemed: points, pointsValuePaise: points * settings.pointValuePaise };
}

function receiptCustomer(customer: OrderCustomer, loyalty: ReturnType<typeof customerDiscounts>, earned: number): ReceiptCustomer {
  return {
    name: customer.name, phone: `******${customer.phone.slice(-4)}`,
    ...(customer.tier && loyalty.enabled ? { tierName: customer.tier.name } : {}),
    ...(loyalty.slab ? { typeName: loyalty.slab.typeName, slabPercent: loyalty.slab.percent, customerDiscountPaise: loyalty.slab.discountPaise } : {}),
    ...(loyalty.pointsRedeemed ? { pointsRedeemed: loyalty.pointsRedeemed, pointsValuePaise: loyalty.pointsValuePaise } : {}),
    ...(loyalty.enabled ? { pointsEarned: earned, pointsBalance: customer.pointsBalance - loyalty.pointsRedeemed + earned } : {}),
  };
}

/** The bill's discount reason: what staff typed, then the slab and points parts. */
function discountNote(manual: string | null, loyalty: ReturnType<typeof priceOrder>["loyalty"]): string | null {
  const parts = [manual || null,
    loyalty.slab ? `${loyalty.slab.typeName} ${loyalty.slab.percent}%` : null,
    loyalty.pointsRedeemed ? `${loyalty.pointsRedeemed} loyalty points` : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Creates the bill for an open order: bill row, tax lines, report lines, stock deduction, and the order moves to `billed`.
 * Call inside an open `db.transaction`. Printing and broadcasting are the caller's job; the returned stock IDs are for `publishStock`.
 */
export function issueBill(db: Database, orderId: string, opts: {
  discountPaise: number; discountNote: string | null; redeemPoints?: number; removedOfferIds?: string[]; clientRef: string; requestJson: string; actorId: string; role: IssueRole; approvedBy?: string | null;
  gstMode?: GstMode; receiptExtra?: Partial<ReceiptSnapshot>; buyer?: BuyerDetailsInput | null; serviceCharge?: boolean;
  /** The clock reading the bill is priced and stamped on; the create route passes the one its preview key was checked on. */
  now?: number;
}): { billId: string; changedStockIds: string[] } {
  const now = opts.now ?? Date.now();
  const { drinks, totals, receipt, loyalty, offers } = priceOrder(db, orderId, { manualPaise: opts.discountPaise, redeemPoints: opts.redeemPoints ?? 0, removedOfferIds: opts.removedOfferIds ?? [] }, { id: opts.actorId, role: opts.role, approvedBy: opts.approvedBy ?? null }, opts.gstMode, opts.receiptExtra, opts.buyer ?? null, opts.serviceCharge ?? true, now);
  const id = uuidv7();
  const billNo = nextSequence(db, "bill_no");
  const invoiceNo = nextInvoiceNo(db, readBillingSettings(db).invoicePrefix, now);
  const settings = loyaltySettings(db);
  // A random, unguessable link for the receipt's feedback QR; Zomato's customers are not ours to ask.
  const isZomato = (db.prepare("SELECT type FROM orders WHERE id = ?").get(orderId) as { type: string }).type === "zomato";
  const feedbackToken = settings.feedbackEnabled && !isZomato && crmEnabled(db) ? randomBytes(24).toString("base64url") : null;
  db.prepare(`INSERT INTO bills (id, bill_no, invoice_no, order_id, subtotal_paise, discount_paise, offer_discount_paise, discount_note,
    cgst_paise, sgst_paise, rounding_paise, total_paise, charges_paise, created_at, created_by, client_ref, request_json, receipt_json, discount_approved_by,
    customer_id, customer_discount_paise, points_redeemed, points_value_paise, feedback_token, buyer_gstin, buyer_name, buyer_address)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, billNo, invoiceNo, orderId, totals.subtotalPaise,
      totals.discountPaise, totals.offerDiscountPaise ?? 0, discountNote(opts.discountNote, loyalty), totals.cgstPaise, totals.sgstPaise, totals.roundingPaise,
      totals.totalPaise, (totals.charges ?? []).reduce((sum, c) => sum + c.amountPaise, 0), now, opts.actorId, opts.clientRef, opts.requestJson, JSON.stringify(receipt), opts.discountPaise > 0 ? opts.approvedBy ?? null : null,
      loyalty.customerId, loyalty.customerDiscountPaise, loyalty.pointsRedeemed, loyalty.pointsValuePaise, feedbackToken,
      receipt.buyer?.gstin ?? null, receipt.buyer?.name ?? null, receipt.buyer ? receipt.buyer.address || null : null);
  // Each offer's name and amount, and where on the lines its money went; written once, before the report lines read them.
  for (const offer of offers.applied) {
    db.prepare("INSERT INTO bill_offers (bill_id, offer_id, name, discount_paise) VALUES (?, ?, ?, ?)").run(id, offer.offerId, offer.name, offer.discountPaise);
    for (const line of offer.perLine) db.prepare("INSERT INTO bill_offer_lines (bill_id, order_item_id, offer_id, discount_paise) VALUES (?, ?, ?, ?)").run(id, line.lineId, offer.offerId, line.discountPaise);
  }
  // Record any expired points first so this bill's redemption comes out of points that are still good.
  if (loyalty.customerId && (loyalty.pointsRedeemed || loyalty.pointsEarned)) sweepExpiry(db, loyalty.customerId, now);
  const ledger = db.prepare(`INSERT INTO loyalty_ledger (id, customer_id, kind, points, bill_id, created_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  if (loyalty.customerId && loyalty.pointsRedeemed) ledger.run(uuidv7(), loyalty.customerId, "redeem", -loyalty.pointsRedeemed, id, now, opts.actorId, null);
  if (loyalty.customerId && loyalty.pointsEarned) ledger.run(uuidv7(), loyalty.customerId, "earn", loyalty.pointsEarned, id, now, opts.actorId, earnExpiry(settings, now));
  for (const tax of totals.taxes) db.prepare("INSERT INTO bill_taxes (id, bill_id, gst_rate, taxable_paise, cgst_paise, sgst_paise) VALUES (?, ?, ?, ?, ?, ?)").run(uuidv7(), id, tax.gstRate, tax.taxablePaise, tax.cgstPaise, tax.sgstPaise);
  // The bill's round-off goes on the items, so charges usually carry none. The items take only what they can: all of it
  // when they are worth 0 after discount, and no more than their value when it is negative. The rest goes on the charges
  // (by value), so no item report line, and no charge, is left with a negative total.
  const charges = totals.charges ?? [];
  const chargeValues = charges.map((c) => c.taxablePaise + c.cgstPaise + c.sgstPaise);
  const itemValue = totals.totalPaise - drinks.reduce((sum, line) => sum + barAmounts(line).gross, 0) - totals.roundingPaise - chargeValues.reduce((sum, n) => sum + n, 0);
  const itemRounding = itemValue === 0 ? 0 : Math.max(totals.roundingPaise, -itemValue);
  const chargeShare = charges.length ? totals.roundingPaise - itemRounding : 0;
  const chargeRounding = chargeShare !== 0 ? allocatePaise(chargeShare, chargeValues) : charges.map(() => 0);
  charges.forEach((c, i) => db.prepare("INSERT INTO bill_charges (bill_id, kind, label, percent_bp, gst_rate, amount_paise, taxable_paise, cgst_paise, sgst_paise, rounding_paise) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, c.kind, c.label, c.percentBp ?? null, c.gstRate, c.amountPaise, c.taxablePaise, c.cgstPaise, c.sgstPaise, chargeRounding[i]!));
  saveReportLines(db, id);
  recordBilledDrinks(db, id, orderId, drinks);
  // All remaining pending items are stationless; deduct before changing status.
  const pending = db.prepare("SELECT id FROM order_items WHERE order_id = ? AND status = 'pending'").all(orderId) as { id: string }[];
  const changedStockIds = consumeStock(db, pending.map((item) => item.id), opts.actorId);
  changedStockIds.push(...consumeBarStock(db, orderId, opts.actorId));
  db.prepare("UPDATE order_items SET status = 'sent' WHERE order_id = ? AND status = 'pending'").run(orderId);
  db.prepare("UPDATE orders SET status = 'billed' WHERE id = ?").run(orderId);
  return { billId: id, changedStockIds };
}

/**
 * Records the payments for an unpaid bill, marks the bill paid and settles its order. Returns the linked table IDs,
 * read before settling deactivates the table links. Call inside an open `db.transaction`; replay detection by
 * `clientRef` is the caller's job.
 */
const PAYMENT_NAMES = { cash: "Cash", card: "Card", upi: "UPI" } as const;

export function settleBill(db: Database, billId: string, opts: {
  payments: Array<{ mode: PaymentMode; amountPaise: number; refNote?: string | null }>; clientRef: string; requestJson: string; actorId: string; shiftId?: string | undefined;
}): string[] {
  const bill = db.prepare("SELECT * FROM bills WHERE id = ?").get(billId) as BillRow | undefined;
  if (!bill) throw httpError(404, "bill not found");
  if (bill.status !== "unpaid") throw httpError(409, "Bill already settled or void");
  const order = loadOrderJson(db, bill.order_id);
  if (order?.status !== "billed") throw httpError(409, "Order is not billed");
  const amount = opts.payments.reduce((sum, p) => sum + p.amountPaise, 0);
  if (amount !== bill.total_paise) throw httpError(400, "Payments must exactly match the bill total");
  const now = Date.now();
  const linkedTables = linkedTableIds(db, bill.order_id);
  db.prepare("INSERT INTO bill_settlements (bill_id, client_ref, request_json, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(billId, opts.clientRef, opts.requestJson, opts.actorId, now);
  const shiftId = opts.payments.some(p => p.mode === "cash") ? tradingShift(db, opts.actorId) : null;
  if (opts.shiftId && shiftId !== opts.shiftId) throw httpError(409, "Drawer shift changed. Review the cash payment.");
  for (const payment of opts.payments) db.prepare("INSERT INTO payments (id, bill_id, mode, amount_paise, ref_note, created_at, shift_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(uuidv7(), billId, payment.mode, payment.amountPaise, payment.refNote || null, now, payment.mode === "cash" ? shiftId : null);
  db.prepare("UPDATE bills SET status = 'paid' WHERE id = ?").run(billId);
  db.prepare("UPDATE orders SET status = 'settled', closed_at = ? WHERE id = ?").run(now, bill.order_id);
  return linkedTables;
}

export function registerBilling(app: FastifyInstance): void {
  const db = app.db;
  const read = app.requirePermission("bills.read");
  const create = app.requirePermission("bills.create");
  const getBill = (id: string): Bill => loadBill(db, id);
  function printBill(bill: Bill, p: PrinterRow) {
    const profile = readProfile(p.receipt_profile);
    return app.printQueue.enqueue(p, "receipt", `Bill #${bill.billNo}`, receiptSlip(bill, p.paper_width, profile), profile.copies);
  }
  // Rendering is best effort so a bad printer profile cannot block the sale; the queue insert stays atomic with the bill.
  function printNewBill(bill: Bill, p: PrinterRow) {
    const rendered = bestEffortPrint(app.log, `Bill #${bill.billNo}`, () => {
      const profile = readProfile(p.receipt_profile);
      return { bytes: receiptSlip(bill, p.paper_width, profile), copies: profile.copies };
    });
    const job = rendered.value ? app.printQueue.enqueue(p, "receipt", `Bill #${bill.billNo}`, rendered.value.bytes, rendered.value.copies) : null;
    return { value: job, error: rendered.error };
  }
  /** `linkedTables` are the tables linked to a combined order; they change state together with its own table. */
  function broadcast(orderId: string, linkedTables: string[]) {
    const order = loadOrderJson(db, orderId)!;
    app.broadcast("order.updated", { order });
    if (order.tableId) app.broadcast("table.changed", { tableId: order.tableId });
    for (const tableId of linkedTables) if (tableId !== order.tableId) app.broadcast("table.changed", { tableId });
    return order;
  }
  /** Zomato orders close only through Picked up (zomato-desk.ts), which calls issueBill and settleBill itself. */
  function refuseZomato(type: string | undefined) {
    if (type === "zomato") throw httpError(409, "Zomato orders are billed and closed with Picked up on the Zomato desk", "zomato_order");
  }
  const orderType = (orderId: string) => (db.prepare("SELECT type FROM orders WHERE id = ?").get(orderId) as { type: string } | undefined)?.type;
  function preview(orderId: string, body: z.infer<typeof BillPreview>, actor: BillActor, now = Date.now()) {
    refuseZomato(orderType(orderId));
    const { items, totals, receipt, loyalty, offers } = priceOrder(db, orderId, { manualPaise: body.discountPaise, redeemPoints: body.redeemPoints, removedOfferIds: body.removedOfferIds }, actor, undefined, undefined, body.buyer, body.serviceCharge, now);
    // The applied offers are in the key, so an offer that starts, ends or changes before the bill is issued sends the cashier back to review.
    const previewKey = createHash("sha256").update(JSON.stringify({ orderId, items, receipt, totals, offers: offers.applied, discountNote: body.discountNote, serviceCharge: body.serviceCharge })).digest("hex");
    return { ...totals, receipt, previewKey, maxRedeemPoints: loyalty.maxRedeemPoints,
      offers: offers.applied.map(({ offerId, name, discountPaise }) => ({ offerId, name, discountPaise })), removedOffers: offers.removed };
  }

  /**
   * A discount above the signed-in user's limit needs an admin PIN. Returns the approving admin's id, or null when the
   * discount is within the limit. Runs before the write transaction because checking a PIN is asynchronous.
   */
  async function discountApproval(req: FastifyRequest, orderId: string, body: z.infer<typeof BillPreview>): Promise<string | null> {
    try { priceOrder(db, orderId, { manualPaise: body.discountPaise, redeemPoints: body.redeemPoints, removedOfferIds: body.removedOfferIds }, { id: req.user.id, role: req.user.role }, undefined, undefined, body.buyer, body.serviceCharge); return null; }
    catch (err) {
      if (!isDiscountCapError(err) || !body.approverPin) throw err;
      return (await resolveApprover(app, req, body.approverPin)).id;
    }
  }
  app.post("/api/orders/:id/bill-preview", { preHandler: create }, async (req) => {
    const { id } = req.params as { id: string };
    const body = BillPreview.parse(req.body ?? {});
    refuseZomato(orderType(id));
    const approvedBy = await discountApproval(req, id, body);
    return { preview: preview(id, body, { id: req.user.id, role: req.user.role, approvedBy }) };
  });
  app.get("/api/orders/:id/bill", { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string };
    const row = db.prepare("SELECT id FROM bills WHERE order_id = ?").get(id) as { id: string } | undefined;
    return { bill: row ? getBill(row.id) : null };
  });
  const settlementSchema = BillSettle.extend({ shiftId: z.string().min(1).optional() });
  const checkoutSchema = BillCreate.safeExtend({ settlement: settlementSchema });
  async function createBill(req: FastifyRequest, reply: FastifyReply, checkout: boolean) {
    const { id: orderId } = req.params as { id: string };
    const { approverPin, ...body } = BillCreate.parse(req.body);
    const payment = checkout ? checkoutSchema.parse(req.body).settlement : null;
    if (payment?.payments.some(row => row.mode === "cash") && !payment.shiftId) throw httpError(400, "Choose a drawer shift for cash checkout");
    // The PIN is a credential: it approves this request but is never stored in the replay record.
    const requestJson = JSON.stringify({ orderId, ...body, ...(payment ? { payment, cashierId: req.user.id } : {}) });
    // A replay of an already-issued bill needs no approval; the transaction below answers it.
    const replayed = db.prepare("SELECT 1 FROM bills WHERE client_ref = ?").get(body.clientRef) !== undefined;
    if (!replayed) refuseZomato(orderType(orderId));
    const approvedBy = replayed ? null : await discountApproval(req, orderId, { ...body, approverPin });
    const changedStockIds: string[] = [];
    const result = db.transaction(() => {
      const existing = db.prepare("SELECT * FROM bills WHERE client_ref = ?").get(body.clientRef) as BillRow | undefined;
      if (existing) {
        if (existing.request_json !== requestJson) throw httpError(409, "Billing reference already used for a different request");
        return { billId: existing.id, created: false, job: null, printError: null, linkedTables: [] as string[] };
      }
      refuseZomato(orderType(orderId));
      if (!checkout && attachedBarLines(db, orderId).length) throw httpError(409, "Use checkout to settle this order and its linked bar tab together");
      if (db.prepare("SELECT id FROM bills WHERE order_id = ?").get(orderId)) throw httpError(409, "Order already billed; reload to view its bill");
      // One clock reading for the whole create: the key check and the bill itself see the same offers and slab date.
      const now = Date.now();
      const value = preview(orderId, body, { id: req.user.id, role: req.user.role, approvedBy }, now);
      if (value.previewKey !== body.previewKey) throw httpError(409, "Order changed; review a fresh bill preview");
      // No printer field: this device's bill printer. A printer in the request is the cashier's choice for this bill.
      const target = checkout ? null : receiptPrinter(app, req.device, body.printerId);
      const issued = issueBill(db, orderId, { discountPaise: body.discountPaise, discountNote: body.discountNote ?? null, redeemPoints: body.redeemPoints, removedOfferIds: body.removedOfferIds, clientRef: body.clientRef, requestJson, actorId: req.user.id, role: req.user.role, approvedBy, buyer: body.buyer, serviceCharge: body.serviceCharge, now });
      changedStockIds.push(...issued.changedStockIds);
      const tables = payment ? settleBill(db, issued.billId, {
        ...payment, actorId: req.user.id, requestJson: JSON.stringify({billId: issued.billId, payments: payment.payments}),
      }) : linkedTableIds(db, orderId);
      const print = target ? printNewBill(getBill(issued.billId), target) : { value: null, error: null };
      return { billId: issued.billId, created: true, job: print.value, printError: print.error, linkedTables: tables };
    })();
    const bill = getBill(result.billId);
    if (result.created) publishStock(app, changedStockIds);
    const order = result.created ? broadcast(orderId, result.linkedTables) : loadOrderJson(db, orderId);
    let job = result.job;
    let printError = result.printError;
    if (result.created && checkout) {
      try {
        const target = receiptPrinter(app, req.device, body.printerId);
        if (target) {
          const printed = printNewBill(bill, target);
          job = printed.value;
          printError = printed.error;
        }
      } catch { printError = "Payment recorded. Receipt could not be queued."; }
    }
    return reply.status(result.created ? 201 : 200).send({ bill, order, job, printError });
  }
  app.post("/api/orders/:id/bill", { preHandler: create }, (req, reply) => createBill(req, reply, false));
  app.post("/api/orders/:id/checkout", { preHandler: [create, app.requirePermission("bills.settle")] }, (req, reply) => createBill(req, reply, true));
  app.post("/api/bills/:id/settle", { preHandler: app.requirePermission("bills.settle") }, async (req) => {
    const { id } = req.params as { id: string };
    const body = settlementSchema.parse(req.body);
    const requestJson = JSON.stringify({ billId: id, payments: body.payments });
    // Settling deactivates the order's table links, so the linked tables are read inside the transaction.
    const changed = db.transaction((): string[] | null => {
      const replay = db.prepare("SELECT bill_id, request_json FROM bill_settlements WHERE client_ref = ?").get(body.clientRef) as { bill_id: string; request_json: string } | undefined;
      if (replay) {
        if (replay.bill_id !== id || replay.request_json !== requestJson) throw httpError(409, "Settlement reference already used for a different request");
        return null;
      }
      refuseZomato((db.prepare("SELECT o.type FROM bills b JOIN orders o ON o.id = b.order_id WHERE b.id = ?").get(id) as { type: string } | undefined)?.type);
      // A method switched off in Settings is refused for new payments; a replay above still answers as before.
      const taken = orderSettings(db).paymentModes;
      const off = body.payments.find((p) => !taken.includes(p.mode));
      if (off) throw httpError(409, `${PAYMENT_NAMES[off.mode]} payments are turned off in Settings. Use another payment method.`);
      return settleBill(db, id, { shiftId: body.shiftId, payments: body.payments, clientRef: body.clientRef, requestJson, actorId: req.user.id });
    })();
    const bill = getBill(id);
    return { bill, order: changed ? broadcast(bill.orderId, changed) : loadOrderJson(db, bill.orderId) };
  });
  app.get("/api/bills", { preHandler: read }, async (req) => {
    const query = z.object({ status: z.enum(["unpaid", "paid", "all"]).default("all"), before: z.coerce.number().int().positive().optional() }).parse(req.query);
    const rows = db.prepare("SELECT id FROM bills WHERE (? = 'all' OR status = ?) AND bill_no < ? ORDER BY bill_no DESC LIMIT 100").all(query.status, query.status, query.before ?? Number.MAX_SAFE_INTEGER) as { id: string }[];
    return { bills: rows.map((r) => getBill(r.id)) };
  });
  app.get("/api/bills/:id", { preHandler: read }, async (req) => ({ bill: getBill((req.params as { id: string }).id) }));
  app.get("/api/bills/:id/upi-qr", { preHandler: read }, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const bill = getBill((req.params as { id: string }).id);
    const payment = billUpiPayment(bill);
    return { payment: payment ? {
      billId: bill.id, billNo: bill.billNo, invoiceNo: bill.invoiceNo, restaurantName: bill.receipt.restaurantName,
      upiId: payment.upiId, amountPaise: payment.amountPaise, ...(payment.sample ? { sample: true } : {}),
      qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(upiQrSvg(payment.uri)).toString("base64")}`,
    } : null };
  });
  app.get("/api/billing-printers", { preHandler: read }, async () => ({
    printers: db.prepare("SELECT id, name, paper_width AS paperWidth FROM printers WHERE is_active = 1 ORDER BY name").all(),
  }));
  app.post("/api/bills/:id/print", { preHandler: app.requirePermission("bills.print") }, async (req, reply) => {
    const bill = getBill((req.params as { id: string }).id);
    // Zomato bills are never printed: Zomato issues the customer's invoice.
    if (bill.receipt.orderType === "zomato") throw httpError(409, "Zomato bills are not printed", "zomato_order");
    const target = receiptPrinter(app, req.device, BillPrint.parse(req.body ?? {}).printerId);
    // Asked to print with nowhere to print to: say so, where issuing a bill would simply not print.
    if (!target) throw httpError(400, "Choose an active receipt printer");
    return reply.status(202).send({ job: printBill(bill, target) });
  });
  app.get("/api/bills/:id/print-jobs", { preHandler: read }, async (req) => {
    const bill = getBill((req.params as { id: string }).id);
    return { jobs: app.printQueue.jobs().filter((job) => job.kind === "receipt" && job.label === `Bill #${bill.billNo}`) };
  });
  app.get("/api/bills/:id/receipt", { preHandler: read }, async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    return reply.type("text/html; charset=utf-8").send(receiptHtml(getBill((req.params as { id: string }).id)));
  });
}
