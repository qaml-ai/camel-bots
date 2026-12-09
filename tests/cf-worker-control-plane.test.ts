import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrate, type Db } from "../src/db.ts";
import { signedHeaders, signatureValid } from "../src/journey/journey.ts";
import { makeTouch } from "../src/journey/policy.ts";
import { OPS_MCP_USERS } from "../src/ops/mcp.ts";
import { registerBundledTemplates } from "../src/templates/assemble.ts";
import type { R2BucketLike, R2ObjectBodyLike } from "../src/storage/r2-object-store.ts";
import type { BotDatabaseLike, BotStoreLike } from "../src/storage/index.ts";
import type { CodeExecutor, Guest } from "../src/runtime/codemode.ts";
import type { WireMessage } from "../src/runtime/rpc.ts";
import { encodeRgbaToPng } from "../src/runtime/image-render.ts";
import { SESSION_COOKIE } from "../src/api/auth.ts";
import { CamelRunAi } from "../src/app/ai.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { exportLogicalSqlDump } from "../src/storage/sqlite-codec.ts";
import { isLogicalSqlDump } from "../src/app/export.ts";
import workerDefault, {
  GatewayControlDO,
  WorkerAesTokenVault,
  createWorkerNode,
  handleWorkerRequest,
  runWorkerScheduled,
  wrapFetchForWorkers,
  type DurableObjectIdLike,
  type DurableObjectNamespaceLike,
  type WorkerEnv,
  type WorkerExecutionContextLike,
} from "../cloudflare-worker/src/index.ts";
import { configuredShardCount } from "../cloudflare-worker/src/gateway-protocol.ts";
import { sendGatewayVoiceState } from "../cloudflare-worker/src/worker-voice.ts";
import { FakeRest } from "./discord/fakes.ts";
import { poolPresenceReader } from "../cloudflare-worker/src/worker-node.ts";
import { HostError } from "../src/discord/host.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeMockCtx(): { ctx: WorkerExecutionContextLike; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return {
    promises,
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        promises.push(promise);
      },
    },
  };
}

function makeMockDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }): Db {
  const exec = async (sql: string, params?: unknown[]) => {
    const res = handler(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  };
  return {
    query: exec,
    async connect() {
      return { query: exec, release() {} };
    },
    async end() {},
  } as unknown as Db;
}

function makeMockR2(): { bucket: R2BucketLike; store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  const bucket: R2BucketLike = {
    async put(key, value) {
      store.set(key, new Uint8Array(value));
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        key,
        uploaded: new Date(),
        async arrayBuffer() {
          return bytes.slice().buffer;
        },
      };
    },
    async delete(key) {
      store.delete(key);
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const objects = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key, uploaded: new Date() }));
      return { objects, truncated: false };
    },
  };
  return { bucket, store };
}

function makeMockWorkerEnv(): WorkerEnv {
  return {
    HYPERDRIVE: { connectionString: "postgres://mock@localhost/db" },
    BLOBS: makeMockR2().bucket,
    PICTURES: makeMockR2().bucket,
    WORKERD: { fetch: async () => new Response(JSON.stringify({ ok: true })) },
  };
}

function makeMockDoNamespace(
  handler: (name: string, req: Request) => Promise<Response>,
): { ns: DurableObjectNamespaceLike; calls: Array<{ name: string; method: string; path: string; body: unknown }> } {
  const calls: Array<{ name: string; method: string; path: string; body: unknown }> = [];
  const ns: DurableObjectNamespaceLike = {
    idFromName(name: string): DurableObjectIdLike {
      return { name, toString: () => name };
    },
    get(id: DurableObjectIdLike) {
      const name = id.name ?? id.toString();
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init);
          const cloned = req.clone();
          const text = req.method !== "GET" && req.method !== "HEAD" ? await cloned.text() : "";
          let body: unknown = undefined;
          try {
            body = text ? JSON.parse(text) : undefined;
          } catch {
            body = text;
          }
          calls.push({ name, method: req.method, path: new URL(req.url).pathname, body });
          return handler(name, req);
        },
      };
    },
  };
  return { ns, calls };
}

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // Raw 32-byte Ed25519 public key is the last 32 bytes of SPKI DER (44 bytes total).
  const spki = publicKey.export({ format: "der", type: "spki" });
  const publicKeyHex = spki.subarray(spki.length - 32).toString("hex");
  return {
    publicKeyHex,
    signRequest(body: string, timestamp = String(Math.floor(Date.now() / 1000))) {
      const sig = sign(null, Buffer.from(timestamp + body, "utf8"), privateKey).toString("hex");
      return {
        "x-signature-ed25519": sig,
        "x-signature-timestamp": timestamp,
        "content-type": "application/json",
      };
    },
  };
}

describe("Cloudflare Workers pure control plane", () => {
  it("exports GatewayControlDO and default fetch/scheduled handlers", () => {
    assert.equal(typeof GatewayControlDO, "function");
    assert.equal(typeof workerDefault.fetch, "function");
    assert.equal(typeof workerDefault.scheduled, "function");
  });

  it("wrangler.jsonc has zero containers and declares Hyperdrive, R2, Workerd service, Images, DOs, Assets, and Cron", () => {
    const raw = readFileSync(resolve(REPO_ROOT, "cloudflare-worker/wrangler.jsonc"), "utf8");
    // Strip JSONC single-line comments before parsing
    const stripped = raw.replace(/^\s*\/\/.*$/gm, "");
    const config = JSON.parse(stripped) as Record<string, unknown>;

    assert.equal(config.name, "camel-bots-worker");
    assert.equal(config.main, "src/worker-entry.ts");
    assert.equal(config.containers, undefined, "wrangler.jsonc must have ZERO containers block");
    const workerFirst = (config.assets as { run_worker_first: string[] }).run_worker_first;
    assert.ok(workerFirst.includes("/__scan/login"));
    assert.ok(workerFirst.includes("/journey/*"));
    const vars = config.vars as Record<string, string>;
    assert.equal(vars.BOT_JOURNEY_ENABLED, "true");
    assert.equal(vars.BOT_JOURNEY_SALES_URL, "https://camelai.com");
    // The main read-write login, and the ops MCP `sql` tool's read-only one (src/ops/sql.ts).
    assert.deepEqual(config.hyperdrive, [
      { binding: "HYPERDRIVE", id: "c3fe82b3660e4215a1dac1275b8484ab" },
      { binding: "OPS_SQL_HYPERDRIVE", id: "34c5bc8040264fc3ab4f7040c0ab5236" },
    ]);

    const r2 = config.r2_buckets as Array<{ binding: string; bucket_name: string }>;
    assert.deepEqual(
      r2.map((b) => [b.binding, b.bucket_name]),
      [
        ["BLOBS", "camel-bots-blobs"],
        ["PICTURES", "camel-bots-pictures"],
      ],
    );
    const services = config.services as Array<{ binding: string; service: string }>;
    assert.ok(services.some((s) => s.binding === "WORKERD" && s.service === "camel-bots-workerd"));
    assert.ok(services.some((s) => s.binding === "VOICE_SERVICE" && s.service === "camel-bots-voice"));
    assert.deepEqual(config.images, { binding: "IMAGES" });

    const alias = config.alias as Record<string, string>;
    for (const forbidden of [
      "sharp",
      "esbuild",
      "ws",
      "@discordjs/voice",
      "werift",
      "@snazzah/davey",
    ]) {
      assert.equal(alias[forbidden], "./src/empty-module.ts", `wrangler.jsonc must alias ${forbidden}`);
    }

    const doBindings = (config.durable_objects as { bindings: Array<{ name: string; class_name: string }> }).bindings;
    assert.deepEqual(
      doBindings.map((d) => [d.name, d.class_name]),
      [
        ["GATEWAY_CONTROL", "GatewayControlDO"],
        ["BOT_LIMITS", "BotLimitsDO"],
        ["PUBLIC_LIMITS", "PublicRateLimitDO"],
        ["SCHEDULER", "SchedulerDO"],
      ],
    );
    const workflows = config.workflows as Array<{ name: string; binding: string; class_name: string }>;
    assert.deepEqual(
      workflows.map((w) => [w.name, w.binding, w.class_name]),
      [["gateway-workflow", "GATEWAY_WORKFLOW", "GatewayWorkflow"]],
    );
    assert.deepEqual((config.triggers as { crons: string[] }).crons, ["* * * * *"]);
    assert.ok((config.migrations as Array<{ new_sqlite_classes?: string[] }>).some(m => m.new_sqlite_classes?.includes("PublicRateLimitDO")));
    assert.ok((config.migrations as Array<{ new_sqlite_classes?: string[] }>).some(m => m.new_sqlite_classes?.includes("GatewayControlDO")));
    assert.ok((config.migrations as Array<{ deleted_classes?: string[] }>).some(m => m.deleted_classes?.includes("SharedGatewayDO") && m.deleted_classes?.includes("AppGatewayPoolDO")));
    assert.ok((config.migrations as Array<{ new_sqlite_classes?: string[] }>).some(m => m.new_sqlite_classes?.includes("SchedulerDO")));
  });

  describe("BotJourney on Workers", () => {
    const origin = "https://bots.camelai.com";
    const salesSecret = `whsec_${Buffer.from("worker-test-sales-secret").toString("base64")}`;
    const exportSecret = `whsec_${Buffer.from("worker-test-export-secret").toString("base64")}`;
    const readToken = "test-ops-reader-for-worker-journey-status";
    const enabledEnv = { PUBLIC_URL: origin, BOT_JOURNEY_ENABLED: "true", BOT_JOURNEY_SALES_SECRET: salesSecret, OPS_READ_TOKEN: readToken };
    const opsRequest = () => new Request(origin + "/api/ops/journey", { headers: { authorization: `Bearer ${readToken}` } });
    const outbox = (value: unknown, key = exportSecret) => {
      const body = JSON.stringify(value);
      return new Request(origin + "/journey/conversions", { method: "POST", body, headers: signedHeaders(key, body) });
    };

    it("reports capture configuration and keeps health available with missing or invalid settings", async t => {
      const db = makeMockDb(() => ({ rows: [] }));
      const log = t.mock.method(console, "error", () => {});
      for (const [overrides, enabled] of [
        [{}, true],
        [{ BOT_JOURNEY_ENABLED: "false" }, false],
        [{ BOT_JOURNEY_SALES_SECRET: undefined }, false],
        [{ BOT_JOURNEY_SALES_SECRET: " " }, false],
        [{ BOT_JOURNEY_SALES_SECRET: "invalid" }, false],
        [{ BOT_JOURNEY_SALES_URL: "https://example.com" }, false],
      ] as const) {
        const env = { ...enabledEnv, ...overrides };
        const config = await handleWorkerRequest(new Request(origin + "/journey/config"), env, undefined, { db });
        assert.equal(config.status, 200);
        assert.deepEqual(await config.json(), { enabled });
        const health = await handleWorkerRequest(new Request(origin + "/healthz"), env, undefined, { db });
        assert.equal(health.status, 200);
      }
      const warnings = log.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(line => line.type === "bot_journey_off");
      assert.deepEqual(warnings.map(line => line.reason), ["missing_sales_secret", "invalid_config", "invalid_config"]);
    });

    it("keeps capture enabled when the export secret is invalid and reports export off", async t => {
      const db = makeMockDb(sql => ({ rows: sql.includes("as visitors") ? [{ visitors: 0 }] : [] }));
      const env = { ...enabledEnv, BOT_JOURNEY_EXPORT_SECRET: "invalid" };
      const log = t.mock.method(console, "error", () => {});
      const send = (request: Request) => handleWorkerRequest(request, env, undefined, { db });
      const config = await send(new Request(origin + "/journey/config"));
      assert.equal(config.status, 200);
      assert.deepEqual(await config.json(), { enabled: true });
      const conversions = await send(outbox({ action: "list" }));
      assert.equal(conversions.status, 503);
      assert.deepEqual(await conversions.json(), { error: "export_not_configured" });
      const status = await send(opsRequest());
      assert.equal(status.status, 200);
      const { summary } = await status.json();
      assert.equal(summary.enabled, true);
      assert.equal(summary.export_configured, false);
      const warnings = log.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(line => line.type === "bot_journey_export_off");
      assert.deepEqual(warnings, [{ type: "bot_journey_export_off", reason: "invalid_export_secret" }]);
    });

    it("carries visitor attribution through Discord sign-in, publication, ops and signed outbox acknowledgement", async t => {
      const pg = new PGlite();
      t.after(() => pg.close());
      const query = async (sql: string, params?: unknown[]) => {
        const result = params ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
        return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
      };
      const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
      await migrate(db);
      registerBundledTemplates(null);
      const bucket = makeMockR2().bucket;
      const reads = t.mock.method(bucket, "get");
      const env = {
        ...enabledEnv, BLOBS: bucket, BOT_JOURNEY_EXPORT_SECRET: exportSecret,
        BOT_JOURNEY_INTERNAL_USERS: `staff, ${OPS_MCP_USERS[0]}, staff`,
        DISCORD_APPLICATION_ID: "123456789012345678", DISCORD_CLIENT_SECRET: "worker-test-client",
      };
      const page = origin + "/new?gclid=test-click";
      const resolved: string[] = [];
      const salesFetch: typeof fetch = async (url, init) => {
        assert.equal(String(url), "https://camelai.com/api/marketing-attribution/resolve");
        assert.equal(init?.method, "POST");
        const raw = String(init?.body);
        assert.ok(signatureValid(salesSecret, raw, new Headers(init?.headers)));
        const { attribution_id, touch } = JSON.parse(raw);
        if (!resolved.length) assert.deepEqual(touch.campaign, { gclid: "test-click" });
        resolved.push(attribution_id);
        const landing = new URL(touch.page_path, `https://${touch.page_host}`);
        landing.search = new URLSearchParams(touch.campaign).toString();
        const entry = makeTouch(landing, null, Date.parse(touch.occurred_at));
        return Response.json({ attribution_id, first_touch: entry, latest_touch: entry, latest_ad_touch: entry.campaign.gclid ? entry : null });
      };
      const options = { db, fetch: salesFetch };
      const send = (request: Request) => handleWorkerRequest(request, env, undefined, options);

      const arrival = crypto.randomUUID();
      const capture = await send(new Request(origin + "/journey/capture", {
        method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ page_url: page, arrival_id: arrival }),
      }));
      assert.equal(capture.status, 200);
      assert.deepEqual(await capture.json(), { captured: true });
      const [cookie] = capture.headers.getSetCookie();
      const visitor = /^camel_attribution_id=([\w-]+);/.exec(cookie)?.[1];
      assert.ok(visitor);
      for (const attribute of ["Domain=camelai.com", "HttpOnly", "Secure"]) assert.ok(cookie.split("; ").includes(attribute));
      assert.deepEqual(resolved, [visitor]);
      assert.deepEqual((await db.query("select visitor_id, capture_quality from bot_journey_visitors")).rows,
        [{ visitor_id: visitor, capture_quality: "complete" }]);
      assert.deepEqual((await db.query("select event_id, visitor_id, name from bot_journey_events")).rows,
        [{ event_id: arrival, visitor_id: visitor, name: "bot_builder_arrived" }]);
      assert.equal((await send(outbox({ action: "list" }, salesSecret))).status, 401);
      assert.equal((await send(new Request(origin + "/journey/config"))).status, 200);
      assert.ok(reads.mock.calls.every(call => call.arguments[0] !== "platform/templates-bundle.json.gz"));

      // A visitor who starts directly at OAuth also gets an attribution cookie before leaving for Discord.
      const signin = origin + "/auth/discord";
      const fresh = await send(new Request(signin));
      assert.equal(fresh.status, 302);
      assert.ok(fresh.headers.getSetCookie().some(value => value.startsWith(`camel_attribution_id=${resolved[1]};`)));
      const start = await send(new Request(signin, { headers: { cookie: cookie.split(";")[0] } }));
      assert.equal(start.status, 302);
      const state = new URL(start.headers.get("location")!).searchParams.get("state");
      assert.deepEqual((await db.query("select journey_visitor_id from oauth_states where state = $1", [state])).rows, [{ journey_visitor_id: visitor }]);
      const started = start.headers.getSetCookie().find(value => value.startsWith("__Host-camel_signin_"));
      assert.ok(started);
      const owner = "123456789123456789";
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "test-token", expires_in: 3600 });
        if (url.endsWith("/users/@me")) return Response.json({ id: owner, username: "test-user" });
        if (url.endsWith("/users/@me/guilds")) return Response.json([]);
        throw new Error("Unexpected Discord test request");
      });
      const callback = await send(new Request(`${signin}/callback?code=test-code&state=${state}`, { headers: { cookie: started.split(";")[0] } }));
      assert.equal(callback.status, 302);
      assert.deepEqual((await db.query("select user_id, visitor_id from bot_journey_accounts")).rows, [{ user_id: owner, visitor_id: visitor }]);

      const node = createWorkerNode(env, options);
      assert.ok(node.journey && node.bots && node.directory);
      assert.deepEqual(node.journey.config.internalUsers, [...OPS_MCP_USERS, "staff"]);
      await node.directory.createBot({ id: "test-bot", name: "testbot" });
      await db.query("insert into app_bots (bot, owner) values ('test-bot', $1)", [owner]);
      await db.query("insert into bot_versions (bot, version, script, manifest) values ('test-bot', 1, 'export {}', '{}')");
      await node.bots.release("test-bot", 1);
      await node.close();

      const access = `cbo_${crypto.randomUUID()}`;
      await db.query("insert into users (id, name) values ($1, 'Operator')", [OPS_MCP_USERS[0]]);
      await db.query("insert into mcp_grants (id, owner, client_id, client_name, resource) values ('test-grant', $1, 'test', 'test', 'ops')", [OPS_MCP_USERS[0]]);
      await db.query("insert into mcp_tokens (sha256, kind, grant_id, expires_at) values ($1, 'access', 'test-grant', now() + interval '1 hour')",
        [createHash("sha256").update(access).digest("hex")]);
      const mcp = await send(new Request(origin + "/ops/mcp", {
        method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "journey", arguments: {} } }),
      }));
      assert.equal(mcp.status, 200);
      const status = await send(opsRequest());
      assert.equal(status.status, 200);
      const { summary } = await status.json();
      assert.equal(summary.enabled, true);
      assert.equal(summary.export_configured, true);
      assert.deepEqual((await mcp.json()).result.structuredContent.summary, summary);

      const listed = await send(outbox({ action: "list" }));
      assert.equal(listed.status, 200);
      const { events, schema_version } = await listed.json();
      assert.equal(schema_version, 2);
      assert.deepEqual(events.map((e: { name: string }) => e.name), ["bot_account_created", "bot_created"]);
      for (const { payload } of events) {
        assert.equal(payload.schema_version, 2);
        assert.equal(payload.latest_ad_touch.campaign.gclid, "test-click");
      }
      const ids = events.map((e: { event_id: string }) => e.event_id);
      const ack = await send(outbox({ action: "ack", event_ids: ids }));
      assert.equal(ack.status, 200);
      assert.deepEqual(await ack.json(), { acknowledged: ids });
      assert.deepEqual((await (await send(outbox({ action: "list" }))).json()).events, []);
    });
  });

  it("public health routes expose only status and latency while still checking the database", async () => {
    let queriedSelect1 = false;
    let insertedOpsEvent = false;
    const db = makeMockDb((sql) => {
      if (/select\s+1/i.test(sql)) queriedSelect1 = true;
      if (sql.startsWith("insert into ops_events")) insertedOpsEvent = true;
      return { rows: [{ "?column?": 1 }] };
    });
    const env = makeMockWorkerEnv();

    const { ctx, promises } = makeMockCtx();
    const res = await handleWorkerRequest(new Request("https://bots.camelai.com/healthz?db=1"), env, ctx, { db });
    await Promise.all(promises);

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.deepEqual(Object.keys(body).sort(), ["latencyMs", "ok"]);
    assert.equal(typeof body.latencyMs, "number");
    assert.equal(queriedSelect1, true);
    assert.equal(insertedOpsEvent, false);
    for (const path of ["/api/health", "/healthz/ready", "/healthz?db=0"]) {
      const response = await handleWorkerRequest(new Request(`https://bots.camelai.com${path}`), env, ctx, { db });
      const publicBody = await response.json() as Record<string, unknown>;
      assert.equal(publicBody.ok, true);
      assert.ok(Object.keys(publicBody).every(key => key === "ok" || key === "latencyMs"));
    }
    await Promise.all(promises);
  });

  it("component details remain on the authenticated ops health path", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const env = { ...makeMockWorkerEnv(), OPS_TOKEN: "test-ops-token" };
    const { ctx, promises } = makeMockCtx();
    for (const token of [undefined, "wrong"]) {
      const response = await handleWorkerRequest(new Request("https://bots.camelai.com/ops/health", {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }), env, ctx, { db });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "unauthorized" });
    }
    const response = await handleWorkerRequest(new Request("https://bots.camelai.com/ops/health", {
      headers: { authorization: "Bearer test-ops-token" },
    }), env, ctx, { db });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.runtime, "cloudflare-workers");
    assert.equal(body.hyperdrive, true);
    assert.equal(body.r2, true);
    assert.equal(body.workerd, true);
    assert.equal((body.db as { checked: boolean }).checked, true);
    await Promise.all(promises);
  });

  it("routes admin MCP independently of the legacy Worker ops bearer", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const env = { ...makeMockWorkerEnv(), OPS_ADMIN_TOKEN: "test-admin-token" };
    const admin = (token: string, bindings: WorkerEnv) => handleWorkerRequest(new Request("https://bots.camelai.com/ops/admin/mcp", {
      method: "POST", headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), bindings, undefined, { db });

    const response = await admin(env.OPS_ADMIN_TOKEN, env);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).result.tools.some((tool: { name: string }) => tool.name === "scan_login_mint"));
    const both = { ...env, OPS_TOKEN: "test-ops-token" };
    assert.equal((await admin(both.OPS_TOKEN, both)).status, 401);
    assert.equal((await admin(env.OPS_ADMIN_TOKEN, {
      ...both, OPS_READ_TOKEN: `another-read-only-key, ${env.OPS_ADMIN_TOKEN}`,
    })).status, 404);
    assert.equal((await admin(` ${env.OPS_ADMIN_TOKEN}`, {
      ...both, OPS_ADMIN_TOKEN: ` ${env.OPS_ADMIN_TOKEN}`, OPS_READ_TOKEN: env.OPS_ADMIN_TOKEN,
    })).status, 404);
    assert.equal((await handleWorkerRequest(new Request("https://bots.camelai.com/ops/health", {
      headers: { authorization: `Bearer ${env.OPS_ADMIN_TOKEN}` },
    }), both, undefined, { db })).status, 401);

    const padded = { ...env, OPS_TOKEN: ` ${env.OPS_ADMIN_TOKEN}` };
    assert.equal((await admin(env.OPS_ADMIN_TOKEN, padded)).status, 404);
    assert.equal((await handleWorkerRequest(new Request("https://bots.camelai.com/ops/health", {
      headers: { authorization: `Bearer ${padded.OPS_TOKEN}` },
    }), padded, undefined, { db })).status, 200);
    assert.equal((await handleWorkerRequest(new Request("https://bots.camelai.com/ops/health", {
      headers: { authorization: `Bearer ${env.OPS_ADMIN_TOKEN}` },
    }), padded, undefined, { db })).status, 401);
  });

  it("keeps scan login off by default, reports missing bindings, and rejects direct query redemption", async (t) => {
    const db = makeMockDb(() => ({ rows: [] }));
    const env = makeMockWorkerEnv();
    const request = new Request("https://bots.camelai.com/__scan/login?t=unused-synthetic-token", {
      headers: { "cf-connecting-ip": "203.0.113.90" },
    });
    assert.equal((await handleWorkerRequest(request, env, undefined, { db })).status, 404);
    const partial = { ...env, SESSION_SECRET: "test-session-secret-0123456789abcdef", SCAN_LOGIN_SECRET: "test-scan-secret" };
    const log = t.mock.method(console, "log", () => {});
    for (let i = 0; i < 2; i++) {
      assert.equal((await handleWorkerRequest(request, partial, undefined, { db })).status, 404);
    }
    const reports = log.mock.calls
      .map(call => call.arguments[0])
      .filter(line => typeof line === "string" && line.includes('"scan_login_off"'))
      .map(line => JSON.parse(line));
    assert.deepEqual(reports, [
      { type: "scan_login_off", reason: "missing_bindings", missing: ["SCAN_LOGIN_USER", "SCAN_LOGIN_IPS"] },
    ]);
    const response = await handleWorkerRequest(request, {
      ...partial,
      SCAN_LOGIN_USER: "scan_test", SCAN_LOGIN_IPS: "203.0.113.90/32",
    }, undefined, { db });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
  });

  it("separate Worker requests use the shared public limiter binding", async () => {
    let taken = 0;
    const limits = makeMockDoNamespace(async () => ++taken === 1
      ? Response.json({ allowed: true })
      : Response.json({ allowed: false, retryAfter: 30 }, { status: 429 }));
    const env: WorkerEnv = {
      PUBLIC_URL: "https://bots.camelai.com", DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_CLIENT_SECRET: "test-discord-client-secret", SESSION_SECRET: "test-session-secret-0123456789abcdef",
      DISCORD_TOKEN: "test-discord-token", INTERNAL_SECRET: "test-internal-secret", PUBLIC_LIMITS: limits.ns,
    };
    const db = makeMockDb(() => ({ rows: [] }));
    const { ctx, promises } = makeMockCtx();
    const send = () => handleWorkerRequest(new Request("https://bots.camelai.com/api/front-door", {
      method: "POST", headers: { origin: env.PUBLIC_URL!, "x-requested-with": "fetch", "cf-connecting-ip": "192.0.2.27" },
      body: JSON.stringify({ event: "view", source: "direct" }),
    }), env, ctx, { db });
    assert.equal((await send()).status, 204);
    assert.equal((await send()).status, 429);
    assert.equal(limits.calls.length, 2);
    assert.equal(limits.calls[0].name, limits.calls[1].name);
    assert.equal(limits.calls[0].name.includes("192.0.2.27"), false);
    assert.deepEqual(limits.calls[0].body, { kind: "front_door" });
    await Promise.all(promises);
  });

  it("records one http_5xx ops event when GET /healthz returns 503", async () => {
    const opsEvents: unknown[][] = [];
    const db = makeMockDb((sql, params) => {
      if (/select\s+1/i.test(sql)) throw new Error("database unavailable");
      if (sql.startsWith("insert into ops_events")) opsEvents.push(params ?? []);
      return { rows: [] };
    });
    const env = makeMockWorkerEnv();
    const { ctx, promises } = makeMockCtx();

    const res = await handleWorkerRequest(new Request("https://bots.camelai.com/healthz?db=1"), env, ctx, { db });
    assert.equal(res.status, 503);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.ok(Object.keys(body).every(key => key === "ok" || key === "latencyMs"));
    await Promise.all(promises);

    assert.equal(opsEvents.length, 1);
    const [kind, subject, detail, node] = opsEvents[0]!;
    assert.equal(kind, "http_5xx");
    assert.equal(subject, null);
    assert.equal(node, "cf-worker");
    assert.deepEqual(JSON.parse(detail as string), { method: "GET", route: "/healthz", status: 503 });
  });

  it("records one http_5xx ops event and rethrows when ASSETS rejects GET /dashboard", async () => {
    const opsEvents: unknown[][] = [];
    const db = makeMockDb((sql, params) => {
      if (sql.startsWith("insert into ops_events")) opsEvents.push(params ?? []);
      return { rows: [] };
    });
    const assetError = new Error("assets exploded");
    const env: WorkerEnv = {
      ...makeMockWorkerEnv(),
      ASSETS: {
        async fetch() {
          throw assetError;
        },
      },
    };
    const { ctx, promises } = makeMockCtx();

    await assert.rejects(
      handleWorkerRequest(new Request("https://bots.camelai.com/dashboard"), env, ctx, { db }),
      (error) => error === assetError,
    );
    await Promise.all(promises);

    assert.equal(opsEvents.length, 1);
    const [kind, subject, detail, node] = opsEvents[0]!;
    assert.equal(kind, "http_5xx");
    assert.equal(subject, null);
    assert.equal(node, "cf-worker");
    assert.deepEqual(JSON.parse(detail as string), { method: "GET", route: "/dashboard", status: 500, error: "assets exploded" });
  });

  it("POST /interactions verifies Ed25519 signatures: rejects invalid sigs (401) and answers PING with PONG (200)", async () => {
    const kp = makeEd25519Pair();
    const db = makeMockDb(() => ({ rows: [] }));
    const env: WorkerEnv = {
      DISCORD_PUBLIC_KEY: kp.publicKeyHex,
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_TOKEN: "test-token",
    };

    // 1. Bad signature -> 401
    const badRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/interactions", {
        method: "POST",
        headers: {
          "x-signature-ed25519": "0".repeat(128),
          "x-signature-timestamp": String(Math.floor(Date.now() / 1000)),
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "1", type: 1 }),
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(badRes.status, 401);

    // 2. Valid Ed25519 PING -> PONG { type: 1 }
    const pingBody = JSON.stringify({ id: "123456789012345679", type: 1 });
    const okRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/interactions", {
        method: "POST",
        headers: kp.signRequest(pingBody),
        body: pingBody,
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { type: 1 });
  });

  it("the Worker's shared /interactions path answers /camel help in servers and DMs before bots can answer 'not available'", async () => {
    const kp = makeEd25519Pair();
    const db = makeMockDb(() => ({ rows: [] }));
    const env: WorkerEnv = {
      DISCORD_PUBLIC_KEY: kp.publicKeyHex,
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_TOKEN: "test-token",
    };
    const node = createWorkerNode(env, { db });
    assert.equal(typeof node.camel, "function");
    await node.close();

    const user = { id: "300000000000000001", username: "ana" };
    for (const where of [
      { guild_id: "100000000000000001", channel_id: "200000000000000001", member: { user, permissions: "0" } },
      { channel_id: "700000000000000001", user },
    ]) {
      const body = JSON.stringify({
        id: "123456789012345679",
        application_id: env.DISCORD_APPLICATION_ID,
        type: 2,
        token: "test-interaction-token",
        ...where,
        data: { id: "600000000000000009", name: "camel", type: 1, options: [{ type: 1, name: "help" }] },
      });
      const request = new Request("https://bots.camelai.com/interactions", { method: "POST", headers: kp.signRequest(body), body });
      const { ctx, promises } = makeMockCtx();
      const res = await handleWorkerRequest(request, env, ctx, { db });
      await Promise.all(promises);
      assert.equal(res.status, 200);
      const reply = (await res.json()) as { type: number; data: { flags: number; content: string } };
      assert.equal(reply.type, 4);
      assert.equal(reply.data.flags, 64);
      assert.match(reply.data.content, /\/camel create/);
      assert.ok(reply.data.content.includes("https://bots.camelai.com"));
      assert.doesNotMatch(reply.data.content, /isn't available/);
    }
  });

  it("a camel-builder card click (cb:) on the Worker keeps the request open until the click is done, then queues the tick", async () => {
    const kp = makeEd25519Pair();
    const fake = await new FakeRest().start();
    try {
      const app = "123456789012345678";
      const token = "click-token";
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let clicking = false;
      /** Whose leases on builder_dm_turns were let go (BuilderDm.stop), in order. */
      const released: string[] = [];
      const base = makeMockDb((sql, params) => {
        if (sql.startsWith("update builder_dm_turns set lease_until = now() where lease_node = $1")) released.push(String(params?.[0]));
        return { rows: [] };
      });
      // The click's agent lookup waits at the gate: the click is under way until it opens.
      const db = {
        ...base,
        async query(sql: string, params?: unknown[]) {
          if (sql.includes("from builder_agents")) {
            clicking = true;
            await gate;
          }
          return base.query(sql, params);
        },
      } as unknown as Db;
      const followUps = () => fake.find("POST", `/webhooks/${app}/${token}`);
      const queued: Array<{ kind: string; followUps: number; released: number }> = [];
      const env: WorkerEnv = {
        DISCORD_PUBLIC_KEY: kp.publicKeyHex,
        DISCORD_APPLICATION_ID: app,
        DISCORD_TOKEN: "test-token",
        DISCORD_API_BASE: fake.url,
        CAMELRUN_API_KEY: "cr_test_key",
        SLOW_QUEUE: {
          async send(body) {
            queued.push({ kind: (body as { kind: string }).kind, followUps: followUps().length, released: released.length });
          },
          async sendBatch() {},
        },
      };
      // A card nobody is waiting on: the click looks it up, then says so privately.
      const body = JSON.stringify({
        id: "123456789012345682",
        application_id: app,
        type: 3,
        token,
        channel_id: "700000000000000001",
        user: { id: "300000000000000001", username: "ana" },
        data: { custom_id: "cb:a:input-1", component_type: 2 },
      });
      const { ctx, promises } = makeMockCtx();
      const res = await handleWorkerRequest(
        new Request("https://bots.camelai.com/interactions", { method: "POST", headers: kp.signRequest(body), body }),
        env,
        ctx,
        { db },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { type: 6 });
      let drained = false;
      void Promise.all(promises).then(() => (drained = true));
      for (let i = 0; i < 200 && !clicking; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(clicking, true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Under way: no tick yet, no lease let go, and the request isn't done (its database stays open).
      assert.deepEqual([queued, released], [[], []]);
      assert.equal(drained, false);
      open();
      await Promise.all(promises);
      // The click finished (its private answer posted), then this invocation's own leases were let go (its own name,
      // so the tick takes its turns at once and no other invocation's), then the tick was queued.
      assert.deepEqual(
        followUps().map((post) => post.body.content),
        ["This isn't yours to answer."],
      );
      assert.deepEqual(queued, [{ kind: "builder_dm_tick", followUps: 1, released: 1 }]);
      assert.match(released[0]!, /^cf-worker:[0-9a-f-]{36}$/);
    } finally {
      await fake.stop();
    }
  });

  it("hello card (fu:) and DM button (dm:) clicks on the Worker keep the request open until their work is done", async () => {
    const kp = makeEd25519Pair();
    const fake = await new FakeRest().start();
    try {
      const app = "123456789012345678";
      const dm = "700000000000000001";
      const env: WorkerEnv = {
        DISCORD_PUBLIC_KEY: kp.publicKeyHex,
        DISCORD_APPLICATION_ID: app,
        DISCORD_TOKEN: "test-token",
        DISCORD_API_BASE: fake.url,
      };
      /** A click whose query matching `held` waits until let go: its answer, and whether the request was done meanwhile. */
      const click = async (id: string, token: string, data: Record<string, unknown>, held: string, extra: Record<string, unknown> = {}) => {
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        let holding = false;
        const base = makeMockDb(() => ({ rows: [] }));
        const db = {
          ...base,
          async query(sql: string, params?: unknown[]) {
            if (sql.includes(held)) {
              holding = true;
              await gate;
            }
            return base.query(sql, params);
          },
        } as unknown as Db;
        const body = JSON.stringify({
          id,
          application_id: app,
          type: 3,
          token,
          channel_id: dm,
          user: { id: "300000000000000001", username: "ana" },
          data,
          ...extra,
        });
        const { ctx, promises } = makeMockCtx();
        const res = await handleWorkerRequest(
          new Request("https://bots.camelai.com/interactions", { method: "POST", headers: kp.signRequest(body), body }),
          env,
          ctx,
          { db },
        );
        let drained = false;
        void Promise.all(promises).then(() => (drained = true));
        for (let i = 0; i < 200 && !holding; i++) await new Promise((resolve) => setTimeout(resolve, 5));
        await new Promise((resolve) => setTimeout(resolve, 50));
        const doneMeanwhile = drained;
        open();
        await Promise.all(promises);
        return { type: ((await res.json()) as { type: number }).type, holding, doneMeanwhile };
      };

      // Someone else's hello card: looked up after the acknowledgement (held), then said privately.
      const hello = await click("123456789012345683", "fu-token", { custom_id: "fu:h:n:bot1", component_type: 2 }, "left join bot_go_lives");
      assert.deepEqual(hello, { type: 6, holding: true, doneMeanwhile: false });
      assert.deepEqual(
        fake.find("POST", `/webhooks/${app}/fu-token`).map((post) => post.body.content),
        ["This isn't yours to answer."],
      );

      // Talk to a bot that doesn't chat in DMs: the answer takes its button off; the note is posted and recorded after (held).
      const talk = await click("123456789012345684", "dm-token", { custom_id: "dm:t:bot1", component_type: 2 }, "insert into discord_sent", {
        message: { id: "900000000000000001", components: [] },
      });
      assert.deepEqual(talk, { type: 7, holding: true, doneMeanwhile: false });
      assert.deepEqual(
        fake.find("POST", `/channels/${dm}/messages`).map((post) => post.body.content),
        ["-# That bot can't read messages now."],
      );
    } finally {
      await fake.stop();
    }
  });

  it("POST /interactions/:appId verifies BYO app Ed25519 key loaded from Hyperdrive PG and answers PING", async () => {
    const kp = makeEd25519Pair();
    const appId = "999888777666555444";
    const db = makeMockDb((sql) => {
      if (sql.includes("from discord_apps")) {
        return {
          rows: [
            {
              public_key: kp.publicKeyHex,
              status: "ready",
              bot: "bot-byo-1",
              name: "byo",
              description: null,
              prefix: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const pingBody = JSON.stringify({ id: "123456789012345680", type: 1 });
    const res = await handleWorkerRequest(
      new Request(`https://bots.camelai.com/interactions/${appId}`, {
        method: "POST",
        headers: kp.signRequest(pingBody),
        body: pingBody,
      }),
      { DISCORD_TOKEN: "test-token" },
      undefined,
      { db },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { type: 1 });
  });

  it("serves /_internal/* only on the service-binding hostname, even with the right secret", async () => {
    const queries: string[] = [];
    const db = makeMockDb((sql) => { queries.push(sql); return { rows: [] }; });
    const env: WorkerEnv = { INTERNAL_SECRET: "gate-secret", TOKEN_ENCRYPTION_KEY: "a".repeat(64), GATEWAY_APP_BUCKETS: "1" };
    const headers = { "x-internal-secret": "gate-secret", "content-type": "application/json" };
    const paths: Array<[string, string]> = [
      ["GET", "/_internal/gateway/apps?pool=0&poolCount=1"],
      ["GET", "/_internal/gateway/status"],
      ["POST", "/_internal/gateway/dispatch"],
      ["POST", "/_internal/gateway/app-status"],
      ["POST", "/_internal/gateway/shared/reconnect"],
      ["POST", "/_internal/schedule/dispatch"],
      ["POST", "/_internal/schedules/claim"],
      ["POST", "/_internal/scheduler/tick"],
      ["POST", "/_internal/ops/refresh-spend"],
      ["POST", "/_internal/voice/join"],
    ];
    for (const host of ["bots.camelai.com", "bots-next.camelai.com", "camel-bots-worker.example.workers.dev", "internal.camelai.com"]) {
      for (const [method, path] of paths) {
        const res = await handleWorkerRequest(
          new Request(`https://${host}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) }),
          env, undefined, { db },
        );
        assert.equal(res.status, 404, `${method} ${host}${path}`);
      }
    }
    assert.deepEqual(queries, [], "a public /_internal request must not reach the database");

    // The voice Worker and its containers post lost/ended callbacks over the public hostname: still secret-gated.
    const noSecret = await handleWorkerRequest(
      new Request("https://bots.camelai.com/_internal/voice/callback", { method: "POST", body: "{}" }), env, undefined, { db },
    );
    assert.equal(noSecret.status, 403);
    const callback = await handleWorkerRequest(
      new Request("https://bots.camelai.com/_internal/voice/callback", { method: "POST", headers, body: "{}" }), env, undefined, { db },
    );
    assert.notEqual(callback.status, 403);
    assert.notEqual(callback.status, 404);

    // Through the binding the same secret still gates every route.
    const internalDenied = await handleWorkerRequest(new Request("https://internal/_internal/gateway/status"), env);
    assert.equal(internalDenied.status, 403);
  });

  it("enforces x-internal-secret on /_internal/gateway/* and queries GatewayControlDO statuses + dispatches events", async () => {
    const controlDo = makeMockDoNamespace(async (name) => {
      if (name.startsWith("shared-shard-")) {
        return new Response(JSON.stringify({ shardId: 0, state: "connected", live: true, name }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ poolIndex: Number(name.split("-").pop()), totalApps: 3, connectedCount: 3 }), {
        headers: { "content-type": "application/json" },
      });
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "super-secret-internal",
      SHARED_SHARD_COUNT: "1",
      GATEWAY_APP_BUCKETS: "2",
      GATEWAY_CONTROL: controlDo.ns,
    };

    // Unauthenticated -> 403
    const denied = await handleWorkerRequest(new Request("https://internal/_internal/gateway/status"), env);
    assert.equal(denied.status, 403);

    // Authenticated GET /_internal/gateway/status
    const statusRes = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/status", {
        headers: { "x-internal-secret": "super-secret-internal" },
      }),
      env,
    );
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      sharedShardCount: number;
      appPoolCount: number;
      sharedShards: unknown[];
      appPools: unknown[];
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.sharedShardCount, 1);
    assert.equal(statusBody.appPoolCount, 2);
    assert.equal(statusBody.sharedShards.length, 1);
    assert.equal(statusBody.appPools.length, 2);

    // Authenticated POST /_internal/gateway/dispatch
    const dispatchRes = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/dispatch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-secret": "super-secret-internal",
        },
        body: JSON.stringify({
          source: "shared",
          shardId: 0,
          totalShards: 1,
          type: "GUILD_CREATE",
          data: { id: "111222333444555666" },
          meta: { session: "sess-1", seq: 42 },
          receivedAt: Date.now(),
        }),
      }),
      env,
    );
    assert.equal(dispatchRes.status, 200);
    const dispatchBody = (await dispatchRes.json()) as { ok: boolean; accepted: boolean; type: string };
    assert.equal(dispatchBody.ok, true);
    assert.equal(dispatchBody.accepted, true);
    assert.equal(dispatchBody.type, "GUILD_CREATE");
  });

  it("forwards /_internal/voice/* to optional VOICE_SERVICE and falls back to env.ASSETS for SPA routes", async () => {
    const voiceRequests: string[] = [];
    const assetRequests: string[] = [];

    const env: WorkerEnv = {
      INTERNAL_SECRET: "int-sec",
      VOICE_SERVICE: {
        async fetch(input) {
          const req = input instanceof Request ? input : new Request(input);
          voiceRequests.push(`${req.method} ${new URL(req.url).pathname}`);
          return new Response(JSON.stringify({ ok: true, voice: "forwarded" }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
      ASSETS: {
        async fetch(input) {
          const req = input instanceof Request ? input : new Request(input);
          assetRequests.push(new URL(req.url).pathname);
          return new Response("<html>SPA</html>", { headers: { "content-type": "text/html" } });
        },
      },
    };

    const voiceRes = await handleWorkerRequest(
      new Request("https://internal/_internal/voice/join", {
        method: "POST",
        headers: { "x-internal-secret": "int-sec", "content-type": "application/json" },
        body: JSON.stringify({ guildId: "123", channelId: "456" }),
      }),
      env,
    );
    assert.equal(voiceRes.status, 200);
    assert.deepEqual(await voiceRes.json(), { ok: true, voice: "forwarded" });
    assert.deepEqual(voiceRequests, ["POST /_internal/voice/join"]);

    const spaRes = await handleWorkerRequest(new Request("https://bots.camelai.com/dashboard"), env);
    assert.equal(spaRes.status, 200);
    assert.equal(await spaRes.text(), "<html>SPA</html>");
    assert.deepEqual(assetRequests, ["/dashboard"]);

    // When VOICE_SERVICE is absent -> 503
    const noVoiceRes = await handleWorkerRequest(
      new Request("https://internal/_internal/voice/join", {
        method: "POST",
        headers: { "x-internal-secret": "int-sec" },
      }),
      { INTERNAL_SECRET: "int-sec" },
    );
    assert.equal(noVoiceRes.status, 503);
  });

  it("wires /ops/workerd to the service binding and keeps pictures bucket keys private", async () => {
    const { bucket: pictures, store } = makeMockR2();
    const keys = ["avatar-1.jpg", "image-assets/bot/ast_x.png"];
    for (const key of keys) store.set(key, new Uint8Array([1, 2, 3]));

    const env: WorkerEnv = {
      OPS_TOKEN: "ops-token-123",
      PICTURES: pictures,
      WORKERD: {
        async fetch(input) {
          const req = input instanceof Request ? input : new Request(input);
          assert.equal(new URL(req.url).pathname, "/health");
          return new Response(JSON.stringify({ ok: true, runtime: "workerd-do" }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    };

    const unauthOps = await handleWorkerRequest(new Request("https://bots.camelai.com/ops/workerd"), env);
    assert.equal(unauthOps.status, 401);

    const opsRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/ops/workerd", {
        headers: { authorization: "Bearer ops-token-123" },
      }),
      env,
    );
    assert.equal(opsRes.status, 200);
    const opsBody = (await opsRes.json()) as { ok: boolean; workerd: { ok: boolean; runtime: string } };
    assert.equal(opsBody.ok, true);
    assert.equal(opsBody.workerd.runtime, "workerd-do");

    for (const key of keys) {
      const path = "/p/" + key;
      const res = await handleWorkerRequest(new Request("https://bots.camelai.com" + path), env);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "not_found", path });
    }
  });

  it("scheduled() reconciles no pool when the BYO load fails, and names an app whose token will not open as unresolved", async (t) => {
    t.mock.method(console, "error", () => {});
    const keyHex = "a".repeat(64);
    const vault = new WorkerAesTokenVault(keyHex);
    const goodApp = "100000000000000001"; // % 4 === 1
    const badApp = "100000000000000005"; // % 4 === 1
    const sealed = await vault.seal(goodApp, "good-token");
    const row = (application_id: string, token: string) => ({
      application_id,
      bot_user_id: null,
      name: "bot",
      owner: "user-1",
      flags: 0,
      token,
      token_generation: 1,
      activity: null,
      presence_status: null,
      activity_type: null,
      activity_url: null,
      reads_presence: false,
    });

    let dbMode: "throw" | "rows" = "throw";
    const db = makeMockDb((sql) => {
      if (sql.includes("from discord_apps")) {
        if (dbMode === "throw") throw new Error("Hyperdrive: connection reset by peer");
        return { rows: [row(goodApp, sealed), row(badApp, "not-a-sealed-token")] };
      }
      return { rows: [] };
    });
    const poolDo = makeMockDoNamespace(async () => new Response(JSON.stringify({ ok: true })));
    const env: WorkerEnv = {
      INTERNAL_SECRET: "cron-secret",
      TOKEN_ENCRYPTION_KEY: keyHex,
      GATEWAY_APP_BUCKETS: "4",
      GATEWAY_CONTROL: poolDo.ns,
    };
    const nowMs = Date.UTC(2026, 10, 28, 2, 0, 0);

    // 1. The database fails: no pool hears anything (before this, every pool got `apps: []` and dropped every bot).
    const failed = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: nowMs }, env, undefined, { db, now: () => nowMs });
    assert.equal(failed.appPoolsReconciled, 0);
    assert.equal(failed.byoAppsPartitioned, 0);
    assert.ok(failed.errors.some((e) => e.startsWith("load_byo_apps: Hyperdrive")), failed.errors.join("; "));
    assert.deepEqual(poolDo.calls.filter((c) => c.path === "/reconcile"), []);

    // 2. One token will not open: the pool is told to keep that app, and that the list is otherwise complete.
    dbMode = "rows";
    const ok = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: nowMs }, env, undefined, { db, now: () => nowMs });
    assert.equal(ok.appPoolsReconciled, 4);
    assert.equal(ok.byoAppsPartitioned, 1);
    const pool1 = poolDo.calls.find((c) => c.name === "app-bucket-1" && c.path === "/reconcile");
    assert.ok(pool1);
    const body = pool1.body as { apps: Array<{ applicationId: string; token: string }>; unresolved: string[]; complete: boolean };
    assert.deepEqual(body.apps.map((a) => [a.applicationId, a.token]), [[goodApp, "good-token"]]);
    assert.deepEqual(body.unresolved, [badApp]);
    assert.equal(body.complete, true);
    const pool0 = poolDo.calls.find((c) => c.name === "app-bucket-0" && c.path === "/reconcile");
    assert.deepEqual((pool0!.body as { apps: unknown[]; unresolved: string[]; complete: boolean }), { poolIndex: 0, poolCount: 4, apps: [], unresolved: [], complete: true } as unknown);
  });

  it("scheduled() reconciles no pool when Postgres lists no ready own app at all, and the pull route answers no list", async (t) => {
    t.mock.method(console, "error", () => {});
    const keyHex = "a".repeat(64);
    const db = makeMockDb(() => ({ rows: [] }));
    const poolDo = makeMockDoNamespace(async () => new Response(JSON.stringify({ ok: true })));
    const env: WorkerEnv = { INTERNAL_SECRET: "cron-secret", TOKEN_ENCRYPTION_KEY: keyHex, GATEWAY_APP_BUCKETS: "4", GATEWAY_CONTROL: poolDo.ns };
    const nowMs = Date.UTC(2026, 10, 28, 2, 0, 0);

    // A read that answers none would go out as a complete empty list, disconnecting every own app's bot.
    const empty = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: nowMs }, env, undefined, { db, now: () => nowMs });
    assert.equal(empty.appPoolsReconciled, 0);
    assert.ok(empty.errors.some((e) => e.startsWith("load_byo_apps: Postgres listed no ready own apps")), empty.errors.join("; "));
    assert.deepEqual(poolDo.calls.filter((c) => c.path === "/reconcile"), []);

    // The pull route fails as it does on a database error (the Worker answers 500), so the pool's pull changes nothing.
    await assert.rejects(
      handleWorkerRequest(
        new Request("https://internal/_internal/gateway/apps?pool=0&poolCount=4", { headers: { "x-internal-secret": "cron-secret" } }),
        env,
        undefined,
        { db },
      ),
      /Postgres listed no ready own apps/,
    );
  });

  it("clears the refused intent's flags on intent_refused and forwards a fresh reconnect to a shared shard", async (t) => {
    t.mock.method(console, "error", () => {});
    const writes: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("update discord_apps")) writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    });
    const sharedDo = makeMockDoNamespace(async (_name, req) => {
      const body = (await req.json()) as { fresh?: boolean };
      return new Response(JSON.stringify({ ok: body.fresh === true, status: { state: body.fresh ? "reconnecting" : "fatal" } }), {
        status: body.fresh ? 200 : 409,
      });
    });
    const env: WorkerEnv = { INTERNAL_SECRET: "s", SHARED_SHARD_COUNT: "1", GATEWAY_CONTROL: sharedDo.ns };
    const headers = { "content-type": "application/json", "x-internal-secret": "s" };

    const refused = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/app-status", {
        method: "POST",
        headers,
        body: JSON.stringify({
          event: "intent_refused",
          applicationId: "100000000000000001",
          generation: 2,
          refusedIntent: "GUILD_PRESENCES",
          previousIntents: 0,
          nextIntents: 0,
          code: 4014,
        }),
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(refused.status, 200);
    assert.equal(writes.length, 1);
    assert.match(writes[0]!.sql, /set flags = coalesce\(flags, 0\) & ~\(\$3::int\)/);
    // GATEWAY_PRESENCE (1 << 12) and GATEWAY_PRESENCE_LIMITED (1 << 13): what makes `appIntents` ask for presences.
    assert.deepEqual(writes[0]!.params, ["100000000000000001", "Refused intent GUILD_PRESENCES (4014)", (1 << 12) | (1 << 13)]);

    const plain = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/shared/reconnect", {
        method: "POST",
        headers,
        body: JSON.stringify({ shardId: 0 }),
      }),
      env,
    );
    assert.equal(plain.status, 409);
    const fresh = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/shared/reconnect", {
        method: "POST",
        headers,
        body: JSON.stringify({ shardId: 0, fresh: true }),
      }),
      env,
    );
    assert.equal(fresh.status, 200);
    assert.deepEqual((await fresh.json()) as unknown, { name: "shared-shard-0", ok: true, status: { state: "reconnecting" } });
    assert.deepEqual(
      sharedDo.calls.map((c) => [c.name, c.path, c.body]),
      [
        ["shared-shard-0", "/reconnect", { fresh: false }],
        ["shared-shard-0", "/reconnect", { fresh: true }],
      ],
    );
    const denied = await handleWorkerRequest(
      new Request("https://internal/_internal/gateway/shared/reconnect", { method: "POST", body: "{}" }),
      env,
    );
    assert.equal(denied.status, 403);
  });

  it("app-status records an app's gateway state on its record and the shared shard's closes as ops events", async (t) => {
    t.mock.method(console, "error", () => {});
    const writes: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("update discord_apps") || sql.startsWith("insert into ops_events")) writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    });
    const env: WorkerEnv = { INTERNAL_SECRET: "s", TOKEN_ENCRYPTION_KEY: "a".repeat(64), DISCORD_APPLICATION_ID: "123456789012345678", DISCORD_TOKEN: "t" };
    const headers = { "content-type": "application/json", "x-internal-secret": "s" };
    const post = (body: unknown) =>
      handleWorkerRequest(new Request("https://internal/_internal/gateway/app-status", { method: "POST", headers, body: JSON.stringify(body) }), env, undefined, { db });

    // An app's pool says it reconnected: DiscordApps.setGateway (gateway_state, since on change) and one app_gateway event.
    const gateway = await post({ event: "gateway", applicationId: "100000000000000001", generation: 2, state: "reconnecting", detail: "Discord closed the connection (1006)" });
    assert.equal(gateway.status, 200);
    assert.equal(writes.length, 2);
    assert.match(writes[0]!.sql, /update discord_apps set gateway_detail = \$4/);
    assert.deepEqual(writes[0]!.params, ["100000000000000001", 2, "reconnecting", "Discord closed the connection (1006)"]);
    assert.equal(writes[1]!.params?.[0], "app_gateway");
    assert.equal(writes[1]!.params?.[1], "100000000000000001");
    assert.deepEqual(JSON.parse(writes[1]!.params?.[2] as string), { state: "reconnecting", detail: "Discord closed the connection (1006)" });
    assert.equal((await post({ event: "gateway", applicationId: "100000000000000001", generation: 2, state: "nope" })).status, 400);

    // The shared shard's own health: the ops events the watcher's shared-gateway check reads.
    writes.length = 0;
    assert.equal((await post({ event: "shared", kind: "closed", shardId: 0, totalShards: 1, code: 1006 })).status, 200);
    assert.equal((await post({ event: "shared", kind: "fatal", shardId: 0, totalShards: 1, code: 4004, intents: 513 })).status, 200);
    assert.equal((await post({ event: "shared", kind: "stalled", shardId: 0, totalShards: 1 })).status, 200);
    assert.deepEqual(
      writes.map((w) => [w.params?.[0], w.params?.[1], JSON.parse(w.params?.[2] as string), w.params?.[3]]),
      [
        ["gateway_closed", "shared", { shard: 0, code: 1006 }, "cf-worker"],
        ["gateway_fatal", "shared", { shard: 0, code: 4004, intents: 513 }, "cf-worker"],
        ["gateway_stalled", "shared", { shard: 0 }, "cf-worker"],
      ],
    );
    assert.equal((await post({ event: "shared", kind: "closed" })).status, 400);
  });

  it("scheduled() wakes shared GatewayControlDO shards, reconciles app buckets with unsealed BYO tokens, and triggers due schedules", async () => {
    const keyHex = "a".repeat(64);
    const vault = new WorkerAesTokenVault(keyHex);
    const sealedToken = await vault.seal("100000000000000001", "byo-bot-secret-token");

    const sharedDo = makeMockDoNamespace(async () => new Response(JSON.stringify({ ok: true })));
    const poolDo = makeMockDoNamespace(async () => new Response(JSON.stringify({ ok: true })));

    const nowMs = Date.UTC(2026, 10, 26, 2, 0, 0);
    const dueNextAt = new Date(nowMs - 5_000);
    const dispatchedEvents: Array<{ bot: string; kind: string; key: string; guild?: string | null; data?: unknown }> = [];
    let schedulesClaimed = false;

    const db = makeMockDb((sql) => {
      if (sql.includes("from discord_apps")) {
        return {
          rows: [
            {
              application_id: "100000000000000001",
              bot_user_id: "200000000000000001",
              name: "MyBYOBot",
              owner: "user-1",
              flags: 0,
              token: sealedToken,
              token_generation: 3,
              activity: "Watching servers",
              presence_status: "online",
              activity_type: "watching",
              activity_url: null,
              reads_presence: false,
            },
          ],
        };
      }
      if (sql.includes("from bot_schedules")) {
        if (schedulesClaimed) return { rows: [] };
        schedulesClaimed = true;
        return {
          rows: [
            {
              bot: "bot-cron-1",
              name: "daily-ping",
              source: "manifest",
              cron: "*/5 * * * *",
              interval_ms: null,
              next_at: dueNextAt,
              data: { msg: "hello" },
              guild: "999888777666555444",
              scope: "bot",
              fire_at: null,
              attempts: 0,
              taken_at: null,
              app_status: null,
              paused: false,
            },
          ],
        };
      }
      if (sql.includes("update bot_schedules")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("insert into event_inbox")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "cron-secret",
      TOKEN_ENCRYPTION_KEY: keyHex,
      SHARED_SHARD_COUNT: "2",
      GATEWAY_APP_BUCKETS: "4",
      GATEWAY_CONTROL: sharedDo.ns,
    };

    const { ctx, promises } = makeMockCtx();
    const summary = await runWorkerScheduled(
      { cron: "* * * * *", scheduledTime: nowMs },
      env,
      ctx,
      {
        db,
        now: () => nowMs,
        onDispatchEvent: async (ev, key) => {
          dispatchedEvents.push({ bot: ev.bot, kind: ev.kind, key });
        },
      },
    );
    await Promise.all(promises);

    assert.equal(summary.sharedShardsWoken, 2);
    assert.equal(summary.appPoolsReconciled, 4);
    assert.equal(summary.byoAppsPartitioned, 1);
    assert.equal(summary.schedulesTriggered, 1);
    assert.deepEqual(summary.errors, []);

    assert.deepEqual(
      sharedDo.calls.filter((c) => c.name.startsWith("shared-shard-")).map((c) => [c.name, c.path]),
      [
        ["shared-shard-0", "/start"],
        ["shared-shard-1", "/start"],
      ],
    );

    // 100000000000000001n % 4n === 1n -> lands in app-bucket-1 with decrypted token!
    const pool1Call = sharedDo.calls.find((c) => c.name === "app-bucket-1");
    assert.ok(pool1Call);
    const apps = (pool1Call.body as { apps: Array<{ applicationId: string; token: string }> }).apps;
    assert.equal(apps.length, 1);
    assert.equal(apps[0]!.applicationId, "100000000000000001");
    assert.equal(apps[0]!.token, "byo-bot-secret-token");

    assert.equal(dispatchedEvents.length, 1);
    assert.equal(dispatchedEvents[0]!.bot, "bot-cron-1");
    assert.equal(dispatchedEvents[0]!.kind, "schedule");
  });

  it("scheduled() starts every shard as i of SHARED_SHARD_COUNT and writes gateway_fatal for a shard Discord closed fatally", async (t) => {
    const at = Date.UTC(2026, 10, 28, 2, 17);
    // opsEvent's per-minute limit uses Date.now().
    t.mock.method(Date, "now", () => at);
    // A fatal shard refuses the start (409) with its persisted close; a started one's status carries none that counts.
    const sharedDo = makeMockDoNamespace(async (name) => name === "shared-shard-1"
      ? Response.json({ ok: false, error: "fatal", status: { fatal: { code: 4011, at, shard: "1/3" } } }, { status: 409 })
      : Response.json({ ok: true, status: { fatal: name === "shared-shard-2" ? { code: 4011, at, shard: "2/1" } : null } }));
    const inserts: Array<{ sql: string; params: unknown[] }> = [];
    const db = makeMockDb((sql, params = []) => {
      if (sql.includes("insert into ops_events")) inserts.push({ sql, params });
      return { rows: [] };
    });
    const env = { INTERNAL_SECRET: "cron-secret", SHARED_SHARD_COUNT: "3", GATEWAY_CONTROL: sharedDo.ns };
    const { ctx, promises } = makeMockCtx();
    const summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: at }, env, ctx, { db });
    await Promise.all(promises);

    assert.equal(summary.sharedShardsWoken, 2);
    assert.equal(sharedDo.calls.length, 3);
    for (const shardId of [0, 1, 2]) {
      const name = `shared-shard-${shardId}`;
      assert.deepEqual(sharedDo.calls.find(call => call.name === name), {
        name, method: "POST", path: "/start", body: { shardId, totalShards: 3 },
      });
    }
    assert.equal(inserts.length, 1);
    const [kind, subject, detail, node] = inserts[0]!.params;
    assert.equal(kind, "gateway_fatal");
    assert.equal(subject, "shared");
    assert.equal(node, "cf-worker");
    assert.deepEqual(JSON.parse(String(detail)), { shard: 1, total: 3, code: 4011, since: new Date(at).toISOString(), reason: "sharding_required" });
    assert.ok(summary.errors.some((e) => /^shared-shard-1: fatal close 4011 .*raise SHARED_SHARD_COUNT/.test(e)));
  });

  it("voice joins on camelBot go to the guild's shard", async () => {
    const sharedDo = makeMockDoNamespace(async () => Response.json({ ok: true }));
    const env = { SHARED_SHARD_COUNT: "3", GATEWAY_CONTROL: sharedDo.ns };
    const gatewayCount = configuredShardCount(env);
    assert.ok(gatewayCount === 3, "the shared gateway reads the same three-shard configuration as voice");
    const APP = "500000000000000001";
    const channel = "900000000000000001";
    for (const guild of [String((5n << 22n) | 7n), String((4n << 22n) | 1n)]) {
      assert.equal(await sendGatewayVoiceState(env, APP, APP, guild, channel, true), true);
      assert.deepEqual(sharedDo.calls.at(-1), {
        name: `shared-shard-${(BigInt(guild) >> 22n) % BigInt(gatewayCount)}`, method: "POST", path: "/command",
        body: { op: 4, d: { guild_id: guild, channel_id: channel, self_mute: false, self_deaf: false } },
      });
    }
    assert.equal(sharedDo.calls.length, 2);
    assert.notEqual(sharedDo.calls[0]!.name, sharedDo.calls[1]!.name);
  });

  it("OPS_TOKEN only reads the operator API on Workers: every write is refused before any handler runs", async () => {
    const queries: string[] = [];
    const db = makeMockDb((sql) => { queries.push(sql); return { rows: [] }; });
    const env: WorkerEnv = { OPS_TOKEN: "ops-secret", SESSION_SECRET: "test-session-secret-0123456789abcdef", PUBLIC_URL: "https://bots.camelai.com" };
    for (const path of ["reply", "budget", "ban", "repair/sources", "repair/migrations", "reward/code/new", "dms/pause", "scan-account", "gateways/shared/reconnect"]) {
      const res = await handleWorkerRequest(new Request(`https://bots.camelai.com/ops/${path}`, {
        method: "POST", headers: { authorization: "Bearer ops-secret", "content-type": "application/json" }, body: "{}",
      }), env, undefined, { db });
      assert.ok(res.status === 401 || res.status === 404, `${path}: ${res.status}`);
    }
    assert.ok(!queries.some(sql => /insert|update|delete/i.test(sql)), queries.join("\n"));
  });

  it("pure-Workers build & typecheck API works with zero native esbuild / child_process", async () => {
    const env: WorkerEnv = { OPS_TOKEN: "ops-secret" };

    const tcRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/api/build/typecheck", {
        method: "POST",
        headers: { authorization: "Bearer ops-secret", "content-type": "application/json" },
        body: JSON.stringify({
          files: {
            "bot.ts": 'import type { Bot } from "camel-bots";\nconst x: number = 42;\nexport default { x };',
          },
        }),
      }),
      env,
    );
    assert.equal(tcRes.status, 200);
    const tcBody = (await tcRes.json()) as { ok: boolean; problems: unknown[] };
    assert.equal(tcBody.ok, true);
    assert.deepEqual(tcBody.problems, []);

    const bundleRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/api/build/bundle", {
        method: "POST",
        headers: { authorization: "Bearer ops-secret", "content-type": "application/json" },
        body: JSON.stringify({
          files: {
            "bot.ts": 'export const greeting: string = "hello pure workers";',
          },
          entry: "bot.ts",
        }),
      }),
      env,
    );
    assert.equal(bundleRes.status, 200);
    const bundleBody = (await bundleRes.json()) as { ok: boolean; script: string };
    assert.equal(bundleBody.ok, true);
    assert.ok(bundleBody.script.includes("hello pure workers"));
  });

  it("mounts real createApi routes (/api/me, /api/bots, /auth/discord) with session auth", async () => {
    const insertedStates: unknown[][] = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("insert into oauth_states")) {
        insertedStates.push(params ?? []);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("from sessions")) {
        return {
          rows: [
            {
              id: "sess-test-1",
              user_id: "user-123",
              name: "Alice",
              avatar_url: null,
              expires_at: new Date(Date.now() + 3600_000),
              banned_at: null,
            },
          ],
        };
      }
      if (sql.includes("from app_bots")) {
        return { rows: [] };
      }
      if (sql.includes("from bot_editors")) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    const env: WorkerEnv = {
      PUBLIC_URL: "https://bots.camelai.com",
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_CLIENT_SECRET: "test-discord-client-secret",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      DISCORD_TOKEN: "test-discord-token",
    };

    // 1. Unauthenticated GET /api/me -> real createApi 401 unauthenticated
    const unauthMe = await handleWorkerRequest(
      new Request("https://bots.camelai.com/api/me"),
      env,
      undefined,
      { db },
    );
    assert.equal(unauthMe.status, 401);
    const unauthMeBody = (await unauthMe.json()) as { error: { code: string; message: string } };
    assert.equal(unauthMeBody.error.code, "unauthenticated");

    // 2. Unauthenticated GET /api/bots -> real createApi 401 not_signed_in
    const unauthBots = await handleWorkerRequest(
      new Request("https://bots.camelai.com/api/bots"),
      env,
      undefined,
      { db },
    );
    assert.equal(unauthBots.status, 401);

    // 3. Authenticated GET /api/bots with signed session cookie -> 200 { bots: [] }
    const node = createWorkerNode(env, { db });
    assert.ok(node.auth, "WorkerNode must wire real Auth");
    assert.ok(node.bots, "WorkerNode must wire real Bots");
    assert.ok(node.api, "WorkerNode must wire real createApi");
    const signedCookie = `${SESSION_COOKIE}=${node.auth.seal("sess-test-1")}`;
    await node.close();

    const authBots = await handleWorkerRequest(
      new Request("https://bots.camelai.com/api/bots", {
        headers: { cookie: signedCookie },
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(authBots.status, 200);
    const botsBody = (await authBots.json()) as unknown[];
    assert.ok(Array.isArray(botsBody));

    // 4. GET /auth/discord -> real Discord OAuth PKCE redirect (302)
    const oauthStart = await handleWorkerRequest(
      new Request("https://bots.camelai.com/auth/discord"),
      env,
      undefined,
      { db },
    );
    assert.equal(oauthStart.status, 302);
    const location = oauthStart.headers.get("location") ?? "";
    assert.ok(location.startsWith("https://discord.com/oauth2/authorize?"), `unexpected location: ${location}`);
    assert.ok(location.includes("code_challenge_method=S256"));
    assert.equal(insertedStates.length, 1);
  });

  it("MCP_OAUTH_SECRET keys OAuth clients, so SESSION_SECRET can change without ending MCP connections", async () => {
    const db = makeMockDb(() => ({ rows: [] }));
    const base: WorkerEnv = { PUBLIC_URL: "https://bots.camelai.com", DISCORD_APPLICATION_ID: "123456789012345678", DISCORD_CLIENT_SECRET: "test-discord-client-secret", DISCORD_TOKEN: "test-discord-token" };
    const before: WorkerEnv = { ...base, SESSION_SECRET: "old-session-secret-0123456789abcdef" };
    const register = await handleWorkerRequest(new Request("https://bots.camelai.com/oauth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "test", redirect_uris: ["https://client.test/cb"], token_endpoint_auth_method: "client_secret_post" }),
    }), before, undefined, { db });
    assert.equal(register.status, 201);
    const { client_id, client_secret } = (await register.json()) as { client_id: string; client_secret: string };
    const refresh = (env: WorkerEnv) => handleWorkerRequest(new Request("https://bots.camelai.com/oauth/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "cbr_unknown", client_id, client_secret }),
    }), env, undefined, { db });
    const error = async (env: WorkerEnv) => ((await (await refresh(env)).json()) as { error: string }).error;
    const rotated = { ...base, SESSION_SECRET: "new-session-secret-0123456789abcdef" };
    assert.equal(await error(before), "invalid_grant", "the client authenticates; only the token is unknown");
    assert.equal(await error(rotated), "invalid_client", "a new SESSION_SECRET alone ends the client");
    assert.equal(await error({ ...rotated, MCP_OAUTH_SECRET: before.SESSION_SECRET }), "invalid_grant", "MCP_OAUTH_SECRET keeps it");
  });

  it("GET /api/me says camelBot's Activity is on from the first request, and later requests don't ask Discord again", async (t) => {
    const db = makeMockDb((sql) => {
      if (sql.includes("from sessions")) {
        return { rows: [{ id: "sess-test-1", user_id: "user-123", name: "Alice", avatar_url: null, expires_at: new Date(Date.now() + 3600_000), banned_at: null }] };
      }
      return { rows: [] };
    });
    const env: WorkerEnv = {
      PUBLIC_URL: "https://bots.camelai.com",
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_CLIENT_SECRET: "test-discord-client-secret",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      DISCORD_TOKEN: "test-discord-token",
      DISCORD_API_BASE: "https://discord.test/api/v10",
    };
    let commandReads = 0;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://discord.test/api/v10/applications/123456789012345678/commands")) {
        commandReads++;
        return new Response(JSON.stringify([{ id: "1", type: 4, name: "launch" }]), { headers: { "content-type": "application/json" } });
      }
      return realFetch(input, init);
    });
    const activityState = {};
    const node = createWorkerNode(env, { db, activityState });
    const cookie = `${SESSION_COOKIE}=${node.auth!.seal("sess-test-1")}`;
    await node.close();

    // Each request makes its own node, as production does.
    for (let i = 0; i < 2; i++) {
      const res = await handleWorkerRequest(new Request("https://bots.camelai.com/api/me", { headers: { cookie } }), env, undefined, { db, activityState });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { sharedActivity: boolean }).sharedActivity, true);
    }
    assert.equal(commandReads, 1);
  });

  it("gives bots ctx.discord.getPresence, read from the app gateway pool holding the own app's connection", async () => {
    const pools = makeMockDoNamespace(async (_name, req) => {
      const { applicationId, user } = (await req.json()) as { applicationId: string; user: string };
      if (applicationId === "100000000000000002") return Response.json({ notHere: true });
      if (user === "300000000000000009") return Response.json({ ok: false, error: "Discord didn't say that member's presence in time; try again" });
      return Response.json({ ok: true, presence: { status: "idle", activities: [] } });
    });
    const env: WorkerEnv = { GATEWAY_CONTROL: pools.ns, GATEWAY_APP_BUCKETS: "4", INTERNAL_SECRET: "pool-secret" };
    const read = poolPresenceReader(env, "123456789012345678");

    assert.deepEqual(await read("100000000000000001", "400000000000000001", "300000000000000001"), { status: "idle", activities: [] });
    // 100000000000000001 % 4 === 1: the bucket holding that app's connection.
    assert.deepEqual(pools.calls.map((call) => [call.name, call.path, (call.body as { guild: string }).guild]), [["app-bucket-1", "/presence/read", "400000000000000001"]]);
    await assert.rejects(read("100000000000000001", "400000000000000001", "300000000000000009"), (error: Error) => error instanceof HostError && /in time/.test(error.message));
    await assert.rejects(read("100000000000000002", "400000000000000001", "300000000000000001"), (error: Error) => error instanceof HostError && /reconnecting/.test(error.message));
    await assert.rejects(read("123456789012345678", "400000000000000001", "300000000000000001"), (error: Error) => error instanceof HostError && /shared app/.test(error.message));
    assert.equal(pools.calls.length, 3, "the shared app's read never reaches a pool");

    // Wired into the Dispatcher's Discord host options.
    const node = createWorkerNode({ ...env, WORKERD: { fetch: async () => new Response("{}") } }, { db: makeMockDb(() => ({ rows: [] })) });
    try {
      const discord = (node.dispatcher as unknown as { options: { discord: { presence?: unknown } } } | undefined)?.options.discord;
      assert.equal(typeof discord?.presence, "function");
    } finally {
      await node.close();
    }
  });

  it("counts a bot's DM, @everyone, create and other Discord caps across requests, not from zero in each", async () => {
    type Limiter = { limit: number; tryTake(bot: string): boolean };
    const names = ["limiter", "createLimiter", "moderationLimiter", "deleteLimiter", "dmLimiter", "joinLimiter", "pingLimiter"] as const;
    const limitersOf = async () => {
      const node = createWorkerNode({ WORKERD: { fetch: async () => new Response("{}") } }, { db: makeMockDb(() => ({ rows: [] })) });
      await node.close();
      return (node.dispatcher as unknown as { options: { discord: Record<(typeof names)[number], Limiter> } }).options.discord;
    };
    // Two requests, each with its own node.
    const [first, second] = [await limitersOf(), await limitersOf()];
    for (const name of names) {
      const bot = `caps-test-${name}`;
      for (let i = 0; i < first[name].limit; i++) assert.equal(first[name].tryTake(bot), true, name);
      assert.equal(second[name].tryTake(bot), false, `${name}: the next request's event finds the cap full`);
    }
  });

  it("mounts real opsHandler routes (/ops/storage, /ops/bans) alongside Workers-native /ops/workerd", async () => {
    const db = makeMockDb((sql) => {
      if (sql.includes("from bans")) return { rows: [] };
      return { rows: [] };
    });

    const env: WorkerEnv = {
      OPS_TOKEN: "ops-secret-456",
      PUBLIC_URL: "https://bots.camelai.com",
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_TOKEN: "test-token",
      WORKERD: {
        async fetch() {
          return new Response(JSON.stringify({ ok: true, runtime: "workerd-do" }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    };

    // Real opsHandler: GET /ops/storage/status -> reports WorkerdBotStore status
    const storageRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/ops/storage/status", {
        headers: { authorization: "Bearer ops-secret-456" },
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(storageRes.status, 200);
    const storageBody = (await storageRes.json()) as { backend: string; shards: number };
    assert.equal(storageBody.backend, "workerd");
    assert.equal(storageBody.shards, 0);

    // Real opsHandler: GET /ops/bans -> returns bans report
    const bansRes = await handleWorkerRequest(
      new Request("https://bots.camelai.com/ops/bans", {
        headers: { authorization: "Bearer ops-secret-456" },
      }),
      env,
      undefined,
      { db },
    );
    assert.equal(bansRes.status, 200);
    const bansBody = (await bansRes.json()) as { users: unknown[]; bots: unknown[]; history: unknown[] };
    assert.ok(Array.isArray(bansBody.users));
    assert.ok(Array.isArray(bansBody.bots));
    assert.ok(Array.isArray(bansBody.history));
  });

  it("executes bot events through real Dispatcher + runEvent host RPC callbacks and pure-Workers image renderer", async () => {
    const sqlExecCalls: Array<{ sql: string; params: unknown[] }> = [];
    const recordedEvents: unknown[][] = [];
    let rpcPngHeader: number[] = [];

    const db = makeMockDb((sql, params) => {
      if (sql.includes("from bot_releases") || sql.includes("from bot_versions")) {
        return {
          rows: [
            {
              bot: "bot-real-1",
              version: 1,
              script: "var __bot = { default: { async schedule(event, ctx) {} } };",
              source_map: null,
              blob_key: null,
              manifest: {},
              handlers: ["schedule"],
              paused: false,
            },
          ],
        };
      }
      if (sql.includes("from discord_bots")) {
        return {
          rows: [
            {
              bot: "bot-real-1",
              name: "RealBot",
              description: null,
              prefix: null,
              app: null,
            },
          ],
        };
      }
      if (sql.includes("from app_bots")) {
        return {
          rows: [{ owner: "owner-1", paused: false, banned_at: null, bot: "bot-real-1" }],
        };
      }
      if (sql.includes("insert into bot_events")) {
        recordedEvents.push(params ?? []);
        return { rows: [{ id: 101, at: new Date() }], rowCount: 1 };
      }
      return { rows: [] };
    });

    const mockSql = {
      async query() {
        return [];
      },
      async exec(sql: string, params: unknown[] = []) {
        sqlExecCalls.push({ sql, params });
        return { changes: 1, lastInsertRowid: 1 };
      },
      async batch() {
        return [];
      },
      async begin() {
        return 1;
      },
      async commit() {},
      async rollback() {},
    };

    const mockBotDb = {
      bot: "bot-real-1",
      queued: 0,
      backlog: 0,
      pages: 0,
      waitingIn: () => 0,
      async beginEvent() {},
      async commitEvent() {
        return { seq: 1, wrote: true };
      },
      abortEvent() {},
      async migrate() {},
      async delivered() {
        return false;
      },
      async pageCall() {
        return null;
      },
      async exportTo() {},
      async close() {},
      async get() {
        return null;
      },
      async set() {},
      async delete() {},
      async list() {
        return [];
      },
      sql: mockSql,
      ...mockSql,
    } as unknown as BotDatabaseLike;

    const mockStore: BotStoreLike = {
      async open() {
        return mockBotDb;
      },
      async release() {},
      async destroy() {},
      async close() {},
    };

    // Mock CodeExecutor simulating BotShardDO invoking host RPC callbacks (`sql_exec` + `file_put` + `images_encode_png`).
    let execCalled = false;
    const mockPool: CodeExecutor = {
      open(): Guest {
        let onMsg: ((msg: WireMessage) => void) | undefined;
        let onClose: ((reason: string) => void) | undefined;
        let runId = "";
        return {
          dispatched: true,
          listen(msgCb, closeCb) {
            onMsg = msgCb;
            onClose = closeCb;
          },
          send(message: WireMessage) {
            if (message.type === "request" && message.method === "execute") {
              execCalled = true;
              runId = message.id;
              // 1. Guest calls host RPC `sql_exec`
              queueMicrotask(() => {
                onMsg?.({
                  type: "request",
                  id: "rpc-sql-1",
                  method: "tool",
                  params: {
                    name: "sql_exec",
                    args: { sql: "insert into kv (k, v) values (?, ?)", params: ["greeting", "from-dispatcher"] },
                  },
                });
              });
            } else if (message.type === "response" && message.id === "rpc-sql-1") {
              // 2. Guest uploads 1x1 RGBA buffer via `file_put`
              queueMicrotask(() => {
                onMsg?.({
                  type: "request",
                  id: "rpc-put-1",
                  method: "tool",
                  params: {
                    name: "file_put",
                    args: {
                      name: "rgba",
                      contentType: "application/octet-stream",
                      data: Buffer.from([255, 0, 0, 255]).toString("base64"),
                      done: true,
                    },
                  },
                });
              });
            } else if (message.type === "response" && message.id === "rpc-put-1") {
              const putResult = JSON.parse(String(message.result ?? "null")) as string | { handle?: string };
              const handle = typeof putResult === "string" ? putResult : putResult?.handle;
              // 3. Guest calls host RPC `images_encode_png` (routed through pure-Workers `registerImageRenderer`!)
              queueMicrotask(() => {
                onMsg?.({
                  type: "request",
                  id: "rpc-png-1",
                  method: "tool",
                  params: {
                    name: "images_encode_png",
                    args: { handle, width: 1, height: 1 },
                  },
                });
              });
            } else if (message.type === "response" && message.id === "rpc-png-1") {
              // 4. Guest finishes successfully
              const encoded = JSON.parse(String(message.result ?? "{}")) as { width?: number; height?: number; contentType?: string };
              if (encoded.contentType === "image/png") {
                rpcPngHeader = [encoded.width ?? 0, encoded.height ?? 0];
              }
              queueMicrotask(() => {
                onMsg?.({
                  type: "response",
                  id: runId,
                  result: {
                    output: [JSON.stringify({ ok: true, handled: true })],
                    truncated: false,
                    returned: { index: 0, json: true, truncated: false },
                    cpuMs: 2,
                  },
                });
              });
            }
          },
          end() {
            onClose?.("ended");
          },
        };
      },
    };

    const env: WorkerEnv = {
      PUBLIC_URL: "https://bots.camelai.com",
      DISCORD_APPLICATION_ID: "123456789012345678",
      DISCORD_TOKEN: "test-token",
      INTERNAL_SECRET: "int-secret",
    };

    const node = createWorkerNode(env, { db, pool: mockPool, store: mockStore });
    assert.ok(node.dispatcher, "WorkerNode must wire real Dispatcher when store is present");

    await node.dispatchEvent(
      {
        kind: "schedule",
        bot: "bot-real-1",
        guild: null,
        channel: null,
        user: null,
        name: "tick",
        at: Date.now(),
        scheduledAt: Date.now(),
        firedAt: Date.now(),
        delivery: "sched:bot-real-1:tick:1",
      },
      "sched:bot-real-1:tick:1",
    );

    assert.equal(execCalled, true, "real Dispatcher must execute event on CodeExecutor pool");
    assert.equal(sqlExecCalls.length, 1, "Dispatcher host RPC sql_exec must persist to BotStore");
    assert.deepEqual(sqlExecCalls[0]!.params, ["greeting", "from-dispatcher"]);
    assert.deepEqual(rpcPngHeader, [1, 1], "Dispatcher host RPC images_encode_png must use pure-Workers PNG encoder");
    assert.ok(recordedEvents.length >= 1, "Dispatcher must record bot_events row");

    // Direct pure-Workers `encodeRgbaToPng` verification (zero sharp):
    const png = await encodeRgbaToPng(new Uint8Array([0, 128, 255, 255]), 1, 1);
    assert.equal(png.width, 1);
    assert.equal(png.height, 1);
    assert.deepEqual([...png.data.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    await node.close();
  });

  it("proxies Dispatcher voice RPCs to VOICE_SERVICE with x-internal-secret and x-voice-guild-id", async () => {
    const calls: Array<{ url: string; secret: string | null; guild: string | null; body: unknown }> = [];
    const env: WorkerEnv = {
      INTERNAL_SECRET: "voice-secret-99",
      VOICE_SERVICE: {
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          calls.push({
            url: req.url,
            secret: req.headers.get("x-internal-secret"),
            guild: req.headers.get("x-voice-guild-id"),
            body: await req.json(),
          });
          return new Response(JSON.stringify({ result: { queued: 1 } }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    };

    const node = createWorkerNode(env);
    assert.ok(node.voice, "WorkerNode must wire voice proxy when VOICE_SERVICE is bound");
    const res = await node.voice.say("bot-v1", "987654321098765432", "Hello voice!");
    assert.deepEqual(res, { queued: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://voice.internal/voice/v2/rpc");
    assert.equal(calls[0]!.secret, "voice-secret-99");
    assert.equal(calls[0]!.guild, "987654321098765432");
    assert.deepEqual((calls[0]!.body as { command: { op: string; text: string } }).command.op, "say");
    await node.close();
  });

  it("wrapFetchForWorkers translates redirect:'error' to redirect:'manual' and rejects 3xx redirects", async () => {
    const seenRedirects: Array<string | undefined> = [];
    const baseFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenRedirects.push(init?.redirect ?? (input instanceof Request ? input.redirect : undefined));
      if (url.includes("/redir")) {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
      }
      return new Response("ok", { status: 200 });
    };

    const safeFetch = wrapFetchForWorkers(baseFetch);
    const res = await safeFetch("https://api.example/ok", { redirect: "error" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    assert.equal(seenRedirects[0], "manual");

    await assert.rejects(
      () => safeFetch("https://api.example/redir", { redirect: "error" }),
      (err: unknown) => err instanceof TypeError && /Unexpected redirect \(302\)/.test(err.message),
    );
    assert.equal(seenRedirects[1], "manual");
  });

  it("routes run.camelai.com fetches inside handleWorkerRequest through CAMELRUN_V2 and CAMELRUN_INGRESS service bindings", async () => {
    const v2Calls: Array<{ url: string; redirect?: string }> = [];
    const ingressCalls: Array<{ url: string }> = [];

    const env: WorkerEnv = {
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_V2: {
        async fetch(input, init) {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          v2Calls.push({ url, redirect: init?.redirect });
          return new Response(JSON.stringify({ ok: true, via: "v2" }), { status: 200 });
        },
      },
      CAMELRUN_INGRESS: {
        async fetch(input) {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          ingressCalls.push({ url });
          return new Response(JSON.stringify({ ok: true, via: "ingress" }), { status: 200 });
        },
      },
      ASSETS: {
        async fetch() {
          const r1 = await globalThis.fetch("https://run.camelai.com/v2/agents/test", { redirect: "error" });
          const r2 = await globalThis.fetch("https://run.camelai.com/healthz");
          return new Response(JSON.stringify({ a: await r1.json(), b: await r2.json() }), { status: 200 });
        },
      },
    };

    const res = await handleWorkerRequest(new Request("https://bots.camelai.com/test-camelrun-routing"), env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { a: { via: string }; b: { via: string } };
    assert.equal(body.a.via, "v2");
    assert.equal(body.b.via, "ingress");
    assert.deepEqual(v2Calls, [{ url: "https://run.camelai.com/v2/agents/test", redirect: "manual" }]);
    assert.deepEqual(ingressCalls, [{ url: "https://run.camelai.com/healthz" }]);

    // Also verify SSE streaming responses retain env Service Binding routing after handleWorkerRequest returns:
    const envWithSse: WorkerEnv = {
      ...env,
      ASSETS: {
        async fetch() {
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const r = await globalThis.fetch("https://run.camelai.com/v2/agents/sse-test", { redirect: "error" });
              controller.enqueue(new TextEncoder().encode(`data: ${await r.text()}\n\n`));
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        },
      },
    };
    const sseRes = await handleWorkerRequest(new Request("https://bots.camelai.com/sse-test"), envWithSse);
    // Read after handleWorkerRequest has returned (via createEnvFetch directly too):
    const { createEnvFetch } = await import("../cloudflare-worker/src/index.ts");
    const directRes = await createEnvFetch(env)("https://run.camelai.com/v2/agents/direct-sse", { redirect: "error" });
    assert.equal(directRes.status, 200);
    assert.deepEqual(await directRes.json(), { ok: true, via: "v2" });
    await sseRes.body?.cancel();
  });

  it("Outbound Web Fetch transport enforces SSRF blocking, redirect:'manual', and size caps without node:http lookup", async () => {
    const { Outbound } = await import("../src/app/outbound.ts");
    const calls: Array<{ url: string; redirect?: string }> = [];
    const outbound = new Outbound({
      resolve: async (host) =>
        host === "private.test"
          ? [{ address: "10.0.0.1", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }],
      maxResponseBytes: 32,
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, redirect: init?.redirect });
        if (url.includes("/big")) {
          return new Response("x".repeat(64), { status: 200, headers: { "content-type": "text/plain" } });
        }
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const ok = await outbound.fetch("bot-1", "https://api.example.com/data");
    assert.equal(ok.status, 200);
    assert.equal(ok.body, '{"ok":true}');
    assert.deepEqual(calls[0], { url: "https://api.example.com/data", redirect: "manual" });

    await assert.rejects(() => outbound.fetch("bot-1", "https://private.test/secret"), /private, local or reserved/);
    await assert.rejects(() => outbound.fetch("bot-1", "https://api.example.com/big"), /over 32 bytes/);
    assert.equal(calls.length, 2, "SSRF-blocked host must never reach fetch()");
  });

  it("handleGatewayDispatch skips VOICE_SERVICE forwarding when voice_calls has no active row, and forwards when active", async () => {
    const voiceForwards: Array<{ url: string; body: unknown; guild: string | null }> = [];
    let hasActiveVoiceCall = false;

    const fakeDb = {
      async query(sql: string) {
        if (sql.includes("from voice_calls")) {
          return { rows: hasActiveVoiceCall ? [{ "?column?": 1 }] : [], rowCount: hasActiveVoiceCall ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    };

    const env: WorkerEnv = {
      INTERNAL_SECRET: "gw-voice-sec",
      DISCORD_APPLICATION_ID: "111111111111111111",
      VOICE_SERVICE: {
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          voiceForwards.push({
            url: req.url,
            guild: req.headers.get("x-voice-guild-id"),
            body: await req.json(),
          });
          return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
        },
      },
    };

    const mkReq = (type: string) =>
      new Request("https://internal/_internal/gateway/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "gw-voice-sec" },
        body: JSON.stringify({
          source: "shared",
          shardId: 0,
          type,
          receivedAt: Date.now(),
          data: { guild_id: "222222222222222222", user_id: "333333333333333333", channel_id: "444444444444444444" },
        }),
      });

    // No active call -> zero VOICE_SERVICE subrequests
    const idleRes = await handleWorkerRequest(mkReq("VOICE_STATE_UPDATE"), env, undefined, { db: fakeDb as never });
    assert.equal(idleRes.status, 200);
    assert.equal(voiceForwards.length, 0, "Idle guilds must not trigger VOICE_SERVICE subrequests");

    // Active call -> forwards to /voice/v2/gateway-event with x-voice-guild-id
    hasActiveVoiceCall = true;
    const liveRes = await handleWorkerRequest(mkReq("VOICE_SERVER_UPDATE"), env, undefined, { db: fakeDb as never });
    assert.equal(liveRes.status, 200);
    assert.equal(voiceForwards.length, 1);
    assert.equal(voiceForwards[0]!.url, "https://voice.internal/voice/v2/gateway-event");
    assert.equal(voiceForwards[0]!.guild, "222222222222222222");
    assert.equal((voiceForwards[0]!.body as { app: string; type: string }).app, "111111111111111111");
    assert.equal((voiceForwards[0]!.body as { app: string; type: string }).type, "VOICE_SERVER_UPDATE");
  });

  it("handleGatewayDispatch enqueues a person's DM for camel-builder from a dispatch node", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    });
    const slow: unknown[] = [];
    const fast: unknown[] = [];
    const env: WorkerEnv = {
      INTERNAL_SECRET: "gw-dm-sec",
      DISCORD_APPLICATION_ID: "111111111111111111",
      SLOW_QUEUE: {
        async send(body) { slow.push(body); },
        async sendBatch(items) { for (const item of items) slow.push(item.body); },
      },
      JOBS_QUEUE: {
        async send(body) { fast.push(body); },
        async sendBatch(items) { for (const item of items) fast.push(item.body); },
      },
    };
    const message = {
      id: "222222222222222222",
      channel_id: "333333333333333333",
      author: { id: "444444444444444444", username: "alice" },
      content: "make me a bot",
      attachments: [],
    };
    const req = new Request("https://internal/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-dm-sec" },
      body: JSON.stringify({ source: "shared", shardId: 0, type: "MESSAGE_CREATE", receivedAt: Date.now(), data: message }),
    });

    const res = await handleWorkerRequest(req, env, undefined, { db });
    assert.equal(res.status, 200);
    assert.deepEqual(slow, [{ kind: "builder_dm_message", message, via: { via: "typed" } }]);
    assert.deepEqual(fast, []);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(queries.find((q) => q.sql.includes("insert into dm_counts"))?.params, ["to_builder"]);
  });

  it("createWorkerVoice orchestrates full join -> Gateway OP 4 -> wait_connect -> leave and lost callback", async () => {
    const { createWorkerVoice } = await import("../cloudflare-worker/src/index.ts");
    const { CamelRun } = await import("../src/app/camelrun.ts");

    const voiceCalls: Array<{ path: string; body: any }> = [];
    const gatewayCommands: Array<{ name: string; body: any }> = [];
    const occupantQueries: Array<{ name: string; body: any }> = [];
    const occupants = [{ userId: "777777777777777777", channelId: "222222222222222222", name: "Alice", bot: false }];
    const endedCamelRun: Array<{ session: string; reason: string }> = [];
    let storedCall: any = null;

    const fakeDb = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("from discord_bindings")) {
          return { rows: [{ "?column?": 1 }], rowCount: 1 };
        }
        if (sql.includes("from bot_public_links") || sql.includes("from voice_idle_holds")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("from discord_bots where bot =")) {
          return { rows: [{ description: "A test bot" }], rowCount: 1 };
        }
        if (sql.includes("from bot_versions")) {
          return { rows: [{ manifest: { voiceCharacter: "marin" } }], rowCount: 1 };
        }
        if (sql.includes("from app_bots where bot =")) {
          return { rows: [{ owner: "owner-1", voice: "marin", ai_credit_out: false, ai_credit_since: null }], rowCount: 1 };
        }
        if (sql.includes("insert into voice_calls")) {
          storedCall = {
            app: params[0],
            guild: params[1],
            bot: params[2],
            channel: params[3],
            state: "joining",
            session: params[4],
            speak: params[6],
            options: JSON.parse(String(params[8])),
            created_at: new Date(),
            v2: true,
          };
          return { rows: [storedCall], rowCount: 1 };
        }
        if (sql.includes("update voice_calls set session =")) {
          if (storedCall) storedCall.session = params[2];
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("update voice_calls set state = 'live'")) {
          if (storedCall) storedCall.state = "live";
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("select ") && sql.includes("from voice_calls")) {
          return { rows: storedCall ? [storedCall] : [], rowCount: storedCall ? 1 : 0 };
        }
        if (sql.includes("delete from voice_calls")) {
          storedCall = null;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return {
          query: (sql: string, params?: unknown[]) => fakeDb.query(sql, params),
          release() {},
        };
      },
      async end() {},
    };

    const env: WorkerEnv = {
      INTERNAL_SECRET: "voice-int-sec",
      GATEWAY_CONTROL: {
        idFromName(name: string) {
          return { toString: () => name, name };
        },
        get(id) {
          return {
            async fetch(input, init) {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              const path = new URL(url).pathname;
              const body = JSON.parse(String(init?.body ?? "{}"));
              if (path === "/voice/occupants") {
                assert.equal(storedCall?.state, "joining", "occupancy is reconciled after claiming the call");
                assert.equal(voiceCalls.at(-1)?.path, "/voice/v2/sessions", "the container session exists before reconciliation");
                occupantQueries.push({ name: id.toString(), body });
                return Response.json({ ok: true, complete: true, occupants });
              }
              assert.equal(path, "/command");
              gatewayCommands.push({ name: id.toString(), body });
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
          };
        },
      },
    };

    const voiceService = {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = input instanceof Request ? input : new Request(input, init);
        const path = new URL(req.url).pathname;
        const body = req.method === "POST" ? await req.json() : null;
        voiceCalls.push({ path, body });
        if (path === "/voice/v2/sessions") {
          return new Response(JSON.stringify({ ok: true, activeCalls: 1 }), { status: 200 });
        }
        if (path === "/voice/v2/rpc") {
          const op = body.command?.op;
          if (op === "offer") return new Response(JSON.stringify({ result: "v=0\r\no=fake-offer\r\n" }), { status: 200 });
          if (op === "wait_connect") return new Response(JSON.stringify({ result: { sessionId: "disc_sess_1" } }), { status: 200 });
          return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };

    const camelRun = new CamelRun({
      url: "https://run.camelai.com",
      apiKey: "test-key",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/voice/calls/cr_vc_99/end")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { reason?: string };
          endedCamelRun.push({ session: "cr_vc_99", reason: parsed.reason ?? "" });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes("/voice/calls") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cr_vc_99", connect: { sdpAnswer: "v=0\r\no=fake-answer\r\n" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const controller = createWorkerVoice({
      voiceService,
      env,
      db: fakeDb as never,
      directory: {
        async bot() {
          return { id: "bot-1", name: "DJ Camel", app: null };
        },
        async botGuilds() {
          return ["111111111111111111"];
        },
      } as never,
      restOf: async () => ({
        async get(path: string) {
          if (path === "/channels/222222222222222222") {
            return { guild_id: "111111111111111111", type: 2, name: "Lounge", permission_overwrites: [] } as never;
          }
          if (path === "/users/@me") return { id: "999999999999999999" } as never;
          if (path.endsWith("/roles")) return [{ id: "111111111111111111", permissions: String((1n << 3n)) }] as never;
          if (path.includes("/members/")) return { roles: [] } as never;
          return {} as never;
        },
        async post() {
          return { id: "msg-1" } as never;
        },
      }),
      camelRun,
      publicUrl: "https://bots.camelai.com",
      sharedAppId: "555555555555555555",
      agents: {
        async voiceAgent() {
          return { agent: "agent_voice_1", instructions: "Be friendly." };
        },
      } as never,
    });

    const joined = await controller.join("bot-1", "222222222222222222", { speak: true });
    assert.deepEqual(joined, { channel: "222222222222222222", guild: "111111111111111111" });
    assert.equal(storedCall?.state, "live");
    assert.equal(storedCall?.session, "cr_vc_99");
    assert.deepEqual(
      voiceCalls.map((c) => (c.path === "/voice/v2/sessions" ? "start" : c.body?.command?.op)),
      ["start", "sync_occupants", "offer", "identify", "answer", "wait_connect"],
    );
    assert.deepEqual(occupantQueries, [{
      name: "shared-shard-0",
      body: { guild: "111111111111111111", channel: "222222222222222222" },
    }]);
    assert.deepEqual(voiceCalls.find((c) => c.body?.command?.op === "sync_occupants")?.body.command, {
      op: "sync_occupants", occupants, occupantsComplete: true,
    });
    assert.equal(gatewayCommands.length, 1);
    assert.equal(gatewayCommands[0]!.body.op, 4);
    assert.equal(gatewayCommands[0]!.body.d.channel_id, "222222222222222222");

    // Simulate `lost` callback from camel-bots-voice container
    const cbRes = await controller.handleCallback({
      type: "lost",
      session: "cr_vc_99",
      app: "555555555555555555",
      guild: "111111111111111111",
      payload: { reason: "idle" },
    });
    assert.deepEqual(cbRes, { ok: true });
    assert.equal(storedCall, null, "lost callback must remove voice_calls row");
    assert.equal(gatewayCommands.length, 2, "lost callback must send OP 4 disconnect");
    assert.equal(gatewayCommands[1]!.body.d.channel_id, null);
    assert.deepEqual(endedCamelRun, [{ session: "cr_vc_99", reason: "idle" }]);
  });

  it("RequestScope awaits all forked tasks before running LIFO finalizers and isolates errors", async () => {
    const { RequestScope } = await import("../cloudflare-worker/src/index.ts");
    const order: string[] = [];
    const scope = new RequestScope("test-scope");
    scope.defer(async () => {
      order.push("close-db");
    });
    scope.defer(() => {
      order.push("drain-analytics");
    });
    scope.fork(async () => {
      await new Promise((r) => setTimeout(r, 15));
      order.push("fork-done");
    });
    scope.fork(async () => {
      throw new Error("boom");
    }, "failing-task");

    await scope.close();
    assert.deepEqual(order, ["fork-done", "drain-analytics", "close-db"]);
  });

  it("runPool runs a barrier-free bounded worker pool with error isolation", async () => {
    const { runPool } = await import("../cloudflare-worker/src/index.ts");
    const items = [1, 2, 3, 4, 5, 6];
    let idx = 0;
    let active = 0;
    let maxActive = 0;
    const done: number[] = [];
    const failed: number[] = [];

    const processed = await runPool({
      concurrency: 3,
      next: () => (idx < items.length ? items[idx++]! : null),
      worker: async (item) => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((r) => setTimeout(r, item === 1 ? 30 : 5));
          if (item === 4) throw new Error("transient");
          done.push(item);
        } finally {
          active--;
        }
      },
      onError: (_err, item) => failed.push(item),
    });

    assert.equal(processed, 5);
    assert.ok(maxActive <= 3 && maxActive >= 2, `Expected maxActive in [2..3], got ${maxActive}`);
    assert.deepEqual(failed, [4]);
    assert.deepEqual(done.sort((a, b) => a - b), [1, 2, 3, 5, 6]);
  });

  it("runWorkerScheduled enqueues schedules/feeds/managers to JOBS_QUEUE and handleWorkerQueue acks & retries cleanly", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const enqueued: any[] = [];
    const nowMs = Date.UTC(2026, 10, 26, 15, 0, 0);
    let claimedOnce = false;

    const db = makeMockDb((sql) => {
      if (sql.includes("from bot_schedules")) {
        if (claimedOnce) return { rows: [] };
        claimedOnce = true;
        return {
          rows: [
            {
              bot: "bot-q-1",
              name: "hourly-post",
              source: "manifest",
              cron: "0 * * * *",
              interval_ms: null,
              next_at: new Date(nowMs - 1_000),
              data: { text: "hi" },
              guild: "111222333444555666",
              scope: "bot",
              fire_at: null,
              attempts: 0,
              taken_at: null,
              app_status: null,
              paused: false,
            },
          ],
        };
      }
      if (sql.includes("update bot_schedules") || sql.includes("insert into event_inbox")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const env: WorkerEnv = {
      INTERNAL_SECRET: "q-sec",
      JOBS_QUEUE: {
        async send(body) {
          enqueued.push(body);
        },
        async sendBatch(items) {
          for (const item of items) enqueued.push(item.body);
        },
      },
    };

    const summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: nowMs }, env, undefined, {
      db,
      now: () => nowMs,
    });
    assert.equal(summary.schedulesTriggered, 1);
    assert.equal(summary.feedsTicked, true);
    assert.equal(summary.managersSwept, true);
    assert.deepEqual(summary.errors, []);
    assert.ok(enqueued.some((m) => m.kind === "feeds_tick"));
    assert.ok(enqueued.some((m) => m.kind === "managers_sweep"));
    const schedJob = enqueued.find((m) => m.kind === "schedule");
    assert.ok(schedJob);
    assert.equal(schedJob.events[0].bot, "bot-q-1");
    assert.equal(schedJob.events[0].guild, "111222333444555666");

    // Now consume that job plus a failing job through handleWorkerQueue
    const acked: string[] = [];
    const retried: Array<{ id: string; delay?: number }> = [];
    const dispatched: string[] = [];

    const batchRes = await handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [
          {
            id: "m1",
            timestamp: new Date(nowMs),
            body: schedJob,
            attempts: 1,
            ack: () => acked.push("m1"),
            retry: (opts) => retried.push({ id: "m1", delay: opts?.delaySeconds }),
          },
          {
            id: "m2",
            timestamp: new Date(nowMs),
            body: { kind: "schedule", key: "fail-key", events: [{ ...schedJob.events[0], bot: "bot-fail" }] },
            attempts: 2,
            ack: () => acked.push("m2"),
            retry: (opts) => retried.push({ id: "m2", delay: opts?.delaySeconds }),
          },
        ],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      {
        db,
        onDispatchEvent: async (ev) => {
          if (ev.bot === "bot-fail") throw new Error("transient_pg_error");
          dispatched.push(ev.bot);
        },
      },
    );

    assert.equal(batchRes.acked, 1);
    assert.equal(batchRes.retried, 1);
    assert.deepEqual(acked, ["m1"]);
    assert.deepEqual(retried, [{ id: "m2", delay: 30 }]);
    assert.deepEqual(dispatched, ["bot-q-1"]);
  });

  it("a schedule whose run comes back `retry` is the inbox's: acked, woken after its backoff, and run again by its wake-up", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const nowMs = Date.UTC(2026, 10, 26, 15, 0, 0);
    const enqueued: Array<{ body: any; delaySeconds?: number }> = [];
    // The inbox's rows, as far as these queries go: written, let go for a retry, taken again.
    const inboxRows = new Map<string, { events: unknown; attempts: number }>();
    const db = makeMockDb((sql, params) => {
      if (sql.includes("insert into event_inbox")) {
        inboxRows.set(String(params![0]), { events: JSON.parse(String(params![1])), attempts: 1 });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("update event_inbox set node = null, session = null, due_at") && sql.includes("where key = $1")) {
        return { rows: [], rowCount: inboxRows.has(String(params![0])) ? 1 : 0 };
      }
      if (sql.startsWith("update event_inbox set node = $2")) {
        const row = inboxRows.get(String(params![0]));
        if (!row) return { rows: [] };
        row.attempts++;
        return { rows: [{ events: row.events, attempts: row.attempts }] };
      }
      return { rows: [] };
    });
    const env: WorkerEnv = {
      INTERNAL_SECRET: "q-sec",
      JOBS_QUEUE: {
        async send(body, options) { enqueued.push({ body, delaySeconds: options?.delaySeconds }); },
        async sendBatch(items) { for (const item of items) enqueued.push({ body: item.body, delaySeconds: item.delaySeconds }); },
      },
    };
    const event = { kind: "schedule", bot: "bot-fail", name: "hourly-post", guild: "111222333444555666", at: nowMs, scheduledAt: nowMs, data: {} };
    const acked: string[] = [];
    const retried: string[] = [];
    const dispatched: string[] = [];
    let hiccup = true;
    const options = {
      db,
      // The Dispatcher's answer when the bot's run hit a store, workerd or database hiccup.
      onDispatchEvent: async (ev: { bot: string }) => {
        if (hiccup) return { ran: false as const, reason: "Workerd sandbox connection closed", retry: true };
        dispatched.push(ev.bot);
      },
    };

    const first = await handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [{ id: "m1", timestamp: new Date(nowMs), body: { kind: "schedule", key: "fail-key", events: [event] } as any, attempts: 1, ack: () => acked.push("m1"), retry: () => retried.push("m1") }],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      options,
    );
    // Before, a `retry` from the dispatcher was marked done: the schedule's run was lost.
    assert.equal(first.acked, 1);
    assert.equal(retried.length, 0);
    // A copy: assert.deepEqual narrows what it is given to the literal's type.
    assert.deepEqual([...enqueued], [{ body: { kind: "inbox_retry", key: "fail-key", attempts: 1 }, delaySeconds: 1 }]);

    hiccup = false;
    const woken = await handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [{ id: "m2", timestamp: new Date(nowMs), body: enqueued[0]!.body, attempts: 1, ack: () => acked.push("m2"), retry: () => retried.push("m2") }],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      options,
    );
    assert.equal(woken.acked, 1);
    assert.deepEqual(acked, ["m1", "m2"]);
    assert.deepEqual(dispatched, ["bot-fail"]);
    assert.equal(inboxRows.get("fail-key")!.attempts, 2);
  });

  it("runWorkerScheduled enqueues ops_spend_refresh every 5 minutes and handleWorkerQueue refreshes camelrun_usage_daily", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    });

    const slowEnqueued: any[] = [];
    const fastEnqueued: any[] = [];
    const env: WorkerEnv = {
      INTERNAL_SECRET: "spend-sec",
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_API_KEY: "cr_test_key",
      JOBS_QUEUE: {
        async send(body) { fastEnqueued.push(body); },
        async sendBatch(items) { for (const item of items) fastEnqueued.push(item.body); },
      },
      SLOW_QUEUE: {
        async send(body) { slowEnqueued.push(body); },
        async sendBatch(items) { for (const item of items) slowEnqueued.push(item.body); },
      },
    };

    // Minute 14: should NOT enqueue ops_spend_refresh
    const min14 = Date.parse("2026-11-27T19:14:00.000Z");
    await runWorkerScheduled({ cron: "* * * * *", scheduledTime: min14 }, env, undefined, { db, now: () => min14 });
    assert.equal(slowEnqueued.some((m) => m.kind === "ops_spend_refresh"), false);

    // Minute 15: SHOULD enqueue ops_spend_refresh
    slowEnqueued.length = 0;
    const min15 = Date.parse("2026-11-27T19:15:00.000Z");
    await runWorkerScheduled({ cron: "* * * * *", scheduledTime: min15 }, env, undefined, { db, now: () => min15 });
    assert.equal(slowEnqueued.some((m) => m.kind === "ops_spend_refresh"), true);

    // Execute ops_spend_refresh via handleWorkerQueue with mocked CamelRun /v2/usage & /v2/billing
    queries.length = 0;
    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes("/v2/usage")) {
        return new Response(JSON.stringify({
          days: [
            { day: "2026-11-27", model: "azure/gpt-6-luna", kind: "turn", cost: 42.5, platformCost: 42.5, responses: 120, input: 50000, output: 12000 },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/v2/billing")) {
        return new Response(JSON.stringify({ busyAgents: { busy: 7, limit: 250 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const acked: string[] = [];
    const batchRes = await handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [
          {
            id: "spend-1",
            timestamp: new Date(min15),
            body: { kind: "ops_spend_refresh" },
            attempts: 1,
            ack: () => acked.push("spend-1"),
            retry: () => {},
          },
        ],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      { db, fetch: mockFetch },
    );

    assert.equal(batchRes.acked, 1);
    assert.equal(batchRes.retried, 0);
    assert.deepEqual(acked, ["spend-1"]);
    assert.ok(fetchedUrls.some((u) => u.includes("/v2/usage?days=")));
    assert.ok(fetchedUrls.some((u) => u.includes("/v2/billing")));
    assert.ok(queries.some((q) => q.sql.includes("insert into camelrun_usage_daily")));
    assert.ok(queries.some((q) => q.sql.includes("insert into ops_state") && q.params?.[0] === "camelrun_spend"));
    assert.ok(queries.some((q) => q.sql.includes("insert into ops_state") && q.params?.[0] === "camelrun_busy"));
  });

  it("handleWorkerQueue gives a DM to camel-builder once, even when its job comes twice", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const message = {
      id: "555555555555555555",
      channel_id: "333333333333333333",
      author: { id: "444444444444444444", username: "alice" },
      content: "make me a bot",
      attachments: [],
    };
    const queue = { async send() {}, async sendBatch() {} };
    const env: WorkerEnv = {
      INTERNAL_SECRET: "dm-once-sec",
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_API_KEY: "cr_test_key",
      DISCORD_APPLICATION_ID: "111111111111111111",
      JOBS_QUEUE: queue,
      SLOW_QUEUE: queue,
    };
    const mockFetch: typeof fetch = async () => new Response(null, { status: 404 });
    // What runs after the claim: nothing when the claim was taken before.
    const run = async (claimed: boolean) => {
      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      const db = makeMockDb((sql, params) => {
        queries.push({ sql, params });
        if (sql.includes("insert into discord_gateway_events")) return { rows: [], rowCount: claimed ? 0 : 1 };
        return { rows: [] };
      });
      const result = await handleWorkerQueue(
        {
          queue: "camel-bots-slow",
          messages: [{
            id: "dm-1", timestamp: new Date(), body: { kind: "builder_dm_message", message, via: { via: "typed" } }, attempts: 1,
            ack() {}, retry() {},
          }],
          ackAll() {}, retryAll() {},
        },
        env,
        undefined,
        { db, fetch: mockFetch },
      );
      const at = queries.findIndex((q) => q.sql.includes("insert into discord_gateway_events"));
      return { result, claim: queries[at], after: at < 0 ? -1 : queries.length - at - 1 };
    };

    const fresh = await run(false);
    assert.deepEqual(fresh.claim?.params, [`builder-dm:MESSAGE_CREATE:${message.id}`]);
    assert.ok(fresh.after > 0, "a first DM reaches camel-builder's receive path");
    const again = await run(true);
    assert.equal(again.result.acked, 1);
    assert.equal(again.result.retried, 0);
    assert.equal(again.after, 0, "a DM claimed before goes nowhere");
  });

  it("handleWorkerQueue runs builder_dm_tick on a full node", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const queries: string[] = [];
    const db = makeMockDb((sql) => {
      queries.push(sql);
      return { rows: [] };
    });
    const queue = { async send() {}, async sendBatch() {} };
    const env: WorkerEnv = {
      INTERNAL_SECRET: "dm-tick-sec",
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_API_KEY: "cr_test_key",
      DISCORD_APPLICATION_ID: "111111111111111111",
      JOBS_QUEUE: queue,
      SLOW_QUEUE: queue,
    };
    const mockFetch: typeof fetch = async () => new Response(null, { status: 404 });
    const result = await handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [{
          id: "tick-1", timestamp: new Date(), body: { kind: "builder_dm_tick" }, attempts: 1,
          ack() {}, retry() {},
        }],
        ackAll() {}, retryAll() {},
      },
      env,
      undefined,
      { db, fetch: mockFetch },
    );

    assert.equal(result.acked, 1);
    assert.equal(result.retried, 0);
    assert.ok(queries.some((sql) => sql.includes("builder_dm_turns")));
  });

  it("handleWorkerQueue waits for credit settlements before it returns", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const db = makeMockDb(() => ({ rows: [] }));
    const queue = { async send() {}, async sendBatch() {} };
    const env: WorkerEnv = {
      INTERNAL_SECRET: "dm-tick-sec",
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_API_KEY: "cr_test_key",
      DISCORD_APPLICATION_ID: "111111111111111111",
      JOBS_QUEUE: queue,
      SLOW_QUEUE: queue,
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let called = false, returned = false;
    const original = EndUserCredits.prototype.settled;
    const asked = new Promise<void>(resolve => {
      EndUserCredits.prototype.settled = () => { called = true; resolve(); return pending; };
    });
    const handling = handleWorkerQueue(
      {
        queue: "camel-bots-slow",
        messages: [{ id: "tick-1", timestamp: new Date(), body: { kind: "builder_dm_tick" }, attempts: 1, ack() {}, retry() {} }],
        ackAll() {}, retryAll() {},
      },
      env,
      undefined,
      { db, fetch: async () => new Response(null, { status: 404 }) },
    ).then(result => { returned = true; return result; });
    try {
      // Until the job asks for the settlements, or returns without having asked.
      await Promise.race([asked, handling]);
      assert.equal(called, true);
      assert.equal(returned, false);
    } finally {
      EndUserCredits.prototype.settled = original;
      release();
    }
    assert.equal((await handling).acked, 1);
  });

  it("each builder DM queue job releases only its own leases", async () => {
    const { handleWorkerQueue } = await import("../cloudflare-worker/src/index.ts");
    const released: unknown[] = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("update builder_dm_turns set lease_until = now() where lease_node = $1")) released.push(params?.[0]);
      return { rows: [] };
    });
    const queue = { async send() {}, async sendBatch() {} };
    const env: WorkerEnv = {
      INTERNAL_SECRET: "dm-lease-sec",
      CAMELRUN_URL: "https://run.camelai.com",
      CAMELRUN_API_KEY: "cr_test_key",
      DISCORD_APPLICATION_ID: "111111111111111111",
      JOBS_QUEUE: queue,
      SLOW_QUEUE: queue,
    };
    const mockFetch: typeof fetch = async () => new Response(null, { status: 404 });
    const tick = (id: string) =>
      handleWorkerQueue(
        {
          queue: "camel-bots-slow",
          messages: [{ id, timestamp: new Date(), body: { kind: "builder_dm_tick" }, attempts: 1, ack() {}, retry() {} }],
          ackAll() {}, retryAll() {},
        },
        env,
        undefined,
        { db, fetch: mockFetch },
      );
    await tick("tick-a");
    await tick("tick-b");

    // Two jobs, two lease names: one job's stop() never releases a turn the other is following.
    assert.equal(released.length, 2);
    assert.ok(released.every((node) => typeof node === "string" && node.startsWith("cf-worker:")));
    assert.notEqual(released[0], released[1]);
  });

  it("uses Workers-compatible redirect:manual in CamelRunAi, exports pure-JS SQL dumps, and awaits pending credit settlements", async () => {
    // 1. CamelRunAi nativeTextRun uses redirect: "manual" (never redirect: "error") and rejects 3xx
    const db = makeMockDb(() => ({ rows: [] }));
    const seenRedirects: string[] = [];
    const ai = new CamelRunAi({
      db,
      url: "https://run.camelai.com",
      apiKey: "k",
      nativeTextApiKey: "nk",
      dailyUsd: 1,
      model: "azure/gpt-6.1-terra",
      fetch: async (input, init) => {
        seenRedirects.push(String(input instanceof Request ? input.redirect : init?.redirect));
        return new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } });
      },
    });
    const origErr = console.error;
    console.error = () => {};
    try {
      await assert.rejects(ai.run("bot-1", { prompt: "hi" }), /AI request failed/);
    } finally {
      console.error = origErr;
    }
    assert.deepEqual(seenRedirects, ["manual"]);

    // 2. exportLogicalSqlDump emits a valid SQLite script without node:sqlite
    const dump = await exportLogicalSqlDump(
      {
        async shardExport() {
          return {
            ok: true,
            schema: {
              tables: [{ name: "kv", sql: "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT, b BLOB)" }],
              indexes: [{ name: "idx_kv_v", tableName: "kv", sql: "CREATE INDEX idx_kv_v ON kv(v)" }],
              triggers: [],
              views: [],
              sequences: [],
            },
            chunks: [
              {
                table: "kv",
                columns: ["k", "v", "b"],
                rows: [["o'hara", null, { $bytes: Buffer.from([0xde, 0xad]).toString("base64") }]],
              },
            ],
            done: true,
            nextCursor: null,
          };
        },
      } as never,
      "bot-1",
    );
    assert.equal(isLogicalSqlDump(dump), true);
    const sqlText = new TextDecoder().decode(dump);
    assert.match(sqlText, /^-- camel-bots logical SQLite export\n/);
    assert.match(sqlText, /CREATE TABLE kv/);
    assert.match(sqlText, /INSERT OR REPLACE INTO "kv" \("k", "v", "b"\) VALUES \('o''hara', NULL, X'dead'\);/);
    assert.match(sqlText, /CREATE INDEX idx_kv_v/);

    // 3. EndUserCredits.settled() waits for in-flight settleV2Run promises before returning
    let releaseQuery!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseQuery = resolve; });
    let queryFinished = false;
    const slowDb = {
      async query() {
        await delayed;
        queryFinished = true;
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return { query: async () => ({ rows: [], rowCount: 0 }), release() {} };
      },
      async end() {},
    } as unknown as Db;
    const credits = new EndUserCredits({
      db: slowDb,
      camelRun: { url: "https://run.camelai.com", apiKey: "k" },
      builderDailyUsd: 1,
      botDailyUsd: 1,
      triageDailyUsd: 1,
    });
    void credits.settleV2Run("run_123", "owner-1", "builder", 0.05, "agt_1").catch(() => {});
    let settledDone = false;
    const waiting = credits.settled().then(() => { settledDone = true; });
    await Promise.resolve();
    assert.equal(settledDone, false);
    releaseQuery();
    await waiting;
    assert.equal(queryFinished, true);
    assert.equal(settledDone, true);
  });
});
