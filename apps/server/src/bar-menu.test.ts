import { afterEach, describe, expect, it } from "vitest";
import { auth, createUser, enableIntegration, freshApp, setupAdmin } from "./test-helpers.js";

let app: ReturnType<typeof freshApp>;
afterEach(async () => { await app.close(); });

async function setup(unit = "ml") {
  app = freshApp();
  const { token } = await setupAdmin(app);
  enableIntegration(app, "barBilling");
  const headers = auth(token);
  const put = (payload: object, url = "/api/bar") => app.inject({ method: "PUT", url, headers, payload });
  const get = (url = "/api/bar") => app.inject({ method: "GET", url, headers });
  const stationId = (await get("/api/kot-stations")).json().stations[0].id;
  const stock = (await app.inject({ method: "POST", url: "/api/stock-items", headers,
    payload: { name: "Bottle", unit, clientRef: "bar-stock-01" } })).json().item;
  const drink = { name: "House whisky", category: "Whisky", stockItemId: stock.id, taxProfile: "alcohol",
    servings: [{ name: "Small", volumeMl: 30, pricePaise: 12000 }, { name: "Large", volumeMl: 60, pricePaise: 22000 }] };
  const enable = () => put({ stationId, enabled: true, revision: 0 });
  const save = (changes = {}) => put({ id: null, revision: 1, drink, ...changes }, "/api/bar/drinks");
  return { get, put, enable, save, stationId, token, headers, drink, stock };
}

describe("bar setup", () => {
  it("starts off, requires admin and an active station, and protects station links", async () => {
    const { get, put, enable, save, stationId, token, headers } = await setup();
    expect((await get()).json()).toMatchObject({ enabled: false, drinks: [], revision: 0 });
    const waiter = await createUser(app, token, { name: "Wren", pin: "5678", role: "waiter" });
    expect((await app.inject({ method: "GET", url: "/api/bar", headers: auth(waiter.token) })).statusCode).toBe(403);
    expect((await save({ revision: 0 })).statusCode).toBe(409);
    for (const id of [null, "missing"]) expect((await put({ stationId: id, enabled: true, revision: 0 })).statusCode).toBe(400);
    expect((await enable()).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: "/api/kot-stations/" + stationId, headers, payload: { isActive: false } })).statusCode).toBe(409);
  });

  it.each([["ml", 30, 60], ["L", 0.03, 0.06]] as const)("saves independent prices and quantities in %s without live sales", async (unit, small, large) => {
    const { get, put, enable, save, drink, headers, stock } = await setup(unit);
    await enable();
    const result = await save();
    expect(result.statusCode, result.body).toBe(200);
    const { id, servings } = result.json().drinks[0];
    expect(servings).toEqual([{ ...drink.servings[0], qtyPerSale: small }, { ...drink.servings[1], qtyPerSale: large }]);
    expect((await get("/api/products")).json().products).toEqual([]);
    expect((await save()).statusCode).toBe(409);
    expect((await save({ revision: 2, id, drink: { ...drink, name: "Reserve" } })).json().drinks[0].name).toBe("Reserve");
    expect((await app.inject({ method: "PATCH", url: "/api/stock-items/" + stock.id, headers,
      payload: { expectedVersion: stock.version, isActive: false } })).statusCode).toBe(409);
    await put({ stationId: null, enabled: false, revision: 3 });
    expect((await get()).json()).toMatchObject({ enabled: false, revision: 4, drinks: [{ id }] });
    expect((await app.inject({ method: "DELETE", url: "/api/bar/drinks/" + id, headers, payload: { revision: 4 } })).json().drinks).toEqual([]);
  });

  it("rejects incomplete, duplicate and invalid portions and packaged pours without advancing revision", async () => {
    const { enable, save, drink } = await setup("pcs");
    await enable();
    const s = drink.servings[0]!;
    for (const servings of [[], [s, s], [{ ...s, pricePaise: -2 }], [{ ...s, volumeMl: 0 }], drink.servings])
      expect((await save({ drink: { ...drink, servings } })).statusCode).toBe(400);
    expect((await save({ drink: { ...drink, servings: [s] } })).json().drinks[0].servings[0].qtyPerSale).toBe(1);
  });
});
