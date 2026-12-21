import { z } from "zod";
import { StockQuantity, type StockUnit } from "./stock-schemas.js";

import { BarCompliance } from "./bar-compliance.js";

const revision = z.number().int().nonnegative();
const ref = z.string().trim().min(1).max(64);
export const BarBillingPolicy = z.object({
  rateBp: z.number().int().min(0).max(10000),
  mode: z.enum(["included", "exclusive"]),
  combinedBillConfirmed: z.boolean(),
  separateInvoices: z.literal(true).optional(),
  productRates: z.record(z.uuid(), z.number().int().min(0).max(10000)).optional(),
  compliance: BarCompliance,
}).strict().refine(p => p.combinedBillConfirmed !== !!p.separateInvoices, "Confirm exactly one invoice arrangement");
export const ReviewedBarPolicy = BarBillingPolicy.safeExtend({
  review: z.object({ version: z.number().int().positive(), actor: ref, at: z.number().int().positive() }).strict(),
});
// Stored policies from earlier versions remain readable for settlement.
export type BarPolicy = Pick<z.infer<typeof BarBillingPolicy>, "rateBp" | "mode" | "combinedBillConfirmed">
  & Partial<Pick<z.infer<typeof ReviewedBarPolicy>, "compliance" | "review" | "separateInvoices" | "productRates">>;

export const BarSettings = z.object({
  revision, billing: BarBillingPolicy.nullable().default(null), testOrders: z.boolean().default(false), enabled: z.boolean(), stationId: ref.nullable(),
}).strict().refine(s => !s.billing || (s.enabled && !s.testOrders), "Choose either live billing or test ordering")
  .refine(s => !s.enabled || s.stationId !== null, "Choose a bar station");

const BarIngredient = z.object({
  stockItemId: ref,
  qtyPerSale: StockQuantity.refine(n => n > 0 && n <= 1000000, "Enter a positive ingredient quantity"),
}).strict();
export type BarIngredientInput = z.infer<typeof BarIngredient>;

export const BarDrink = z.object({
  name: z.string().trim().min(1).max(100),
  category: z.string().trim().min(1).max(60),
  taxProfile: z.enum(["alcohol", "restaurant"]),
  stockItemId: ref,
  servings: z.array(z.object({
    name: z.string().trim().min(1).max(50),
    sealed: z.boolean().optional(),
    recipe: z.array(BarIngredient).min(1).max(30).refine(rows =>
      new Set(rows.map(r => r.stockItemId)).size === rows.length, "Choose each ingredient once").optional(),
    volumeMl: z.number().int().min(1).max(100000),
    pricePaise: z.number().int().min(1).max(1_000_000_000),
  }).strict()).min(1).max(40),
}).strict().refine(d => new Set(d.servings.map(s => s.name.toLowerCase())).size === d.servings.length,
  "Give each serving a distinct name");
export const BarDrinkSave = z.object({ revision, id: ref.nullable(), drink: BarDrink }).strict();

export type BarDrinkInput = z.infer<typeof BarDrink>;
export interface BarMenuState {
  revision: number;
  enabled: boolean;
  testOrders: boolean;
  billing: BarPolicy | null;
  stateCode: string;
  serviceBlock: string | null;
  regulations: { configured: boolean; bulletin: import("./bar-regulations.js").BarBulletin | null; checkedAt: number | null; error: string | null };
  stationId: string | null;
  ingredients: { id: string; name: string; unit: StockUnit }[];
  stocks: { id: string; name: string; unit: "ml" | "L" | "pcs" }[];
  drinks: (Omit<BarDrinkInput, "servings"> & {
    id: string;
    servings: (BarDrinkInput["servings"][number] & { qtyPerSale: number })[];
  })[];
}

/** Measured pours share a bottle balance. A sealed package consumes one piece. */
export function barStockQuantity(volumeMl: number, unit: "ml" | "L" | "pcs") {
  return unit === "pcs" ? 1 : unit === "L" ? volumeMl / 1000 : volumeMl;
}
