import { z } from "zod";
import { GST_STATES } from "./restaurant-profile.js";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const detail = z.string().trim().min(1).max(120);
export const BarCompliance = z.object({
  stateCode: z.string().regex(/^\d{2}$/).refine(code => Object.hasOwn(GST_STATES, code), "Unknown outlet state or UT"),
  minimumAge: z.number().int().min(1).max(120),
  licenceType: detail,
  district: detail.optional(),
  licenceNo: detail,
  reviewReference: detail,
  validFrom: z.iso.date(),
  validThrough: z.iso.date(),
  opens: time,
  closes: z.union([time, z.literal("24:00")]),
  dryDates: z.array(z.iso.date()).max(730),
  bulletinVersion: z.number().int().positive().optional(),
  reviewed: z.literal(true),
}).strict().refine(p => p.validFrom <= p.validThrough, "Check the licence and rule validity dates")
  .refine(p => p.opens !== p.closes, "Choose distinct opening and closing times");
export type BarCompliance = z.infer<typeof BarCompliance>;

// Use the Indian civil calendar even on a terminal in another time zone.
// A dry date blocks the entire date, including the tail of an overnight shift.
export function barServiceBlock(profile: BarCompliance, stateCode: string, now = Date.now()): string | null {
  if (profile.stateCode !== stateCode) return "Review bar rules for the current outlet state or UT.";
  const local = new Date(now + 330 * 60000).toISOString();
  const date = local.slice(0, 10);
  if (date < profile.validFrom) return "Bar approval is not yet effective.";
  if (date > profile.validThrough) return "Bar approval has expired.";
  if (profile.dryDates.includes(date)) return "Bar service is blocked for a dry day.";
  const clock = local.slice(11, 16);
  const { opens, closes } = profile;
  const open = opens < closes ? clock >= opens && clock < closes : clock >= opens || clock < closes;
  return open ? null : "Outside approved bar service hours (IST).";
}
