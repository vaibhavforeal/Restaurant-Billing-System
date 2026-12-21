import { createPublicKey, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDb, MIGRATIONS, migrate } from "@masalapos/domain";
import { refreshRegulations, regulationBlock } from "../../../server/src/bar-regulations.js";
import { reportCalendar } from "../../../server/src/bar-tracking.js";
import { TEST_BAR_RULES } from "../../../server/src/test-helpers.js";
import { createInstallation } from "../store.js";
import { SECRET_HEADER, sha256Hex } from "../secret.js";
import { keyPair, ORIGIN, send, testEnv } from "../testing/harness.js";
import { as } from "../testing/portal.js";
import worker from "../index.js";
import type { BarMonitor } from "./api-types.js";

import { indexUrl } from "./bar-index.js";
import { downloadBarSource } from "./bar-monitor.js";
import { barCatalog } from "./bar-catalog.js";

it("imports all jurisdictions only with admin confirmation, preserving previous configuration", async () => {
  const env = make(), admin = await as(env, "admin"), staff = await as(env, "sales");
  const path = "/regulations/catalog", body = { scope: "all", assist: true, confirmed: true };
  expect(new Set(barCatalog.map(s => s.stateCode)).size).toBe(36);
  expect((await staff.call("POST", path, body)).status).toBe(403);
  expect((await admin.call("POST", path, { ...body, confirmed: false })).status).toBe(400);
  const offline = await as(testEnv(key.privatePem), "admin");
  expect((await offline.call("POST", path, body)).status).toBe(400);
  const first = await admin.ok<{ inserted: number }>("POST", path, { ...body, scope: "29", assist: false });
  expect(first.inserted).toBeGreaterThan(0);
  expect(await admin.ok("POST", path, body)).toEqual({ inserted: barCatalog.length - first.inserted, existing: first.inserted });
  expect(await admin.ok("POST", path, body)).toEqual({ inserted: 0, existing: barCatalog.length });
  expect((await admin.ok<BarMonitor>("GET", inbox)).sources.every(s => !s.ai)).toBe(true);
});

const key = keyPair(), publisher = keyPair();
const make = () => testEnv(key.privatePem, { BAR_SIGNING_KEY: publisher.privatePem, OPENROUTER_API_KEY: "test" });
const source = { stateCode: "29", url: "https://excise.example.gov.in/orders", label: "Test notices", ai: true };
const inbox = "/regulations/monitor?state=29";
const feed = "/v1/bar-regulations/29.json";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2030-04-02T07:30:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("monitors government text once per change and keeps AI suggestions isolated from publication", async () => {
  const env = make(), admin = await as(env, "admin"), staff = await as(env, "sales");
  expect((await staff.call("GET", inbox)).status).toBe(403);
  for (const url of ["http://example.gov.in/test", "https://example.gov.in.evil.test", "https://127.0.0.1", "https://x:y@example.gov.in/"]) {
    expect((await admin.call("POST", "/regulations/sources", { ...source, url })).status).toBe(400);
  }
  const { id } = await admin.ok<{ id: string }>("POST", "/regulations/sources", source);
  const evidence = "Simulation only. Alcohol service suspended on 2030-04-09 in Test district.";
  const proposal = { reference: "Test 1", notice: "Test closure", evidence, district: "Test", licenceType: null,
    validFrom: null, validThrough: null, dryDates: ["2030-04-09"] };
  let content = evidence;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url === source.url) {
      expect(init.redirect).toBe("error");
      return new Response("<script>hidden</script><p>" + content + "</p>", { headers: { "content-type": "text/html" } });
    }
    expect(String(init.body)).not.toContain("hidden");
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  });
  vi.stubGlobal("fetch", fetcher);
  await Promise.all([worker.scheduled(null, env), worker.scheduled(null, env)]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const read = () => admin.ok<BarMonitor>("GET", inbox);
  const finding = (await read()).findings[0]!;
  expect(finding.proposal).toEqual(proposal);
  expect((await send(env, "GET", feed)).status).toBe(404);
  await admin.ok("POST", "/regulations/findings/" + finding.id + "/resolve");
  vi.setSystemTime(Date.now() + 60001);
  await admin.ok("POST", "/regulations/sources/" + id, { action: "check" });
  expect((await read()).findings).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  content = "Unrelated text without the proposed quote";
  vi.setSystemTime(Date.now() + 60001);
  await admin.ok("POST", "/regulations/sources/" + id, { action: "check" });
  expect((await read()).findings[0]).toMatchObject({ proposal: null, aiError: expect.any(String) });
  await admin.ok("POST", "/regulations/sources/" + id, { action: "pause" });
  expect((await admin.call("POST", "/regulations/sources/" + id, { action: "check" })).status).toBe(409);
});

it("tracks actual government listing links and rejects empty, scripted and external search results", async () => {
  const url = "https://amritsar.nic.in/?s=dry+day";
  const title = "<h1>Search results for dry day</h1>";
  const fake = '<a href="https://example.gov.in/notice/">Dry day</a><script><a href="/notice/">Dry Day</a></script>';
  const notice = '<a href="/notice/order/">District order declaring a dry day</a>';
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const read = (html: string) => {
    fetcher.mockResolvedValueOnce(new Response(title + html, { headers: { "content-type": "text/html" } }));
    return downloadBarSource(url, 15000, "03");
  };
  await expect(read(fake)).rejects.toThrow(/No matching/);
  const first = await read(notice);
  expect(first.fallback).toBeNull();
  expect(first.excerpt).toContain("https://amritsar.nic.in/notice/order/");
  expect((await read(notice + fake + "page updated")).digest).toBe(first.digest);
  expect((await read(notice.replace("order/", "correction/"))).digest).not.toBe(first.digest);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("only tracks relevant VAT document links on the official sales tax site", async () => {
  const source = barCatalog.find(s => "listing" in s && s.listing === "vat")!;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    '<a href="/other.pdf">Non-alcoholic beverages</a><a href="/notice.pdf">Liquor notification</a>',
    { headers: { "content-type": "text/html" } })));
  const result = await downloadBarSource(source.url, 15000, "18");
  expect(result.excerpt).toContain("https://tax.assam.gov.in/notice.pdf");
  expect(result.excerpt).not.toContain("other.pdf");
});

const primary = barCatalog.find(s => s.stateCode === "29" && "indexQuery" in s)!;
function indexResponse(state = "Karnataka", count = 1) {
  return Response.json({ _embedded: { searchResult: {
    page: { number: 0, totalElements: count },
    _embedded: { objects: [{ _embedded: { indexableObject: {
      name: "Test Excise Rules", handle: "123456789/1234", lastModified: "2025-01-01",
      metadata: { "dc.identifier.state_name": [{ value: state }] },
    } } }] },
  } } }, { headers: { "content-type": "application/hal+json;charset=UTF-8" } });
}

it("shows limited index coverage, skips AI, retries the department and clears the warning on recovery", async () => {
  const env = make(), admin = await as(env, "admin");
  await admin.ok("POST", "/regulations/sources", { ...source, url: primary.url });
  const fetcher = vi.fn().mockResolvedValueOnce(new Response("", { status: 403 })).mockResolvedValueOnce(indexResponse());
  vi.stubGlobal("fetch", fetcher);
  await worker.scheduled(null, env);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const read = () => admin.ok<BarMonitor>("GET", inbox);
  const result = await read();
  expect(result.sources[0]).toMatchObject({ enabled: 1, error: expect.stringContaining("index only") });
  expect(result.findings[0]).toMatchObject({ indexOnly: true, url: indexUrl("29", primary.url), proposal: null });
  const id = result.sources[0]!.id;
  await admin.ok("POST", "/regulations/sources/" + id, { action: "disable-ai" });
  vi.setSystemTime(Date.now() + 60001);
  fetcher.mockResolvedValueOnce(new Response("Official notice ".repeat(20)));
  await admin.ok("POST", "/regulations/sources/" + id, { action: "check" });
  expect(fetcher.mock.calls[2]?.[0]).toBe(primary.url);
  expect((await read()).sources[0]?.error).toBeNull();
  expect((await read()).findings[0]).toMatchObject({ indexOnly: false, url: primary.url });
});

it("retries a transient network timeout once on the same verified index", async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new DOMException("Timeout", "TimeoutError")).mockResolvedValueOnce(indexResponse());
  vi.stubGlobal("fetch", fetcher);
  expect((await downloadBarSource(primary.url, 15000, "29")).fallback).toBe(indexUrl("29", primary.url));
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[1]?.[0]).toBe(fetcher.mock.calls[2]?.[0]);
});

it("rejects foreign, empty and non-JSON index results and never substitutes a custom page", async () => {
  expect(indexUrl("29", source.url)).toBeUndefined();
  expect(indexUrl("07", primary.url)).toBeUndefined();
  for (const bad of [indexResponse("Goa"), indexResponse("Karnataka", 0), new Response("Access denied")]) {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(bad);
    vi.stubGlobal("fetch", fetcher);
    await expect(downloadBarSource(primary.url, 15000, "29")).rejects.toThrow(/India Code/);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ redirect: "error" });
  }
});

it("detects changed PDFs without sending them to AI and keeps the previous finding on failure", async () => {
  const env = make(), admin = await as(env, "admin");
  await admin.ok("POST", "/regulations/sources", source);
  const fetcher = vi.fn().mockResolvedValueOnce(new Response("%PDF-1.7 synthetic")).mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  await worker.scheduled(null, env);
  vi.setSystemTime(Date.now() + 6 * 3600000);
  await worker.scheduled(null, env);
  const status = await (await as(env, "admin")).ok<BarMonitor>("GET", inbox);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(status.findings).toHaveLength(1);
  expect(status.findings[0]?.excerpt).toContain("PDF");
  expect(status.sources[0]?.error).toMatch(/failed/);
});

it("enforces signed district and licence intersections, reports only to the licensing host and authenticates the installation", async () => {
  const env = make(), a = await as(env, "admin"), b = await as(env, "admin");
  const target = { district: "North Test", licenceType: "TEST", dryDates: ["2030-04-02"], notice: "Synthetic local order", reviewRequired: true };
  const bulletin = { stateCode: "29", version: 4, validFrom: "2030-04-01", validThrough: "2030-04-30", reference: "Test",
    notice: "Test only", dryDates: ["2030-04-10"], reviewRequired: false, targets: [target] };
  const submit = (targets: object[]) => a.call("POST", "/regulations", { sourceUrl: source.url, bulletin: { ...bulletin, targets } });
  expect((await submit([{ ...target, district: undefined, licenceType: undefined }])).status).toBe(400);
  expect((await submit([{ ...target, dryDates: ["2030-05-01"] }])).status).toBe(400);
  const { id } = await (await submit([target])).json() as { id: string };
  await b.ok("POST", "/regulations/" + id + "/review", { action: "publish", verified: true });
  const db = openDb(":memory:");
  const installationId = randomUUID(), installationSecret = "b".repeat(64);
  await createInstallation(env.DB, { installationId, outletId: randomUUID(), organizationId: randomUUID(), licenseId: randomUUID(),
    revisionFloor: 0, secretHash: await sha256Hex(installationSecret), createdAt: Date.now() });
  vi.stubEnv("MASALAPOS_BAR_PUBLIC_KEY", createPublicKey(publisher.publicPem).export({ type: "spki", format: "der" }).toString("base64"));
  vi.stubEnv("MASALAPOS_BAR_FEED", ORIGIN + "/v1/bar-regulations");
  try {
    migrate(db, MIGRATIONS);
    db.prepare("UPDATE settings SET state_code='29' WHERE id=1").run();
    await refreshRegulations(db, "29", new AbortController().signal, async () => send(env, "GET", feed));
    const profile = { ...TEST_BAR_RULES, district: " north  TEST " };
    expect(regulationBlock(db, "29", undefined, profile)).toMatch(/dry day/);
    expect(regulationBlock(db, "29", undefined, TEST_BAR_RULES)).toMatch(/district/);
    expect(regulationBlock(db, "29", undefined, { ...profile, district: "South" })).toBeNull();
    expect(regulationBlock(db, "29", undefined, { ...profile, licenceType: "Other" })).toBeNull();
    vi.setSystemTime(Date.now() + 86400000);
    expect(regulationBlock(db, "29", undefined, profile)).toMatch(/Review/);
    expect(regulationBlock(db, "29", 4, profile)).toBeNull();
    const save = (reviewed: boolean) => db.prepare("UPDATE bar_settings SET enabled=1, station_id=(SELECT id FROM kot_stations LIMIT 1), billing_json=?").run(JSON.stringify({
      rateBp: 100, mode: "included", combinedBillConfirmed: true, compliance: { ...profile, ...(reviewed ? { bulletinVersion: 4 } : {}) },
      review: { actor: "test", version: 1, at: Date.now() },
    }));
    const reader = await as(env, "admin");
    save(false);
    const request = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(String(init?.body)).not.toContain(profile.licenceNo);
      return send(env, "POST", new URL(String(url)).pathname, String(init?.body), { [SECRET_HEADER]: new Headers(init?.headers).get(SECRET_HEADER)! });
    });
    const config = { publicKey: "", installationId, installationSecret, serviceUrl: ORIGIN, fetch: request };
    await reportCalendar(db, { ...config, serviceUrl: "https://other.test" });
    expect(request).not.toHaveBeenCalled();
    await expect(reportCalendar(db, { ...config, installationSecret: "a".repeat(64) })).rejects.toThrow();
    await reportCalendar(db, config);
    expect((await reader.ok<BarMonitor>("GET", inbox)).outlets[0]?.status).toBe("review");
    save(true);
    await reportCalendar(db, config);
    expect((await reader.ok<BarMonitor>("GET", inbox)).outlets).toMatchObject([{ id: installationId, status: "current", reviewedVersion: 4 }]);
    await reportCalendar(db, config, true);
    expect((await reader.ok<BarMonitor>("GET", inbox)).outlets[0]?.status).toBe("refresh_failed");
  } finally { db.close(); }
});
