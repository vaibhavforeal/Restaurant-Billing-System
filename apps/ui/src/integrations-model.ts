import type { IntegrationId, IntegrationInfo } from "@masalapos/domain/integrations";
import type { User } from "./api";
import type { Page } from "./NavBar";

export function isEnabled(list: IntegrationInfo[], id: IntegrationId): boolean {
  return list.some((info) => info.id === id && info.enabled && info.licensed);
}

/** `licensed` is whether MasalaPOS allows the add-on for this restaurant (from the licence). */
export function statusLabel(info: IntegrationInfo): "Enabled" | "Disabled" | "Coming soon" | "Not included" {
  if (info.status === "coming_soon") return "Coming soon";
  if (!info.licensed) return "Not included";
  return info.enabled ? "Enabled" : "Disabled";
}

/** Admins may switch an available integration; without the licence they may only switch it off (a downgrade can leave it on). */
export function canToggle(info: IntegrationInfo, canConfigure: boolean): boolean {
  return canConfigure && info.status === "available" && (info.licensed || info.enabled);
}

/** The sidebar tabs for staff in the full POS, in order. */
export const STAFF_TABS = ["home", "tables", "orders", "reports", "customers", "inventory", "kitchen", "catalog", "offers", "users", "marketplace", "settings"] as const;
/** The permission each tab needs (any one of a list); Home is always there. Settings also opens for staff who can see printers, for its Devices card. */
const TAB_PERMISSION: Record<typeof STAFF_TABS[number], string | readonly string[] | null> = {
  home: null, tables: "tables.read", orders: "orders.read", reports: "reports.read", customers: "customers.read", inventory: "stock.read",
  kitchen: "kots.read", catalog: "catalog.manage", offers: "integrations.configure", users: "users.manage", marketplace: "integrations.read", settings: ["settings.manage", "printers.read"],
};
export function staffTabVisible(tab: typeof STAFF_TABS[number], can: (slug: string) => boolean): boolean {
  if (tab === "offers" && !can("integrations.read")) return false;
  const needed = TAB_PERMISSION[tab];
  return needed === null || (typeof needed === "string" ? can(needed) : needed.some(can));
}

const TAB_INTEGRATION: Partial<Record<Page["name"], IntegrationId>> = { kitchen: "kds", customers: "crm" };

/** Pages that belong to an integration show only while it is on (the kitchen board and Customers). The kitchen role cannot read integrations, so its only tab always shows and the board explains when the Kitchen Display is off. */
export function navTabVisible(page: Page["name"], role: User["role"], isEnabled: (id: IntegrationId) => boolean): boolean {
  if (page === "offers") return role === "admin";
  const integration = TAB_INTEGRATION[page];
  if (!integration || (page === "kitchen" && role === "kitchen")) return true;
  return isEnabled(integration);
}

/** List to show after a fetch: the fresh list on success; on failure, the last known list once one has loaded, else empty (fail closed). */
export function nextList(prev: IntegrationInfo[], result: IntegrationInfo[] | null, loadedOnce: boolean): IntegrationInfo[] {
  return result ?? (loadedOnce ? prev : []);
}
