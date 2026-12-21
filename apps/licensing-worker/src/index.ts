import { handleAiChat, handleAiStatus } from "./ai/relay.js";
import { overLimit } from "./limits.js";
import { connectorRoute } from "./connector/routes.js";
import { webCryptoSigner } from "@masalapos/license-issuer";
import { handleActivate } from "./activate.js";
import type { Env } from "./env.js";
import type { Deps } from "./issue.js";
import { handleEnroll } from "./enroll.js";
import { razorpayFor } from "./portal/payments.js";
import { monitorBarSources } from "./portal/bar-monitor.js";
import { receiveBarReport } from "./portal/bar-tracking.js";
import { serveBulletin } from "./portal/regulations.js";
import { portalRoute } from "./portal/router.js";
import { SECRET_HEADER } from "./secret.js";
import { handleSupportLink, supportRoute } from "./support/visitor.js";
import { handleWebhook } from "./webhook.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type SignerPair = Deps["signer"];
// One signer per isolate (importing the key is not free); a failed import is dropped so the next request retries it.
let cachedSigner: { key: string; promise: Promise<SignerPair> } | null = null;
function signerFor(env: Env): Promise<SignerPair> {
  if (cachedSigner?.key !== env.LICENSE_SIGNING_KEY) {
    const entry = { key: env.LICENSE_SIGNING_KEY, promise: webCryptoSigner(env.LICENSE_SIGNING_KEY) };
    entry.promise.catch(() => { if (cachedSigner === entry) cachedSigner = null; });
    cachedSigner = entry;
  }
  return cachedSigner.promise;
}

async function readJson(request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try { return { ok: true, body: await request.json() }; } catch { return { ok: false }; }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { method } = request;
  const deps = async (): Promise<Deps> => ({ db: env.DB, signer: await signerFor(env), now: Date.now, uuid: () => crypto.randomUUID() });

  if (method === "POST" && url.pathname === "/v1/bar-regulations/report") {
    if (await overLimit(env.LIMITER, request, "bar-report")) return json({ error: "rate_limited" }, 429);
    return receiveBarReport(env.DB, request);
  }
  const bulletin = /^\/v1\/bar-regulations\/(\d{2})\.json$/.exec(url.pathname);
  if (method === "GET" && bulletin) return serveBulletin(env.DB, bulletin[1]!, Date.now());

  if (url.pathname === "/support/connector" || url.pathname.startsWith("/support/connector-runtime/") || url.pathname.startsWith("/v1/connector/")) return connectorRoute(request, env, await deps());
  if (url.pathname === "/portal" || url.pathname.startsWith("/portal/")) return portalRoute(request, env, await deps());
  if (url.pathname === "/support" || url.pathname.startsWith("/support/")) return supportRoute(request, env, await deps());
  if (method === "POST" && url.pathname === "/v1/support/link") {
    if (await overLimit(env.LIMITER, request, "")) return json({ error: "rate_limited" }, 429);
    return handleSupportLink(await deps(), request, request.headers.get(SECRET_HEADER));
  }
  // The AI assistant's relay, with its own rate count so a counter's questions don't crowd out licence checks.
  if (url.pathname === "/v1/ai/chat" || url.pathname === "/v1/ai/status") {
    if (await overLimit(env.LIMITER, request, "ai")) return json({ error: "rate_limited" }, 429);
    if (method === "POST" && url.pathname === "/v1/ai/chat") return handleAiChat(await deps(), env, request);
    if (method === "GET" && url.pathname === "/v1/ai/status") return handleAiStatus(await deps(), request);
    return json({ error: "not_found" }, 404);
  }
  if (method === "POST" && url.pathname === "/v1/activate") {
    if (await overLimit(env.LIMITER, request, "")) return json({ error: "rate_limited" }, 429);
    const body = await readJson(request);
    return body.ok ? handleActivate({ ...(await deps()), log: (message) => console.warn(message) }, body.body, request.headers.get(SECRET_HEADER)) : json({ error: "bad_request" }, 400);
  }
  if (method === "POST" && url.pathname === "/v1/enroll") {
    if (await overLimit(env.LIMITER, request, "")) return json({ error: "rate_limited" }, 429);
    const body = await readJson(request);
    return body.ok ? handleEnroll(await deps(), body.body, request.headers.get(SECRET_HEADER)) : json({ error: "bad_request" }, 400);
  }
  if (method === "POST" && url.pathname === "/webhooks/razorpay") {
    return handleWebhook({ ...(await deps()), webhookSecret: env.RAZORPAY_WEBHOOK_SECRET, razorpay: razorpayFor(env), log: (message) => console.warn(message) }, request);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async scheduled(_event: unknown, env: Env) { await monitorBarSources(env); },
  async fetch(request: Request, env: Env): Promise<Response> {
    try { return await route(request, env); }
    catch (error) {
      // The message only: request bodies and secrets never reach the log.
      console.error("licensing-worker: unhandled error:", error instanceof Error ? error.name : "unknown error");
      return json({ error: "internal" }, 500);
    }
  },
};
