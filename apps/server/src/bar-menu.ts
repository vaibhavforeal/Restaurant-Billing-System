import { reportCalendar } from "./bar-tracking.js";
import { barScope } from "@masalapos/domain/bar-scope";
import { outletState, serviceBlock } from "./bar-compliance.js";
import { BarSettings, BarDrinkSave, barStockQuantity, uuidv7, type BarMenuState } from "@masalapos/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { registerBarStock } from "./bar-stock.js";
import { httpError } from "./http-error.js";
import { feedEnabled, refreshRegulations, regulationStatus } from "./bar-regulations.js";
import { assertModuleActive, moduleActive, requireModule } from "./modules.js";

type Drink = BarMenuState["drinks"][number];
type Stock = BarMenuState["stocks"][number];

export function registerBarMenu(app: FastifyInstance, licensing?: import("./licensing.js").LicensingOptions) {
  let reporting = Promise.resolve();
  function report(failed = false) {
    if (!licensing?.serviceUrl || !feedEnabled()) return;
    reporting = reporting.then(() => reportCalendar(app.db, licensing, failed))
      .catch(() => app.log.warn("Bar calendar acknowledgement failed. Will retry at next refresh."));
  }
  registerBarStock(app);
  const db = app.db;
  const admin = [app.requirePermission("settings.manage"), requireModule(app, "barBilling")];
  const stocks = () => db.prepare(`SELECT id, name, unit FROM stock_items
    WHERE is_active = 1 AND unit IN ('ml','L','pcs') ORDER BY name COLLATE NOCASE`).all() as Stock[];

  const ingredients = () => db.prepare("SELECT id, name, unit FROM stock_items WHERE is_active = 1 ORDER BY name COLLATE NOCASE")
    .all() as BarMenuState["ingredients"];

  function read(): BarMenuState {
    const settings = db.prepare("SELECT enabled, billing_json, test_orders, station_id AS stationId, revision FROM bar_settings WHERE id = 1")
      .get() as { enabled: number; billing_json: string | null; test_orders: number; stationId: string | null; revision: number };
    const drinks = db.prepare(`SELECT id, name, category, tax_profile AS taxProfile, stock_item_id AS stockItemId
      FROM bar_drinks ORDER BY category, name`).all() as Omit<Drink, "servings">[];
    const servings = db.prepare(`SELECT drink_id AS drinkId, recipe_json, sealed, name, volume_ml AS volumeMl,
      price_paise AS pricePaise, qty_per_sale AS qtyPerSale FROM bar_menu_servings ORDER BY volume_ml, name`)
      .all() as (Omit<Drink["servings"][number], "sealed" | "recipe"> & { drinkId: string; sealed: number; recipe_json: string | null })[];
    const byDrink = new Map<string, Drink["servings"]>();
    for (const { drinkId, sealed, recipe_json, ...portion } of servings) {
      const list = byDrink.get(drinkId) ?? [];
      list.push({ ...portion, ...(sealed ? { sealed: true } : {}), ...(recipe_json ? { recipe: JSON.parse(recipe_json) } : {}) });
      byDrink.set(drinkId, list);
    }
    const billing = settings.billing_json ? JSON.parse(settings.billing_json) : null;
    const stateCode = outletState(db);
    return { billing, stateCode, regulations: regulationStatus(db, stateCode), serviceBlock: settings.billing_json ? serviceBlock(db, billing) : null, stationId: settings.stationId, revision: settings.revision, enabled: !!settings.enabled, testOrders: !!settings.test_orders, stocks: stocks(), ingredients: ingredients(),
      drinks: drinks.map(d => ({ ...d, servings: byDrink.get(d.id) ?? [] })) };
  }

  function change(revision: number, action: () => void) {
    db.transaction(() => {
      const updated = db.prepare("UPDATE bar_settings SET revision = revision + 1 WHERE id = 1 AND revision = ?").run(revision);
      if (!updated.changes) throw httpError(409, "Bar setup changed on another counter. Reopen Bar setup before saving.");
      action();
    })();
    app.broadcast("catalog.changed", {});
    return read();
  }

  const shutdown = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking: Promise<void> | undefined;
  function update() {
    if (!checking) {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10000)]);
      checking = refreshRegulations(db, outletState(db), signal)
        .then(() => { app.broadcast("catalog.changed", {}); report(); }, error => {
          if (!shutdown.signal.aborted) report(true);
          throw error;
        })
        .finally(() => { checking = undefined; });
    }
    return checking;
  }
  function poll() {
    if (moduleActive(db, "barBilling") && outletState(db))
      void update().catch(() => app.log.warn("Bar calendar refresh failed. Check feed settings and bulletin validity."));
  }
  app.addHook("onReady", async () => {
    if (!feedEnabled()) return;
    poll();
    timer = setInterval(poll, 6 * 60 * 60 * 1000);
    timer.unref();
  });
  app.addHook("onClose", async () => { clearInterval(timer); shutdown.abort(); });
  app.post("/api/bar/regulations", { preHandler: admin }, async () => {
    if (!feedEnabled()) throw httpError(409, "No bar calendar publisher is configured.");
    try { await update(); }
    catch { throw httpError(502, "Calendar update failed. Check the connection, signature and bulletin version."); }
    return read();
  });

  app.get("/api/bar", { preHandler: admin }, async () => read());
  app.put("/api/bar", { preHandler: admin }, async req => {
    const body = BarSettings.parse(req.body);
    const updated = change(body.revision, () => {
      if (body.stationId && !db.prepare("SELECT 1 FROM kot_stations WHERE id = ? AND is_active = 1").get(body.stationId))
        throw httpError(400, "Choose an active bar station.");
      let policy: string | null = null;
      if (body.billing) {
        if (body.billing.compliance.stateCode !== outletState(db))
          throw httpError(409, "The outlet state or UT changed. Review bar setup again.");
        const current = read();
        const notice = current.regulations.bulletin;
        if (current.regulations.error) throw httpError(409, current.regulations.error);
        const scope = barScope(notice, body.billing.compliance);
        if (scope.missingDistrict) throw httpError(400, "Enter the district on the outlet licence.");
        if (body.billing.compliance.bulletinVersion !== (scope.reviewRequired ? notice?.version : undefined))
          throw httpError(409, "Refresh Bar setup and confirm the current regulatory notice.");
        const products = new Set(current.drinks.filter(d => d.taxProfile === "alcohol").map(d => d.id));
        if (Object.keys(body.billing.productRates ?? {}).some(id => !products.has(id)))
          throw httpError(400, "Choose active alcohol products for tax overrides.");
        const previous = current.billing;
        const review = { version: body.revision + 1, actor: req.user.id, at: Date.now() };
        // A station-only edit retains the existing review and open-tab snapshot.
        policy = JSON.stringify({ ...body.billing, review });
        if (previous?.review && JSON.stringify({ ...body.billing, review: previous.review }) === JSON.stringify(previous))
          policy = JSON.stringify(previous);
      }
      // Do not silently change the tax basis between rounds. Stopping new orders
      // remains possible, and saved live items always keep their own policy.
      if (policy && db.prepare(`SELECT 1 FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE o.status = 'open' AND i.status != 'cancelled' AND i.bar_station_id IS NOT NULL
          AND json_extract(i.bar_snapshot, '$.policy') IS NOT NULL
          AND json_extract(i.bar_snapshot, '$.policy') <> ? LIMIT 1`).get(policy))
        throw httpError(409, "Close open bar tabs before changing the bar policy.");
      db.prepare("UPDATE bar_settings SET enabled = ?, station_id = ?, test_orders = ?, billing_json = ? WHERE id = 1")
        .run(Number(body.enabled), body.stationId, Number(body.enabled && body.testOrders), policy);
    });
    report();
    return updated;
  });

  app.put("/api/bar/drinks", { preHandler: admin }, async req => {
    const { revision, id, drink } = BarDrinkSave.parse(req.body);
    return change(revision, () => {
      if (!db.prepare("SELECT 1 FROM bar_settings WHERE enabled = 1").get()) throw httpError(409, "Enable Bar first.");
      const stock = stocks().find(s => s.id === drink.stockItemId);
      if (!stock) throw httpError(400, "Choose active stock measured in ml, L or pieces.");
      if (stock.unit === "pcs" && drink.servings.length !== 1)
        throw httpError(400, "Use one serving per packaged stock item. Choose ml or L for pours.");
      const available = new Map(ingredients().map(s => [s.id, s.unit]));
      for (const serving of drink.servings) {
        if (!serving.recipe) continue;
        if (serving.sealed) throw httpError(400, "A custom recipe cannot be a sealed serving.");
        assertModuleActive(db, "recipes");
        if (!serving.recipe.some(i => i.stockItemId === stock.id)) throw httpError(400, "Include the drink's primary stock in each custom recipe.");
        for (const ingredient of serving.recipe) {
          const unit = available.get(ingredient.stockItemId);
          if (!unit) throw httpError(400, "Choose active ingredients.");
          if (unit === "pcs" && !Number.isInteger(ingredient.qtyPerSale)) throw httpError(400, "Use whole pieces for packaged stock.");
        }
      }
      const key = id ?? uuidv7();
      if (id && !db.prepare("SELECT 1 FROM bar_drinks WHERE id = ?").get(id)) throw httpError(404, "Drink not found.");
      if (db.prepare("SELECT 1 FROM bar_drinks WHERE name = ? AND id <> ?").get(drink.name, key))
        throw httpError(409, "A drink with this name already exists.");
      db.prepare(`INSERT INTO bar_drinks (id, name, category, tax_profile, stock_item_id) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category,
        tax_profile = excluded.tax_profile, stock_item_id = excluded.stock_item_id`)
        .run(key, drink.name, drink.category, drink.taxProfile, stock.id);
      db.prepare("DELETE FROM bar_menu_servings WHERE drink_id = ?").run(key);
      const insert = db.prepare(`INSERT INTO bar_menu_servings (drink_id, name, volume_ml, price_paise, qty_per_sale, serving_id, recipe_json, sealed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const s of drink.servings) {
        const qty = s.recipe?.find(i => i.stockItemId === stock.id)?.qtyPerSale ?? barStockQuantity(s.volumeMl, stock.unit);
        insert.run(key, s.name, s.volumeMl, s.pricePaise, qty, uuidv7(), s.recipe ? JSON.stringify(s.recipe) : null, Number(!!s.sealed));
      }
    });
  });

  app.delete("/api/bar/drinks/:id", { preHandler: admin }, async req => {
    const { revision } = z.object({ revision: z.number().int().nonnegative() }).parse(req.body);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return change(revision, () => {
      if (!db.prepare("DELETE FROM bar_drinks WHERE id = ?").run(id).changes) throw httpError(404, "Drink not found.");
    });
  });
}
