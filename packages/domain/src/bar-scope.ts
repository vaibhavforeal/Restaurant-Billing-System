import type { BarBulletin } from "./bar-regulations.js";

const key = (value?: string) => value?.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// Restrictions are additive. Never remove a state closure when a local rule matches.
export function barScope(bulletin?: BarBulletin | null, profile?: { district?: string | undefined; licenceType?: string | undefined }) {
  const rules = bulletin?.targets ?? [];
  const matches = rules.filter(r => (!r.licenceType || key(r.licenceType) === key(profile?.licenceType))
    && (!r.district || key(r.district) === key(profile?.district)));
  return {
    matches,
    missingDistrict: rules.some(r => r.district) && !key(profile?.district),
    reviewRequired: !!bulletin?.reviewRequired || matches.some(r => r.reviewRequired),
    dryDates: [...new Set([...(bulletin?.dryDates ?? []), ...matches.flatMap(r => r.dryDates)])].sort(),
  };
}
