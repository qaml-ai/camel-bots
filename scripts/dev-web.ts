// A local node for the web app (web/README.md, "Against a local node"): the real node (Postgres, workerd, SQLite, the
// web API) with Discord and camelRun faked at their HTTP edges, as tests/api.test.ts does. Sign-in works against the
// fake Discord (you are "rowan", who manages two servers); nothing reaches the real Discord or camelRun, and email is
// only logged.
//
//   DATABASE_URL=postgres://postgres:test@127.0.0.1:55433/postgres npm run dev:web-api
//   cd web && VITE_API=real npm run dev            # then http://localhost:5178
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { testRuntime } from "@camelai/run/testing";
import pg from "pg";
import { createNode } from "../src/app/index.ts";
import { autocompleteConfigFromEnv } from "../src/api/autocomplete.ts";
import { logMailer } from "../src/api/mail.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519 } from "../tests/discord/fakes.ts";

const PUBLIC_URL = process.env.PUBLIC_URL ?? "http://localhost:5178";
const APP = "500000000000000001";
const ME = { id: "300000000000000001", username: "rowan", global_name: "Rowan", avatar: null };
const GUILDS = [
  { id: "100000000000000002", name: "Cozy Corner", icon: null, owner: true, permissions: "8", installed: true },
  { id: "100000000000000003", name: "Study Hall", icon: null, owner: false, permissions: String(1 << 5), installed: false },
];
const CHANNELS = [
  { id: "200000000000000002", name: "general", type: 0, position: 0 },
  { id: "200000000000000010", name: "Games", type: 4, position: 1 },
  { id: "200000000000000011", name: "dice-tower", type: 0, position: 0, parent_id: "200000000000000010" },
];

// Discord: the authorize page sends you straight back signed in as rowan; the user's and the app's REST calls.
const discord = await new FakeRest().start();
discord.handler = req => {
  if (req.method === "GET" && req.path.startsWith("/oauth2/authorize")) {
    const url = new URL(req.path, "http://discord");
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "rowan");
    back.searchParams.set("state", url.searchParams.get("state")!);
    return { status: 302, headers: { location: back.toString() }, body: null };
  }
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-rowan", refresh_token: "refresh-rowan", expires_in: 3600 } };
  if (req.path === "/users/@me") return { body: ME };
  if (req.path === "/users/@me/guilds") return { body: GUILDS.map(({ installed: _, ...guild }) => guild) };
  if (/^\/guilds\/\d+\/channels$/.test(req.path)) return { body: CHANNELS };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

// camelRun: just enough of the agent API for the builder to be made (its chat does not stream from this fake).
const camelRun = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = text ? JSON.parse(text) : null;
  const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  const path = req.url!.split("?")[0];
  if (path === "/v1/me") return send(200, { tenant: "dev", via: "key", defaultModel: "anthropic/claude-sonnet-5" });
  if (req.method === "POST" && path === "/v1/definitions") return send(200, { id: "def_builder", revision: 1, createdAt: 0, updatedAt: 0, ...body });
  if (req.method === "POST" && path === "/v1/agents") {
    const id = `client_${createHash("sha1").update(String(req.headers["idempotency-key"])).digest("hex")}`;
    return send(200, { id, token: `agent-token-${id}`, expiresAt: null });
  }
  const browser = /^\/v1\/agents\/([^/]+)\/browser-tokens$/.exec(path);
  if (req.method === "POST" && browser) return send(200, { token: `browser-${browser[1]}`, expiresAt: Date.now() + 900_000, agentId: browser[1], url: camelRunUrl });
  send(404, { error: { code: "not_found", message: `the dev camelRun has no ${req.method} ${path}` } });
});
await new Promise<void>(resolve => camelRun.listen(0, "127.0.0.1", resolve));
const camelRunUrl = `http://127.0.0.1:${(camelRun.address() as AddressInfo).port}`;
const runtime = await testRuntime({ url: camelRunUrl });

const database = process.env.DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55433/postgres";
const node = await createNode({
  node: "dev-web", database, objects: new MemoryObjectStore(),
  port: Number(process.env.PORT ?? 8080), host: "127.0.0.1", internalSecret: "dev",
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: {
    url: camelRunUrl, apiKey: "dev-key",
    fetch: (input, init) => new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/.well-known/") ? runtime.fetch(input, init) : fetch(input, init),
  },
  web: {
    publicUrl: PUBLIC_URL,
    clientSecret: "dev-client-secret",
    sessionSecret: "a-dev-session-secret-of-at-least-32-characters",
    oauthBase: discord.url.replace(/\/api\/v10$/, ""),
    ...(autocompleteConfigFromEnv({ ...process.env, PUBLIC_URL }) ? { autocomplete: autocompleteConfigFromEnv({ ...process.env, PUBLIC_URL }) } : {}),
  },
  // Email is logged, never sent (mail_logged: an email code is in its subject).
  issueReports: { from: "camel-bots@mail.camelai.com", mailer: logMailer() },
});
// The app is in the servers marked installed.
const admin = new pg.Pool({ connectionString: database, max: 1 });
for (const guild of GUILDS.filter(entry => entry.installed)) {
  await admin.query("insert into discord_guilds (guild, name, installed) values ($1, $2, true) on conflict (guild) do update set installed = true", [guild.id, guild.name]);
}
await admin.end();
console.log(JSON.stringify({ type: "dev-web", node: node.url, publicUrl: PUBLIC_URL, signIn: `${PUBLIC_URL}/auth/discord` }));
