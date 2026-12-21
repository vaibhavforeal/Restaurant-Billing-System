import { barCatalog } from "./bar-catalog.js";
import { sha256Hex } from "../secret.js";

// Match actual government document links, not search headings, navigation or page clocks.
// Listing URLs are fixed by the catalogue. Never fetch URLs extracted from the markup.
export async function readListing(address: string, html: string) {
  const source = barCatalog.find(item => item.url === address);
  if (!source || !("listing" in source)) return;
  const base = new URL(address);
  const matches = new Set<string>();
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  for (const link of markup.matchAll(/<a\b[^>]*?\shref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const title = link[2]!.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    let url: URL;
    try { url = new URL(link[1]!.replace(/&amp;/g, "&"), base); } catch { continue; }
    if (url.origin !== base.origin || url.username || url.password || url.pathname === base.pathname || !title) continue;
    const path = url.pathname;
    const relevant = {
      dry: /\bdry[\s-]+days?\b/i.test(title),
      liquor: /liquor/i.test(title) && path.includes("/notice/"),
      hindi: title.includes("शुष्क दिवस"),
      policy: /excise policy|liquor retail|excise act/i.test(title),
      laws: /excise duty/i.test(title),
      circulars: /circular|notification|licensee/i.test(title) && /\.pdf$/i.test(path),
      vat: /\b(liquor|imfl|wine|beer|country spirit)\b/i.test(title) && /\.pdf$/i.test(path),
      home: path.startsWith("/document-details/") && /notification|order/i.test(title),
      elections: path.startsWith("/storage/press-releases/") && /\.pdf$/i.test(path),
    };
    if (relevant[source.listing]) matches.add(title.slice(0, 500) + " " + url.origin + path);
  }
  if (!matches.size) throw new Error("No matching government document links");
  const visible = source.label + ". Verify date and scope on the original order.\n" + [...matches].join("\n");
  return { digest: await sha256Hex(visible), excerpt: visible.slice(0, 14000), pdf: false };
}
