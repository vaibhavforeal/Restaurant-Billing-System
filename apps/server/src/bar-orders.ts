import { serviceBlock } from "./bar-compliance.js";
import { readGstSettings } from "./gst-settings.js";
import type { BarIngredientInput, BarPolicy, Database } from "@masalapos/domain";
import type { ItemRequest, PricedItem } from "./order-items.js";
import { httpError } from "./http-error.js";
import { moduleActive } from "./modules.js";

export interface BarSnapshot {
  stationId: string;
  stockItemId: string;
  qtyPerSale: number;
  volumeMl: number;
  taxProfile: "alcohol" | "restaurant";
  policy?: BarPolicy;
  alcoholRateBp?: number;
  ageCheck?: { minimumAge: number; actor: string; at: number };
  recipe?: BarIngredientInput[];
  sealed?: boolean;
}
interface Serving extends BarSnapshot {
  billing: string | null;
  recipeJson: string | null;
  packaged: number;
  productId: string;
  variantId: string;
  category: string;
  drink: string;
  portion: string;
  pricePaise: number;
}

// Only the authenticated staff order route opts into this menu. Each edit replaces
// serving IDs, so queued punches cannot silently substitute a new pour or price.
const selection = `SELECT 'bar:' || d.id AS productId, CASE WHEN b.billing_json IS NULL THEN 'bar:' ELSE 'live:' || b.revision || ':' END || s.serving_id AS variantId,
  b.billing_json AS billing, s.recipe_json AS recipeJson, (s.sealed = 1 OR i.unit = 'pcs') AS packaged,
  d.name AS drink, d.category, d.tax_profile AS taxProfile, d.stock_item_id AS stockItemId,
  s.name AS portion, s.price_paise AS pricePaise, s.volume_ml AS volumeMl,
  s.qty_per_sale AS qtyPerSale, b.station_id AS stationId
  FROM bar_menu_servings s JOIN bar_drinks d ON d.id = s.drink_id
  JOIN stock_items i ON i.id = d.stock_item_id AND i.is_active = 1
  JOIN bar_settings b ON b.enabled = 1 AND (b.test_orders = 1 OR b.billing_json IS NOT NULL)
  JOIN kot_stations k ON k.id = b.station_id AND k.is_active = 1`;

function label(s: Serving) {
  const ml = s.volumeMl + " ml";
  return s.portion.toLowerCase() === ml ? ml : s.portion + " · " + ml;
}

export function barProducts(db: Database) {
  if (!moduleActive(db, "barBilling")) return [];
  const rows = db.prepare(selection + " ORDER BY d.category, d.name, s.volume_ml, s.name").all() as Serving[];
  if (rows[0]?.billing != null && serviceBlock(db, JSON.parse(rows[0].billing))) return [];
  const groups = new Map<string, Serving[]>();
  for (const row of rows) {
    const group = groups.get(row.productId) ?? [];
    group.push(row);
    groups.set(row.productId, group);
  }
  return [...groups.values()].map(group => {
    const s = group[0]!;
    const minimumAge = s.billing && s.taxProfile === "alcohol" ? JSON.parse(s.billing).compliance.minimumAge : undefined;
    return { ...(minimumAge ? { minimumAge } : {}), id: s.productId, name: s.drink, categoryId: "bar:" + s.category, barCategory: s.category, barLive: !!s.billing,
      pricePaise: s.pricePaise, kotStationId: s.stationId, isActive: true, kind: "item", isSoldOut: false,
      description: "", photoUrl: null, photoVersion: null, gstRate: null, isVeg: false,
      variants: group.map(v => ({ id: v.variantId, name: label(v), pricePaise: v.pricePaise, isActive: true })) };
  });
}

export function priceBarItem(db: Database, type: string, item: ItemRequest, actor: string): PricedItem {
  if (type !== "dine_in") throw httpError(409, "Bar drinks are for dine-in tables only.");
  if (!item.variantId || item.comboPicks?.length || item.addonPicks?.length)
    throw httpError(400, "Choose a bar serving without add-ons or combo options.");
  const s = db.prepare(selection + " WHERE s.serving_id = ? AND 'bar:' || d.id = ?")
    .get(item.variantId.split(":").at(-1), item.productId) as Serving | undefined;
  if (!s || s.variantId !== item.variantId || !moduleActive(db, "barBilling"))
    throw httpError(409, "Bar ordering or this serving has changed. Refresh the menu and choose again.");
  const policy: BarPolicy | undefined = s.billing == null ? undefined : JSON.parse(s.billing);
  let ageCheck: BarSnapshot["ageCheck"];
  if (s.billing != null) {
    const block = serviceBlock(db, policy);
    if (block) throw httpError(409, block);
    if (s.taxProfile === "alcohol") {
      const minimumAge = policy?.compliance?.minimumAge;
      if (!minimumAge || item.verifiedMinimumAge !== minimumAge)
        throw httpError(409, "Confirm the current minimum age for everyone receiving alcohol.");
      ageCheck = { minimumAge, actor, at: Date.now() };
    }
  }
  const { stationId, stockItemId, qtyPerSale, volumeMl, taxProfile } = s;
  return { productId: s.productId, variantId: s.variantId, qty: item.qty, note: item.note || null,
    name: s.drink + " (" + label(s) + ")", pricePaise: s.pricePaise, gstRate: s.taxProfile === "restaurant" ? readGstSettings(db).gstRate : 0, components: [], addons: [],
    bar: { ...(policy && taxProfile === "alcohol" ? { alcoholRateBp: policy.productRates?.[s.productId.slice(4)] ?? policy.rateBp } : {}),
      stationId, stockItemId, qtyPerSale, volumeMl, taxProfile, ...(s.packaged && !s.recipeJson ? { sealed: true } : {}), ...(s.recipeJson ? { recipe: JSON.parse(s.recipeJson) } : {}), ...(policy ? { policy } : {}), ...(ageCheck ? { ageCheck } : {}) } };
}

// Existing order lines require product and variant foreign keys. Keep immutable,
// inactive references for historical tickets even after a drink is edited or removed.
export function retainBarReferences(db: Database, item: PricedItem) {
  db.prepare("INSERT OR IGNORE INTO categories (id, name, is_active) VALUES ('bar:internal', 'Bar tickets', 0)").run();
  db.prepare(`INSERT OR IGNORE INTO products (id, category_id, name, price_paise, is_active, created_at)
    VALUES (?, 'bar:internal', ?, ?, 0, ?)`).run(item.productId, item.name, item.pricePaise, Date.now());
  db.prepare(`INSERT OR IGNORE INTO variants (id, product_id, name, price_paise, is_active)
    VALUES (?, ?, ?, ?, 0)`).run(item.variantId, item.productId, item.name, item.pricePaise);
}
