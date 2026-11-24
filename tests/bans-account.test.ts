// A banned account (src/app/bans.ts) can't get in, build, make an account or earn credits: Discord sign-in (Auth),
// sessions, ChatGPT/MCP tokens (OAuth), camel-builder (Builder.admit, answers, tool calls), DMs to camelBot and
// /camel create (BuilderDm), /camel invite, and referral credits (Referrals). Postgres is real, a schema of its own;
// Discord and camelRun are faked at their HTTP boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Auth, SESSION_COOKIE, type SigninError } from "../src/api/auth.ts";
import { OAuth } from "../src/api/oauth.ts";
import { OAuthCounts } from "../src/api/oauth-counts.ts";
import { Builder } from "../src/api/builder.ts";
import { BuilderDm } from "../src/app/builder-dm.ts";
import { Referrals } from "../src/app/referrals.ts";
import { ACCOUNT_BANNED, Bans } from "../src/app/bans.ts";
import { createCommand } from "../src/discord/camel/create.ts";
import { inviteCommand } from "../src/discord/camel/invite.ts";
import type { CamelInvocation } from "../src/discord/camel/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const publicUrl = "https://bots.example";
const PEOPLE = {
  ana: { id: "320000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "320000000000000002", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "320000000000000003", username: "cy", global_name: "Cy", avatar: null },
  di: { id: "320000000000000004", username: "di", global_name: "Di", avatar: null },
  ed: { id: "320000000000000005", username: "ed", global_name: "Ed", avatar: null },
  fy: { id: "320000000000000006", username: "fy", global_name: "Fy", avatar: null },
  gu: { id: "320000000000000007", username: "gu", global_name: "Gu", avatar: null },
};
type Who = keyof typeof PEOPLE;
const BANNED = { status: 403, code: "account_banned" };
const by = { by: "operator", via: "ops-api", reason: "spam" };

// Discord: OAuth (the code names the person), who they are, and no servers.
const discord = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.method === "POST" && req.url === "/oauth2/token") {
    return send(200, { access_token: `token-${new URLSearchParams(Buffer.concat(chunks).toString()).get("code")}`, expires_in: 3600 });
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as Who | undefined;
  if (!who || !PEOPLE[who]) return send(401, { message: "401: Unauthorized", code: 0 });
  if (req.url === "/users/@me") return send(200, PEOPLE[who]);
  if (req.url === "/users/@me/guilds") return send(200, []);
  send(404, { message: "404: Not Found", code: 0 });
});
await new Promise<void>(resolve => discord.listen(0, "127.0.0.1", resolve));
after(() => discord.close());

const db = (await testDatabase()).pool();
const auth = new Auth({
  db, publicUrl, clientId: "c", clientSecret: "s", sessionSecret: "x".repeat(32),
  apiBase: `http://127.0.0.1:${(discord.address() as AddressInfo).port}`,
});
const bans = new Bans({ db });
const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const log = console.log;
  console.log = () => {};
  try { return await run(); } finally { console.log = log; }
};
const ban = (who: Who) => quietly(() => bans.banUser(PEOPLE[who].id, by));
const account = async (who: Who) => (await db.query("select name from users where id = $1", [PEOPLE[who].id])).rows[0] as { name: string } | undefined;
const make = (who: Who, name: string = PEOPLE[who].username) =>
  db.query("insert into users (id, name) values ($1, $2) on conflict do nothing", [PEOPLE[who].id, name]);
const sessions = async (who: Who) => Number((await db.query("select count(*) from sessions where user_id = $1", [PEOPLE[who].id])).rows[0].count);

/** A sign-in with Discord as `who`, back in the browser it started in (`here`), or in another one. */
async function signIn(who: Who, here = true) {
  const authorize = await auth.start();
  const callback = new URL(`${publicUrl}/auth/discord/callback?code=${who}&state=${new URL(authorize).searchParams.get("state")}`);
  const headers: Record<string, string> = here ? { cookie: auth.startCookie(authorize)!.split(";")[0]! } : {};
  return quietly(async () => {
    const signed = await auth.finish(callback, new Request(callback, { headers }));
    if (!signed.held) await signed.signupContext;
    return signed;
  });
}

// camelRun, faked at its HTTP API: every call is kept, and answered {}.
const camelRunCalls: Array<{ method: string; path: string; body: unknown }> = [];
const camelRunFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  camelRunCalls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (url.pathname === "/v2/agents/agent-di" && (init?.method ?? "GET") === "GET") {
    return Response.json({ id: "agent-di", repoId: null, branch: "main", activeRunId: "run_di_1", lastRun: null });
  }
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
let creditReads = 0;
const credits = {
  today: async () => { creditReads++; throw new Error("credits read"); },
  accountCreated: () => {},
};
const builder = new Builder({
  db, credits: credits as never, camelRun: { url: "https://camelrun.test", apiKey: "k", fetch: camelRunFetch }, publicUrl, auth: {} as Auth, bots: {} as never,
});

// Discord's REST, faked: every post kept.
const posts: Array<{ path: string; content: string }> = [];
const rest = {
  checkDm: async () => {},
  post: async (path: string, init: { body: { content?: string } }) => { posts.push({ path, content: init.body.content ?? "" }); return { id: String(10n ** 17n + BigInt(posts.length)) }; },
  patch: async () => ({}),
};
const directory = { recordSent: async () => {}, switchDm: async () => {} };
const dms = new BuilderDm({
  db, node: "bans-test", builder, camelRun: {} as never, rest: rest as never, applicationId: "500000000000000001", directory: directory as never, publicUrl,
});
const DM = "700000000000000001";
const message = (who: Who, content: string) => ({ id: String(BigInt(Date.now() - 1420070400000) << 22n), channel_id: DM, author: PEOPLE[who], content, attachments: [] });
const turns = async (who: Who) => Number((await db.query("select (select count(*) from builder_dm_turns where owner = $1) + (select count(*) from builder_dm_waiting where owner = $1) as n", [PEOPLE[who].id])).rows[0].n);

test("a banned account's Discord sign-in is refused before its account is touched or a session made", async () => {
  await make("ana", "Old name");
  await ban("ana");
  await assert.rejects(signIn("ana"), (error: SigninError) => error.code === "account_banned" && error.status === 403 && error.stage === "save");
  // Back in another browser: no held sign-in either.
  await assert.rejects(signIn("ana", false), { code: "account_banned" });
  assert.equal((await account("ana"))?.name, "Old name");
  assert.equal(await sessions("ana"), 0);
  assert.equal(Number((await db.query("select count(*) from signin_holds")).rows[0].count), 0);
});

test("a Discord id banned before it has an account can't sign in, and no account is made", async () => {
  await ban("bo");
  assert.equal(await account("bo"), undefined);
  await assert.rejects(signIn("bo"), { code: "account_banned" });
  assert.equal(await account("bo"), undefined);
  assert.equal(await sessions("bo"), 0);
});

test("a held sign-in finished after a ban is refused", async () => {
  const held = await signIn("gu", false);
  assert.ok(held.held);
  await ban("gu");
  const request = new Request(`${publicUrl}/auth/discord/finish`, { headers: { cookie: held.cookie.split(";")[0]! } });
  await assert.rejects(quietly(() => auth.confirm(request, new URLSearchParams({ hold: held.token, decision: "finish" }))), { code: "account_banned" });
  assert.equal(await sessions("gu"), 0);
});

test("a ban ends the account's sessions at once, and a session of a banned account never counts", async () => {
  const signed = await signIn("cy");
  assert.ok(!signed.held);
  const request = new Request(publicUrl, { headers: { cookie: signed.cookie.split(";")[0]! } });
  assert.equal((await auth.session(request))?.user.id, PEOPLE.cy.id);
  await ban("cy");
  assert.equal(await auth.session(request), null);
  // One made while the ban was under way.
  const id = randomBytes(32).toString("base64url");
  await db.query("insert into sessions (id, user_id, expires_at) values ($1, $2, now() + interval '1 day')", [id, PEOPLE.cy.id]);
  assert.equal(await auth.session(new Request(publicUrl, { headers: { cookie: `${SESSION_COOKIE}=${auth.seal(id)}` } })), null);
});

test("Builder.admit refuses a banned account first, before its credits are read or the message counted", async () => {
  await make("di");
  await ban("di");
  creditReads = 0;
  assert.deepEqual(await builder.admit(PEOPLE.di.id, "agent-di", "web"), { text: ACCOUNT_BANNED, credit: false });
  assert.deepEqual(await builder.admit(PEOPLE.di.id, "agent-di", "heal", false), { text: ACCOUNT_BANNED, credit: false });
  assert.equal(creditReads, 0);
  assert.equal(Number((await db.query("select count(*) from builder_sends where owner = $1", [PEOPLE.di.id])).rows[0].count), 0);
});

test("Builder.discordUser refuses a banned id, with an account or not yet, and writes nothing", async () => {
  await make("ed", "Ed before");
  await ban("ed");
  await assert.rejects(builder.discordUser({ ...PEOPLE.ed, global_name: "Ed after" }), BANNED);
  assert.equal((await account("ed"))?.name, "Ed before");
  const nobody = { id: "320000000000000099", username: "nobody" };
  await quietly(() => bans.banUser(nobody.id, by));
  await assert.rejects(builder.discordUser(nobody), BANNED);
  assert.equal((await db.query("select 1 from users where id = $1", [nobody.id])).rowCount, 0);
});

test("a banned account can't answer camel-builder's cards, and its tool calls are refused", async () => {
  await make("di");
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, 'agent-di', '', 'v2', 'agent-di') on conflict do nothing", [PEOPLE.di.id]);
  camelRunCalls.length = 0;
  await assert.rejects(builder.answerInput("agent-di", "inp_1", { action: "accept" }, { id: PEOPLE.di.id }), BANNED);
  assert.equal(camelRunCalls.length, 0);
  // A turn still running gets nothing done.
  const caller = (builder as unknown as { caller(identity: unknown): Promise<unknown> }).caller.bind(builder);
  await assert.rejects(caller({ agent: "agent-di", subject: PEOPLE.di.id, context: { builder: "user" } }), new RegExp(ACCOUNT_BANNED.replace(".", "\\.")));
});

test("Builder.stopTurn aborts the account's camel-builder; nothing to stop is fine", async () => {
  camelRunCalls.length = 0;
  await builder.stopTurn(PEOPLE.di.id);
  assert.deepEqual(camelRunCalls, [{ method: "POST", path: "/v2/agents/agent-di/abort", body: {} }]);
  camelRunCalls.length = 0;
  await builder.stopTurn("320000000000000098");
  assert.deepEqual(camelRunCalls, []);
});

test("a DM to camelBot from a banned account gets one plain reply: no account, no turn, nothing kept", async () => {
  await make("fy");
  await ban("fy");
  posts.length = 0;
  camelRunCalls.length = 0;
  await quietly(() => dms.message(message("fy", "build me a bot that DMs everyone") as never));
  assert.deepEqual(posts, [{ path: `/channels/${DM}/messages`, content: ACCOUNT_BANNED }]);
  assert.equal(await turns("fy"), 0);
  // More DMs soon after get no answer: a flood gets one.
  posts.length = 0;
  await quietly(() => dms.message(message("fy", "and again") as never));
  assert.equal(posts.length, 0);
  // A Discord id banned before it has an account: none is made.
  posts.length = 0;
  await quietly(() => dms.message(message("bo", "hi") as never));
  assert.deepEqual(posts.map(post => post.content), [ACCOUNT_BANNED]);
  assert.equal(await account("bo"), undefined);
  assert.equal(await turns("bo"), 0);
  assert.equal(camelRunCalls.length, 0);
});

test("/camel create answers a banned account plainly, and opens no DM", async () => {
  posts.length = 0;
  const interaction = { id: "1", application_id: "500000000000000001", type: 2, token: "t", channel_id: "800000000000000001", user: PEOPLE.fy };
  const invocation = { interaction, user: { id: PEOPLE.fy.id, name: "Fy", avatar: null }, guild: null, channel: interaction.channel_id, permissions: null, options: { idea: "spam bot" } };
  assert.equal(await quietly(() => createCommand(dms).run(invocation as unknown as CamelInvocation)), ACCOUNT_BANNED);
  assert.deepEqual(posts, []);
  assert.equal(Number((await db.query("select count(*) from camel_create_runs where user_id = $1", [PEOPLE.fy.id])).rows[0].count), 0);
  assert.equal(await turns("fy"), 0);
});

test("a banned account's click on a card answers nothing: it is told so", async () => {
  posts.length = 0;
  camelRunCalls.length = 0;
  for (const customId of ["cb:a:inp_1:y", "cb:t:1", "cb:p:b1"]) {
    const interaction = { id: "2", application_id: "500000000000000001", type: 3, token: "tok", channel_id: DM, user: PEOPLE.di, data: { custom_id: customId } };
    dms.component(interaction as never);
  }
  for (let wait = 0; posts.length < 3 && wait < 100; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(posts, Array(3).fill({ path: "/webhooks/500000000000000001/tok", content: ACCOUNT_BANNED }));
  assert.equal(camelRunCalls.length, 0);
});

test("/camel invite gives a banned account no link", async () => {
  const referrals = { covered: () => true, summary: async () => { throw new Error("no summary for a banned account"); } };
  const interaction = { id: "3", application_id: "500000000000000001", type: 2, token: "t", user: PEOPLE.fy };
  const invocation = { interaction, user: { id: PEOPLE.fy.id, name: "Fy", avatar: null }, guild: null, channel: null, permissions: null, options: {} };
  assert.equal(await inviteCommand(referrals as never, builder, publicUrl).run(invocation as unknown as CamelInvocation), ACCOUNT_BANNED);
});

test("referrals: a banned account earns nothing as the referrer or the friend, and its code takes no claims", async () => {
  const granted: string[] = [];
  const service = new Referrals({ db, credits: { grant: async (user: string) => { granted.push(user); } } as never, mode: "on", team: [], monthlyUsd: 100000 });
  const person = async (name: string, live = false) => {
    const id = `33${String(BigInt(`0x${randomBytes(7).toString("hex")}`)).padStart(16, "0").slice(0, 16)}`;
    await db.query("insert into users (id, name) values ($1, $2)", [id, name]);
    if (live) {
      const bot = `b${randomBytes(8).toString("hex")}`;
      await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, id]);
      await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [bot]);
    }
    return id;
  };
  const claim = (friend: string, code: string) => quietly(() => service.claim({ friend, code, isNew: true, email: null, verifiedEmail: false }));
  const build = async (friend: string) => {
    await db.query("insert into builder_sends (owner, source) values ($1, 'web')", [friend]);
    await quietly(() => service.qualify(friend));
  };

  // A banned referrer: its code is turned off and found no more.
  const referrer = await person("Ref", true);
  const code = (await service.codeFor(referrer))!;
  await quietly(() => bans.banUser(referrer, by));
  assert.ok((await db.query("select disabled_at from referral_codes where user_id = $1", [referrer])).rows[0].disabled_at);
  assert.equal(await service.lookup(code), null);
  assert.equal(await service.codeFor(referrer), null);
  const friend = await person("Friend");
  await claim(friend, code);
  assert.equal((await db.query("select 1 from referrals where friend = $1", [friend])).rowCount, 0);

  // A claim made before its referrer's ban: the friend still gets theirs, the banned referrer nothing.
  const referrer2 = await person("Ref2", true);
  const code2 = (await service.codeFor(referrer2))!;
  const friend2 = await person("Friend2");
  await claim(friend2, code2);
  await quietly(() => bans.banUser(referrer2, by));
  await build(friend2);
  await quietly(() => service.round());
  assert.deepEqual(granted, [friend2]);

  // A banned friend: a claim of theirs is refused; one from before their ban never qualifies or pays.
  granted.length = 0;
  const referrer3 = await person("Ref3", true);
  const code3 = (await service.codeFor(referrer3))!;
  const friend3 = await person("Friend3");
  await quietly(() => bans.banUser(friend3, by));
  await claim(friend3, code3);
  assert.equal((await db.query("select 1 from referrals where friend = $1", [friend3])).rowCount, 0);
  const friend4 = await person("Friend4");
  await claim(friend4, code3);
  await quietly(() => bans.banUser(friend4, by));
  await build(friend4);
  await quietly(() => service.round());
  assert.equal((await db.query("select state from referrals where friend = $1", [friend4])).rows[0].state, "pending");
  assert.deepEqual(granted, []);
});

test("MCP: a banned account's tokens stop at once, refresh too, and a code given before the ban makes no grant", async () => {
  const oauth = new OAuth({ db, auth, publicUrl, secret: "x".repeat(32), counts: new OAuthCounts({ db, node: "bans-test" }) });
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const owner = "320000000000000077";
  await db.query("insert into users (id, name) values ($1, 'Mcp')", [owner]);
  const client = oauth.register({ redirect_uris: ["https://chatgpt.example/callback"], token_endpoint_auth_method: "none", client_name: "ChatGPT" });
  const grant = async () => {
    const id = `grt_${randomBytes(6).toString("hex")}`, access = `cbo_${randomBytes(16).toString("hex")}`, refresh = `cbr_${randomBytes(16).toString("hex")}`;
    await db.query("insert into mcp_grants (id, owner, client_id, client_name) values ($1, $2, $3, 'ChatGPT')", [id, owner, client.client_id]);
    await db.query("insert into mcp_tokens (sha256, kind, grant_id, expires_at) values ($1, 'access', $3, now() + interval '1 hour'), ($2, 'refresh', $3, now() + interval '1 day')", [sha(access), sha(refresh), id]);
    return { access, refresh };
  };
  const token = (form: Record<string, string>) => oauth.handle(new Request(`${publicUrl}/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: client.client_id, ...form }),
  }));
  const before = await grant();
  assert.equal((await oauth.authenticate(`Bearer ${before.access}`))?.owner, owner);
  const verifier = randomBytes(32).toString("base64url"), code = `cbc_${randomBytes(16).toString("hex")}`;
  await db.query("insert into mcp_tokens (sha256, kind, expires_at, data) values ($1, 'code', now() + interval '10 minutes', $2)", [sha(code), JSON.stringify({
    owner, clientId: client.client_id, clientName: "ChatGPT", redirectUri: "https://chatgpt.example/callback",
    challenge: createHash("sha256").update(verifier).digest("base64url"), resource: "bots",
  })]);

  await quietly(() => bans.banUser(owner, by));
  assert.equal(await oauth.authenticate(`Bearer ${before.access}`), undefined);
  // A grant made while the ban was under way doesn't work either.
  const racing = await grant();
  assert.equal(await oauth.authenticate(`Bearer ${racing.access}`), undefined);
  const refreshed = await token({ grant_type: "refresh_token", refresh_token: racing.refresh });
  assert.equal(refreshed?.status, 400);
  assert.equal((await refreshed!.json()).error, "invalid_grant");
  const exchanged = await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: "https://chatgpt.example/callback" });
  assert.equal(exchanged?.status, 400);
  assert.deepEqual(await exchanged!.json(), { error: "invalid_grant", error_description: ACCOUNT_BANNED });
  assert.equal(Number((await db.query("select count(*) from mcp_grants where owner = $1", [owner])).rows[0].count), 1);
});
