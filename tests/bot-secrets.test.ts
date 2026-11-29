// Bots' secrets (ctx.secrets, #473): the owner adds them on the bot's page (sealed by the vault, names only ever sent
// back), camel-builder knows names and asks with request_bot_secret's card (answered once the page saves it), and
// deleting the bot deletes them. A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API
// (tests/camelrun.ts). The runtime's side (stand-ins, ctx.fetch) is in tests/runtime.test.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { createServer } from "node:http";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { EventSecrets } from "../src/runtime/secrets.ts";
import { BotSecrets } from "../src/app/bot-secrets.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
const KEY = "sk_test_51abcdefghijklmnopqrstuv";

test("EventSecrets: base64 Basic credentials are filled too, and values are hidden as they are and URL-encoded", async () => {
  const secrets = new EventSecrets({ names: async () => ["ID", "SECRET"], values: async names => Object.fromEntries(names.map(name => [name, name === "ID" ? "client 1" : "p@ss/word"])) });
  const standIns = await secrets.load();
  const encoded = Buffer.from(`${standIns.ID}:${standIns.SECRET}`).toString("base64");
  const filled = await secrets.fill({ url: "https://api.example/token", headers: { Authorization: `Basic ${encoded}`, other: "plain" } });
  assert.equal(filled.headers!.Authorization, `Basic ${Buffer.from("client 1:p@ss/word").toString("base64")}`);
  assert.equal(filled.headers!.other, "plain");
  assert.equal(secrets.hide("a client 1 and p%40ss%2Fword and p@ss/word"), "a [hidden: secret ID] and [hidden: secret SECRET] and [hidden: secret SECRET]");
  // No stand-in: nothing opened, the request as it was.
  const quiet = new EventSecrets({ names: async () => ["X"], values: async () => assert.fail("opened") });
  await quiet.load();
  assert.deepEqual(await quiet.fill({ url: "https://a.example/", body: "camel-secret-X-0123" }), { url: "https://a.example/", body: "camel-secret-X-0123" });
});

test("secrets: added on the bot's page, sealed, names only; camel-builder asks with a card the page answers; gone with the bot", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const code = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${code}`, refresh_token: `refresh-${code}`, expires_in: 3600 } };
    }
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const vault = new LocalTokenVault(randomBytes(32));
  const store = new BotSecrets({ db: pool(), vault });
  node = await createNode({
    node: "secrets-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault },
    outbound: { allowHttp: true, allow: ["127.0.0.1/32"], resolve: async () => [{ address: "127.0.0.1", family: 4 }] },
  });
  const base = node.url;
  const [ana, bo] = [await signInAt(base, "ana"), await signInAt(base, "bo")];
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const tools = `${publicUrl}/builder/mcp/v2`;
  const mcp = camelRun.recorded(request => fetch(`${base}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; answer?: { action: "accept" | "decline" } } = {}) => {
    const message = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}), ...(options.answer ? { inputResponses: { input_1: options.answer } } : {}) },
    };
    const result = (await (await mcp(await camelRun.runtime.request(tools, message, identity))).json()).result;
    if (result.resultType === "input_required") return { asked: (result.inputRequests.input_1?.params ?? Object.values(result.inputRequests)[0]) as { url?: string; message: string }, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: null, value: result.isError ? text : JSON.parse(text) };
  };

  const bot = (await api(ana, "POST", "/api/bots", { name: "payments", description: "Takes payments" })).body.id as string;
  const secretAsk = (cookie: string, name: string) => api(cookie, "GET", `/api/bots/${bot}/secrets/${name}/ask`);
  const waitForSecret = (card: { message: string; url?: string }) =>
    camelRun.ask(identity.agent, { kind: "url", message: card.message, detail: { url: card.url!, origin: publicUrl }, audience: [USERS.ana.id] });
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}/secrets`)).body, { secrets: [], max: 25, available: true });

  // Added on its page: checked, sealed, and only its name comes back.
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/stripe-key`, { hosts: ["api.example"], value: KEY })).body.error.code, "invalid_name");
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"], value: "ab" })).body.error.code, "invalid_value");
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"], value: "one\ntwo" })).body.error.code, "invalid_value");
  assert.equal((await api(bo, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"], value: KEY })).status, 404);
  const saved = await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"], value: ` ${KEY}\n` });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.name, "STRIPE_KEY");
  assert.ok(!JSON.stringify(saved.body).includes(KEY));
  const listed = await api(ana, "GET", `/api/bots/${bot}/secrets`);
  assert.deepEqual(listed.body.secrets.map((secret: { name: string }) => secret.name), ["STRIPE_KEY"]);
  assert.ok(!JSON.stringify(listed.body).includes(KEY));
  assert.equal((await api(bo, "GET", `/api/bots/${bot}/secrets`)).status, 404);
  const [row] = (await pool().query("select sealed from bot_secrets where bot = $1", [bot])).rows;
  assert.ok(row.sealed.startsWith("aes:") && !row.sealed.includes(KEY));
  // Bound to its bot and name: the sealed value copied to another name doesn't open.
  await pool().query("insert into bot_secrets (bot, name, sealed, set_by) values ($1, 'OTHER', $2, $3)", [bot, row.sealed, USERS.ana.id]);
  await assert.rejects(store.values(bot, ["OTHER"]), /does not open/);
  await pool().query("delete from bot_secrets where bot = $1 and name = 'OTHER'", [bot]);
  assert.deepEqual(await store.values(bot, ["STRIPE_KEY", "NOPE"]), { STRIPE_KEY: KEY });
  assert.deepEqual(saved.body.hosts, ["api.example"]);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["*"] })).status, 400);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: [] })).status, 200);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example", "api.stripe.com"] })).status, 200);
  assert.equal((await store.values(bot, ["STRIPE_KEY"])).STRIPE_KEY, KEY);
  // NULL is the migration default for legacy rows; remain allowed on private bots, without console warnings.
  await pool().query("update bot_secrets set hosts = null where bot = $1", [bot]);
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    for (let n = 0; n < 2; n++) {
      const event = new EventSecrets(store.host(bot));
      const standIns = await event.load();
      await event.fill({ url: "https://legacy.example", headers: { key: standIns.STRIPE_KEY! } });
    }
  } finally { console.warn = warn; }
  // The same event re-reads policy and sharing from the value query on every fetch.
  const sharedEvent = new EventSecrets(store.host(bot));
  const sharedStandIns = await sharedEvent.load();
  const sharedRequest = { url: "https://api.example/", headers: { key: sharedStandIns.STRIPE_KEY! } };
  await sharedEvent.fill(sharedRequest);
  await pool().query("insert into bot_shares (bot) values ($1)", [bot]);
  await sharedEvent.fill(sharedRequest); // No collaborators yet.
  await pool().query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, USERS.bo.id]);
  await assert.rejects(sharedEvent.fill(sharedRequest), /owner must add its hosts.*shared bot/);
  await store.set(bot, "STRIPE_KEY", undefined, ["api.example"]);
  assert.equal((await sharedEvent.fill(sharedRequest)).headers!.key, KEY);
  // A value from another person keeps working on its allowed hosts. Only a replacement can change its policy.
  await pool().query("update bot_secrets set set_by = $2 where bot = $1", [bot, USERS.bo.id]);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["other.example"] })).body.error.code, "invalid_value");
  assert.equal((await sharedEvent.fill(sharedRequest)).headers!.key, KEY);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"], value: KEY })).status, 200);
  assert.equal((await pool().query("select set_by from bot_secrets where bot = $1", [bot])).rows[0].set_by, USERS.ana.id);
  assert.equal(warnings.length, 0);
  assert.ok(!JSON.stringify(warnings).includes(KEY));
  await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: ["api.example"] });
  // At most 25.
  for (let index = 1; index < 25; index++) assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/KEY_${index}`, { hosts: ["api.example"], value: `value-${index}` })).status, 200);
  assert.deepEqual([(await api(ana, "PUT", `/api/bots/${bot}/secrets/ONE_TOO_MANY`, { hosts: ["api.example"], value: "value-26" })).status], [409]);
  // A new value for one set is no new secret.
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/KEY_1`, { hosts: ["api.example"], value: "value-1b" })).status, 200);
  for (let index = 1; index < 25; index++) assert.equal((await api(ana, "DELETE", `/api/bots/${bot}/secrets/KEY_${index}`)).status, 204);
  assert.equal((await api(ana, "DELETE", `/api/bots/${bot}/secrets/KEY_1`)).status, 404);

  // camel-builder sees names only.
  const bots = (await call("list_bots", {})).value.bots as Array<{ id: string; secrets?: string[] }>;
  assert.deepEqual(bots.find(entry => entry.id === bot)?.secrets, ["STRIPE_KEY"]);
  // An unchanged existing secret is done, but any policy change waits for its owner.
  await pool().query("update bot_secrets set hosts = null where bot = $1 and name = 'STRIPE_KEY'", [bot]);
  assert.deepEqual((await call("request_bot_secret", { bot, name: "STRIPE_KEY" }, { key: "s-legacy" })).value, { done: true, name: "STRIPE_KEY" });
  const policy = async () => (await store.list(bot)).find(secret => secret.name === "STRIPE_KEY")!;
  const bodyArgs = { bot, name: "STRIPE_KEY", inBody: true };
  const bodyCard = await call("request_bot_secret", bodyArgs, { key: "s-body-only" });
  assert.equal(bodyCard.asked?.url, `${publicUrl}/bots/${bot}?tab=settings&secret=STRIPE_KEY&inBody=true`);
  assert.equal((await policy()).hosts, null);
  assert.equal((await policy()).inBody, false);
  assert.deepEqual((await call("request_bot_secret", bodyArgs, { key: "s-body-only", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add it now" });
  assert.equal((await policy()).inBody, false);
  // Replacing a value with policy omitted keeps the legacy host policy too.
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { value: KEY })).status, 200);
  assert.equal((await policy()).hosts, null);
  assert.equal((await policy()).inBody, false);

  const hostArgs = { bot, name: "STRIPE_KEY", hosts: ["api.example", "api.stripe.com"], inBody: true };
  const hostCard = await call("request_bot_secret", hostArgs, { key: "s-policy" });
  assert.equal(hostCard.asked?.url, `${publicUrl}/bots/${bot}?tab=settings&secret=STRIPE_KEY&hosts=api.example%2Capi.stripe.com&inBody=true`);
  assert.equal((await policy()).hosts, null);
  assert.equal((await policy()).inBody, false);
  // An accept alone cannot apply policy; only the owner API can save it.
  assert.match((await call("request_bot_secret", hostArgs, { key: "s-policy-unsaved", answer: { action: "accept" } })).value, /wasn't added/);
  assert.equal((await policy()).hosts, null);
  const policyInput = waitForSecret(hostCard.asked!);
  assert.deepEqual(await secretAsk(ana, "STRIPE_KEY"), { status: 200, body: { asked: true, hosts: hostArgs.hosts, inBody: true } });
  assert.deepEqual(await secretAsk(ana, "OTHER_KEY"), { status: 200, body: { asked: false } });
  // Even a matching URL on the editor's own agent cannot suggest policy for this bot.
  const boAgent = (await api(bo, "POST", "/api/builder/session")).body.agentId;
  camelRun.ask(boAgent, { kind: "url", message: hostCard.asked!.message, detail: { url: hostCard.asked!.url!, origin: publicUrl }, audience: [USERS.bo.id] });
  assert.deepEqual(await secretAsk(bo, "STRIPE_KEY"), { status: 200, body: { asked: false } });
  await pool().query("delete from bot_shares where bot = $1", [bot]);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: hostArgs.hosts, inBody: true })).status, 200);
  assert.equal(policyInput.state, "answered");
  assert.deepEqual(await secretAsk(ana, "STRIPE_KEY"), { status: 200, body: { asked: false } });
  assert.deepEqual((await call("request_bot_secret", hostArgs, { key: "s-policy", answer: { action: "accept" } })).value, { done: true, name: "STRIPE_KEY" });
  assert.deepEqual((await policy()).hosts, hostArgs.hosts);
  assert.equal((await policy()).inBody, true);
  assert.equal((await store.values(bot, ["STRIPE_KEY"])).STRIPE_KEY, KEY);
  assert.deepEqual((await call("request_bot_secret", { bot, name: "STRIPE_KEY", hosts: [...hostArgs.hosts].reverse(), inBody: true }, { key: "s-same" })).value, { done: true, name: "STRIPE_KEY" });

  // A replacement also leaves the saved policy intact until the owner saves the card.
  const replaceArgs = { bot, name: "STRIPE_KEY", replace: true, hosts: ["api.example"], inBody: false };
  const replaceCard = await call("request_bot_secret", replaceArgs, { key: "s-replace-policy" });
  assert.equal(replaceCard.asked?.url, `${publicUrl}/bots/${bot}?tab=settings&secret=STRIPE_KEY&hosts=api.example&inBody=false`);
  waitForSecret(replaceCard.asked!);
  assert.deepEqual((await secretAsk(ana, "STRIPE_KEY")).body, { asked: true, hosts: replaceArgs.hosts, inBody: false });
  assert.deepEqual((await policy()).hosts, hostArgs.hosts);
  assert.equal((await policy()).inBody, true);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/STRIPE_KEY`, { hosts: replaceArgs.hosts, inBody: false })).status, 200);
  assert.deepEqual((await call("request_bot_secret", replaceArgs, { key: "s-replace-policy", answer: { action: "accept" } })).value, { done: true, name: "STRIPE_KEY" });
  assert.deepEqual((await policy()).hosts, ["api.example"]);
  assert.equal((await policy()).inBody, false);
  // HMAC/platform secrets need no hosts, including custom names.
  const signing = await call("request_bot_secret", { bot, name: "CUSTOM_SIGNING_KEY", hosts: [] }, { key: "s-signing" });
  waitForSecret(signing.asked!);
  assert.deepEqual((await secretAsk(ana, "CUSTOM_SIGNING_KEY")).body, { asked: true, hosts: [] });
  for (const name of ["GITHUB_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET", "ROBLOX_GAME_SECRET", "ROBLOX_API_KEY", "ERLC_SERVER_KEY", "CUSTOM_SIGNING_KEY"]) {
    assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/${name}`, { value: "signing-key" })).status, 200);
    await store.remove(bot, name);
  }
  assert.match(String((await call("request_bot_secret", { bot, hosts: ["api.example"], name: "twitch key" }, { key: "s-1" })).value), /upper-case/);
  const { asked } = await call("request_bot_secret", { bot, hosts: ["api.example"], name: "TWITCH_CLIENT_SECRET" }, { key: "s-2" });
  assert.equal(asked?.url, `${publicUrl}/bots/${bot}?tab=settings&secret=TWITCH_CLIENT_SECRET&hosts=api.example`);
  assert.equal(asked?.message, "Add TWITCH_CLIENT_SECRET for @payments");
  const input = waitForSecret(asked!);
  assert.deepEqual((await secretAsk(ana, "TWITCH_CLIENT_SECRET")).body, { asked: true, hosts: ["api.example"] });
  // Another secret saved answers nothing; this one answers the card, as the owner, with nothing in it.
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/OTHER_KEY`, { hosts: ["api.example"], value: "other-value" })).status, 200);
  assert.equal(input.state, "pending");
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/secrets/TWITCH_CLIENT_SECRET`, { hosts: ["api.example"], value: "twitch-secret-value" })).status, 200);
  assert.equal(input.state, "answered");
  assert.deepEqual(input.answer?.by, { via: "api", actor: USERS.ana.id });
  assert.equal(input.answer?.content, undefined);
  assert.deepEqual((await call("request_bot_secret", { bot, hosts: ["api.example"], name: "TWITCH_CLIENT_SECRET" }, { key: "s-2", answer: { action: "accept" } })).value, { done: true, name: "TWITCH_CLIENT_SECRET" });
  // Declined: done false.
  assert.ok((await call("request_bot_secret", { bot, hosts: ["api.example"], name: "GEMINI_KEY" }, { key: "s-3" })).asked);
  assert.deepEqual((await call("request_bot_secret", { bot, hosts: ["api.example"], name: "GEMINI_KEY" }, { key: "s-3", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add it now" });
  // No value ever reached camelRun.
  for (const value of [KEY, "twitch-secret-value", "other-value"]) assert.ok(!JSON.stringify(camelRun.calls).includes(value));

  // Its code, live and in a preview: ctx.secrets holds names, and a fetch carries the value, which the API echoes back.
  const heard: string[] = [];
  const echo = createServer((request, response) => {
    heard.push(String(request.headers.authorization));
    response.setHeader("content-type", "text/plain");
    response.end(`you sent ${request.headers.authorization}`);
  });
  await new Promise<void>(resolve => echo.listen(0, "127.0.0.1", resolve));
  after(() => echo.close());
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = { messages: true };
    export default {
      async message(event, ctx) {
        const res = await ctx.fetch("http://api.example:${(echo.address() as { port: number }).port}/", { headers: { authorization: "Bearer " + ctx.secrets.STRIPE_KEY } });
        console.log(Object.keys(ctx.secrets).join(","), res.body);
      },
    };
  ` }, "bot.ts", { pool: v8 });
  await node.release(bot, (await node.versions.create(bot, script, manifest)).version);
  const event = { kind: "message" as const, bot, guild: "100000000000000002", channel: "200000000000000002", user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), message: { id: "900000000000000001", content: "pay", mentionsBot: true } };
  const live = await node.dispatcher.dispatch(event);
  assert.ok(live.ran && live.outcome.ok, JSON.stringify(live));
  const previewed = await node.dispatcher.preview({ bot, owner: USERS.ana.id, store: `${bot}--preview-0`, script, manifest, event });
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
  assert.deepEqual(heard, [`Bearer ${KEY}`, `Bearer ${KEY}`]);
  for (const outcome of [live.outcome, previewed.outcome]) {
    assert.deepEqual(outcome.logs.map(log => log.message), ["OTHER_KEY,STRIPE_KEY,TWITCH_CLIENT_SECRET you sent Bearer [hidden: secret STRIPE_KEY]"]);
  }
  const kept = JSON.stringify((await pool().query("select * from bot_logs where bot = $1", [bot])).rows);
  assert.ok(!kept.includes(KEY));

  // Deleting the bot deletes its secrets.
  assert.equal((await api(ana, "DELETE", `/api/bots/${bot}`)).status, 204);
  assert.equal((await pool().query("select count(*)::int as n from bot_secrets where bot = $1", [bot])).rows[0].n, 0);
});
