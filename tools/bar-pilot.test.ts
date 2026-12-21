import { beforeAll, expect, it } from "vitest";
import { uuidv7 } from "@masalapos/domain";
import { TEST_BAR_RULES, freshAppWithFakeSink, SETUP } from "../apps/server/src/test-helpers.js";
import { renderBytes } from "@masalapos/print";
import { dayEndCsv } from "../apps/ui/src/report-export.js";

// Real loopback HTTP, migrated in-memory database, and captured ESC/POS jobs only.
async function runPilot() {
  const { app, fake } = freshAppWithFakeSink();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    let token = "";
    async function request(path: string, body?: object, method = body ? "POST" : "GET", expected?: number) {
      const res = await fetch(origin + "/api/" + path, { method,
        headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      expect(expected ? res.status === expected : res.ok, path + " " + res.status + " " + text.slice(0,250)).toBe(true);
      return res.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text;
    }
    const admin = await request("setup", SETUP);
    token = admin.token;
    await request("bar", undefined, "GET", 409);
    await request("integrations/barBilling", { enabled: true }, "PATCH");
    const shift = (await request("shifts", { openingFloatPaise: 10000, clientRef: uuidv7() })).shift;
    const printerId = (await request("printers", { name: "Pilot", kind: "network", connection: "127.0.0.1:9100", paperWidth: 80 })).printer.id;
    const kitchen = (await request("kot-stations")).stations[0].id;
    await request("kot-stations/" + kitchen, { printerId }, "PATCH");
    const stationId = (await request("kot-stations", { name: "Lounge", printerId })).station.id;
    const categoryId = (await request("categories", { name: "Food" })).category.id;
    const food = (await request("products", { name: "Dal", pricePaise: 8000, categoryId, kotStationId: kitchen })).product.id;
    const stock = async (name: string, unit: string, openingQty: number) =>
      (await request("stock-items", { name, unit, openingQty, clientRef: uuidv7() })).item.id;
    const bottle = await stock("Whisky", "ml", 750);
    const cans = await stock("Soda cans", "pcs", 6);
    const setup = (revision: number, options: object) => request("bar", { revision, enabled: true, stationId, ...options }, "PUT");
    await setup(0, {});
    await request("bar/drinks", { revision: 1, id: null, drink: { name: "Reserve", category: "Spirits",
      taxProfile: "alcohol", stockItemId: bottle, servings: [
        { name: "Small", volumeMl: 30, pricePaise: 12000 }, { name: "Large", volumeMl: 60, pricePaise: 21000 },
      ] } }, "PUT");
    await request("bar/drinks", { revision: 2, id: null, drink: { name: "Soda", category: "Mixers",
      taxProfile: "restaurant", stockItemId: cans, servings: [{ name: "Can", volumeMl: 250, pricePaise: 2500 }] } }, "PUT");
    const menu = async () => (await request("products?bar=1")).barProducts;
    const balance = async (id: string) => (await request("bar/stock")).items.find((s: {id: string}) => s.id === id);
    const tableId = (await request("tables", { name: "Pilot 1" })).table.id;
    const open = async () => "orders/" + (await request("orders", { type: "dine_in", tableId, clientRef: uuidv7() })).order.id;
    let path = await open();
    await setup(3, { testOrders: true });
    let products = await menu();
    function drink(name: string, index = 0, qty = 1) {
      const p = products.find((item: {name: string}) => item.name === name);
      return { verifiedMinimumAge: p.minimumAge, productId: p.id, variantId: p.variants[index].id, qty, clientRef: uuidv7() };
    }
    async function round(items: { productId: string; qty: number; clientRef: string }[]) {
      const order = (await request(path + "/items", { items })).order;
      const send = { itemRefs: items.map(i => i.clientRef), clientRef: uuidv7() };
      const { kots } = await request(path + "/send", send);
      expect((await request(path + "/send", send)).kots[0].id).toBe(kots[0].id);
      return { order, kots };
    }
    const test = await round([drink("Reserve")]);
    await request(path + "/bill-preview", {}, "POST", 409);
    await request("order-items/" + test.order.items[0].id + "/cancel", { reason: "Training complete" });
    expect((await balance(bottle)).qty).toBe(750);
    await setup(4, { billing: { rateBp: 1250, mode: "included", combinedBillConfirmed: true, compliance: TEST_BAR_RULES } });
    products = await menu();
    const first = await round([drink("Reserve", 0, 2), { productId: food, qty: 1, clientRef: uuidv7() }]);
    expect(first.kots).toMatchObject([{ stationId, bot: true, items: [{qty: 2}] }, { stationId: kitchen, items: [{name:"Dal"}] }]);
    expect((await round([drink("Reserve", 1), drink("Soda")])).kots).toMatchObject([{ stationId, bot: true, items: [{qty: 1},{qty: 1}] }]);
    expect(await balance(bottle)).toMatchObject({ qty: 750, openQty: 120, expected: 630 });
    async function issue(totalPaise: number) {
      const { preview } = await request(path + "/bill-preview", {});
      expect(preview.totalPaise).toBe(totalPaise);
      const params = { clientRef: uuidv7(), previewKey: preview.previewKey, printerId };
      const { bill } = await request(path + "/bill", params);
      expect((await request(path + "/bill", params)).bill.id).toBe(bill.id);
      expect(bill.totalPaise).toBe(totalPaise);
      return bill;
    }
    const a = await issue(55500);
    expect(a.alcohol).toMatchObject({ taxablePaise: 40000, taxPaise: 5000 });
    expect(a.taxes).toMatchObject([{ taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250 }]);
    const invoice = "bills/" + a.id;
    await request(invoice + "/print", { printerId });
    expect((await request(invoice + "/print-jobs")).jobs).toHaveLength(2);
    await request(invoice + "/settle", { clientRef: uuidv7(), payments: [
      { mode: "cash", amountPaise: 20000 }, { mode: "upi", amountPaise: 35500 },
    ] });
    expect((await balance(bottle)).qty).toBe(630);
    expect((await balance(cans)).qty).toBe(5);
    const original = (await request(path)).order.items;
    const previews = [];
    for (const item of original.filter((i: { name: string }) => /^(Dal|Soda)/.test(i.name))) {
      const draft = (await request(invoice+"/credit-preview",{kind:"refund",lines:[{orderItemId:item.id,qty:1}]})).preview;
      previews.push({line:item.name,price:item.pricePaise,refund:draft.totals.totalPaise});
    }
    expect(previews).toHaveLength(2);
    path = await open();
    const next = await round([drink("Reserve"), drink("Soda")]);
    const soda = next.order.items.find((i: { name: string }) => i.name.startsWith("Soda")).id;
    for (const barDisposition of ["unpoured", "wasted"]) {
      const extra = await round([drink("Reserve", 1)]);
      const line = extra.order.items.find((i: { status: string }) => i.status === "pending");
      const cancel = "order-items/" + line.id + "/cancel";
      for (let i = 0; i < 2; i++) await request(cancel, { reason: "Changed order", barDisposition });
    }
    await setup(5, { enabled: false, stationId: null });
    expect(await menu()).toEqual([]);
    await request(path + "/items", { items: [drink("Reserve")] }, "POST", 409);
    const b = await issue(14500);
    const second = "bills/" + b.id;
    await request(second + "/settle", { clientRef: uuidv7(), payments: [{ mode: "card", amountPaise: 14500 }] });
    await request(second + "/refund", { clientRef: uuidv7(), reason: "Unopened can", lines: [{orderItemId: soda, qty: 1}],
      refunds: [{ mode: "card", amountPaise: 2500 }] });
    expect((await balance(cans)).qty).toBe(4);
    const returned = { clientRef: uuidv7(), expectedVersion: (await balance(cans)).version, orderItemId: soda, quantity: 1, note: "Seal checked" };
    for (let i = 0; i < 2; i++) await request("bar/stock/" + cans, returned);
    expect(await balance(bottle)).toMatchObject({ qty: 540, sold: 150, waste: 60 });
    expect(await balance(cans)).toMatchObject({ qty: 5, sold: 2, returned: 1 });
    expect((await request(invoice)).bill.receipt).toEqual(a.receipt);
    const receipt = await request(invoice + "/receipt");
    expect(receipt).toContain("555.00");
    const url = "shifts/" + shift.id + "/handover";
    await request(url, { clientRef: uuidv7(), revision: 0, change: { action: "submit", recipient: admin.user.id,
      counted: 30000, final: true, note: "" } });
    const revision = (await request("drawers")).pending[0].handover.seq;
    await request(url, { clientRef: uuidv7(), revision, change: { action: "receive", received: 30000 } });
    for (const [id, quantity] of [[bottle, 540], [cans, 5]] as const) {
      await request("bar/stock/" + id, { quantity, expectedVersion: (await balance(id)).version, clientRef: uuidv7(), note: "Simulated closing tally" });
    }
    const { date, preview, reviewKey } = await request("day-close");
    expect(preview.net.totalPaise).toBe(67500);
    expect(preview.netPayments).toEqual([{mode:"card",amountPaise:12000},{mode:"cash",amountPaise:20000},{mode:"upi",amountPaise:35500}]);
    expect(preview.alcohol.taxPaise).toBe(6333);
    expect(preview.bar.stock).toMatchObject([{ counted: 5, expected: 5, variance: 0, needsCount: 0 }, { counted: 540, expected: 540, variance: 0, needsCount: 0 }]);
    const csv = dayEndCsv(preview);
    expect(csv).toContain('"Net alcohol tax","","63.33"');
    const slips = fake.sent.map(job => renderBytes(job.bytes));
    expect(slips.filter(s => s.includes("555.00"))).toHaveLength(2);
    await request("day-close", { date, barReview: reviewKey, note: "Simulated shift only", clientRef: uuidv7() });
    const { close } = await request("day-close");
    expect(close.report.barReview).toBe(reviewKey);
    expect(close.report.dayEnd).toEqual(preview);
    return { previews, report: close.report, slips };
  } finally {
    await app.close();
    app.db.close();
  }
}
let pilot: Awaited<ReturnType<typeof runPilot>>;
beforeAll(async () => { pilot = await runPilot(); }, 30000);

it("reconciles two tabs, mixed payments, cancellations, stock, refunds and saved close", () => {
  expect(pilot.report.shifts[0].variancePaise).toBe(0);
  expect(pilot.report.dayEnd.bar).toMatchObject({ openTabs: 0, pendingServings: 0, unpaidBills: 0 });
  expect(pilot.report.dayEnd.net).toMatchObject({ cgstPaise: 250, sgstPaise: 250, taxablePaise: 10000 });
});

it("refunds each undiscounted GST-inclusive item at its menu price on a mixed tab", () => {
  expect(pilot.previews.map(p => p.refund)).toEqual(pilot.previews.map(p => p.price));
});

it("keeps bar sales separate from food to the paise after the sealed soda credit", () => {
  const sales = pilot.report.dayEnd.bar.sales as Array<{grossPaise: number; creditPaise: number}>;
  expect(sales.reduce((sum, s) => sum + s.grossPaise - s.creditPaise, 0)).toBe(59500);
});

it("prints a readable separator between the serving name and volume", () => {
  const printed = pilot.slips.join("\n");
  expect(printed).toContain("Small - 30 ml");
  expect(printed).toContain("Large - 60 ml");
  expect(printed).toContain("Can - 250 ml");
  expect(printed).not.toMatch(/(?:Small|Large|Can) \?/);
});
