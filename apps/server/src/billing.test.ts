import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { saveReportLines, uuidv7, type Bill } from "@masalapos/domain";
import { auth, createUser, enableIntegration, setupAdmin, createTradingUser, freshAppWithFakeSink, setupTradingAdmin } from "./test-helpers.js";
import { billUpiPayment } from "@masalapos/print";
import { setModuleEnabled } from "./modules.js";
import { activityEvents } from "./staff-activity.js";

describe("billing and day-end", () => {
  let app: FastifyInstance;
  let token: string;
  let adminName: string;
  let productId: string;
  let fake: ReturnType<typeof freshAppWithFakeSink>["fake"];
  beforeEach(async () => {
    ({ app, fake } = freshAppWithFakeSink());
    let admin;
    ({ token, user: admin } = await setupTradingAdmin(app)); adminName = admin.name;
    const category = await app.inject({ method: "POST", url: "/api/categories", headers: auth(token), payload: { name: "Food" } });
    const product = await app.inject({ method: "POST", url: "/api/products", headers: auth(token), payload: { name: "Meal", categoryId: category.json().category.id, pricePaise: 10500, gstRate: 5, kotStationId: null } });
    expect(product.statusCode).toBe(201); productId = product.json().product.id;
  });
  afterEach(async () => { await app.close(); app.db.close(); });
  async function order(tableId?: string, empty = false) {
    const res = await app.inject({ method: "POST", url: "/api/orders", headers: auth(token), payload: { clientRef: uuidv7(), type: tableId ? "dine_in" : "parcel", tableId: tableId ?? null } });
    const id = res.json().order.id as string;
    if (!empty) {
      const add = await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId, qty: 1, clientRef: uuidv7() }] } });
      expect(add.statusCode).toBe(200);
    }
    return id;
  }
  async function billRequest(orderId: string, extra: Record<string, unknown> = {}) {
    const preview = await app.inject({ method: "POST", url: `/api/orders/${orderId}/bill-preview`, headers: auth(token), payload: { discountPaise: 0, ...extra } });
    expect(preview.statusCode).toBe(200);
    return { clientRef: uuidv7(), previewKey: preview.json().preview.previewKey, ...extra };
  }
  async function issue(orderId: string) {
    const res = await app.inject({ method: "POST", url: `/api/orders/${orderId}/bill`, headers: auth(token), payload: await billRequest(orderId) });
    expect(res.statusCode).toBe(201); return res.json().bill as Bill;
  }
  const pay = (bill: Bill, clientRef = uuidv7()) => app.inject({ method: "POST", url: `/api/bills/${bill.id}/settle`, headers: auth(token), payload: { clientRef, payments: bill.totalPaise ? [{ mode: "cash", amountPaise: bill.totalPaise }] : [] } });

  it("issues once, consumes stationless items, freezes mutations, replays without reprinting", async () => {
    const p = await app.inject({ method: "POST", url: "/api/printers", headers: auth(token), payload: { name: "Receipt", kind: "network", connection: "127.0.0.1:9100", paperWidth: 58 } });
    const id = await order(); const body = await billRequest(id, { printerId: p.json().printer.id });
    const send = () => app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body });
    const first = await send(); const replay = await send();
    expect(first.statusCode).toBe(201); expect(replay.statusCode).toBe(200);
    expect(replay.json().bill).toEqual(first.json().bill);
    expect(first.json().bill.totalPaise).toBe(10500);
    expect(first.json().order.items[0].status).toBe("sent");
    expect(fake.sent).toHaveLength(1);
    const jobs = await app.inject({ url: `/api/bills/${first.json().bill.id}/print-jobs`, headers: auth(token) });
    expect(jobs.json().jobs).toHaveLength(1);
    expect(jobs.json().jobs[0].kind).toBe("receipt");
    const mutate = await app.inject({ method: "PATCH", url: `/api/order-items/${first.json().order.items[0].id}`, headers: auth(token), payload: { qty: 2 } });
    expect(mutate.statusCode).toBe(409);
    const active = await app.inject({ url: "/api/orders", headers: auth(token) });
    expect(active.json().orders.map((o: { id: string }) => o.id)).toContain(id);
  });
  it("rejects stale previews and conflicting reference reuse without gaps", async () => {
    const id = await order(); const body = await billRequest(id);
    await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId, qty: 1 }] } });
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body })).statusCode).toBe(409);
    const fresh = await billRequest(id);
    const issued = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: fresh });
    expect(issued.json().bill.billNo).toBe(1);
    const conflict = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: { ...fresh, discountPaise: 100, discountNote: "changed" } });
    expect(conflict.statusCode).toBe(409);
    expect((await issue(await order())).billNo).toBe(2);
  });
  it("rolls the bill sequence back on a database write failure", async () => {
    const id = await order(); const body = await billRequest(id);
    app.db.exec("CREATE TRIGGER reject_tax BEFORE INSERT ON bill_taxes BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body })).statusCode).toBe(500);
    expect(app.db.prepare("SELECT value FROM sequences WHERE name = 'bill_no'").get()).toEqual({ value: 0 });
    expect(app.db.prepare("SELECT status FROM orders WHERE id = ?").get(id)).toEqual({ status: "open" });
    app.db.exec("DROP TRIGGER reject_tax");
    expect((await issue(id)).billNo).toBe(1);
  });
  it("rejects empty and unsent kitchen orders but allows takeaway billing after KOT", async () => {
    const empty = await order(undefined, true);
    expect((await app.inject({ method: "POST", url: `/api/orders/${empty}/bill-preview`, headers: auth(token), payload: {} })).statusCode).toBe(409);
    const station = app.db.prepare("SELECT id FROM kot_stations LIMIT 1").get() as { id: string };
    app.db.prepare("UPDATE products SET kot_station_id = ? WHERE id = ?").run(station.id, productId);
    const id = await order();
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill-preview`, headers: auth(token), payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/send`, headers: auth(token) })).statusCode).toBe(200);
    expect((await issue(id)).totalPaise).toBe(10500);
  });
  it("bills a table with sent, not-done KOTs", async () => {
    const table = await app.inject({ method: "POST", url: "/api/tables", headers: auth(token), payload: { name: "T1" } });
    const station = app.db.prepare("SELECT id FROM kot_stations LIMIT 1").get() as { id: string };
    app.db.prepare("UPDATE products SET kot_station_id = ? WHERE id = ?").run(station.id, productId);
    const id = await order(table.json().table.id);
    const sent = await app.inject({ method: "POST", url: `/api/orders/${id}/send`, headers: auth(token) });
    const kotId = sent.json().kots[0].id;
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill-preview`, headers: auth(token), payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/orders/${id}`, headers: auth(token) })).json().order).not.toHaveProperty("kitchenAcceptanceRequired");
    expect((await issue(id)).totalPaise).toBe(10500);
    expect(app.db.prepare("SELECT accepted_at, done_at FROM kots WHERE id = ?").get(kotId)).toEqual({ accepted_at: null, done_at: null });
  });
  it("still issues the bill when the receipt cannot be queued for printing", async () => {
    const p = await app.inject({ method: "POST", url: "/api/printers", headers: auth(token), payload: { name: "Receipt", kind: "network", connection: "127.0.0.1:9100", paperWidth: 58 } });
    const id = await order(); const body = await billRequest(id, { printerId: p.json().printer.id });
    app.db.prepare("UPDATE printers SET receipt_profile = 'not json' WHERE id = ?").run(p.json().printer.id);
    const res = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body });
    expect(res.statusCode).toBe(201);
    expect(res.json().job).toBeNull();
    expect(res.json().printError).toMatch(/could not be queued for printing/);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bills").get()).toEqual({ n: 1 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM print_jobs").get()).toEqual({ n: 0 });
    expect(app.db.prepare("SELECT status FROM orders WHERE id = ?").get(id)).toEqual({ status: "billed" });
  });
  it("refuses a payment method switched off in Settings, but still replays a settle already made", async () => {
    const paid = await issue(await order());
    const replayRef = uuidv7();
    expect((await pay(paid, replayRef)).statusCode).toBe(200);
    const off = await app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: { restaurantName: "Cafe Test", paymentModes: ["upi", "card"] } });
    expect(off.statusCode).toBe(200);
    // The cash settle sent before the change is a replay, so it still answers as it did.
    expect((await pay(paid, replayRef)).statusCode).toBe(200);
    const bill = await issue(await order());
    const cash = await pay(bill);
    expect(cash.statusCode).toBe(409);
    expect(cash.json().error).toMatch(/Cash payments are turned off/);
    const upi = await app.inject({ method: "POST", url: `/api/bills/${bill.id}/settle`, headers: auth(token), payload: { clientRef: uuidv7(), payments: [{ mode: "upi", amountPaise: bill.totalPaise }] } });
    expect(upi.statusCode).toBe(200);
  });

  it("records exact split payments once and leaves a split table occupied until all settle", async () => {
    const t = await app.inject({ method: "POST", url: "/api/tables", headers: auth(token), payload: { name: "T1" } });
    const tableId = t.json().table.id as string;
    const a = await issue(await order(tableId)); const b = await issue(await order(tableId));
    const clientRef = uuidv7(); const payload = { clientRef, payments: [{ mode: "cash", amountPaise: 5000 }, { mode: "upi", amountPaise: 5500, refNote: "txn-123" }] };
    const settle = () => app.inject({ method: "POST", url: `/api/bills/${a.id}/settle`, headers: auth(token), payload });
    expect((await settle()).statusCode).toBe(200); expect((await settle()).statusCode).toBe(200);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 2 });
    expect((await app.inject({ url: "/api/tables", headers: auth(token) })).json().tables[0].status).toBe("billed");
    expect((await pay(b)).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/tables", headers: auth(token) })).json().tables[0].status).toBe("free");
    const changed = await app.inject({ method: "POST", url: `/api/bills/${a.id}/settle`, headers: auth(token), payload: { ...payload, payments: [{ mode: "card", amountPaise: 10500 }] } });
    expect(changed.statusCode).toBe(409);
  });
  it("rejects short or excess payment and settles a fully discounted bill without a zero payment row", async () => {
    const b = await issue(await order());
    for (const amountPaise of [10499, 10501]) expect((await app.inject({ method: "POST", url: `/api/bills/${b.id}/settle`, headers: auth(token), payload: { clientRef: uuidv7(), payments: [{ mode: "cash", amountPaise }] } })).statusCode).toBe(400);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
    const id = await order(); const payload = await billRequest(id, { discountPaise: 10500, discountNote: "Complimentary" });
    const free = (await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload })).json().bill as Bill;
    expect(free.totalPaise).toBe(0); expect((await pay(free)).statusCode).toBe(200);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
  });
  const putSettings = (fields: object) => app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: { restaurantName: "Cafe", gstin: "29ABCDE1234F1Z5", ...fields } });
  it("issues a tax invoice in included mode and keeps the receipt snapshot despite later settings and catalog edits", async () => {
    const profile = { restaurantName: "Original", address: "12 MG Road", gstin: "29ABCDE1234F1Z5", fssai: "12345678901234", gstMode: "included", receiptStyle: "modern" };
    expect((await app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: profile })).statusCode).toBe(200);
    const bill = await issue(await order());
    expect(bill.receipt.gstMode).toBe("included");
    expect(bill).toMatchObject({ subtotalPaise: 10500, totalPaise: 10500, cgstPaise: 250, sgstPaise: 250 });
    expect(bill.taxes).toEqual([{ gstRate: 5, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 }]);
    expect(bill.receipt.receiptStyle).toBe("modern");
    expect(bill.receipt).toMatchObject({ address: "12 MG Road, Bengaluru, Karnataka - 560001", phone: "9845012345" });
    await app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: { restaurantName: "Changed", gstMode: "none", receiptStyle: "compact" } });
    app.db.prepare("UPDATE products SET name = 'Changed', price_paise = 20000 WHERE id = ?").run(productId);
    const stored = (await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill;
    expect(stored).toEqual(bill);
    const receipt = await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) });
    expect(receipt.body).toContain("Original"); expect(receipt.body).not.toContain("Changed");
    expect(receipt.body).toContain("<h2>Tax invoice</h2>"); expect(receipt.body).toContain("Includes GST");
    expect(receipt.body).toContain('class="bill bill--modern"');
    const later = await issue(await order());
    expect(later.receipt.gstMode).toBe("none"); expect(later.cgstPaise).toBe(0);
  });
  it("freezes header, print toggles and served-by into the bill", async () => {
    expect((await putSettings({ receiptHeader: "Pure veg", billShowItemGst: true })).statusCode).toBe(200);
    const bill = await issue(await order());
    expect(bill.receipt).toMatchObject({ receiptHeader: "Pure veg", billShow: { fssai: true, customer: true, table: true, servedBy: false, itemGst: true }, servedBy: adminName });
    expect((await putSettings({ receiptHeader: "Changed", billShowItemGst: false, billShowServedBy: true })).statusCode).toBe(200);
    const stored = (await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill as Bill;
    expect(stored.receipt.receiptHeader).toBe("Pure veg");
    expect(stored.receipt.billShow).toEqual({ fssai: true, customer: true, table: true, servedBy: false, itemGst: true });
  });
  it("issues a GST-free bill in none mode, whatever the GSTIN, and leaves earlier bills alone", async () => {
    const before = await issue(await order());
    expect(before.receipt.gstMode).toBe("included");
    expect((await putSettings({ gstMode: "none" })).json().settings.gstMode).toBe("none");
    const bill = await issue(await order());
    expect(bill).toMatchObject({ subtotalPaise: 10500, cgstPaise: 0, sgstPaise: 0, totalPaise: 10500 });
    expect(bill.receipt.gstMode).toBe("none");
    expect(app.db.prepare("SELECT taxable_paise AS t, cgst_paise + sgst_paise AS tax FROM bill_report_lines WHERE bill_id = ?").get(bill.id)).toEqual({ t: 10500, tax: 0 });
    const receipt = (await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) })).body;
    expect(receipt).toContain("Bill of supply"); expect(receipt).toContain("GSTIN: 29ABCDE1234F1Z5");
    expect(receipt).not.toMatch(/CGST|SGST|Taxable @|Includes GST/);
    await putSettings({ gstMode: "included" });
    expect((await issue(await order())).cgstPaise).toBe(250);
    expect((await app.inject({ url: `/api/bills/${before.id}`, headers: auth(token) })).json().bill).toEqual(before);
  });
  it("keeps report lines non-negative and adding up to the bill in every GST mode", async () => {
    const category = (await app.inject({ url: "/api/categories", headers: auth(token) })).json().categories[0].id as string;
    const soda = (await app.inject({ method: "POST", url: "/api/products", headers: auth(token), payload: { name: "Soda", categoryId: category, pricePaise: 9013, gstRate: 18, kotStationId: null } })).json().product.id as string;
    for (const gstMode of ["included", "exclusive", "none"]) {
      expect((await putSettings({ gstMode })).statusCode, gstMode).toBe(200);
      const res = await app.inject({ method: "POST", url: "/api/orders", headers: auth(token), payload: { clientRef: uuidv7(), type: "parcel", tableId: null } });
      const id = res.json().order.id as string;
      await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId, qty: 1, clientRef: uuidv7() }, { productId: soda, qty: 2, clientRef: uuidv7() }] } });
      const bill = (await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: await billRequest(id, { discountPaise: 4603, discountNote: "Regular" }) })).json().bill as Bill;
      expect(bill.receipt.gstMode).toBe(gstMode);
      const lines = app.db.prepare("SELECT discount_paise AS d, taxable_paise AS t, cgst_paise AS c, sgst_paise AS s, rounding_paise AS r, total_paise AS total FROM bill_report_lines WHERE bill_id = ? AND parent_order_item_id IS NULL").all(bill.id) as Array<{ d: number; t: number; c: number; s: number; r: number; total: number }>;
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line.d, gstMode).toBeGreaterThanOrEqual(0);
        expect(line.total, gstMode).toBe(line.t + line.c + line.s + line.r);
      }
      expect(lines.reduce((sum, l) => sum + l.d, 0), gstMode).toBe(4603);
      expect(lines.reduce((sum, l) => sum + l.total, 0), gstMode).toBe(bill.totalPaise);
    }
  });
  it("issues a tax invoice with GST added on top and keeps it when the setting switches back", async () => {
    expect((await putSettings({ gstMode: "exclusive" })).statusCode).toBe(200);
    const bill = await issue(await order());
    // ₹105 before GST at 5%: CGST = SGST = round-half-up(262.5) = 263; 110.26 rounds to 110.
    expect(bill).toMatchObject({ subtotalPaise: 10500, cgstPaise: 263, sgstPaise: 263, roundingPaise: -26, totalPaise: 11000 });
    expect(bill.taxes).toEqual([{ gstRate: 5, taxablePaise: 10500, cgstPaise: 263, sgstPaise: 263 }]);
    expect(bill.receipt).toMatchObject({ gstMode: "exclusive", sacCode: "996331" });
    expect((await putSettings({ gstMode: "included" })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill).toEqual(bill);
    const receipt = (await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) })).body;
    expect(receipt).toContain("<h2>Tax invoice</h2>"); expect(receipt).toContain("CGST 2.5% on 105.00"); expect(receipt).not.toContain("Includes GST");
    const day = (await app.inject({ url: "/api/reports/day-end", headers: auth(token) })).json().report;
    expect(day.sales).toMatchObject({ billCount: 1, totalPaise: 11000 });
    expect(day.taxes).toEqual([{ gstRate: 5, taxablePaise: 10500, cgstPaise: 263, sgstPaise: 263 }]);
    expect(day.noGstSalesPaise).toBe(0);
  });
  it("refuses to issue a bill from a preview taken before the GST mode changed", async () => {
    const id = await order(); const body = await billRequest(id);
    expect((await putSettings({ gstMode: "none" })).statusCode).toBe(200);
    const res = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body });
    expect(res.statusCode).toBe(409);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bills").get()).toEqual({ n: 0 });
    const fresh = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: await billRequest(id) });
    expect(fresh.statusCode).toBe(201); expect(fresh.json().bill.receipt.gstMode).toBe("none");
  });
  it("freezes UPI destination per bill, rejects a stale destination preview, and removes paid QR", async () => {
    const save = (upiId: string) => app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: { restaurantName: "Cafe", upiId } });
    await save("original@bank");
    const bill = await issue(await order());
    const uri = billUpiPayment(bill)!.uri;
    const nextOrder = await order(), stale = await billRequest(nextOrder);
    await save("changed@bank");
    expect((await app.inject({ method: "POST", url: `/api/orders/${nextOrder}/bill`, headers: auth(token), payload: stale })).statusCode).toBe(409);
    expect(billUpiPayment((await issue(nextOrder)))!.upiId).toBe("changed@bank");
    const stored = (await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill;
    expect(billUpiPayment(stored)!.uri).toBe(uri);
    const receipt = await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) });
    expect(receipt.body).toContain("original@bank"); expect(receipt.body).not.toContain("changed@bank");
    expect(receipt.headers["cache-control"]).toBe("no-store");
    const qr = await app.inject({ url: `/api/bills/${bill.id}/upi-qr?amountPaise=1`, headers: auth(token) });
    expect(qr.statusCode).toBe(200);
    expect(qr.headers["cache-control"]).toBe("no-store");
    expect(qr.json().payment).toMatchObject({ billId: bill.id, billNo: bill.billNo, restaurantName: "Cafe", upiId: "original@bank", amountPaise: bill.totalPaise });
    expect(qr.json().payment.qrDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(Buffer.from(qr.json().payment.qrDataUrl.split(",")[1], "base64").toString()).toContain('aria-label="Scan to pay this bill by UPI"');
    expect(fake.sent).toHaveLength(0);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
    const paid = await app.inject({ method: "POST", url: `/api/bills/${bill.id}/settle`, headers: auth(token), payload: { clientRef: uuidv7(), payments: [{ mode: "upi", amountPaise: bill.totalPaise, refNote: "Verified in bank app" }] } });
    expect(paid.statusCode).toBe(200);
    expect((await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) })).body).not.toContain('aria-label="UPI payment"');
    expect((await app.inject({ url: `/api/bills/${bill.id}/upi-qr`, headers: auth(token) })).json().payment).toBeNull();
    await save("");
    const unconfigured = await issue(await order());
    expect(billUpiPayment(unconfigured)).toBeNull();
    expect((await app.inject({ url: `/api/bills/${unconfigured.id}/upi-qr`, headers: auth(token) })).json().payment).toBeNull();
  });

  it("enforces roles and the cashier 10% discount limit at the API", async () => {
    const waiter = await createTradingUser(app, token, { name: "Waiter", pin: "2222", role: "waiter" });
    const cashier = await createTradingUser(app, token, { name: "Cashier", pin: "3333", role: "cashier" });
    const id = await order();
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill-preview`, headers: auth(waiter.token), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill-preview`, headers: auth(cashier.token), payload: { discountPaise: 1051, discountNote: "Test" } })).statusCode).toBe(403);
    const prev = await app.inject({ method: "POST", url: `/api/orders/${id}/bill-preview`, headers: auth(cashier.token), payload: { discountPaise: 1050, discountNote: "Test" } });
    expect(prev.statusCode).toBe(200);
    const issued = await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(cashier.token), payload: { clientRef: uuidv7(), previewKey: prev.json().preview.previewKey, discountPaise: 1050, discountNote: "Test" } });
    expect(issued.statusCode).toBe(201);
    for (const url of ["/api/bills", "/api/billing-printers", "/api/reports/day-end", `/api/bills/${issued.json().bill.id}/receipt`, `/api/bills/${issued.json().bill.id}/upi-qr`]) {
      expect((await app.inject({ url, headers: auth(waiter.token) })).statusCode).toBe(403);
      expect((await app.inject({ url })).statusCode).toBe(401);
    }
  });
  it("reports sales without GST on their own line, outside the GST breakdown, net taxable value and credited tax", async () => {
    const gst = await issue(await order());
    app.db.prepare("UPDATE settings SET gst_mode = 'none' WHERE id = 1").run();
    const plain = await issue(await order());
    expect(plain.totalPaise).toBe(10500);
    const day = (await app.inject({ url: "/api/reports/day-end", headers: auth(token) })).json().report;
    expect(day.sales).toMatchObject({ billCount: 2, totalPaise: gst.totalPaise + plain.totalPaise });
    expect(day.taxes).toEqual([{ gstRate: 5, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 }]);
    expect(day.noGstSalesPaise).toBe(plain.totalPaise);
    expect(day.net).toEqual({ totalPaise: 21000, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 });
    expect(day.zomatoSuppliesPaise).toBe(0);

    // Refunding one of the no-GST bill lines lowers the credited total only: it carries no taxable value or tax rows.
    await pay(plain);
    const orderItemId = (app.db.prepare("SELECT order_item_id AS id FROM bill_report_lines WHERE bill_id = ?").get(plain.id) as { id: string }).id;
    const refund = await app.inject({ method: "POST", url: `/api/bills/${plain.id}/refund`, headers: auth(token),
      payload: { clientRef: uuidv7(), reason: "Cold food", lines: [{ orderItemId, qty: 1 }], refunds: [{ mode: "cash", amountPaise: 10500 }], approverPin: "1234" } });
    expect(refund.statusCode, refund.body).toBe(201);
    const after = (await app.inject({ url: "/api/reports/day-end", headers: auth(token) })).json().report;
    expect(after.creditNotes).toEqual({ count: 1, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, totalPaise: 10500, taxes: [] });
    expect(after.noGstSalesPaise).toBe(plain.totalPaise);
    expect(after.net).toEqual({ totalPaise: 10500, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 });
  });
  it("reports bill-date sales separately from collection-date payments and validates dates", async () => {
    const old = await issue(await order()); const today = await issue(await order());
    app.db.prepare("UPDATE bills SET created_at = ? WHERE id = ?").run(new Date(2026, 8, 26, 23, 59).getTime(), old.id);
    app.db.prepare("UPDATE bills SET created_at = ? WHERE id = ?").run(new Date(2026, 8, 27, 0, 0).getTime(), today.id);
    await pay(old);
    app.db.prepare("UPDATE payments SET created_at = ? WHERE bill_id = ?").run(new Date(2026, 8, 27, 12).getTime(), old.id);
    const report = (await app.inject({ url: "/api/reports/day-end?date=2026-09-27", headers: auth(token) })).json().report;
    expect(report.sales).toMatchObject({ billCount: 1, totalPaise: 10500, outstandingPaise: 10500 });
    expect(report.payments).toEqual([{ mode: "cash", amountPaise: 10500 }]);
    expect(report.taxes).toEqual([{ gstRate: 5, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 }]);
    expect((await app.inject({ url: "/api/reports/day-end?date=2026-02-30", headers: auth(token) })).statusCode).toBe(400);
  });

  describe("invoice numbers and round-off", () => {
    afterEach(() => { vi.useRealTimers(); });
    const at = (d: Date) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(d); };
    const putSetting = async (fields: object) => expect((await app.inject({ method: "PUT", url: "/api/settings", headers: auth(token), payload: { restaurantName: "Cafe", ...fields } })).statusCode).toBe(200);
    /** An open order holding one item at the given price. */
    async function orderAt(pricePaise: number) {
      const category = await app.inject({ method: "POST", url: "/api/categories", headers: auth(token), payload: { name: `Cat${pricePaise}` } });
      const product = await app.inject({ method: "POST", url: "/api/products", headers: auth(token), payload: { name: `Item${pricePaise}`, categoryId: category.json().category.id, pricePaise, gstRate: 5, kotStationId: null } });
      const id = (await app.inject({ method: "POST", url: "/api/orders", headers: auth(token), payload: { clientRef: uuidv7(), type: "parcel", tableId: null } })).json().order.id as string;
      await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId: product.json().product.id, qty: 1, clientRef: uuidv7() }] } });
      return id;
    }
    const previewOf = async (orderId: string) => (await app.inject({ method: "POST", url: `/api/orders/${orderId}/bill-preview`, headers: auth(token), payload: { discountPaise: 0 } })).json().preview;

    it("numbers bills per financial year and adds the prefix", async () => {
      at(new Date(2026, 2, 31, 22, 0));
      expect((await issue(await order())).invoiceNo).toBe("25-26/0001");
      expect((await issue(await order())).invoiceNo).toBe("25-26/0002");
      at(new Date(2026, 3, 1, 0, 5));
      expect((await issue(await order())).invoiceNo).toBe("26-27/0001");
      await putSetting({ invoicePrefix: "MP" });
      expect((await issue(await order())).invoiceNo).toBe("MP/26-27/0002");
    });
    it("replays keep the number and a rejected request leaves no gap", async () => {
      at(new Date(2026, 5, 1, 12, 0));
      const id = await order(); const body = await billRequest(id);
      const send = () => app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body });
      const first = await send(); const replay = await send();
      expect(first.statusCode).toBe(201); expect(replay.statusCode).toBe(200);
      expect(first.json().bill.invoiceNo).toBe("26-27/0001"); expect(replay.json().bill.invoiceNo).toBe("26-27/0001");
      const other = await order();
      const stale = await app.inject({ method: "POST", url: `/api/orders/${other}/bill`, headers: auth(token), payload: { clientRef: uuidv7(), discountPaise: 0, previewKey: "stale" } });
      expect(stale.statusCode).toBe(409);
      expect((await issue(other)).invoiceNo).toBe("26-27/0002");
    });
    it("rolls the invoice number back when the bill fails after the number is taken", async () => {
      at(new Date(2026, 5, 1, 12, 0));
      expect((await issue(await order())).invoiceNo).toBe("26-27/0001");
      const id = await order(); const body = await billRequest(id);
      app.db.exec("CREATE TRIGGER reject_tax_no BEFORE INSERT ON bill_taxes BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
      expect((await app.inject({ method: "POST", url: `/api/orders/${id}/bill`, headers: auth(token), payload: body })).statusCode).toBe(500);
      app.db.exec("DROP TRIGGER reject_tax_no");
      expect((await issue(id)).invoiceNo).toBe("26-27/0002");
      expect((await issue(await order())).invoiceNo).toBe("26-27/0003");
    });
    it("round-off off bills the exact amount", async () => {
      await putSetting({ roundOff: "off" });
      const bill = await issue(await orderAt(12345));
      expect(bill.totalPaise).toBe(12345); expect(bill.roundingPaise).toBe(0);
      const settle = await pay(bill);
      expect(settle.statusCode).toBe(200); expect(settle.json().bill.status).toBe("paid");
      const receipt = await app.inject({ url: `/api/bills/${bill.id}/receipt`, headers: auth(token) });
      expect(receipt.body).not.toContain("Round off");
    });
    it("round-off half rounds to 50 paise and changes the preview key", async () => {
      await putSetting({ roundOff: "half" });
      expect((await issue(await orderAt(12375))).totalPaise).toBe(12400);
      const id = await orderAt(12325);
      await putSetting({ roundOff: "rupee" });
      const rupee = await previewOf(id);
      await putSetting({ roundOff: "half" });
      const half = await previewOf(id);
      expect(rupee.totalPaise).toBe(12300); expect(half.totalPaise).toBe(12350);
      expect(half.previewKey).not.toBe(rupee.previewKey);
    });
    it("a bill from before invoice numbers shows its bill number", async () => {
      const bill = await issue(await order());
      app.db.prepare("UPDATE bills SET invoice_no = NULL WHERE id = ?").run(bill.id);
      const got = (await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill as Bill;
      expect(got.invoiceNo).toBe(String(bill.billNo));
    });
    it("the UPI QR payload carries the invoice number", async () => {
      await putSetting({ upiId: "cafe@upi" });
      const bill = await issue(await order());
      const qr = (await app.inject({ url: `/api/bills/${bill.id}/upi-qr`, headers: auth(token) })).json();
      expect(qr.payment.invoiceNo).toBe(bill.invoiceNo);
    });
  });

  describe("service and packaging charges", () => {
    const charges = { serviceChargeBp: 1000, packagingChargePaise: 2000 };
    const post = (orderId: string, payload: object) => app.inject({ method: "POST", url: `/api/orders/${orderId}/bill`, headers: auth(token), payload });
    const previewOf = async (orderId: string, extra: object = {}) => (await app.inject({ method: "POST", url: `/api/orders/${orderId}/bill-preview`, headers: auth(token), payload: extra })).json().preview;
    async function dineIn(empty = false) {
      const table = (await app.inject({ method: "POST", url: "/api/tables", headers: auth(token), payload: { name: `T${uuidv7().slice(-6)}` } })).json().table.id as string;
      return order(table, empty);
    }
    async function customParcel(kind: "delivery" | "takeaway") {
      const type = (await app.inject({ method: "POST", url: "/api/order-types", headers: auth(token), payload: { name: `Custom ${kind}`, kind } })).json().orderType.id as string;
      const id = await order();
      app.db.prepare("UPDATE orders SET order_type_id = ? WHERE id = ?").run(type, id);
      return id;
    }
    beforeEach(async () => { expect((await putSettings(charges)).statusCode).toBe(200); });

    it("charges service on dine-in and packaging on takeaway and delivery parcels, and records the order kind", async () => {
      const dine = await issue(await dineIn());
      expect(dine.charges).toEqual([{ kind: "service", label: "Service charge", percentBp: 1000, gstRate: 5, amountPaise: 1050, taxablePaise: 1000, cgstPaise: 25, sgstPaise: 25 }]);
      expect(dine.receipt.orderTypeKind).toBe("dine_in");
      expect(app.db.prepare("SELECT charges_paise FROM bills WHERE id = ?").get(dine.id)).toEqual({ charges_paise: 1050 });
      const takeaway = await issue(await order());
      expect(takeaway.charges!.map((c) => [c.kind, c.amountPaise, c.percentBp])).toEqual([["packaging", 2000, undefined]]);
      expect(takeaway.receipt.orderTypeKind).toBe("takeaway");
      const delivery = await issue(await customParcel("delivery"));
      expect(delivery.charges!.map((c) => c.kind)).toEqual(["packaging"]);
      expect(delivery.receipt.orderTypeKind).toBe("delivery");
    });
    it("totals the charges on the day-end report and prints them on the stored bill's receipt", async () => {
      const dine = await issue(await dineIn()); const takeaway = await issue(await order());
      const day = (await app.inject({ url: "/api/reports/day-end", headers: auth(token) })).json().report;
      expect(day.sales.chargesPaise).toBe(1050 + 2000);
      expect(dine.charges![0]!.amountPaise + takeaway.charges![0]!.amountPaise).toBe(day.sales.chargesPaise);
      const receipt = (await app.inject({ url: `/api/bills/${dine.id}/receipt`, headers: auth(token) })).body;
      expect(receipt).toContain("Service charge 10%");
    });
    it("lets the cashier remove the service charge, with a different preview key, and records it", async () => {
      const id = await dineIn();
      const kept = await previewOf(id), removed = await previewOf(id, { serviceCharge: false });
      expect(kept.charges).toHaveLength(1); expect(removed.charges).toEqual([]);
      expect(removed.previewKey).not.toBe(kept.previewKey);
      expect((await post(id, { clientRef: uuidv7(), previewKey: kept.previewKey, serviceCharge: false })).statusCode).toBe(409);
      const res = await post(id, { clientRef: uuidv7(), previewKey: removed.previewKey, serviceCharge: false });
      expect(res.statusCode).toBe(201);
      expect(res.json().bill.charges).toEqual([]);
      expect(res.json().bill.receipt.serviceChargeRemoved).toBe(true);
    });
    it("refuses a preview taken before a charge setting changed", async () => {
      const id = await dineIn(); const key = (await previewOf(id)).previewKey;
      expect((await putSettings({ serviceChargeBp: 500 })).statusCode).toBe(200);
      const res = await post(id, { clientRef: uuidv7(), previewKey: key });
      expect(res.statusCode).toBe(409); expect(res.json().error).toBe("Order changed; review a fresh bill preview");
    });
    it("reprints the same charges and labels after the settings are cleared", async () => {
      await putSettings({ serviceChargeLabel: "Service" });
      const bill = await issue(await dineIn());
      await putSettings({ serviceChargeBp: 0, packagingChargePaise: 0 });
      const stored = (await app.inject({ url: `/api/bills/${bill.id}`, headers: auth(token) })).json().bill as Bill;
      expect(stored.charges).toEqual(bill.charges); expect(stored.charges![0]).toMatchObject({ label: "Service", percentBp: 1000 });
    });
    it("includes the charge tax in the day report on an exclusive bill", async () => {
      await putSettings({ ...charges, gstMode: "exclusive" });
      const bill = await issue(await dineIn());
      // 10500 + 1050 service; CGST = SGST = round-half-up(0.025 * 11550) = 289 (288.75).
      expect(bill).toMatchObject({ cgstPaise: 289, sgstPaise: 289 });
      const day = (await app.inject({ url: "/api/reports/day-end", headers: auth(token) })).json().report;
      expect(day.sales.totalPaise).toBe(bill.totalPaise);
      expect(day.taxes).toEqual([{ gstRate: 5, taxablePaise: 11550, cgstPaise: 289, sgstPaise: 289 }]);
    });
    it("keeps report lines adding up with the charges in every GST mode, with no line for a charge", async () => {
      const category = (await app.inject({ url: "/api/categories", headers: auth(token) })).json().categories[0].id as string;
      const soda = (await app.inject({ method: "POST", url: "/api/products", headers: auth(token), payload: { name: "Soda", categoryId: category, pricePaise: 9013, gstRate: 18, kotStationId: null } })).json().product.id as string;
      for (const gstMode of ["included", "exclusive", "none"]) {
        await putSettings({ ...charges, gstMode, gstRate: 18 });
        for (const dine of [true, false]) {
          const id = dine ? await dineIn(true) : await order(undefined, true);
          await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId, qty: 1, clientRef: uuidv7() }, { productId: soda, qty: 2, clientRef: uuidv7() }] } });
          const bill = (await post(id, await billRequest(id, { discountPaise: 4603, discountNote: "Regular" }))).json().bill as Bill;
          expect(bill.charges, gstMode).toHaveLength(1);
          const lines = app.db.prepare("SELECT discount_paise AS d, total_paise AS total FROM bill_report_lines WHERE bill_id = ? AND parent_order_item_id IS NULL").all(bill.id) as Array<{ d: number; total: number }>;
          expect(lines, gstMode).toHaveLength(2);
          for (const line of lines) expect(line.d, gstMode).toBeGreaterThanOrEqual(0);
          expect(lines.reduce((sum, l) => sum + l.d, 0), gstMode).toBe(4603);
          const chargeTotal = bill.charges!.reduce((sum, c) => sum + c.taxablePaise + c.cgstPaise + c.sgstPaise, 0);
          expect(lines.reduce((sum, l) => sum + l.total, 0) + chargeTotal, gstMode).toBe(bill.totalPaise);
        }
      }
    });
    describe("per-item packaging", () => {
      const setPackaging = (paise: number) => app.inject({ method: "PATCH", url: `/api/products/${productId}`, headers: auth(token), payload: { packagingPaise: paise } });
      async function withTwo(id: string) {
        const add = await app.inject({ method: "POST", url: `/api/orders/${id}/items`, headers: auth(token), payload: { items: [{ productId, qty: 2, clientRef: uuidv7() }] } });
        expect(add.statusCode).toBe(200);
        return id;
      }
      const linePackaging = (billId: string) => app.db.prepare("SELECT packaging_paise AS p FROM bill_report_lines WHERE bill_id = ?").all(billId).map((r) => (r as { p: number }).p);
      const packagingRows = (billId: string) => app.db.prepare("SELECT amount_paise AS amount FROM bill_charges WHERE bill_id = ? AND kind = 'packaging'").all(billId);
      beforeEach(async () => {
        expect((await putSettings({ ...charges, packagingPerItem: true })).statusCode).toBe(200);
        expect((await setPackaging(1000)).statusCode).toBe(200);
      });

      it("adds each item's packaging to the flat amount on takeaway and delivery bills", async () => {
        const takeaway = await issue(await withTwo(await order(undefined, true)));
        expect(takeaway.charges!.map((c) => [c.kind, c.amountPaise])).toEqual([["packaging", 4000]]);
        expect(packagingRows(takeaway.id)).toEqual([{ amount: 4000 }]);
        expect(linePackaging(takeaway.id)).toEqual([2000]);
        // customParcel already holds 1 of the item: 2000 flat + 3 x 1000.
        const delivery = await issue(await withTwo(await customParcel("delivery")));
        expect(delivery.charges!.map((c) => [c.kind, c.amountPaise])).toEqual([["packaging", 5000]]);
        expect(packagingRows(delivery.id)).toEqual([{ amount: 5000 }]);
        expect(linePackaging(delivery.id).sort()).toEqual([1000, 2000]);
      });
      it.each(["included", "none"])("adds item and flat packaging in %s GST mode, with the report lines adding up to the bill", async (gstMode) => {
        expect((await putSettings({ gstMode })).statusCode).toBe(200);
        const bill = await issue(await withTwo(await order(undefined, true)));
        // 2 x 10500 items; packaging 2000 flat + 2 x 1000, inside the price in both modes.
        expect(bill.charges!.map((c) => [c.kind, c.amountPaise])).toEqual([["packaging", 4000]]);
        const charge = bill.charges![0]!;
        expect(charge.taxablePaise + charge.cgstPaise + charge.sgstPaise).toBe(4000);
        if (gstMode === "none") expect([charge.taxablePaise, charge.cgstPaise, charge.sgstPaise]).toEqual([4000, 0, 0]);
        else { expect(charge.cgstPaise).toBeGreaterThan(0); expect(charge.cgstPaise).toBe(charge.sgstPaise); }
        expect(bill.totalPaise).toBe(25000);
        expect(packagingRows(bill.id)).toEqual([{ amount: 4000 }]);
        expect(linePackaging(bill.id)).toEqual([2000]);
        const lines = app.db.prepare("SELECT total_paise AS total FROM bill_report_lines WHERE bill_id = ? AND parent_order_item_id IS NULL").all(bill.id) as Array<{ total: number }>;
        const stored = app.db.prepare("SELECT taxable_paise + cgst_paise + sgst_paise + rounding_paise AS total FROM bill_charges WHERE bill_id = ?").get(bill.id) as { total: number };
        expect(lines.reduce((sum, l) => sum + l.total, 0) + stored.total).toBe(bill.totalPaise);
      });
      it("refuses to save report lines for a charge whose GST rate has no tax row", async () => {
        // A bill row written by hand for an open order, with a packaging charge and no bill_taxes rows at all.
        const orderId = await withTwo(await order(undefined, true)), id = uuidv7();
        const admin = (app.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
        app.db.prepare(`INSERT INTO bills (id, bill_no, order_id, subtotal_paise, discount_paise, cgst_paise, sgst_paise, rounding_paise, total_paise, status, created_at, created_by, receipt_json)
          VALUES (?, 900, ?, 21000, 0, 0, 0, 0, 25000, 'unpaid', ?, ?, NULL)`).run(id, orderId, Date.now(), admin);
        app.db.prepare("INSERT INTO bill_charges (bill_id, kind, label, percent_bp, gst_rate, amount_paise, taxable_paise, cgst_paise, sgst_paise, rounding_paise) VALUES (?, 'packaging', 'Packaging', NULL, 5, 4000, 3810, 95, 95, 0)").run(id);
        expect(() => saveReportLines(app.db, id)).toThrow("The packaging charge at 5% has no tax row on this bill");
      });
      it("charges only the flat amount with the toggle off", async () => {
        await putSettings({ packagingPerItem: false });
        const bill = await issue(await withTwo(await order(undefined, true)));
        expect(bill.charges!.map((c) => [c.kind, c.amountPaise])).toEqual([["packaging", 2000]]);
        expect(linePackaging(bill.id)).toEqual([0]);
      });
      it("adds no packaging to a dine-in bill", async () => {
        const bill = await issue(await withTwo(await dineIn(true)));
        expect(bill.charges!.map((c) => c.kind)).toEqual(["service"]);
        expect(linePackaging(bill.id)).toEqual([0]);
      });
      it("adds no packaging row when the flat and item amounts are 0", async () => {
        await putSettings({ packagingChargePaise: 0 }); await setPackaging(0);
        const bill = await issue(await withTwo(await order(undefined, true)));
        expect(bill.charges).toEqual([]);
        expect(packagingRows(bill.id)).toEqual([]);
      });
      it("refuses a preview taken before an item's packaging changed", async () => {
        const id = await withTwo(await order(undefined, true));
        const key = (await previewOf(id)).previewKey;
        expect((await setPackaging(1500)).statusCode).toBe(200);
        const res = await post(id, { clientRef: uuidv7(), previewKey: key });
        expect(res.statusCode).toBe(409); expect(res.json().error).toBe("Order changed; review a fresh bill preview");
      });
    });
    it("keeps item report lines non-negative when a near-total discount leaves less item value than the round-off", async () => {
      await putSettings({ gstMode: "exclusive", gstRate: 5, serviceChargeBp: 0, packagingChargePaise: 2200 });
      const id = await order();
      // ₹105 item less ₹104.90 leaves 10 paise; packaging 2200 + 110 GST; 2320 rounds to 2300, so the round-off is -20.
      const bill = (await post(id, await billRequest(id, { discountPaise: 10490, discountNote: "Comp" }))).json().bill as Bill;
      expect(bill).toMatchObject({ roundingPaise: -20, totalPaise: 2300 });
      const lines = app.db.prepare("SELECT taxable_paise + cgst_paise + sgst_paise AS value, rounding_paise AS rounding, total_paise AS total FROM bill_report_lines WHERE bill_id = ? AND parent_order_item_id IS NULL").all(bill.id) as Array<{ value: number; rounding: number; total: number }>;
      expect(lines).toEqual([{ value: 10, rounding: -10, total: 0 }]);
      const charge = app.db.prepare("SELECT taxable_paise + cgst_paise + sgst_paise + rounding_paise AS total, rounding_paise AS rounding FROM bill_charges WHERE bill_id = ?").get(bill.id) as { total: number; rounding: number };
      expect(charge).toEqual({ total: 2300, rounding: -10 });
      const voided = await app.inject({ method: "POST", url: `/api/bills/${bill.id}/void`, headers: auth(token), payload: { clientRef: uuidv7(), reason: "Test", refunds: [] } });
      expect(voided.statusCode, voided.body).toBe(201);
      expect(app.db.prepare("SELECT SUM(total_paise) AS n FROM credit_notes WHERE bill_id = ?").get(bill.id)).toEqual({ n: bill.totalPaise });
      expect(app.db.prepare("SELECT rounding_paise, total_paise FROM credit_note_charges").get()).toEqual({ rounding_paise: -10, total_paise: 2300 });
    });
    it.each([[18, 3000, -40], [5, 2200, -10]])("keeps every report line non-negative when a takeaway's items are fully discounted (%i%% charge, %i paise packaging)", async (gstRate, packaging, rounding) => {
      await putSettings({ gstMode: "exclusive", gstRate, serviceChargeBp: 0, packagingChargePaise: packaging });
      const id = await order();
      const bill = (await post(id, await billRequest(id, { discountPaise: 10500, discountNote: "Comp" }))).json().bill as Bill;
      expect(bill.roundingPaise).toBe(rounding);
      const lines = app.db.prepare("SELECT total_paise AS total, rounding_paise AS rounding FROM bill_report_lines WHERE bill_id = ? AND parent_order_item_id IS NULL").all(bill.id) as Array<{ total: number; rounding: number }>;
      expect(lines).toHaveLength(1);
      for (const line of lines) { expect(line.total).toBeGreaterThanOrEqual(0); expect(line.rounding).toBe(0); }
      const charge = app.db.prepare("SELECT taxable_paise + cgst_paise + sgst_paise + rounding_paise AS total, rounding_paise AS rounding FROM bill_charges WHERE bill_id = ?").get(bill.id) as { total: number; rounding: number };
      expect(charge.rounding).toBe(rounding);
      expect(lines.reduce((sum, l) => sum + l.total, 0) + charge.total).toBe(bill.totalPaise);
      // A void credits the charge with its rounding, so the credits sum to the bill.
      const voided = await app.inject({ method: "POST", url: `/api/bills/${bill.id}/void`, headers: auth(token), payload: { clientRef: uuidv7(), reason: "Test", refunds: [] } });
      expect(voided.statusCode, voided.body).toBe(201);
      expect(app.db.prepare("SELECT SUM(total_paise) AS n FROM credit_notes WHERE bill_id = ?").get(bill.id)).toEqual({ n: bill.totalPaise });
      expect(app.db.prepare("SELECT rounding_paise, total_paise FROM credit_note_charges").get()).toEqual({ rounding_paise: rounding, total_paise: charge.total });
    });
  });
});

describe("offers", () => {
  let app: FastifyInstance; let token: string; let adminId: string;
  let pizzas: string; let beverages: string; let margherita: string; let farmhouse: string; let coke: string;
  const send = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object, as = token) =>
    app.inject({ method, url, headers: auth(as), ...(payload ? { payload } : {}) });
  async function product(name: string, categoryId: string, pricePaise: number, extra: object = {}) {
    const res = await send("POST", "/api/products", { name, categoryId, pricePaise, gstRate: 5, kotStationId: null, ...extra });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().product.id as string;
  }
  beforeEach(async () => {
    ({ app } = freshAppWithFakeSink());
    const admin = await setupAdmin(app); token = admin.token; adminId = admin.user.id;
    enableIntegration(app, "offers");
    pizzas = (await send("POST", "/api/categories", { name: "Pizzas" })).json().category.id;
    beverages = (await send("POST", "/api/categories", { name: "Beverages" })).json().category.id;
    margherita = await product("Margherita", pizzas, 29900);
    farmhouse = await product("Farmhouse", pizzas, 34900);
    coke = await product("Coke", beverages, 6000);
  });
  afterEach(async () => { vi.useRealTimers(); await app.close(); app.db.close(); });

  async function offer(body: object) {
    const res = await send("POST", "/api/offers", body);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().offer.id as string;
  }
  /** The spec's worked example: BOGO on pizzas, 20% off drinks, 10% off a bill of ₹500 or more (at most ₹150). */
  async function workedOffers() {
    const bogo = await offer({ name: "BOGO Pizza", kind: "buy_get", buyQty: 1, getQty: 1, percentBp: 10000, categoryIds: [pizzas] });
    const drinks = await offer({ name: "Cool Drinks", kind: "item_off", percentBp: 2000, categoryIds: [beverages] });
    const bigBill = await offer({ name: "Big Bill", kind: "bill_off", percentBp: 1000, minBillPaise: 50000, maxDiscountPaise: 15000 });
    return { bogo, drinks, bigBill };
  }
  /** A takeaway parcel of Margherita x 2, Farmhouse x 1 and Coke x 2: ₹1,067.00. */
  async function workedOrder() {
    const id = (await send("POST", "/api/orders", { clientRef: uuidv7(), type: "parcel", tableId: null })).json().order.id as string;
    const add = await send("POST", `/api/orders/${id}/items`, { items: [
      { productId: margherita, qty: 2, clientRef: uuidv7() }, { productId: farmhouse, qty: 1, clientRef: uuidv7() }, { productId: coke, qty: 2, clientRef: uuidv7() },
    ] });
    expect(add.statusCode, add.body).toBe(200);
    return id;
  }
  async function previewOf(orderId: string, extra: object = {}, as = token) {
    const res = await send("POST", `/api/orders/${orderId}/bill-preview`, { discountPaise: 0, ...extra }, as);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().preview;
  }
  async function issue(orderId: string, extra: object = {}, as = token) {
    const preview = await previewOf(orderId, extra, as);
    const res = await send("POST", `/api/orders/${orderId}/bill`, { clientRef: uuidv7(), previewKey: preview.previewKey, ...extra }, as);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().bill as Bill;
  }
  /** Each line's offer discount on a bill, by item name. */
  const offerLines = (billId: string) => Object.fromEntries((app.db.prepare(`SELECT oi.name_snapshot AS name, SUM(l.discount_paise) AS paise
    FROM bill_offer_lines l JOIN order_items oi ON oi.id = l.order_item_id WHERE l.bill_id = ? GROUP BY l.order_item_id`).all(billId) as Array<{ name: string; paise: number }>)
    .map((r) => [r.name, r.paise]));
  const billOffers = (billId: string) => app.db.prepare("SELECT offer_id AS offerId, name, discount_paise AS discountPaise FROM bill_offers WHERE bill_id = ? ORDER BY discount_paise DESC").all(billId) as Array<{ offerId: string; name: string; discountPaise: number }>;

  it("applies the worked example on the preview and the issued bill, and records where each offer's money went", async () => {
    const { bogo, drinks, bigBill } = await workedOffers();
    const id = await workedOrder();
    const preview = await previewOf(id);
    expect(preview.offers).toEqual([
      { offerId: bogo, name: "BOGO Pizza", discountPaise: 29900 },
      { offerId: drinks, name: "Cool Drinks", discountPaise: 2400 },
      { offerId: bigBill, name: "Big Bill", discountPaise: 7440 },
    ]);
    expect(preview.removedOffers).toEqual([]);
    expect(preview).toMatchObject({ subtotalPaise: 106700, offerDiscountPaise: 39740, discountPaise: 39740 });
    const bill = await issue(id);
    // ₹1,067.00 − ₹397.40 = ₹669.60, rounded to ₹670.
    expect(bill).toMatchObject({ subtotalPaise: 106700, offerDiscountPaise: 39740, discountPaise: 39740, roundingPaise: 40, totalPaise: 67000, discountNote: null });
    expect(bill.receipt.offers).toEqual([{ name: "BOGO Pizza", discountPaise: 29900 }, { name: "Cool Drinks", discountPaise: 2400 }, { name: "Big Bill", discountPaise: 7440 }]);
    expect(app.db.prepare("SELECT offer_discount_paise AS paise FROM bills WHERE id = ?").get(bill.id)).toEqual({ paise: 39740 });
    expect(billOffers(bill.id)).toEqual([
      { offerId: bogo, name: "BOGO Pizza", discountPaise: 29900 }, { offerId: bigBill, name: "Big Bill", discountPaise: 7440 }, { offerId: drinks, name: "Cool Drinks", discountPaise: 2400 },
    ]);
    expect(offerLines(bill.id)).toEqual({ Margherita: 32890, Farmhouse: 3490, Coke: 3360 });
    // The report lines carry each line's offer discount and still add up to the bill.
    const lines = app.db.prepare("SELECT oi.name_snapshot AS name, r.discount_paise AS discount, r.total_paise AS total FROM bill_report_lines r JOIN order_items oi ON oi.id = r.order_item_id WHERE r.bill_id = ?").all(bill.id) as Array<{ name: string; discount: number; total: number }>;
    expect(Object.fromEntries(lines.map((l) => [l.name, l.discount]))).toEqual({ Margherita: 32890, Farmhouse: 3490, Coke: 3360 });
    expect(lines.reduce((sum, l) => sum + l.total, 0)).toBe(bill.totalPaise);
    expect((await send("GET", `/api/bills/${bill.id}`)).json().bill).toEqual(bill);
  });

  it("leaves out an offer the cashier removed, works the bill offer out on what is left, and restores it", async () => {
    const { bogo, drinks, bigBill } = await workedOffers();
    const id = await workedOrder();
    const removed = await previewOf(id, { removedOfferIds: [bogo] });
    // Without BOGO: ₹1,067.00 − ₹24.00 = ₹1,043.00, so Big Bill takes ₹104.30.
    expect(removed.offers).toEqual([{ offerId: drinks, name: "Cool Drinks", discountPaise: 2400 }, { offerId: bigBill, name: "Big Bill", discountPaise: 10430 }]);
    expect(removed.removedOffers).toEqual([{ offerId: bogo, name: "BOGO Pizza" }]);
    expect(removed.offerDiscountPaise).toBe(12830);
    const restored = await previewOf(id);
    expect(restored.offerDiscountPaise).toBe(39740);
    expect(restored.previewKey).not.toBe(removed.previewKey);
    const stale = await send("POST", `/api/orders/${id}/bill`, { clientRef: uuidv7(), previewKey: restored.previewKey, removedOfferIds: [bogo] });
    expect(stale.statusCode).toBe(409);
    const bill = await issue(id, { removedOfferIds: [bogo] });
    expect(bill).toMatchObject({ offerDiscountPaise: 12830, discountPaise: 12830 });
    expect(bill.receipt.offers).toEqual([{ name: "Cool Drinks", discountPaise: 2400 }, { name: "Big Bill", discountPaise: 10430 }]);
    expect(billOffers(bill.id).map((o) => o.offerId)).toEqual([bigBill, drinks]);
  });

  it("works the customer's slab out on what is left after offers, and keeps offers outside the cashier's discount limit", async () => {
    enableIntegration(app, "crm");
    await workedOffers();
    const type = await send("POST", "/api/customer-types", { name: "Regular", slabs: [{ minBillPaise: 0, percent: 5 }] });
    expect(type.statusCode, type.body).toBe(201);
    const customer = await send("POST", "/api/customers", { name: "Priya", phone: "9876543210", typeId: type.json().customerType.id });
    expect(customer.statusCode, customer.body).toBe(201);
    const cashier = await createUser(app, token, { name: "Cashier", pin: "3333", role: "cashier" });
    expect((await send("PATCH", `/api/users/${cashier.id}`, { maxDiscountPercent: 0 })).statusCode).toBe(200);
    const id = await workedOrder();
    expect((await send("PATCH", `/api/orders/${id}/customer`, { customerId: customer.json().customer.id })).statusCode).toBe(200);
    expect((await send("POST", `/api/orders/${id}/bill-preview`, { discountPaise: 100, discountNote: "Friend" }, cashier.token)).statusCode).toBe(403);
    const bill = await issue(id, {}, cashier.token);
    // 5% of ₹669.60 = ₹33.48, on top of ₹397.40 of offers.
    expect(bill).toMatchObject({ offerDiscountPaise: 39740, discountPaise: 39740 + 3348, discountNote: "Regular 5%" });
    expect(bill.receipt.customer).toMatchObject({ slabPercent: 5, customerDiscountPaise: 3348 });
    expect(app.db.prepare("SELECT customer_discount_paise AS paise FROM bills WHERE id = ?").get(bill.id)).toEqual({ paise: 3348 });
  });

  it("caps loyalty points on what is left after offers, and takes the redeemed value off after them", async () => {
    enableIntegration(app, "crm");
    const settings = await send("PUT", "/api/loyalty-settings", { enabled: true, pointsPer100: 1, pointValuePaise: 100, minRedeemPoints: 0, maxRedeemPercent: 20 });
    expect(settings.statusCode, settings.body).toBe(200);
    await workedOffers();
    const customer = await send("POST", "/api/customers", { name: "Priya", phone: "9876543210" });
    expect(customer.statusCode, customer.body).toBe(201);
    const customerId = customer.json().customer.id as string;
    expect((await send("POST", `/api/customers/${customerId}/loyalty-adjustments`, { clientRef: uuidv7(), points: 500, note: "Welcome" })).statusCode).toBe(201);
    const id = await workedOrder();
    expect((await send("PATCH", `/api/orders/${id}/customer`, { customerId })).statusCode).toBe(200);
    // ₹1,067.00 less ₹397.40 of offers leaves ₹669.60; 20% of that is ₹133.92, so 133 points at ₹1 each (20% of the full bill would allow 213).
    expect((await previewOf(id)).maxRedeemPoints).toBe(133);
    const over = await send("POST", `/api/orders/${id}/bill-preview`, { discountPaise: 0, redeemPoints: 134 });
    expect(over.statusCode).toBe(400);
    expect(over.json().error).toBe("Points can pay up to 20% of this bill: at most 133 points");
    const bill = await issue(id, { redeemPoints: 133 });
    // ₹669.60 − ₹133.00 = ₹536.60, rounded to ₹537.
    expect(bill).toMatchObject({ subtotalPaise: 106700, offerDiscountPaise: 39740, discountPaise: 39740 + 13300, roundingPaise: 40, totalPaise: 53700, discountNote: "133 loyalty points" });
    expect(bill.receipt.customer).toMatchObject({ pointsRedeemed: 133, pointsValuePaise: 13300 });
    expect(app.db.prepare("SELECT points_redeemed AS points, points_value_paise AS paise FROM bills WHERE id = ?").get(bill.id)).toEqual({ points: 133, paise: 13300 });
  });

  it("gives a Zomato order no offers", async () => {
    enableIntegration(app, "zomato");
    await offer({ name: "BOGO Pizza", kind: "buy_get", buyQty: 1, getQty: 1, percentBp: 10000, categoryIds: [pizzas] });
    const pizza = await product("Zomato Pizza", pizzas, 29900, { zomatoPricePaise: 29900 });
    const id = (await send("POST", "/api/orders", { clientRef: uuidv7(), type: "zomato", zomatoOrderId: "Z-1" })).json().order.id as string;
    expect((await send("POST", `/api/orders/${id}/items`, { items: [{ productId: pizza, qty: 2, clientRef: uuidv7() }] })).statusCode).toBe(200);
    app.db.prepare("UPDATE orders SET zomato_status = 'ready' WHERE id = ?").run(id);
    const res = await send("POST", `/api/orders/${id}/zomato-status`, { status: "picked_up", clientRef: uuidv7() });
    expect(res.statusCode, res.body).toBe(200);
    const bill = res.json().bill as Bill;
    expect(bill).toMatchObject({ subtotalPaise: 59800, discountPaise: 0 });
    expect(bill).not.toHaveProperty("offerDiscountPaise");
    expect(bill.receipt).not.toHaveProperty("offers");
    expect(billOffers(bill.id)).toEqual([]);
  });

  it("applies no offers while the Offers module is switched off", async () => {
    await workedOffers();
    setModuleEnabled(app, "offers", false, adminId);
    const id = await workedOrder();
    const preview = await previewOf(id);
    expect(preview.offers).toEqual([]);
    expect(preview.removedOffers).toEqual([]);
    expect(preview).not.toHaveProperty("offerDiscountPaise");
    const bill = await issue(id);
    expect(bill).toMatchObject({ subtotalPaise: 106700, discountPaise: 0 });
    expect(bill).not.toHaveProperty("offerDiscountPaise");
    expect(billOffers(bill.id)).toEqual([]);
  });

  it("applies an offer inside its time window only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (hours: number) => { const d = new Date(); d.setHours(hours, 0, 0, 0); vi.setSystemTime(d); };
    at(16);
    await offer({ name: "Tea time", kind: "item_off", percentBp: 2000, categoryIds: [beverages], timeFrom: 15 * 60, timeUntil: 18 * 60 });
    const id = await workedOrder();
    expect((await previewOf(id)).offers).toEqual([expect.objectContaining({ name: "Tea time", discountPaise: 2400 })]);
    at(18);
    expect((await previewOf(id)).offers).toEqual([]);
    at(14);
    expect((await previewOf(id)).offers).toEqual([]);
  });

  it("refuses a bill whose offer window closed between the preview and the bill", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (hours: number, minutes: number) => { const d = new Date(); d.setHours(hours, minutes, 0, 0); return d; };
    vi.setSystemTime(at(17, 59));
    await offer({ name: "Tea time", kind: "item_off", percentBp: 2000, categoryIds: [beverages], timeFrom: 15 * 60, timeUntil: 18 * 60 });
    const id = await workedOrder();
    const preview = await previewOf(id);
    expect(preview.offers).toEqual([expect.objectContaining({ name: "Tea time", discountPaise: 2400 })]);
    vi.setSystemTime(at(18, 0));
    const res = await send("POST", `/api/orders/${id}/bill`, { clientRef: uuidv7(), previewKey: preview.previewKey });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toBe("Order changed; review a fresh bill preview");
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bills").get()).toEqual({ n: 0 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bill_offers").get()).toEqual({ n: 0 });
    // A fresh preview at 18:00 shows no offer, and that bill issues without one.
    const fresh = await previewOf(id);
    expect(fresh.offers).toEqual([]);
    const bill = await issue(id);
    expect(bill).toMatchObject({ subtotalPaise: 106700, discountPaise: 0 });
  });

  it("reads the clock once for a bill, so it carries exactly the offers its preview key covers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (hours: number, minutes: number, seconds: number, ms: number) => { const d = new Date(); d.setHours(hours, minutes, seconds, ms); return d.getTime(); };
    vi.setSystemTime(at(17, 59, 59, 0));
    await offer({ name: "Tea time", kind: "item_off", percentBp: 2000, categoryIds: [beverages], timeFrom: 15 * 60, timeUntil: 18 * 60 });
    const id = await workedOrder();
    const preview = await previewOf(id);
    expect(preview.offers).toEqual([expect.objectContaining({ name: "Tea time", discountPaise: 2400 })]);
    // Inside the bill's write transaction the clock passes 18:00 right after its first reading. One reading prices the preview-key
    // check and the issued bill alike; a second one would issue a bill without the offer the key vouched for.
    const beforeClose = at(17, 59, 59, 999), closed = at(18, 0, 0, 0);
    let reads = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (app.db.inTransaction && reads++ > 0 ? closed : beforeClose));
    const res = await send("POST", `/api/orders/${id}/bill`, { clientRef: uuidv7(), previewKey: preview.previewKey });
    clock.mockRestore();
    expect(res.statusCode, res.body).toBe(201);
    const bill = res.json().bill as Bill;
    expect(bill.receipt.offers).toEqual([{ name: "Tea time", discountPaise: 2400 }]);
    expect(bill).toMatchObject({ offerDiscountPaise: 2400, discountPaise: 2400 });
  });

  it("refuses a bill whose preview showed an offer since switched off", async () => {
    const { drinks } = await workedOffers();
    const id = await workedOrder();
    const preview = await previewOf(id);
    expect((await send("PATCH", `/api/offers/${drinks}/active`, { active: false })).statusCode).toBe(200);
    const res = await send("POST", `/api/orders/${id}/bill`, { clientRef: uuidv7(), previewKey: preview.previewKey });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("Order changed; review a fresh bill preview");
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bills").get()).toEqual({ n: 0 });
    const bill = await issue(id);
    expect(bill.receipt.offers!.map((o) => o.name)).toEqual(["BOGO Pizza", "Big Bill"]);
  });

  it("refuses a manual discount larger than what the offers leave", async () => {
    await workedOffers();
    const id = await workedOrder();
    const res = await send("POST", `/api/orders/${id}/bill-preview`, { discountPaise: 66961, discountNote: "Comp" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("The discounts are more than the bill");
    const bill = await issue(id, { discountPaise: 66960, discountNote: "Comp" });
    expect(bill).toMatchObject({ offerDiscountPaise: 39740, discountPaise: 106700, totalPaise: 0 });
  });

  it("counts only the staff's own discount in staff activity", async () => {
    await workedOffers();
    const offersOnly = await issue(await workedOrder());
    const withManual = await issue(await workedOrder(), { discountPaise: 1000, discountNote: "Friend" });
    const discounts = activityEvents(app.db, 0, Date.now() + 1000).filter((e) => e.kind === "discount");
    expect(discounts.find((e) => e.reference === `Bill #${offersOnly.billNo}`)).toBeUndefined();
    expect(discounts.find((e) => e.reference === `Bill #${withManual.billNo}`)).toMatchObject({ amountPaise: 1000 });
  });

  it("totals the offer discount on the day-end report, inside the day's discount", async () => {
    await workedOffers();
    await issue(await workedOrder());
    const day = async () => (await send("GET", "/api/reports/day-end")).json().report;
    expect((await day()).sales).toMatchObject({ billCount: 1, subtotalPaise: 106700, offerDiscountPaise: 39740, discountPaise: 39740 });
    // A second bill with the cashier's own ₹10 off: discountPaise takes both, offerDiscountPaise only the offers.
    await issue(await workedOrder(), { discountPaise: 1000, discountNote: "Friend" });
    expect((await day()).sales).toMatchObject({ billCount: 2, subtotalPaise: 213400, offerDiscountPaise: 79480, discountPaise: 79480 + 1000 });
  });

  it("reports no offer discount on a day without offers", async () => {
    const id = await workedOrder();
    await issue(id);
    expect((await send("GET", "/api/reports/day-end")).json().report.sales).toMatchObject({ billCount: 1, discountPaise: 0, offerDiscountPaise: 0 });
  });
});
