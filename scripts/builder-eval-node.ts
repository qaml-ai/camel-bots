// PREVIEW_EVAL_ROLES (greeter's red, blue and green roles) and the profile's process settings are read once
// at app load. Set them in the caller before dynamically importing this module.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { AGENT_TOOLS_PATH } from "../src/api/agent-tools.ts";
import { BUILDER_V2_TOOLS_PATH, BUILDER_V2_MANAGER_TOOLS_PATH, type BuilderV2Tenant } from "../src/app/builder-v2.ts";
import type { CreditSkus } from "../src/app/credit-skus.ts";
import type { evalProductOptions } from "./builder-eval-profile.ts";

if (process.env.PREVIEW_EVAL_ROLES !== "1") throw new Error("Set PREVIEW_EVAL_ROLES=1 before importing builder-eval-node");

const { createNode } = await import("../src/app/index.ts");
const { Bots } = await import("../src/api/bots.ts");
const { mailFromEnv } = await import("../src/api/mail.ts");
const { migrate } = await import("../src/db.ts");
const { LocalTokenVault } = await import("../src/discord/index.ts");
const { LocalWorkerdExec } = await import("../src/runtime/index.ts");
const { MemoryObjectStore } = await import("../src/storage/index.ts");
const { SKU_TYPE } = await import("../src/app/purchases.ts");
const { FakeApps, FakeRest, FakeStore } = await import("../tests/discord/fakes.ts");

// The Activity tasks preview_ui on the node's Bots. Capture it when a person first reads a bot.
const worked = Bots.prototype.worked;
const instances = new Map<pg.Pool, InstanceType<typeof Bots> | undefined>();
function captureBots(this: InstanceType<typeof Bots>, user: string, bot: string) {
  const db = this["deps"].db as pg.Pool;
  if (instances.has(db)) instances.set(db, this);
  return worked.call(this, user, bot);
}

/**
 * What camelRun calls back on, and nothing else: camel-builder's and the managers' tools, bots' own agents' tools
 * (BOT_AGENTS_V2), and the signed preview files it fetches for ctx.ai and transcription (src/app/preview-files.ts).
 * Sign-in, the API and the web app stay on the laptop. Every one of these checks its caller itself.
 */
const PREVIEW_FILE = /^\/preview-files\/pf_[0-9a-f]{32}$/;
export const tunnelled = (method: string | undefined, path: string | undefined) => !!path &&
  (path === BUILDER_V2_TOOLS_PATH || path === BUILDER_V2_MANAGER_TOOLS_PATH || AGENT_TOOLS_PATH.test(path)
    || ((method === "GET" || method === "HEAD") && PREVIEW_FILE.test(path)));

export function createMcpProxy(localUrl: string) {
  return createServer((req, res) => {
    const path = req.url?.split("?", 1)[0];
    // The node joins Host and the request target into a URL. Host must contain only the authority.
    const host = req.headers.host ?? "localhost";
    if (/[\\/?#@]/.test(host) || !tunnelled(req.method, path)) {
      res.writeHead(404).end();
      return;
    }
    const upstream = request(localUrl, { method: req.method, path: req.url, headers: req.rawHeaders }, reply => {
      res.writeHead(reply.statusCode!, reply.rawHeaders);
      res.flushHeaders();
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });
}

/** `sharedActivity`: Camel's app has Activities on (its commands have Discord's entry point), as production since 2026-11-22. */
export function evalDiscord(skus?: CreditSkus, sharedActivity = true) {
  const discord = new FakeRest();
  const apps = new FakeApps();
  const applicationId = "1556800379226951682";
  const shared = new FakeApps();
  const camel = shared.add({ id: applicationId, token: "fake", commands: sharedActivity ? [
    { id: discord.nextId(), application_id: applicationId, type: 4, name: "launch", description: "Launch the Activity", handler: 2 },
  ] : [] });
  const store = new FakeStore(applicationId);
  for (const [id, productName] of skus?.product ?? []) store.sku(id, SKU_TYPE[productName], productName);
  discord.handler = async req => {
    // /camel sync creates or edits one command. FakeApps lists and bulk-overwrites each app's commands.
    const commands = `/applications/${applicationId}/commands`;
    if (req.headers.authorization === "Bot " + camel.token) {
      if (req.method === "POST" && req.path === commands) {
        const command = { ...req.body, id: discord.nextId(), application_id: applicationId };
        camel.commands.push(command);
        return { body: command };
      }
      if (req.method === "PATCH" && req.path.startsWith(commands + "/")) {
        const command = camel.commands.find(c => commands + "/" + c.id === req.path);
        return command ? { body: Object.assign(command, req.body) } : { status: 404 };
      }
      if (req.path === commands) return shared.handle(req);
      const purchase = await store.handle(req);
      if (purchase) return purchase;
    }
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\d+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    if (req.path === "/users/@me" && user) return { body: { id: user, username: `u${user.slice(-6)}`, global_name: "Eval Person", avatar: null } };
    if (req.path === "/users/@me/guilds") return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  return { discord, apps, camel };
}

export async function startEvalNode({ port, publicUrl, tenant, product, fetch, testDatabaseUrl, builderDailyUsd, sharedActivity = true }: {
  port?: number; publicUrl: string; tenant: BuilderV2Tenant; product: ReturnType<typeof evalProductOptions>;
  fetch?: typeof globalThis.fetch; testDatabaseUrl?: string; builderDailyUsd?: number; sharedActivity?: boolean;
}) {
  const connection = testDatabaseUrl ?? process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
  const cleanup: Array<(keep: boolean) => void | Promise<void>> = [];
  async function close({ keep }: { keep: boolean }) {
    const errors: unknown[] = [];
    // Stop each user of a resource before releasing it, including after a partial start.
    for (const dispose of cleanup.splice(0).reverse()) {
      try { await dispose(keep); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Failed to close the eval node");
  }

  try {
    const admin = new pg.Client({ connectionString: connection });
    await admin.connect();
    cleanup.push(() => admin.end());
    const schema = `builder_eval_${randomBytes(8).toString("hex")}`;
    await admin.query(`create schema ${schema}`);
    cleanup.push(async keep => { if (!keep) await admin.query(`drop schema ${schema} cascade`); });
    const url = new URL(connection);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const db = new pg.Pool({ connectionString: url.toString(), max: 16 });
    cleanup.push(() => db.end());
    await migrate(db);

    const dir = mkdtempSync(join(tmpdir(), "builder-eval-"));
    cleanup.push(keep => { if (!keep) rmSync(dir, { recursive: true, force: true }); });
    const pool = new LocalWorkerdExec();
    cleanup.push(() => pool.close());
    const { discord, apps, camel } = evalDiscord(product.options.paid?.skus, sharedActivity);
    const vault = new LocalTokenVault(randomBytes(32));
    await discord.start();
    cleanup.push(() => discord.stop());
    instances.set(db, undefined);
    Bots.prototype.worked = captureBots;
    cleanup.push(() => {
      instances.delete(db);
      if (!instances.size) Bots.prototype.worked = worked;
    });
    const node = await createNode({
      // With production's VOICE=on, a preview joins no call and calls no voice API.
      // The profile supplies a dummy webhook secret so preview joins and speech work.
      ...product.options, builderV2Tenant: tenant,
      node: "eval", database: db, dir, objects: new MemoryObjectStore(), host: "127.0.0.1", port: 0, internalSecret: "eval", pool,
      // Discord is faked. camelBot's public application id makes the node's links match production's.
      discord: { token: camel.token, applicationId: camel.id, publicKey: camel.keys.publicKeyHex, apiBase: discord.url, gateway: false },
      camelRun: {
        url: "https://run.camelai.com", apiKey: "v1-retired", ...product.options.camelRun,
        // Raising the daily allowance also raises the builder's per-run spend cap on the remaining balance.
        ...(builderDailyUsd ? { builderLimits: { dailyUsd: builderDailyUsd } } : {}), ...(fetch ? { fetch } : {}),
      },
      web: { publicUrl, clientSecret: "x", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
      apps: { vault }, turnsTickMs: 1_000,
      issueReports: {
        release: { version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, sha: process.env.GIT_SHA ?? null },
        ...mailFromEnv({ ...product.env, MAIL: "log" }),
      },
    });
    cleanup.push(() => node.crash());
    if (port !== undefined) {
      const proxy = createMcpProxy(node.url);
      proxy.listen(port, "127.0.0.1");
      await once(proxy, "listening");
      cleanup.push(async () => {
        const closed = once(proxy, "close");
        proxy.close();
        proxy.closeAllConnections();
        await closed;
      });
    }
    return { node, db, base: node.url, schema, discord, apps, vault, botsApi: () => instances.get(db), close };
  } catch (error) {
    await close({ keep: false });
    throw error;
  }
}
