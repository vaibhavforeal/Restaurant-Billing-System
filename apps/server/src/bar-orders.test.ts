import { afterEach, expect, it } from "vitest";
import { uuidv7 } from "@masalapos/domain";
import { TEST_BAR_RULES, auth, createUser, enableIntegration, freshAppWithFakeSink, setupTradingAdmin } from "./test-helpers.js";
import { buildServer } from "./server.js";
import { makeFakeSink } from "./print/sinks.js";
import { acceptTransfer } from "./bar-billing.js";
import { receiptHtml, receiptSlip } from "@masalapos/print";
import { loadGstFacts } from "./gst-returns.js";
import { renderBytes } from "@masalapos/print";

let app: ReturnType<typeof freshAppWithFakeSink>["app"];
afterEach(async () => { await app?.close(); });

async function fixture(shared = false, live?: "included" | "exclusive") {
  ({ app } = freshAppWithFakeSink());
  const { token } = await setupTradingAdmin(app);
  enableIntegration(app, "barBilling");
  const headers = auth(token);
  const get = (url: string) => app.inject({ method: "GET", url, headers });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
  const put = (url: string, payload: object) => app.inject({ method: "PUT", url, headers, payload });
  const kitchen = (await get("/api/kot-stations")).json().stations[0].id;
  const bar = shared ? kitchen : (await post("/api/kot-stations", { name: "Lounge", printerId: null })).json().station.id;
  const printerId = (await post("/api/printers", { name: "Pass", kind: "network", connection: "127.0.0.1:9100", paperWidth: 80 })).json().printer.id;
  for (const id of new Set([kitchen, bar])) {
    await app.inject({ method: "PATCH", url: "/api/kot-stations/" + id, headers, payload: { printerId } });
  }
  const categoryId = (await post("/api/categories", { name: "Mains" })).json().category.id;
  const food = (await post("/api/products", { name: "Dal", categoryId, pricePaise: 8000, kotStationId: kitchen })).json().product.id;
  const stockItemId = (await post("/api/stock-items", { name: "Bottle", unit: "ml", openingQty: 750, clientRef: uuidv7() })).json().item.id;
  const drink = { name: "Reserve", category: "Whisky", taxProfile: "alcohol", stockItemId,
    servings: [{ name: "Small", volumeMl: 30, pricePaise: 12000 }, { name: "Large", volumeMl: 60, pricePaise: 21000 }] };
  await put("/api/bar", { revision: 0, enabled: true, stationId: bar });
  const id = (await put("/api/bar/drinks", { revision: 1, id: null, drink })).json().drinks[0].id;
  expect((await get("/api/products?bar=1")).json().barProducts).toEqual([]);
  await put("/api/bar", { revision: 2, enabled: true, testOrders: !live, ...(live ? { billing: { rateBp: 1250, mode: live, combinedBillConfirmed: true, compliance: TEST_BAR_RULES } } : {}), stationId: bar });
  const p = (await get("/api/products?bar=1")).json().barProducts[0];
  const pour = (index = 0) => ({ verifiedMinimumAge: TEST_BAR_RULES.minimumAge, productId: p.id, variantId: p.variants[index].id, qty: 1, clientRef: uuidv7() });
  const tableId = (await post("/api/tables", { name: "T7" })).json().table.id;
  const orderId = (await post("/api/orders", { type: "dine_in", tableId, clientRef: uuidv7() })).json().order.id;
  const path = "/api/orders/" + orderId;
  const jobs = () => (app.db.prepare("SELECT payload FROM print_jobs ORDER BY sequence").all() as { payload: Buffer }[])
    .map(j => renderBytes(j.payload));
  return { get, put, post, token, path, food, bar, kitchen, pour, drink, id, jobs };
}

it.each([false, true])("keeps a tab open across rounds and separates BOT from KOT (shared station %s)", async shared => {
  const { post, get, path, pour, food, kitchen, bar, jobs, token } = await fixture(shared);
  const first = { ...pour(), qty: 2, note: "No ice" };
  const items = [first, { productId: food, qty: 1, clientRef: uuidv7() }];
  const waiter = await createUser(app, token, { name: "Captain", role: "waiter", pin: "4321" });
  const punch = await app.inject({ method: "POST", url: path + "/items", headers: auth(waiter.token), payload: { items } });
  expect(punch.statusCode, punch.body).toBe(200);
  expect((await post(path + "/items", { items })).json().order.items).toHaveLength(2);
  const round = { clientRef: uuidv7(), itemRefs: items.map(i => i.clientRef) };
  const sent = await post(path + "/send", round);
  expect(sent.statusCode, sent.body).toBe(200);
  expect(sent.json().kots).toMatchObject([
    { stationId: bar, bot: true, items: [{ name: "Reserve (Small · 30 ml)", qty: 2 }] },
    { stationId: kitchen, items: [{ name: "Dal" }] },
  ]);
  expect((await post(path + "/send", round)).json().kots[0].id).toBe(sent.json().kots[0].id);
  expect(jobs()).toHaveLength(2);
  expect(jobs()[0]).toContain("BOT #");
  expect(jobs()[0]).toContain("30 ml");
  expect(jobs()[0]).toContain("No ice");
  expect(jobs()[0]).not.toContain("Dal");
  expect(jobs()[1]).toContain("KOT #");
  const second = pour(1);
  await post(path + "/items", { items: [second] });
  const next = await post(path + "/send", { clientRef: uuidv7(), itemRefs: [second.clientRef] });
  expect(next.json().kots).toMatchObject([{ bot: true, items: [{ name: "Reserve (Large · 60 ml)" }] }]);
  expect(jobs()).toHaveLength(3);
  const tab = (await get(path)).json().order;
  expect(tab.status).toBe("open");
  expect(tab.items).toMatchObject([{ bar: true, pricePaise: 12000 }, { pricePaise: 8000 }, { bar: true, pricePaise: 21000 }]);
  expect(tab.kots.filter((k: { bot?: boolean }) => k.bot)).toHaveLength(2);
  expect((await post(path + "/bill-preview", {})).statusCode).toBe(409);
  expect((await get("/api/products")).json().products).toHaveLength(1);
  expect((await get("/api/stock-items")).json().items[0].qty).toBe(750);
  const cancel = "/api/order-items/" + tab.items[0].id + "/cancel";
  expect((await app.inject({ method: "POST", url: cancel, headers: auth(waiter.token), payload: { reason: "Test" } })).statusCode).toBe(403);
  expect((await post(cancel, {})).statusCode).toBe(400);
  for (let i = 0; i < 2; i++) expect((await post(cancel, { reason: "Test complete" })).statusCode).toBe(200);
  expect(jobs()).toHaveLength(4);
  expect(jobs()[3]).toContain("BOT #");
  expect(jobs()[3]).toContain("CANCELLED");
  const copyPath = "/api/kots/" + tab.items[0].kotId + "/bar-copy";
  const copy = { clientRef: uuidv7() };
  for (let i = 0; i < 2; i++) expect((await post(copyPath, copy)).statusCode).toBe(200);
  expect(jobs()).toHaveLength(5);
  expect(jobs()[4]).toContain("REPRINT - DO NOT PREPARE");
  expect(jobs()[4]).toContain("CANCELLED");
  expect((await get(path)).json().order.kots).toHaveLength(3);
  await post("/api/order-items/" + tab.items[2].id + "/cancel", { reason: "Test complete" });
  expect((await post(path + "/bill-preview", {})).statusCode).toBe(200);
});

it("requires explicit current servings on dine-in only and preserves saved pours through menu changes", async () => {
  const { post, put, get, pour, path, id, drink, kitchen, bar } = await fixture();
  const stale = pour();
  const parcel = (await post("/api/orders", { type: "parcel", clientRef: uuidv7() })).json().order.id;
  expect((await post("/api/orders/" + parcel + "/items", { items: [pour()] })).statusCode).toBe(409);
  expect((await post(path + "/items", { items: [{ ...pour(), variantId: null }] })).statusCode).toBe(400);
  expect((await post(path + "/items", { items: [pour()] })).statusCode).toBe(200);
  await put("/api/bar/drinks", { revision: 3, id, drink: { ...drink, name: "New drink" } });
  expect((await post(path + "/items", { items: [stale] })).statusCode).toBe(409);
  const current = (await get("/api/products?bar=1")).json().barProducts[0];
  await put("/api/bar", { revision: 4, enabled: true, stationId: kitchen, testOrders: false });
  expect((await post(path + "/items", { items: [{ ...pour(), variantId: current.variants[0].id }] })).statusCode).toBe(409);
  const response = await post(path + "/send", { clientRef: uuidv7(), itemIds: [(await get(path)).json().order.items[0].id] });
  expect(response.json().kots).toMatchObject([{ stationId: bar, bot: true, items: [{ name: "Reserve (Small · 30 ml)" }] }]);
});

it("keeps a linked standalone pour separate from add-on taxes, discounts and credits", async () => {
  const { path, post, pour, food } = await fixture(false, "exclusive");
  const items = [pour(), { productId: food, qty: 1, clientRef: uuidv7() }];
  const added = (await post(path + "/items", { items })).json().order;
  await post(path + "/send", { clientRef: uuidv7(), itemRefs: items.map(i => i.clientRef) });
  const line = { id: uuidv7(), name: "Linked pour", price: 5000, qty: 1, tax_name: "Local duty", tax_bp: 500 };
  acceptTransfer(app.db, { tabId: uuidv7(), orderId: added.id, lines: [line] });
  const discount = { discountPaise: 1000, discountNote: "Food only" };
  const { preview } = (await post(path + "/bill-preview", discount)).json();
  expect(preview.totalPaise).toBe(7000 + 13500 + 5250);
  const checkout = await post(path + "/checkout", {
    ...discount, previewKey: preview.previewKey, clientRef: uuidv7(),
    settlement: { clientRef: uuidv7(), payments: [{ mode: "card", amountPaise: preview.totalPaise }] },
  });
  expect(checkout.statusCode, checkout.body).toBe(201);
  const { bill } = checkout.json();
  expect(receiptHtml(bill)).toContain("Local duty 5%");
  expect(renderBytes(receiptSlip(bill, 80))).toContain("Alcohol tax 12.5%");
  const credit = await post("/api/bills/" + bill.id + "/credit-preview", {
    kind: "refund", lines: [added.items[0].id, line.id].map(orderItemId => ({ orderItemId, qty: 1 })),
  });
  expect(credit.json().preview.totals).toMatchObject({ localTaxPaise: 250, alcoholTaxPaise: 1500, totalPaise: 18750 });
  expect(credit.json().preview.taxes).toEqual([]);
});

it.each(["included", "exclusive"] as const)("settles and credits a mixed tab with %s alcohol tax", async mode => {
  const { post, put, get, path, food, pour, jobs, bar } = await fixture(false, mode);
  const items = [{ ...pour(), qty: 2 }, { productId: food, qty: 1, clientRef: uuidv7() }];
  const added = await post(path + "/items", { items });
  expect(added.statusCode, added.body).toBe(200);
  const orderItemId = added.json().order.items[0].id;
  expect((await post(path + "/bill-preview", {})).statusCode).toBe(409);
  const sent = await post(path + "/send", { clientRef: uuidv7(), itemRefs: items.map(i => i.clientRef) });
  expect(sent.statusCode, sent.body).toBe(200);
  expect(jobs()[0]).not.toContain("TEST");
  const discount = { discountPaise: 1000, discountNote: "Food only" };
  expect((await post(path + "/bill-preview", { ...discount, discountPaise: 8001 })).statusCode).toBe(400);
  const response = await post(path + "/bill-preview", discount);
  expect(response.statusCode, response.body).toBe(200);
  const preview = response.json().preview;
  const addedTax = mode === "exclusive" ? 3000 : 0;
  expect(preview.alcohol).toEqual({ rateBp: 1250, mode, subtotalPaise: 24000, taxablePaise: addedTax ? 24000 : 21333, taxPaise: addedTax || 2667 });
  expect(preview.totalPaise).toBe(31000 + addedTax);
  expect(preview.taxes).toHaveLength(1);
  expect(preview.taxes[0].gstRate).toBe(5);
  expect((await put("/api/bar", { enabled: true, revision: 3, stationId: bar,
    billing: { rateBp: 1800, mode, combinedBillConfirmed: true, compliance: TEST_BAR_RULES } })).statusCode).toBe(409);
  const issue = await post(path + "/bill", { ...discount, previewKey: preview.previewKey, clientRef: uuidv7() });
  expect(issue.statusCode, issue.body).toBe(201);
  const bill = issue.json().bill;
  expect(bill.alcohol).toEqual(preview.alcohol);
  expect(receiptHtml(bill)).toContain("Alcohol tax 12.5%");
  for (const width of [58, 80] as const) expect(renderBytes(receiptSlip(bill, width))).toContain("Alcohol tax");
  const base = "/api/bills/" + bill.id;
  const settle = await post(base + "/settle", { clientRef: uuidv7(), payments: [
    { mode: "cash", amountPaise: 7000 }, { mode: "upi", amountPaise: 24000 + addedTax },
  ] });
  expect(settle.statusCode, settle.body).toBe(200);
  const credits = [];
  for (let i = 0; i < 2; i++) {
    const lines = [{ orderItemId, qty: 1 }];
    const draft = (await post(base + "/credit-preview", { kind: "refund", lines })).json().preview;
    expect(draft.taxes).toEqual([]);
    expect(draft.totals.totalPaise).toBe((24000 + addedTax) / 2);
    credits.push(draft.totals.alcoholTaxPaise);
    const refund = await post(base + "/refund", { clientRef: uuidv7(), reason: "Test refund", lines,
      refunds: [{ mode: "upi", amountPaise: draft.totals.totalPaise }] });
    expect(refund.statusCode, refund.body).toBeLessThan(300);
  }
  expect(credits[0] + credits[1]).toBe(preview.alcohol.taxPaise);
  const report = (await get("/api/reports/day-end")).json().report;
  expect(report.net.totalPaise).toBe(7000);
  expect(report.bar.sales).toMatchObject([{ profile: "alcohol", sold: 2, credited: 2, taxPaise: 0, basePaise: 0 }]);
  expect(report.bar.stock).toMatchObject([{ sold: 60, returned: 0, expected: 690, needsCount: 1 }]);
  expect(report.alcohol).toMatchObject({ taxPaise: preview.alcohol.taxPaise, creditTaxPaise: preview.alcohol.taxPaise });
  expect(report.net.taxablePaise).toBe(preview.taxes[0].taxablePaise);
  const facts = loadGstFacts(app.db, [0, Date.now() + 1000]);
  expect(facts.bills[0]?.totalPaise).toBe(7000);
  expect(facts.creditNotes).toHaveLength(0);
});

it("keeps test pours unbillable after activation and rejects confirmation-free activation", async () => {
  const { put, post, path, pour, bar } = await fixture();
  const test = pour();
  await post(path + "/items", { items: [test] });
  await post(path + "/send", { clientRef: uuidv7(), itemRefs: [test.clientRef] });
  const settings = { revision: 3, enabled: true, stationId: bar };
  const billing = { rateBp: 1250, mode: "included" };
  expect((await put("/api/bar", { ...settings, billing })).statusCode).toBe(400);
  expect((await put("/api/bar", { ...settings, billing: { ...billing, combinedBillConfirmed: true, compliance: TEST_BAR_RULES } })).statusCode).toBe(200);
  expect((await post(path + "/bill-preview", {})).statusCode).toBe(409);
  expect((await post(path + "/items", { items: [pour()] })).statusCode).toBe(409);
});

it("preserves an alcohol-only invoice after disabling the menu and reverses its tax on void", async () => {
  const { get, post, put, path, pour } = await fixture(false, "exclusive");
  const item = pour();
  await post(path + "/items", { items: [item] });
  await post(path + "/send", { clientRef: uuidv7(), itemRefs: [item.clientRef] });
  const preview = (await post(path + "/bill-preview", {})).json().preview;
  expect(preview).toMatchObject({ taxes: [], totalPaise: 13500, alcohol: { taxPaise: 1500 } });
  const issue = await post(path + "/bill", { previewKey: preview.previewKey, clientRef: uuidv7() });
  expect(issue.statusCode, issue.body).toBe(201);
  const bill = issue.json().bill;
  expect((await put("/api/bar", { enabled: false, stationId: null, revision: 3 })).statusCode).toBe(200);
  const base = "/api/bills/" + bill.id;
  const saved = (await get(base)).json().bill;
  expect(saved.receipt).toEqual(preview.receipt);
  expect(receiptHtml(saved)).toContain("Bar bill");
  const result = await post(base + "/void", { reason: "Void test", clientRef: uuidv7(), refunds: [] });
  expect(result.statusCode, result.body).toBeLessThan(300);
  const note = result.json().creditNote;
  expect(note).toMatchObject({ alcoholTaxPaise: 1500, alcoholBasePaise: 12000, totalPaise: 13500 });
  expect((await get("/api/credit-notes/" + note.id + "/receipt")).body).toContain("Alcohol tax");
  expect(loadGstFacts(app.db, [0, Date.now() + 1000])).toEqual({ bills: [], creditNotes: [] });
});

it("prices a bar mixer under restaurant GST even when it shares a ticket with alcohol", async () => {
  const { put, post, get, path, drink } = await fixture(false, "exclusive");
  const mixer = { ...drink, name: "Tonic", taxProfile: "restaurant" };
  expect((await put("/api/bar/drinks", { revision: 3, id: null, drink: mixer })).statusCode).toBe(200);
  const menu = (await get("/api/products?bar=1")).json().barProducts;
  const items = menu.map((p: { id: string; minimumAge?: number; variants: [{ id: string }] }) =>
    ({ verifiedMinimumAge: p.minimumAge, productId: p.id, variantId: p.variants[0].id, qty: 1, clientRef: uuidv7() }));
  await post(path + "/items", { items });
  await post(path + "/send", { clientRef: uuidv7(), itemRefs: items.map((i: { clientRef: string }) => i.clientRef) });
  const preview = (await post(path + "/bill-preview", {})).json().preview;
  expect(preview).toMatchObject({ subtotalPaise: 24000, alcohol: { subtotalPaise: 12000, taxPaise: 1500 },
    taxes: [{ gstRate: 5 }], totalPaise: 25500 });
});

async function stockTab() {
  const f = await fixture(false, "included");
  const balance = async () => {
    const res = await f.get("/api/bar/stock");
    expect(res.statusCode, res.body).toBe(200);
    return res.json().items.find((s: { id: string }) => s.id === f.drink.stockItemId);
  };
  async function send(items: ReturnType<typeof f.pour>[]) {
    const punch = await f.post(f.path + "/items", { items });
    expect(punch.statusCode, punch.body).toBe(200);
    const body = { clientRef: uuidv7(), itemRefs: items.map(i => i.clientRef) };
    for (let attempt = 0; attempt < 2; attempt++) {
      const sent = await f.post(f.path + "/send", body);
      expect(sent.statusCode, sent.body).toBe(200);
    }
    return punch.json().order.items;
  }
  async function issue() {
    const preview = (await f.post(f.path + "/bill-preview", {})).json().preview;
    const body = { clientRef: uuidv7(), previewKey: preview.previewKey };
    const result = await f.post(f.path + "/bill", body);
    expect(result.statusCode, result.body).toBe(201);
    expect((await f.post(f.path + "/bill", body)).json().bill.id).toBe(result.json().bill.id);
    return result.json().bill;
  }
  return { ...f, balance, send, issue };
}

it.each(["sold", "unpoured", "wasted"])("accounts for 750 ml across two rounds and a %s second pour", async outcome => {
  const { balance, send, pour, post, issue, drink, token } = await stockTab();
  await send([{ ...pour(), qty: 2 }]);
  const lines = await send([pour(1)]);
  const before = await balance();
  expect(before).toMatchObject({ qty: 750, openQty: 120, expected: 630, sold: 0 });
  const count = { clientRef: uuidv7(), expectedVersion: before.version, quantity: 630, note: "Close" };
  expect((await post("/api/bar/stock/" + drink.stockItemId, count)).statusCode).toBe(409);
  expect((await post("/api/stock-items/" + drink.stockItemId + "/movements", { ...count, reason: "adjustment" })).statusCode).toBe(409);
  if (outcome !== "sold") {
    const cancel = "/api/order-items/" + lines[1].id + "/cancel";
    expect((await post(cancel, { reason: "Mistake" })).statusCode).toBe(400);
    const cashier = await createUser(app, token, { name: "Cashier", role: "cashier", pin: "4321" });
    expect((await app.inject({ method: "POST", url: cancel, headers: auth(cashier.token),
      payload: { reason: "Mistake", barDisposition: "wasted" } })).statusCode).toBe(403);
    for (let i = 0; i < 2; i++) expect((await post(cancel, { reason: "Mistake", barDisposition: outcome })).statusCode).toBe(200);
  }
  await issue();
  const qty = outcome === "unpoured" ? 690 : 630;
  const report = (await app.inject({ method: "GET", url: "/api/reports/day-end", headers: auth(token) })).json().report;
  expect(report.bar.stock).toMatchObject([{ expected: qty, sold: outcome === "sold" ? 120 : 60, waste: outcome === "wasted" ? 60 : 0 }]);
  expect(await balance()).toMatchObject({ qty, expected: qty, openQty: 0, sold: outcome === "sold" ? 120 : 60, waste: outcome === "wasted" ? 60 : 0 });
});

it("freezes a custom recipe and records a partial discarded drink exactly once", async () => {
  const { get, put, post, drink, id, send, balance, issue } = await stockTab();
  const mixer = (await post("/api/stock-items", { name: "Juice", unit: "L", openingQty: 1, clientRef: uuidv7() })).json().item;
  const recipe = [{ stockItemId: drink.stockItemId, qtyPerSale: 45 }, { stockItemId: mixer.id, qtyPerSale: 0.075 }];
  const update = await put("/api/bar/drinks", { id, revision: 3, drink: { ...drink, servings: [{ ...drink.servings[0], volumeMl: 120, recipe }] } });
  expect(update.statusCode, update.body).toBe(200);
  const product = (await get("/api/products?bar=1")).json().barProducts[0];
  const item = { verifiedMinimumAge: TEST_BAR_RULES.minimumAge, productId: product.id, variantId: product.variants[0].id, qty: 3, clientRef: uuidv7() };
  const lines = await send([item]);
  expect((await put("/api/bar/drinks", { id, revision: 4, drink })).statusCode).toBe(200);
  expect((await balance()).openQty).toBe(135);
  const edit = { clientRef: uuidv7(), qty: 2, reason: "Spill", barDisposition: "wasted" };
  for (let i = 0; i < 2; i++) {
    const res = await post("/api/order-items/" + lines[0].id + "/edit-sent", edit);
    expect(res.statusCode, res.body).toBe(200);
  }
  expect(await balance()).toMatchObject({ openQty: 90, waste: 45, expected: 615 });
  await issue();
  expect(await balance()).toMatchObject({ qty: 615, sold: 90, waste: 45, openQty: 0 });
  expect((await get("/api/bar/stock")).json().items.find((s: { id: string }) => s.id === mixer.id))
    .toMatchObject({ qty: 0.775, waste: 0.075, sold: 0.15 });
});

it("keeps sealed returns separate from financial credits and guards against stale or repeated counts", async () => {
  const { post, put, get, balance, send, issue, drink, id } = await stockTab();
  const stock = "/api/bar/stock/" + drink.stockItemId;
  const receive = { clientRef: uuidv7(), expectedVersion: (await balance()).version, quantity: 1500, reason: "purchase", note: "2 bottles" };
  for (let i = 0; i < 2; i++) await post("/api/stock-items/" + drink.stockItemId + "/movements", receive);
  expect(await balance()).toMatchObject({ received: 1500, qty: 2250 });
  await put("/api/bar/drinks", { revision: 3, id, drink: { ...drink, servings: [{ name: "Bottle", volumeMl: 750, sealed: true, pricePaise: 80000 }] } });
  const p = (await get("/api/products?bar=1")).json().barProducts[0];
  const lines = await send([{ verifiedMinimumAge: TEST_BAR_RULES.minimumAge, productId: p.id, variantId: p.variants[0].id, clientRef: uuidv7(), qty: 1 }]);
  const bill = await issue();
  const result = await post("/api/bills/" + bill.id + "/void", { reason: "Wrong bill", clientRef: uuidv7(), refunds: [] });
  expect(result.statusCode, result.body).toBeLessThan(300);
  expect((await balance()).qty).toBe(1500);
  const lookup = (await get("/api/bar/returns?invoice=" + encodeURIComponent(bill.invoiceNo))).json().lines;
  expect(lookup[0]).toMatchObject({ remaining: 1, perServing: 750 });
  const ret = { clientRef: uuidv7(), expectedVersion: lookup[0].version, orderItemId: lines[0].id, quantity: 1, note: "Seal intact" };
  for (let i = 0; i < 2; i++) expect((await post(stock, ret)).statusCode).toBe(200);
  const after = await balance();
  expect(after).toMatchObject({ returned: 750, qty: 2250 });
  expect((await post(stock, { ...ret, clientRef: uuidv7(), expectedVersion: after.version })).statusCode).toBe(409);
  const count = { clientRef: uuidv7(), expectedVersion: after.version, quantity: 2240, note: "Closing count" };
  for (let i = 0; i < 2; i++) expect((await post(stock, count)).statusCode).toBe(200);
  expect((await post(stock, { ...count, clientRef: uuidv7() })).statusCode).toBe(409);
  expect((await balance()).qty).toBe(2240);
  expect((await get("/api/bar/stock")).json().counts).toMatchObject([{ previous: 2250, quantity: 2240 }]);
});

it("keeps an open tab through a hub restart and deducts packaged drinks per piece despite a failed printer", async () => {
  const { get, post, put, id, drink, send, issue, token, bar } = await stockTab();
  const stock = (await post("/api/stock-items", { name: "Cans", unit: "pcs", openingQty: 9, clientRef: uuidv7() })).json().item;
  const updated = await put("/api/bar/drinks", { revision: 3, id, drink: { ...drink, stockItemId: stock.id, name: "Lager",
    servings: [{ name: "Can", volumeMl: 330, pricePaise: 17000 }] } });
  expect(updated.statusCode, updated.body).toBe(200);
  const p = (await get("/api/products?bar=1")).json().barProducts[0];
  app.db.prepare("UPDATE printers SET is_active=0 WHERE id=(SELECT printer_id FROM kot_stations WHERE id=?)").run(bar);
  const lines = await send([{ verifiedMinimumAge: TEST_BAR_RULES.minimumAge, productId: p.id, variantId: p.variants[0].id, qty: 3, clientRef: uuidv7() }]);
  const db = app.db;
  await app.close();
  app = buildServer({ db, sinkSend: makeFakeSink().send });
  expect((await get("/api/bar/stock")).json().items[0]).toMatchObject({ qty: 9, openQty: 3, expected: 6 });
  const stale = await post("/api/order-items/" + lines[0].id + "/cancel", { expectedQty: 2, barDisposition: "wasted", reason: "Stale" });
  expect(stale.statusCode).toBe(409);
  const archive = await app.inject({ method: "PATCH", url: "/api/stock-items/" + stock.id, headers: auth(token),
    payload: { isActive: false, expectedVersion: stock.version } });
  expect(archive.statusCode).toBe(409);
  const bill = await issue();
  expect((await get("/api/bar/stock")).json().items[0]).toMatchObject({ qty: 6, sold: 3, openQty: 0 });
  await post("/api/bills/" + bill.id + "/settle", { clientRef: uuidv7(), payments: [{ mode: "card", amountPaise: bill.totalPaise }] });
  expect((await get("/api/bar/stock")).json().items[0].qty).toBe(6);
});

it("rejects duplicate ingredients and keeps test drinks outside open and wasted stock", async () => {
  const { get, put, post, drink, path, pour, id } = await fixture();
  const ingredient = { stockItemId: drink.stockItemId, qtyPerSale: 30 };
  expect((await put("/api/bar/drinks", { revision: 3, id, drink: { ...drink,
    servings: [{ ...drink.servings[0], recipe: [ingredient, ingredient] }] } })).statusCode).toBe(400);
  const item = pour();
  const line = (await post(path + "/items", { items: [item] })).json().order.items[0];
  await post(path + "/send", { clientRef: uuidv7(), itemRefs: [item.clientRef] });
  expect((await get("/api/bar/stock")).json().items[0].openQty).toBe(0);
  expect((await get("/api/reports/day-end")).json().report.bar).toBeUndefined();
  await post("/api/order-items/" + line.id + "/cancel", { reason: "Test pour", barDisposition: "wasted" });
  expect((await get("/api/bar/stock")).json().items[0]).toMatchObject({ sold: 0, waste: 0, qty: 750 });
});

it("preserves live tabs when disabled and saves only reviewed final counts at pilot close", async () => {
  const { send, balance, issue, pour, post, put, get, drink, path, token } = await stockTab();
  const state = async () => (await get("/api/day-close")).json();
  await send([{ ...pour(), qty: 2 }, pour(1)]);
  expect((await state()).preview.bar.openTabs).toBe(1);
  expect((await put("/api/bar", { enabled: false, stationId: null, revision: 3 })).statusCode).toBe(200);
  expect((await post(path + "/items", { items: [pour()] })).statusCode).toBe(409);
  const bill = await issue();
  expect((await state()).preview.bar.unpaidBills).toBe(1);
  const pay = await post("/api/bills/" + bill.id + "/settle", { clientRef: uuidv7(), payments: [
    { mode: "cash", amountPaise: 10000 }, { mode: "upi", amountPaise: bill.totalPaise-10000 },
  ] });
  expect(pay.statusCode, pay.body).toBe(200);
  const shift = app.db.prepare("SELECT id,cashier_id FROM shifts").get() as { id: string; cashier_id: string };
  const url = "/api/shifts/" + shift.id + "/handover";
  expect((await post(url, { clientRef: uuidv7(), revision: 0, change: {
    action: "submit", final: true, recipient: shift.cashier_id, counted: 10000, note: "",
  } })).statusCode).toBe(200);
  const revision = (await get("/api/drawers")).json().pending[0].handover.seq;
  expect((await post(url, { clientRef: uuidv7(), revision, change: { action: "receive", received: 10000 } })).statusCode).toBe(200);
  const { date, preview, reviewKey } = await state();
  expect(preview.bar.sales).toHaveLength(2);
  expect(preview.bar.stock).toMatchObject([{ expected: 630, sold: 120, counted: null, needsCount: 1 }]);
  const attempt = { date, clientRef: uuidv7(), barReview: reviewKey };
  expect((await post("/api/day-close", attempt)).statusCode).toBe(409);
  const count = async (quantity: number) => post("/api/bar/stock/" + drink.stockItemId, {
    clientRef: uuidv7(), expectedVersion: (await balance()).version, quantity, note: "Physical count",
  });
  expect((await count(625)).statusCode).toBe(200);
  expect((await count(625)).statusCode).toBe(200);
  expect((await post("/api/day-close", attempt)).statusCode).toBe(409);
  attempt.barReview = (await state()).reviewKey;
  expect((await post("/api/day-close", attempt)).statusCode).toBe(400);
  const approved = { ...attempt, note: "5 ml short, verified twice" };
  const closed = await post("/api/day-close", approved);
  expect(closed.statusCode, closed.body).toBe(201);
  expect((await post("/api/day-close", approved)).statusCode).toBe(200);
  expect((await count(630)).statusCode).toBe(200);
  const saved = (await state()).close.report;
  expect(saved.barReview).toBe(approved.barReview);
  expect(saved.dayEnd.bar.stock).toMatchObject([{ expected: 630, counted: 625, variance: -5, differences: 1, needsCount: 0 }]);
  const cashier = await createUser(app, token, { name: "Cashier", role: "cashier", pin: "4321" });
  expect((await put("/api/users/" + cashier.id + "/permissions", { overrides: { "stock.read": false } })).statusCode).toBe(200);
  const limited = await app.inject({ method: "GET", url: "/api/day-close", headers: auth(cashier.token) });
  expect(limited.json().close.report.dayEnd.bar.stock).toBeUndefined();
});

it("stops new pours at the Marketplace switch while preserving settlement and history", async () => {
  const { send, issue, post, get, pour, path, token } = await stockTab();
  const toggle = (enabled: boolean) => app.inject({ method: "PATCH", url: "/api/integrations/barBilling", headers: auth(token), payload: { enabled } });
  await send([pour()]);
  expect((await toggle(false)).statusCode).toBe(200);
  expect((await get("/api/products?bar=1")).json().barProducts).toEqual([]);
  expect((await post(path + "/items", { items: [pour()] })).statusCode).toBe(409);
  const bill = await issue();
  const base = "/api/bills/" + bill.id;
  expect((await post(base + "/settle", { clientRef: uuidv7(), payments: [{ mode: "cash", amountPaise: bill.totalPaise }] })).statusCode).toBe(200);
  expect((await get(base)).json().bill.receipt).toEqual(bill.receipt);
  expect((await get("/api/reports/day-end")).json().report.bar.sales).toMatchObject([{ sold: 1 }]);
  expect((await toggle(true)).statusCode).toBe(200);
  expect((await get("/api/products?bar=1")).json().barProducts).toHaveLength(1);
  expect((await get("/api/bar/stock")).json().items[0].qty).toBe(720);
});

it("requires local review, blocks stale punches and rechecks pending tickets before dispatch", async () => {
  const { get, post, put, path, bar, pour } = await fixture(false, "included");
  const config = (await get("/api/bar")).json();
  expect(config.billing.review).toMatchObject({ version: 3, actor: expect.any(String), at: expect.any(Number) });
  const item = pour();
  const added = await post(path + "/items", { items: [item] });
  expect(added.statusCode).toBe(200);
  expect(added.body).not.toContain("TEST-001");
  app.db.prepare("UPDATE settings SET state_code = '30'").run();
  expect((await get("/api/bar")).json().serviceBlock).toMatch(/state/);
  expect((await get("/api/products?bar=1")).json().barProducts).toEqual([]);
  expect((await post(path + "/items", { items: [pour()] })).statusCode).toBe(409);
  const send = { clientRef: uuidv7(), itemRefs: [item.clientRef] };
  expect((await post(path + "/send", send)).statusCode).toBe(409);
  const settings = { revision: 3, enabled: true, stationId: bar };
  const billing = { rateBp: 1250, mode: "included", combinedBillConfirmed: true };
  expect((await put("/api/bar", { ...settings, billing })).statusCode).toBe(400);
  expect((await put("/api/bar", { ...settings, billing: { ...billing, compliance: TEST_BAR_RULES } })).statusCode).toBe(409);
  app.db.prepare("UPDATE settings SET state_code = '29'").run();
  expect((await post(path + "/send", send)).statusCode).toBe(200);
});

it("blocks legacy policies until reviewed and supports another outlet jurisdiction", async () => {
  const { get, put, bar } = await fixture(false, "included");
  const billing = { rateBp: 1250, mode: "included", combinedBillConfirmed: true };
  app.db.prepare("UPDATE bar_settings SET billing_json = ?").run(JSON.stringify(billing));
  expect((await get("/api/products?bar=1")).json().barProducts).toEqual([]);
  app.db.prepare("UPDATE settings SET state_code = '07'").run();
  const compliance = { ...TEST_BAR_RULES, stateCode: "07" };
  const update = (revision: number, validThrough: string) => put("/api/bar", { revision, enabled: true, stationId: bar,
    billing: { ...billing, compliance: { ...compliance, validThrough } } });
  expect((await update(3, "2001-01-01")).json().serviceBlock).toMatch(/expired/);
  expect((await get("/api/products?bar=1")).json().barProducts).toEqual([]);
  expect((await update(4, "2099-12-31")).json().billing.review.version).toBe(5);
  expect((await get("/api/products?bar=1")).json().barProducts).toHaveLength(1);
});

it("requires the configured age check for live alcohol and records only the staff confirmation", async () => {
  const { get, post, path, pour, token } = await fixture(false, "included");
  const item = pour();
  expect((await get("/api/products?bar=1")).json().barProducts[0].minimumAge).toBe(23);
  for (const verifiedMinimumAge of [undefined, 21]) {
    expect((await post(path + "/items", { items: [{ ...item, verifiedMinimumAge }] })).statusCode).toBe(409);
  }
  const saved = await post(path + "/items", { items: [item] });
  expect(saved.statusCode).toBe(200);
  const id = saved.json().order.items[0].id;
  const record = app.db.prepare("SELECT bar_snapshot FROM order_items WHERE id = ?").get(id) as { bar_snapshot: string };
  expect(JSON.parse(record.bar_snapshot).ageCheck).toEqual({ actor: expect.any(String), at: expect.any(Number), minimumAge: 23 });
  expect((await app.inject({ method: "PATCH", url: "/api/order-items/" + id, headers: auth(token), payload: { qty: 2 } })).statusCode).toBe(409);
});

it("separates live tickets, issues independent invoices and refunds only the selected product's tax", async () => {
  const { put, post, get, path, bar, drink, id, food } = await fixture(false, "exclusive");
  const extra = await put("/api/bar/drinks", { revision: 3, id: null, drink: { ...drink, name: "Lager" } });
  expect(extra.statusCode).toBe(200);
  await put("/api/bar/drinks", { revision: 4, id: null, drink: { ...drink, name: "Mixer", taxProfile: "restaurant" } });
  const billing = { rateBp: 500, mode: "exclusive", combinedBillConfirmed: false, separateInvoices: true,
    compliance: TEST_BAR_RULES, productRates: { [id]: 2000 } };
  const setup = await put("/api/bar", { revision: 5, enabled: true, stationId: bar, billing });
  expect(setup.statusCode, setup.body).toBe(200);
  const menu = (await get("/api/products?bar=1")).json().barProducts;
  const items = menu.map((p: { id: string; variants: [{ id: string }]; minimumAge?: number }) =>
    ({ productId: p.id, variantId: p.variants[0].id, verifiedMinimumAge: p.minimumAge, clientRef: uuidv7(), qty: 1 }));
  items.push({ productId: food, qty: 1, clientRef: uuidv7() });
  const added = await post(path + "/items", { items });
  expect(added.statusCode, added.body).toBe(200);
  const sent = await post(path + "/send", { clientRef: uuidv7(), itemRefs: items.map((i: { clientRef: string }) => i.clientRef) });
  expect(sent.statusCode, sent.body).toBe(200);
  expect(sent.json().kots).toHaveLength(3);
  expect((await post(path + "/bill-preview", {})).statusCode).toBe(409);
  const alcohol = added.json().order.items.filter((i: { alcohol: boolean }) => i.alcohol);
  const split = { clientRef: uuidv7(), itemIds: alcohol.map((i: { id: string }) => i.id) };
  const url = path + "/separate-alcohol";
  expect((await post(url, { ...split, itemIds: split.itemIds.slice(1) })).statusCode).toBe(409);
  const result = await post(url, split);
  expect(result.statusCode, result.body).toBe(200);
  const { order, alcoholOrder } = result.json();
  expect(order.items).toHaveLength(2);
  expect(alcoholOrder.kots).toHaveLength(1);
  expect((await post(url, split)).json().alcoholOrder.id).toBe(alcoholOrder.id);
  async function issue(route: string) {
    const preview = (await post(route + "/bill-preview", {})).json().preview;
    const resp = await post(route + "/bill", { clientRef: uuidv7(), previewKey: preview.previewKey });
    expect(resp.statusCode, resp.body).toBe(201);
    return resp.json().bill;
  }
  const a = await issue(path), b = await issue("/api/orders/" + alcoholOrder.id);
  expect(a.invoiceNo).not.toBe(b.invoiceNo);
  expect(a.alcohol).toBeUndefined();
  expect(b.taxes).toEqual([]);
  expect(b.totalPaise).toBe(27000);
  expect(b.alcohol.bands).toMatchObject([{ rateBp: 500, taxPaise: 600 }, { rateBp: 2000, taxPaise: 2400 }]);
  expect(receiptHtml(b)).toContain("Alcohol tax 20%");
  expect(renderBytes(receiptSlip(b, 80))).toContain("Alcohol tax 5%");
  const base = "/api/bills/" + b.id;
  expect((await post(base + "/settle", { clientRef: uuidv7(), payments: [{ mode: "cash", amountPaise: 27000 }] })).statusCode).toBe(200);
  const reserve = alcohol.find((i: { productId: string }) => i.productId === "bar:" + id);
  const credit = await post(base + "/credit-preview", { kind: "refund", lines: [{ orderItemId: reserve.id, qty: 1 }] });
  expect(credit.json().preview.totals).toMatchObject({ totalPaise: 14400, alcoholTaxPaise: 2400 });
});
