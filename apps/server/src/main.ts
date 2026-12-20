import { openDb } from "@masalapos/domain";
import fastifyStatic from "@fastify/static";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lockDataDirectory } from "./data-lock.js";
import { buildServer } from "./server.js";
import { scheduleExpirySweeps } from "./loyalty.js";
import { redactUrl } from "./log-redact.js";
import { Backups } from "./backups.js";
import { prepareDatabase } from "./startup.js";
import { restoreDatabase } from "./recovery.js";
import { adoptStagedActivation, licenseConfig } from "./license-config.js";
import { loadCaptainHttps, startCaptainHttps, type CaptainHttpsInfo } from "./captain-https.js";
import { seedDemo } from "./demo-seed.js";
import { makeFakeSink } from "./print/sinks.js";
import { driveProvider } from "./drive-config.js";

declare const __MASALAPOS_COMMERCIAL__: boolean;

declare const __MASALAPOS_DEMO__: boolean;
const demo = typeof __MASALAPOS_DEMO__ !== "undefined" && __MASALAPOS_DEMO__;
// Handed over by the desktop shell (Windows-protected at rest); keep it out of anything this process spawns.
const secretKey = process.env["MASALAPOS_SECRET_KEY"];
delete process.env["MASALAPOS_SECRET_KEY"];

const here = dirname(fileURLToPath(import.meta.url));
const barMode = process.argv.includes("--bar");
const dataDir = resolve(barMode ? process.env["MASALAPOS_BAR_DATA_DIR"] ?? "./bar-data" : process.env["MASALAPOS_DATA_DIR"] ?? "./data");
const port = Number(barMode ? process.env["MASALAPOS_BAR_PORT"] ?? 4120 : process.env["MASALAPOS_PORT"] ?? 4100);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid MASALAPOS_PORT");
mkdirSync(dataDir, { recursive: true });
const release = await lockDataDirectory(dataDir);
let db: ReturnType<typeof openDb> | undefined;
let closing = false;
try {
  if (existsSync(join(dataDir, "forkflow.db")) && !existsSync(join(dataDir, "masalapos.db"))) {
    throw new Error("ForkFlow database detected. Run tools/upgrade-forkflow.ts into a new directory before starting MasalaPOS.");
  }
  restoreDatabase(dataDir);
  if (process.env["MASALAPOS_RESTORE"]) restoreDatabase(dataDir, resolve(process.env["MASALAPOS_RESTORE"]));
  const localSmoke = process.env["MASALAPOS_PACKAGE_SMOKE"] === "1" && !existsSync(join(dataDir, "masalapos.db"));
  db = openDb(join(dataDir, "masalapos.db"));
  const backups = new Backups(db, dataDir);
  const version = process.env["MASALAPOS_APP_VERSION"] ?? "development";
  prepareDatabase(db, backups, version);
  const generationPath = join(dataDir, "recovery-generation.json");
  const generation = existsSync(generationPath) ? JSON.parse(readFileSync(generationPath, "utf8")).generation as string : "initial";
  const licensing = demo ? undefined : licenseConfig(dataDir);
  let captainTls: ReturnType<typeof loadCaptainHttps> = null;
  const captainInfo: CaptainHttpsInfo = { enabled: false };
  try { captainTls = loadCaptainHttps(dataDir); if (captainTls) Object.assign(captainInfo, captainTls.info); }
  catch (error) { captainInfo.error = error instanceof Error ? error.message : "Captain HTTPS configuration could not be loaded"; }
  // The desktop shell's message port: shutdown requests and the auto-updater's status arrive here.
  const parent = (process as unknown as { parentPort?: { on(event: string, fn: (event: { data: unknown }) => void): void; postMessage(message: unknown): void } }).parentPort;
  const updateBridge = parent ? { send: (message: unknown) => parent.postMessage(message), onMessage: (listener: (message: unknown) => void) => parent.on("message", ({ data }) => listener(data)) } : undefined;
  const liveDb = db;
  const cloudBackupProvider = demo ? undefined : driveProvider({ dataDir, secretKey,
    restaurantName: () => (liveDb.prepare("SELECT restaurant_name FROM settings WHERE id = 1").get() as { restaurant_name?: string } | undefined)?.restaurant_name ?? "",
    warn: (message) => console.warn(message) });
  // The AI assistant keeps its switch and usage in the data folder; requests go to MasalaPOS's AI service (no key on this counter).
  const ai = demo ? undefined : { dataDir };
  const app = buildServer({ db, barMode, barPairingKey: process.env["MASALAPOS_BAR_PAIRING_KEY"], restaurantUrl: process.env["MASALAPOS_RESTAURANT_URL"], backups, port, generation, demo, appVersion: version, ...(ai ? { ai } : {}), ...(cloudBackupProvider ? { cloudBackupProvider } : {}), ...(updateBridge ? { updateBridge } : {}), ...(demo ? { sinkSend: makeFakeSink().send } : {}), captainHttps: captainInfo, ...(licensing ? { licensing } : {}), instanceId: process.env["MASALAPOS_INSTANCE_ID"] ?? "standalone", logger: {
    serializers: { req: (req: { method: string; url: string }) => ({ method: req.method, url: redactUrl(req.url) }) },
  } });
  const daily = () => { try { backups.daily(); } catch (error) { app.log.error(error, "Daily backup failed; see Settings"); } };
  let closeCaptain: (() => Promise<void>) | undefined;
  app.addHook("preClose", async () => { await closeCaptain?.(); });
  daily();
  const timer = setInterval(daily, 60 * 60 * 1000); timer.unref();
  scheduleExpirySweeps(app);
  let stopRenewals: (() => void) | undefined;
  app.addHook("onClose", async () => { clearInterval(timer); stopRenewals?.(); db?.close(); await release(); });
  const uiDist = process.env["MASALAPOS_UI_DIR"] ?? resolve(here, "../../ui/dist");
  if (!barMode && existsSync(uiDist)) {
    await app.register(fastifyStatic, { root: uiDist, wildcard: true, setHeaders: (response, filePath) => {
      if (filePath.endsWith("sw.js") || filePath.endsWith("index.html") || filePath.endsWith("manifest.webmanifest") || filePath.endsWith("version.json")) response.header("Cache-Control", "no-cache");
    } });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.startsWith("/assets/")) return reply.sendFile("index.html");
      return reply.status(404).send({ error: "not found" });
    });
  }
  const close = async () => { if (closing) return; closing = true; await app.close(); };
  process.on("SIGTERM", () => { void close(); });
  process.on("SIGINT", () => { void close(); });
  parent?.on("message", ({ data }) => { if (data === "shutdown") void close().then(() => process.exit(0)); });
  if (demo) await seedDemo(app);
  // The customer installer activates the PC before installing; its licence is applied here, before any counter connects.
  if (licensing) adoptStagedActivation(app.licensing, licensing.installationId, (message) => app.log.warn(message));
  await app.listen({ host: localSmoke ? "127.0.0.1" : "0.0.0.0", port });
  // Billing never waits on the licensing service: this only fetches in the background and logs failures.
  if (!demo && !localSmoke) stopRenewals = app.licensing.startRenewalChecks((message) => app.log.warn(message));
  if (captainTls) {
    try {
      if (captainTls.port === port) throw new Error("Captain HTTPS must use a different port from the desktop POS");
      const captain = await startCaptainHttps(app, { ...captainTls, info: captainInfo });
      closeCaptain = captain.close;
      app.log.info(`Captain HTTPS ready on port ${captainTls.port}`);
    } catch (error) { captainInfo.error = error instanceof Error ? error.message : "Captain HTTPS could not start"; app.log.error(captainInfo.error); }
  }
  console.log(`MasalaPOS server on http://localhost:${port} (db: ${join(dataDir, "masalapos.db")})`);
} catch (error) {
  if (db?.open) db.close();
  await release().catch(() => {});
  throw error;
}
