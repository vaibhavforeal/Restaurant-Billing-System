import { z } from "zod";
import { barCatalog } from "./bar-catalog.js";
import { sha256Hex } from "../secret.js";
import { GST_STATES } from "./shared.js";

const terms = 'dc.title:(excise OR liquor OR liquors OR intoxicating OR distillery OR brewery OR wine OR beer OR "dry day" OR "dry days")';
export const indexWarning = "Primary unavailable. India Code index only. Verify current orders and dry days with the department.";
export const indexPrefix = "[India Code fallback] ";

export function indexUrl(code: string, address: string) {
  const row = barCatalog.find(s => s.stateCode === code && new URL(s.url).href === address);
  if (!row || !("indexQuery" in row)) return;
  const query = 'dc.identifier.state_name:"' + GST_STATES[code] + '" AND ' +
    (row.indexQuery === "default" ? terms : row.indexQuery);
  return "https://indiacode.gov.in/server/api/discover/search/objects?query=" +
    encodeURIComponent(query) + "&sort=dc.date.issued,DESC&size=20";
}

const record = z.object({
  name: z.string().trim().min(1).max(3000),
  handle: z.string().regex(/^123456789\/\d+$/),
  lastModified: z.string().min(1),
  metadata: z.record(z.string(), z.array(z.object({ value: z.string().nullable() }))),
});
const result = z.object({
  page: z.object({ totalElements: z.number().int().positive(), number: z.literal(0) }),
  _embedded: z.object({ objects: z.array(z.object({ _embedded: z.object({ indexableObject: record }) })).min(1).max(20) }),
});

export async function readIndex(response: Response, text: string, code: string) {
  if (!/^application\/(hal\+)?json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) throw new Error("Unexpected index format");
  const data = result.parse(JSON.parse(text)._embedded.searchResult);
  const rows = data._embedded.objects.map(entry => {
    const item = entry._embedded.indexableObject;
    const field = (key: string) => item.metadata[key]?.[0]?.value;
    if (field("dc.identifier.state_name") !== GST_STATES[code]) throw new Error("Wrong index jurisdiction");
    return [item.handle, item.name, field("dc.date.issued"), field("dc.identifier.repealed"), item.lastModified];
  });
  const count = data.page.totalElements;
  if (rows.length !== Math.min(20, count) || new Set(rows.map(row => row[0])).size !== rows.length)
    throw new Error("Incomplete index results");
  const digest = await sha256Hex(JSON.stringify([code, count, [...rows].sort()]));
  const excerpt = indexPrefix + GST_STATES[code] + ". " + indexWarning + " " + count + (count === 1 ? " indexed match. " : " indexed matches. ") +
    rows.map(([id, name, date, repealed]) => [date, name, id, repealed === "true" ? "(repealed)" : ""].join(" ")).join(" · ");
  return { digest, excerpt: excerpt.slice(0, 14000), pdf: false };
}
