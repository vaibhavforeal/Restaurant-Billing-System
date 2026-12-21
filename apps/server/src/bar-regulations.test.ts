import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { auth, enableIntegration, freshApp, setupAdmin, TEST_BAR_RULES } from "./test-helpers.js";
import { refreshRegulations, regulationBlock, regulationStatus } from "./bar-regulations.js";

const keys = generateKeyPairSync("ed25519");
function configure() {
  vi.stubEnv("MASALAPOS_BAR_FEED", "https://rules.example.test/calendar");
  vi.stubEnv("MASALAPOS_BAR_PUBLIC_KEY", keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"));
}
function signed(change: object = {}) {
  const payload = JSON.stringify({ stateCode: "29", version: 2, reference: "Test", notice: "Simulation", dryDates: [],
    validFrom: "2000-01-01", validThrough: "2099-12-31", reviewRequired: false, ...change });
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString("base64") });
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("verifies the calendar and rejects rollback, tampering, expiry and cross-state substitution", async () => {
  const app = freshApp();
  try {
    configure();
    const read = (raw: string) => refreshRegulations(app.db, "29", new AbortController().signal, async () => new Response(raw));
    expect(regulationBlock(app.db, "29")).toMatch(/verified/);
    await read(signed());
    await read(signed());
    expect(regulationBlock(app.db, "29")).toBeNull();
    for (const raw of [signed({ version: 1 }), signed({ notice: "different" }), signed().replace("Simulation", "Modified"),
      signed({ version: 3, stateCode: "30" }), signed({ version: 3, validThrough: "2001-01-01" }), "a".repeat(65537)]) {
      await expect(read(raw)).rejects.toThrow();
    }
    expect(regulationStatus(app.db, "29").bulletin?.version).toBe(2);
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    await read(signed({ version: 3, dryDates: [today] }));
    expect(regulationBlock(app.db, "29")).toMatch(/dry day/);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2100-01-01"));
    expect(regulationBlock(app.db, "29")).toMatch(/validity/);
  } finally { await app.close(); }
});

it("polls automatically and requires a fresh review for a signed change", async () => {
  const app = freshApp();
  try {
    configure();
    const getFeed = vi.fn(async () => new Response(signed({ reviewRequired: true })));
    vi.stubGlobal("fetch", getFeed);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { token } = await setupAdmin(app);
    enableIntegration(app, "barBilling");
    const headers = auth(token);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(getFeed).toHaveBeenCalledWith(new URL("https://rules.example.test/calendar/29.json"), expect.objectContaining({ redirect: "error" }));
    const stationId = (await app.inject({ method: "GET", url: "/api/kot-stations", headers })).json().stations[0].id;
    const save = (bulletinVersion?: number) => app.inject({ method: "PUT", url: "/api/bar", headers, payload: {
      revision: 0, enabled: true, stationId, billing: { rateBp: 500, mode: "included", combinedBillConfirmed: true,
        compliance: { ...TEST_BAR_RULES, bulletinVersion } } } });
    expect((await save()).statusCode).toBe(409);
    const approved = await save(2);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().serviceBlock).toBeNull();
    getFeed.mockImplementation(async () => new Response(signed({ version: 3, reviewRequired: true })));
    const refresh = await app.inject({ method: "POST", url: "/api/bar/regulations", headers });
    expect(refresh.json().serviceBlock).toMatch(/Review/);
    getFeed.mockRejectedValue(new Error("offline"));
    expect((await app.inject({ method: "POST", url: "/api/bar/regulations", headers })).statusCode).toBe(502);
    expect(regulationStatus(app.db, "29").bulletin?.version).toBe(3);
  } finally { await app.close(); }
});
