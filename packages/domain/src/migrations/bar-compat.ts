import type { Migration } from "../migrate.js";
import { devices } from "./devices.js";
import { deviceJoinCodes } from "./device-join-codes.js";
import { bar } from "./bar.js";
import { barMenu } from "./bar-menu.js";
import { barOrders } from "./bar-orders.js";
import { barBilling } from "./bar-billing.js";
import { barStock } from "./bar-stock.js";
import { barRegulations } from "./bar-regulations.js";

// Both preview lines occupied 66-68. Check the actual schema, including the pilot
// which upgraded a standalone outlet and exposed licensed_devices through a view.
export const integratedBar: Migration = {
  version: 71, name: "integrated-bar-billing",
  up(db) {
    const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const column = (name: string, field: string) =>
      !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(name, field);
    if (table("bar_settings")) {
      if (table("legacy_bar_servings")) {
        db.exec(`DROP VIEW licensed_devices;
          ALTER TABLE bar_servings RENAME TO bar_menu_servings;
          ALTER TABLE legacy_bar_servings RENAME TO bar_servings;`);
      }
      if (!table("devices")) devices.up(db);
      if (!table("device_join_codes")) deviceJoinCodes.up(db);
      if (!table("bar_tabs")) bar.up(db);
    }
    if (!["bar_products", "bar_tabs", "bar_lines", "bar_transfers", "bar_rejections", "bar_requests",
          "devices", "device_events", "device_join_codes", "drawers", "handover_events"].every(table) ||
        !column("bar_servings","product_id") || !column("devices","kind"))
      throw new Error("Unrecognized bar or device schema. Keep the original database.");
    if (!table("bar_settings")) barMenu.up(db);
    if (!column("bar_settings", "test_orders")) barOrders.up(db);
    if (!column("bar_settings", "billing_json")) barBilling.up(db);
    if (!column("bar_menu_servings", "recipe_json")) barStock.up(db);
    if (!table("bar_regulations")) barRegulations.up(db);
    db.prepare("SELECT drink_id, serving_id, price_paise, sealed FROM bar_menu_servings LIMIT 0").all();
    if (db.pragma("foreign_keys", { simple: true }) && db.pragma("foreign_key_check", { simple: true }) !== undefined)
      throw new Error("Bar upgrade found a broken database reference. Restore a verified backup before continuing.");
  },
};
