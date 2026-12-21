import { z } from "zod";
import { GST_STATES } from "./restaurant-profile.js";

const selector = z.string().trim().min(1).max(120);
export const BarTarget = z.object({
  district: selector.optional(),
  licenceType: selector.optional(),
  notice: z.string().trim().min(1).max(600),
  dryDates: z.array(z.iso.date()).max(366),
  reviewRequired: z.boolean(),
}).strict().refine(t => !!t.district || !!t.licenceType, "Specify a district or licence class");
export type BarTarget = z.infer<typeof BarTarget>;

// A publisher signs a complete state calendar. No remote edits to licence or invoice settings.
export const BarBulletin = z.object({
  stateCode: z.string().regex(/^\d{2}$/).refine(code => Object.hasOwn(GST_STATES, code)),
  version: z.number().int().positive(),
  validFrom: z.iso.date(),
  validThrough: z.iso.date(),
  reference: z.string().trim().min(1).max(250),
  notice: z.string().trim().min(1).max(1000),
  dryDates: z.array(z.iso.date()).max(730),
  targets: z.array(BarTarget).min(1).max(60).optional(),
  reviewRequired: z.boolean(),
}).strict().refine(b => b.validFrom <= b.validThrough, "Invalid bulletin dates")
  .refine(b => (b.targets ?? []).every(t => t.dryDates.every(d => d >= b.validFrom && d <= b.validThrough)
    && new Set(t.dryDates).size === t.dryDates.length), "Check local closure dates and duplicates");
export type BarBulletin = z.infer<typeof BarBulletin>;
