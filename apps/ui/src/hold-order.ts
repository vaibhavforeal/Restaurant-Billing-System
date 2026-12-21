import { cartRowForKitchen, kitchenLines } from "./combo-cart";
import type { OrderItem, Product } from "./types";

/** The parts of a cart row the hold-order helpers read (OrderScreen's DraftItem has these and more). */
export interface HoldDraftRow { minimumAge?: number; clientRef: string; productId: string; variantId: string | null; qty: number; note: string; comboPicks?: string[]; addonPicks?: string[]; addons?: Array<{ productId?: string }>; held?: boolean }

/** A punch request's items for these cart rows. `held` goes only when set, so older hubs see the same body as before. */
export function punchItems(rows: HoldDraftRow[], confirmAge?: (message: string) => boolean) {
  const restricted = rows.filter(row => row.minimumAge);
  for (const age of new Set(restricted.map(row => row.minimumAge))) {
    const count = restricted.filter(row => row.minimumAge === age).reduce((sum, row) => sum + row.qty, 0);
    if (!confirmAge?.(`Alcohol servings: ${count}. Have you verified that every recipient is at least ${age} years old?`))
      throw new Error("Age check cancelled. Verify ages or remove the alcohol before sending.");
  }
  return rows.map((row) => ({
    clientRef: row.clientRef,
    ...(row.minimumAge ? { verifiedMinimumAge: row.minimumAge } : {}),
    productId: row.productId,
    variantId: row.variantId,
    qty: row.qty,
    ...(row.note ? { note: row.note } : {}),
    ...(row.addonPicks ? { addonPicks: row.addonPicks } : {}),
    ...(row.comboPicks ? { comboPicks: row.comboPicks } : {}),
    ...(row.held ? { held: true as const } : {}),
  }));
}

/** Order lines held back from the kitchen: pending, held, and not an item inside a combo (the combo's line holds them). */
export const heldLines = (items: OrderItem[]): OrderItem[] => items.filter((item) => item.status === "pending" && !item.parentItemId && !item.addonOfItemId && item.held);

/** Order lines a KOT should send now: the kitchen lines that are not held. */
export function sendableLines(items: OrderItem[], catalog: Product[]): OrderItem[] {
  return kitchenLines(items, catalog).filter((item) => !item.held);
}

/** What Fire should name: held lines (by reference when they have one) and held kitchen rows still in the cart. */
export function heldTargets(items: OrderItem[], cart: HoldDraftRow[], catalog: Product[]): { itemIds: string[]; itemRefs: string[]; count: number } {
  const lines = heldLines(items);
  const itemIds = lines.filter((item) => !item.clientRef).map((item) => item.id);
  const itemRefs = lines.flatMap((item) => item.clientRef ? [item.clientRef] : []);
  const named = new Set([...itemRefs, ...items.flatMap((item) => item.clientRef ? [item.clientRef] : [])]);
  for (const row of cart) if (row.held && !named.has(row.clientRef) && cartRowForKitchen(row, catalog)) { itemRefs.push(row.clientRef); named.add(row.clientRef); }
  return { itemIds, itemRefs, count: itemIds.length + itemRefs.length };
}

export const holdPrompt = (n: number) => `Send ${n} held ${n === 1 ? "item" : "items"} to the kitchen and continue?`;

/** Shown when staff answer No to `holdPrompt` at billing. */
export const BILLING_CANCELLED = "Billing cancelled. The held dishes are still waiting.";

/** Hold controls follow the setting; Fire stays while anything is held, so nothing held before it was turned off is stuck. */
export const holdControls = (enabled: boolean, heldCount: number) => ({ showHold: enabled, showFire: heldCount > 0 });

/**
 * The hub's refusal of a hold that retrying cannot fix, in words for staff; null for any other error. Another device sent
 * the dish to the kitchen first, or the restaurant turned Hold orders off.
 */
export function holdRefusal(message: string, name: string): string | null {
  if (/not pending/.test(message)) return `${name} was already sent to the kitchen`;
  if (/Hold orders is turned off/.test(message)) return "Hold orders is turned off in Settings";
  return null;
}

/** With Hold orders off, cart rows held earlier are released, so the next punch is not refused and nothing is stuck. */
export function releaseCartHolds<T extends { held?: boolean }>(rows: T[]): { rows: T[]; changed: boolean } {
  if (!rows.some((row) => row.held)) return { rows, changed: false };
  return { rows: rows.map(({ held: _held, ...row }) => row as T), changed: true };
}
