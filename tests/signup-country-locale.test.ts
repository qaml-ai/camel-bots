// Where accounts are from and their language (migrations/124_user_country_locale.sql): the country Cloudflare says a
// request came from and the locale Discord says (countryOf and discordLocale, src/api/signup-context.ts), what a web
// sign-in keeps of them (Auth.save: the country once, the locale every time), and the ops readouts built on them
// (src/ops/queries.ts dashboardUsers and signupsDaily, as src/ops/mcp.ts's users and signups_daily tools answer them).
// Discord is faked at its HTTP boundary; Postgres is real, a schema of its own.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Auth, HOLD_COOKIE } from "../src/api/auth.ts";
import { countryOf, discordLocale, localeLanguage } from "../src/api/signup-context.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { testDatabase } from "./storage-helpers.ts";

const TEAM = "310000000000000900";
type Person = { id: string; username: string; global_name: string | null; avatar: null; locale?: unknown };
const PEOPLE: Record<string, Person> = {
  lea: { id: "310000000000000001", username: "lea", global_name: "Lea", avatar: null, locale: "pt-BR" },
  max: { id: "310000000000000002", username: "max", global_name: null, avatar: null, locale: "fr" },
  dot: { id: "310000000000000003", username: "dot", global_name: null, avatar: null, locale: "es-419" },
  kai: { id: "310000000000000004", username: "kai", global_name: null, avatar: null, locale: "ja" },
};

// Discord: OAuth (the code names the person), who they are (their locale as set above), and no servers.
const discord = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.method === "POST" && req.url === "/oauth2/token") {
    return send(200, { access_token: `token-${new URLSearchParams(Buffer.concat(chunks).toString()).get("code")}`, expires_in: 3600 });
  }
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (!who || !PEOPLE[who]) return send(401, { message: "401: Unauthorized", code: 0 });
  if (req.url === "/users/@me") return send(200, PEOPLE[who]);
  if (req.url === "/users/@me/guilds") return send(200, []);
  send(404, { message: "404: Not Found", code: 0 });
});
await new Promise<void>(resolve => discord.listen(0, "127.0.0.1", resolve));
after(() => discord.close());

const { pool } = await testDatabase();
const db = pool();
const auth = new Auth({
  db, team: [TEAM], publicUrl: "https://bots.example", clientId: "c", clientSecret: "s", sessionSecret: "x".repeat(32),
  apiBase: `http://127.0.0.1:${(discord.address() as AddressInfo).port}`,
});

/** Quietly: a new account's servers are read and logged after its sign-in. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try { return await run(); }
  finally { console.log = log; }
}

/**
 * A sign-in with Discord as `who`, start to finish, back in the browser it started in, with Cloudflare's CF-IPCountry
 * header as `country` says it (none when undefined).
 */
async function signIn(who: string, country?: string) {
  const authorize = await auth.start();
  const callback = new URL(`https://bots.example/auth/discord/callback?code=${who}&state=${new URL(authorize).searchParams.get("state")}`);
  const headers: Record<string, string> = { cookie: auth.startCookie(authorize)!.split(";")[0]! };
  if (country !== undefined) headers["cf-ipcountry"] = country;
  return await quietly(async () => {
    const signed = await auth.finish(callback, new Request(callback, { headers }));
    assert.ok(!signed.held);
    await signed.signupContext;
    return signed;
  });
}

const stored = async (who: string) =>
  (await db.query("select country, locale from users where id = $1", [PEOPLE[who]!.id])).rows[0] as { country: string | null; locale: string | null } | undefined;

test("countryOf: Cloudflare's two-letter code, uppercase; unknown (XX), Tor (T1) and anything else are none", () => {
  const of = (value?: string) => countryOf(new Request("https://bots.example/auth/discord/callback", value === undefined ? {} : { headers: { "cf-ipcountry": value } }));
  assert.equal(of("BR"), "BR");
  assert.equal(of("us"), "US");
  assert.equal(of(" de "), "DE");
  for (const none of [undefined, "", "XX", "xx", "T1", "USA", "U", "1A", "U$", "203.0.113.7"]) assert.equal(of(none), null, String(none));
});

test("discordLocale: Discord's locales as they are; anything else is none", () => {
  for (const locale of ["en-US", "en-GB", "pt-BR", "es-419", "es-ES", "zh-CN", "zh-TW", "sv-SE", "fr", "id", "ja"]) assert.equal(discordLocale(locale), locale);
  for (const none of [undefined, null, 42, {}, "", "EN-us", "en_US", "english", "en-", "-US", "en-US-x-twain", "en-USAAA", "e".repeat(11), "<b>en</b>", "en US"]) {
    assert.equal(discordLocale(none), null, JSON.stringify(none));
  }
});

test("localeLanguage: Discord's locales as BCP 47 language tags, regions kept; none for anything else", () => {
  // Every locale Discord has (https://discord.com/developers/docs/reference#locales).
  for (const locale of ["id", "da", "de", "en-GB", "en-US", "es-ES", "es-419", "fr", "hr", "it", "lt", "hu", "nl", "no", "pl", "pt-BR", "ro", "fi", "sv-SE", "vi", "tr", "cs", "el", "bg", "ru", "uk", "hi", "th", "zh-CN", "ja", "zh-TW", "ko"]) {
    assert.equal(localeLanguage(locale), locale);
  }
  assert.equal(localeLanguage("pt-br"), "pt-BR");
  assert.equal(localeLanguage("zh_TW"), "zh-TW");
  for (const none of [undefined, null, 42, "", "zz", "english", "x-private", "en--US"]) assert.equal(localeLanguage(none), null, JSON.stringify(none));
});

test("a web sign-in keeps the country once and the locale each time; values that don't look right change nothing", async () => {
  // Lea signs up from Brazil, her Discord in Brazilian Portuguese.
  const first = await signIn("lea", "BR");
  assert.equal(first.isNew, true);
  assert.deepEqual(await stored("lea"), { country: "BR", locale: "pt-BR" });
  // Later from the US, her Discord switched to English: the country stays where she signed up, the locale follows.
  PEOPLE.lea!.locale = "en-US";
  assert.equal((await signIn("lea", "US")).isNew, false);
  assert.deepEqual(await stored("lea"), { country: "BR", locale: "en-US" });
  // Discord answers a locale that doesn't look like one, or none: the one she had stays.
  for (const locale of ["en_US", "not a locale at all", null, undefined]) {
    PEOPLE.lea!.locale = locale;
    await signIn("lea", "CA");
    assert.deepEqual(await stored("lea"), { country: "BR", locale: "en-US" }, String(locale));
  }

  // Max signs up where Cloudflare doesn't know the country, then over Tor, then with no header (not behind Cloudflare):
  // none yet. His first sign-in with a country keeps it for good.
  await signIn("max", "XX");
  assert.deepEqual(await stored("max"), { country: null, locale: "fr" });
  await signIn("max", "T1");
  await signIn("max");
  assert.deepEqual(await stored("max"), { country: null, locale: "fr" });
  await signIn("max", "de");
  await signIn("max", "FR");
  assert.deepEqual(await stored("max"), { country: "DE", locale: "fr" });

  // An account made in Discord by a DM to camelBot has neither: its first web sign-in fills both, and it keeps its source.
  await db.query("insert into users (id, name, signup_ref) values ($1, 'dot', 'discord-dm')", [PEOPLE.dot!.id]);
  assert.deepEqual(await stored("dot"), { country: null, locale: null });
  assert.equal((await signIn("dot", "MX")).isNew, false);
  assert.deepEqual(await stored("dot"), { country: "MX", locale: "es-419" });
  assert.equal((await db.query("select signup_ref from users where id = $1", [PEOPLE.dot!.id])).rows[0].signup_ref, "discord-dm");
});

test("a sign-in finished in another browser keeps them too: the locale from Discord's answer, the country of the browser that finished it", async () => {
  const authorize = await auth.start();
  const callback = new URL(`https://bots.example/auth/discord/callback?code=kai&state=${new URL(authorize).searchParams.get("state")}`);
  // Back without the start cookie: held until Kai finishes it in this browser.
  const held = await auth.finish(callback, new Request(callback, { headers: { "cf-ipcountry": "JP" } }));
  assert.ok(held.held);
  assert.equal(await stored("kai"), undefined);
  const finish = new Request("https://bots.example/auth/discord/finish", { method: "POST", headers: { cookie: `${HOLD_COOKIE}=${held.token}`, "cf-ipcountry": "JP" } });
  const signed = await quietly(async () => {
    const signed = await auth.confirm(finish, new URLSearchParams({ hold: held.token, decision: "finish" }));
    await signed?.signupContext;
    return signed;
  });
  assert.equal(signed?.isNew, true);
  assert.deepEqual(await stored("kai"), { country: "JP", locale: "ja" });
});

test("users says each account's country and locale; signups_daily counts each day and source's countries and locales, most first, and those not recorded", async () => {
  const tools = Object.fromEntries(opsTools(db, [TEAM]).map(tool => [tool.name, tool]));
  const rows = async (name: string, args: Record<string, unknown> = {}) => (await tools[name]!.run(tools[name]!.input.parse(args))).rows as any[];
  // Three days ago, apart from the sign-ins above (today): four direct sign-ups (two from Brazil, one in English; one
  // from the US with no locale yet; one with neither), one from the Discord page in French, and the team's (in no row).
  const at = "now() - interval '3 days'";
  await db.query(`insert into users (id, name, username, signup_ref, country, locale, created_at) values
    ('c1', 'One', 'one', null, 'BR', 'pt-BR', ${at}), ('c2', 'Two', 'two', null, 'BR', 'en-US', ${at}), ('c3', 'Three', 'three', null, 'US', null, ${at}),
    ('c4', 'Four', 'four', null, null, null, ${at}), ('c5', 'Five', 'five', 'discord-page', null, 'fr', ${at}), ($1, 'Teammate', 'teammate', null, 'US', 'en-US', ${at})`, [TEAM]);
  const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  const daily = (await rows("signups_daily", { days: 30 })).filter(row => row.day === day);
  assert.deepEqual(daily, [
    {
      day, source: "direct", count: 4, manages_a_server: 0, shares_a_server: 0, unknown: 4,
      countries: { BR: 2, US: 1 }, country_unknown: 1, locales: { "en-US": 1, "pt-BR": 1 }, locale_unknown: 2,
    },
    {
      day, source: "discord-page", count: 1, manages_a_server: 0, shares_a_server: 0, unknown: 1,
      countries: {}, country_unknown: 1, locales: { fr: 1 }, locale_unknown: 0,
    },
  ]);
  // Most first, then by code.
  assert.deepEqual(Object.keys(daily[0].countries), ["BR", "US"]);
  assert.deepEqual(Object.keys(daily[0].locales), ["en-US", "pt-BR"]);
  // Today's: the web sign-ins above, direct, each with what it kept.
  const today = (await rows("signups_daily", { days: 30 })).filter(row => row.day === new Date().toISOString().slice(0, 10));
  assert.deepEqual(today.map(row => [row.source, row.count, row.countries, row.country_unknown, row.locales, row.locale_unknown]), [
    ["direct", 3, { BR: 1, DE: 1, JP: 1 }, 0, { "en-US": 1, fr: 1, ja: 1 }, 0],
    ["discord-dm", 1, { MX: 1 }, 0, { "es-419": 1 }, 0],
  ]);

  const users = await rows("users");
  const one = users.find(row => row.id === "c1");
  assert.deepEqual([one.country, one.locale], ["BR", "pt-BR"]);
  assert.deepEqual(Object.keys(one).slice(-3), ["country", "locale", "banned_at"]);
  assert.deepEqual([users.find(row => row.id === "c4").country, users.find(row => row.id === "c4").locale], [null, null]);
  // Said in the tools' descriptions, where they come from and what null means.
  assert.match(tools.users!.description, /country \(the country they signed in from, as an ISO 3166-1 alpha-2 code/);
  assert.match(tools.users!.description, /locale \(the language of their Discord app/);
  assert.match(tools.signups_daily!.description, /countries \(country code to how many, most first/);
});
