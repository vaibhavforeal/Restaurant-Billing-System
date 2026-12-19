import { afterEach, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@masalapos/domain";
import { auth, freshAppWithFakeSink, setupTradingAdmin } from "./test-helpers.js";
import { buildServer, type ServerOptions } from "./server.js";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) {
    await app.close();
    app.db.close();
  }
});

async function fixture(options: Partial<ServerOptions>) {
  const { app } = freshAppWithFakeSink(options);
  apps.push(app);
  const { token } = await setupTradingAdmin(app);
  async function call(
    path: string,
    body?: object,
    status = 200,
    method: "GET" | "POST" | "DELETE" | "PATCH" = body ? "POST" : "GET",
  ) {
    const response = await app.inject({
      method,
      url: "/api/" + path,
      headers: auth(token),
      ...(body ? { payload: body } : {}),
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  }
  return { app, call, token };
}
async function openTab(options: Partial<ServerOptions> = {}) {
  const f = await fixture({ barMode: true, ...options }),
    { call } = f;
  const { id: stock } = await call("bar/products", {
    clientRef: randomUUID(),
    name: "Rum",
    capacity: 750,
    unit: "ml",
    opening: 750,
    taxName: "Local VAT",
    taxBp: 1000,
    servings: [
      { name: "Small", units: 30, price: 1000 },
      { name: "Large", units: 60, price: 1500 },
    ],
  });
  const { servings } = await call("bar/products");
  const { id } = await call("bar/tabs", { name: "Garden", clientRef: randomUUID() });
  const path = "bar/tabs/" + id;
  const add = async (index: number, qty: number) =>
    (await call(path + "/lines", { clientRef: randomUUID(), servingId: servings[index].id, qty }))
      .id as string;
  const round = { clientRef: randomUUID(), lineIds: [await add(0, 1), await add(1, 1)] };
  const balance = () =>
    (f.app.db.prepare("SELECT qty FROM stock_items WHERE id=?").get(stock) as { qty: number }).qty;
  return { ...f, add, path, id, round, balance, servings };
}
it("snapshots prices and taxes, serves a round once, refunds without returning liquor", async () => {
  const { app, call, path, round, balance, add, servings, token } = await openTab();
  const pay = { clientRef: randomUUID(), payments: [{ mode: "card", amountPaise: 2750 }] };
  await call(path + "/checkout", pay, 409);
  const extra = await add(1, 20);
  await call(path + "/serve", { clientRef: randomUUID(), lineIds: [...round.lineIds, extra] }, 409);
  expect(balance()).toBe(750);
  await call(path + "/lines/" + extra, undefined, 200, "DELETE");
  await call("bar/servings/" + servings[0].id, { clientRef: randomUUID(), price: 9000 }, 200, "PATCH");
  await call(path + "/serve", round);
  await call(path + "/serve", round);
  expect(balance()).toBe(660);
  const { bill } = await call(path + "/checkout", pay);
  expect(bill.totalPaise).toBe(2750);
  expect(bill.receipt.barTaxes.map((t: { amountPaise: number }) => t.amountPaise).sort()).toEqual([100, 150]);
  expect((await call(path + "/checkout", pay)).bill.id).toBe(bill.id);
  const { preview } = await call("bills/" + bill.id + "/credit-preview", {
    kind: "refund",
    lines: [{ orderItemId: round.lineIds[0], qty: 1 }],
  });
  expect(preview.totals).toMatchObject({ taxablePaise: 1000, localTaxPaise: 100, totalPaise: 1100 });
  const receipt = await app.inject({
    method: "GET",
    url: "/api/bills/" + bill.id + "/receipt",
    headers: auth(token),
  });
  expect(receipt.body).toContain("Local VAT 10%");
  await call(
    "bills/" + bill.id + "/refund",
    {
      clientRef: randomUUID(),
      reason: "Guest refund",
      lines: [{ orderItemId: round.lineIds[0], qty: 1 }],
      refunds: [{ mode: "card", amountPaise: 1100 }],
    },
    201,
  );
  expect(app.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 1 });
  expect(balance()).toBe(660);
});
it("recovers lost transfer and payment acknowledgements across independent databases", async () => {
  const key = randomUUID(),
    restaurant = await fixture({ barPairingKey: key });
  const { path, call, round, balance } = await openTab({
    barPairingKey: key,
    restaurantUrl: "https://restaurant.test",
  });
  const { order } = await restaurant.call("orders", { type: "parcel", clientRef: randomUUID() }, 201);
  const { category } = await restaurant.call("categories", { name: "Food" }, 201);
  const { product } = await restaurant.call(
    "products",
    { categoryId: category.id, name: "Fries", pricePaise: 3500, gstRate: 0 },
    201,
  );
  await restaurant.call("orders/" + order.id + "/items", {
    items: [{ productId: product.id, qty: 1, clientRef: randomUUID() }],
  });
  let loseReply = true;
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const r = await restaurant.app.inject({
      method: "POST",
      url: "/api/bar-transfers",
      headers: { authorization: "Bearer " + key },
      payload: JSON.parse(String(init.body)),
    });
    if (loseReply) {
      loseReply = false;
      throw Error("reply lost");
    }
    return new Response(r.body, { status: r.statusCode });
  });
  await call(path + "/serve", round);
  const target = { orderId: order.id };
  await call(path + "/transfer", target, 503);
  await call(path + "/checkout", { clientRef: randomUUID(), payments: [] }, 409);
  await call(path + "/transfer", target);
  const checkout = "orders/" + order.id;
  const { preview } = await restaurant.call(checkout + "/bill-preview", {});
  expect(preview.totalPaise).toBe(6250);
  const { bill } = await restaurant.call(
    checkout + "/checkout",
    {
      previewKey: preview.previewKey,
      clientRef: randomUUID(),
      settlement: { clientRef: randomUUID(), payments: [{ mode: "card", amountPaise: 6250 }] },
    },
    201,
  );
  loseReply = true;
  await call(path + "/transfer", target, 503);
  expect((await call(path + "/transfer", target)).tab).toMatchObject({ state: "paid", bill_id: bill.id });
  expect(balance()).toBe(660);
});
it("resumes a served tab from disk without recording the pour again", async () => {
  const f = await openTab(),
    dir = mkdtempSync(join(tmpdir(), "bar-restart-"));
  try {
    await f.call(f.path + "/serve", f.round);
    const path = join(dir, "masalapos.db");
    await f.app.db.backup(path);
    await f.app.close();
    f.app.db.close();
    apps.splice(apps.indexOf(f.app), 1);
    const db = openDb(path),
      restarted = buildServer({ db, barMode: true });
    try {
      const login = await restarted.inject({
        method: "POST",
        url: "/api/login",
        payload: { username: "admin", password: "admin-password" },
      });
      const headers = auth(login.json().token);
      const replay = await restarted.inject({
        method: "POST",
        url: "/api/" + f.path + "/serve",
        headers,
        payload: f.round,
      });
      expect(replay.statusCode, replay.body).toBe(200);
      const checkout = await restarted.inject({
        method: "POST",
        url: "/api/" + f.path + "/checkout",
        headers,
        payload: { clientRef: randomUUID(), payments: [{ mode: "upi", amountPaise: 2750 }] },
      });
      expect(checkout.statusCode, checkout.body).toBe(200);
      expect(db.prepare("SELECT qty FROM stock_items WHERE name='Rum'").get()).toEqual({ qty: 660 });
    } finally {
      await restarted.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
