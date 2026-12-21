import { z } from "zod";
import { ComboPicks } from "./combos.js";
import { AddonPicks } from "./addons.js";

const Name = z.string().trim().min(1);
const ClientRef = z.string().min(8).max(64);

export const ZOMATO_ORDER_ID = z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9-]+$/);
export type OrderType = "dine_in" | "parcel" | "zomato";

export const TableCreate = z.object({
  captainId: z.never().optional(), // Captains belong to customer orders, never table configuration.
  priceTier: z.enum(["non_ac", "ac"]).default("non_ac"),
  name: Name,
  area: z.string().trim().min(1).nullable().default(null),
  sortOrder: z.number().int().default(0),
});
export type TableCreateInput = z.infer<typeof TableCreate>;

export const TableUpdate = z.object({
  captainId: z.never().optional(),
  priceTier: z.enum(["non_ac", "ac"]).optional(),
  name: Name.optional(),
  area: z.string().trim().min(1).nullable().optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});
export type TableUpdateInput = z.infer<typeof TableUpdate>;

/** Every table's id, in the new display order. */
export const TableOrder = z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(1000) }).strict();

export const OrderCreate = z
  .object({
    clientRef: ClientRef,
    /** A counter working offline chooses the new order's id, so it can queue items and sends for it straight away. */
    id: z.string().uuid().optional(),
    guestCount: z.number().int().min(1).max(999).optional(),
    captainId: z.string().min(1).nullable().optional(),
    type: z.enum(["dine_in", "parcel", "zomato"]),
    tableId: z.string().min(1).nullable().default(null),
    zomatoOrderId: ZOMATO_ORDER_ID.optional(),
    /** A restaurant's own takeaway or delivery type; only for parcel orders. */
    orderTypeId: z.string().min(1).max(64).optional(),
  })
  .superRefine((o, ctx) => {
    if (o.guestCount !== undefined && o.type !== "dine_in") ctx.addIssue({ code: "custom", message: "Guest count is only available for dine-in orders", path: ["guestCount"] });
    if (o.type === "dine_in" && !o.tableId) ctx.addIssue({ code: "custom", message: "dine_in requires tableId" });
    if (o.type === "parcel" && o.tableId) ctx.addIssue({ code: "custom", message: "parcel cannot have a table" });
    if (o.type === "parcel" && o.captainId) ctx.addIssue({ code: "custom", message: "Select captains for dine-in orders" });
    if (o.type === "zomato" && !o.zomatoOrderId) ctx.addIssue({ code: "custom", message: "zomato requires zomatoOrderId", path: ["zomatoOrderId"] });
    if (o.type === "zomato" && o.tableId) ctx.addIssue({ code: "custom", message: "zomato cannot have a table" });
    if (o.type === "zomato" && o.captainId) ctx.addIssue({ code: "custom", message: "Select captains for dine-in orders" });
    if (o.type !== "parcel" && o.orderTypeId) ctx.addIssue({ code: "custom", message: "Order types other than the built-in ones are for takeaway orders", path: ["orderTypeId"] });
    if (o.type !== "zomato" && o.zomatoOrderId) ctx.addIssue({ code: "custom", message: "zomatoOrderId is only for zomato orders", path: ["zomatoOrderId"] });
  });
export type OrderCreateInput = z.infer<typeof OrderCreate>;

export const OrderItemsAdd = z.object({
  items: z
    .array(
      z.object({
        clientRef: ClientRef.optional(),
        productId: z.string().min(1),
        variantId: z.string().min(1).nullable().default(null),
        qty: z.number().int().min(1).max(99),
        note: z.string().trim().max(200).optional(),
        verifiedMinimumAge: z.number().int().min(1).max(120).optional(),
        /** The options chosen for a combo's slots. */
        comboPicks: ComboPicks.optional(),
        /** The add-on option ids picked for the dish. */
        addonPicks: AddonPicks.optional(),
        /** Held back from the kitchen: a KOT skips it until staff fire it. */
        held: z.boolean().optional(),
      }),
    )
    .min(1),
});
export type OrderItemsAddInput = z.infer<typeof OrderItemsAdd>;

export const OrderItemUpdate = z.object({
  qty: z.number().int().min(1).max(99).optional(),
  note: z.string().trim().max(200).nullable().optional(),
  held: z.boolean().optional(),
});
export type OrderItemUpdateInput = z.infer<typeof OrderItemUpdate>;

export const ItemCancel = z.object({
  expectedQty: z.number().int().positive().optional(),
  barDisposition: z.enum(["unpoured", "wasted"]).optional(),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type ItemCancelInput = z.infer<typeof ItemCancel>;

/**
 * Edit an item already sent to the kitchen: cut its quantity and/or change its cooking note. More of a dish is a new
 * item sent on its own ticket. A quantity cut needs a reason. `print` is the staff's answer when the setting is "ask".
 */
export const SentItemEdit = z.object({
  expectedQty: z.number().int().positive().optional(),
  barDisposition: z.enum(["unpoured", "wasted"]).optional(),
  clientRef: z.string().min(8).max(64),
  qty: z.number().int().min(1).max(99).optional(),
  note: z.string().trim().max(200).nullable().optional(),
  reason: z.string().trim().min(1).max(200).optional(),
  print: z.boolean().default(true),
}).superRefine((v, ctx) => {
  if (v.qty === undefined && v.note === undefined) ctx.addIssue({ code: "custom", message: "Change the quantity or the note", path: ["qty"] });
  if (v.qty !== undefined && !v.reason) ctx.addIssue({ code: "custom", message: "Give a reason for reducing the quantity", path: ["reason"] });
});
export type SentItemEditInput = z.infer<typeof SentItemEdit>;

/** Kinds a restaurant can add itself; dine-in and aggregator (Zomato) are built in. */
export const ORDER_TYPE_KINDS = ["dine_in", "takeaway", "delivery", "aggregator"] as const;
export type OrderTypeKind = typeof ORDER_TYPE_KINDS[number];
const OrderTypeName = z.string().trim().min(1, "Enter a name").max(40);
export const OrderTypeCreate = z.object({ name: OrderTypeName, kind: z.enum(["takeaway", "delivery"]) });
export const OrderTypeUpdate = z.object({
  name: OrderTypeName.optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});
/** Switch an open takeaway between the restaurant's takeaway and delivery types. */
export const OrderTypeChange = z.object({ orderTypeId: z.string().min(1).max(64) });
