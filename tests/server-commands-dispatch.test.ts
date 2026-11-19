// Postgres integration: real interaction routing, dispatch and hosts; only bot execution is stubbed. Run on the pool.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Dispatcher, type Dispatched, type DispatcherOptions } from "../src/app/dispatcher.ts";
import { EventClock } from "../src/runtime/index.ts";
import { CAMEL_APP_RULES, camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { SendLimiter } from "../src/discord/host.ts";
import { FORM_CHANGED, createInteractionHandler } from "../src/discord/interactions.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { serverCommandRefusal } from "../src/discord/server-commands.ts";
import type { BotEvent, BotManifest, BotModal, PageEvent } from "../src/types.ts";
import { FakeRest, ed25519, signRequest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const BOT = "b0000000000000001", APP = "500000000000000001", GUILD = "100000000000000001", CHANNEL = "200000000000000001";
const OWNER = "300000000000000001", USER = "300000000000000002", STRANGER = "300000000000000003";
const form: BotModal = { title: "Ticket", fields: [{ id: "question", label: "Question" }] };
const manifest: BotManifest = { messages: true, moderation: true,
  commands: [{ name: "fixed", description: "Fixed" }, { name: "feedback", description: "Feedback", modal: "feedback" }], modals: { feedback: form } };

async function fixture(t: TestContext) {
  const db = (await testDatabase()).pool();
  const directory = new PgBotDirectory(db);
  await db.query("insert into users (id, name) values ($1, 'Owner')", [OWNER]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER]);
  await directory.createBot({ id: BOT, name: "mochi" });
  await directory.bind(BOT, GUILD, [CHANNEL]);
  await directory.guildInstalled(GUILD, "Cafe");
  await db.query("update discord_guilds set owner_id = $1 where guild = $2", [OWNER, GUILD]);
  await directory.setManifest(BOT, manifest);
  const store = directory.serverCommands;
  await store.replace(BOT, GUILD, OWNER, "forms", { ticket: form });
  await store.replace(BOT, GUILD, OWNER, "commands", [
    { name: "rules", description: "Read rules" }, { name: "apply", description: "Apply", form: "ticket" },
  ]);
  const fake = await new FakeRest().start();
  t.after(() => fake.stop());
  fake.handler = req => req.path.startsWith(`/guilds/${GUILD}?`)
    ? { body: { id: GUILD, name: "Cafe", owner_id: OWNER } } : undefined;
  const rest = new DiscordRest({ token: "test", baseUrl: fake.url });
  const dispatcher = new Dispatcher({ db, versions: { releasedMetadata: async () => ({ version: 1 }) },
    store: { route: async () => "self" }, discord: { directory, rest, applicationId: APP, limiter: new SendLimiter({ limit: 1000 }) },
  } as unknown as DispatcherOptions);
  const events: BotEvent[] = [];
  // The real dispatcher records the choice before handing the event to bot execution.
  dispatcher["runOnce"] = async event => { events.push(event); return { ran: true, node: "test", outcome: { ok: true, wallMs: 0, logs: [] } }; };
  const choices = t.mock.method(directory, "recordChoice");
  const keys = ed25519();
  const pending: Promise<Dispatched>[] = [];
  const handler = createInteractionHandler({ publicKey: keys.publicKeyHex, applicationId: APP, directory, rest,
    routeBudgetMs: 10_000, report: () => {}, dispatch: event => { pending.push(dispatcher.dispatch(event)); } });
  const post = async (type: number, data: object, user = USER) => {
    const body = JSON.stringify({ id: snowflake(), application_id: APP, type, token: `test-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL,
      member: { user: { id: user, username: "Ana", bot: false }, permissions: "0" }, data });
    const response = await handler(new Request("https://bots.example.test/interactions", {
      method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body,
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    for (const dispatched of await Promise.all(pending.splice(0))) {
      assert.equal(dispatched.ran, true, JSON.stringify(dispatched));
    }
    return result;
  };
  const command = (name: string, user = USER) => post(2, { name: "mochi", options: [{ type: 1, name }] }, user);
  const submit = (custom_id: string, user = USER) => post(5, { custom_id,
    components: [{ type: 18, component: { type: 4, custom_id: "question", value: "Answer" } }] }, user);
  return { db, directory, store, fake, dispatcher, events, choices, command, submit };
}

test("page-set and manifest commands record the person's choice at dispatch on Camel's app", async t => {
  const f = await fixture(t);
  for (const [name, user] of [["rules", USER], ["fixed", STRANGER]] as const) {
    assert.deepEqual(await f.command(name, user), { type: 5 });
    assert.equal(f.events.at(-1)?.kind, "command");
    assert.equal(f.choices.mock.calls.at(-1)?.arguments[1], user);
    assert.equal((await f.db.query("select 1 from bot_choosers where bot = $1 and user_id = $2", [BOT, user])).rowCount, 1);
    assert.equal((await f.directory.dmRecipient(BOT, user, GUILD)).chosen, true);
  }
  assert.equal(f.choices.mock.callCount(), 2);
});

test("page-set and manifest form submits record the same interaction choice; opening them does not", async t => {
  const f = await fixture(t);
  for (const [name, user] of [["apply", USER], ["feedback", STRANGER]] as const) {
    const opened = await f.command(name, user);
    assert.equal(opened.type, 9);
    assert.equal((await f.db.query("select 1 from bot_choosers where user_id = $1", [user])).rowCount, 0);
    const before = f.choices.mock.callCount();
    assert.deepEqual(await f.submit(opened.data.custom_id, user), { type: 5 });
    assert.equal(f.events.at(-1)?.kind, "interaction");
    assert.equal(f.choices.mock.callCount(), before + 1);
    assert.equal((await f.db.query("select 1 from bot_choosers where bot = $1 and user_id = $2", [BOT, user])).rowCount, 1);
    assert.equal((await f.directory.dmRecipient(BOT, user, GUILD)).chosen, true);
  }
});

test("a stale page form is refused by routing without dispatch or a chooser row", async t => {
  const f = await fixture(t);
  const opened = await f.command("apply");
  assert.equal(opened.type, 9);
  await f.store.replace(BOT, GUILD, OWNER, "forms", { ticket: { ...form, title: "New questions" } });
  const refused = await f.submit(opened.data.custom_id);
  assert.equal(refused.type, 4);
  assert.equal(refused.data.content, FORM_CHANGED);
  assert.equal(refused.data.flags, 64);
  assert.deepEqual(f.events, []);
  assert.equal(f.choices.mock.callCount(), 0);
  assert.equal((await f.db.query("select 1 from bot_choosers")).rowCount, 0);
});

test("page-set command handlers keep Camel's app DM, invite and kick rules, and settings calls cannot send", async t => {
  const f = await fixture(t);
  await f.db.query(`insert into discord_actions (bot,key,guild,action,target,at,done,public_server,camel_limited)
    select $1,'kick-' || i,$2,'kick',$3,now() - interval '1 minute',true,true,true from generate_series(1,$4::int) i`,
  [BOT, GUILD, STRANGER, CAMEL_APP_RULES.kickBanPerHour]);
  let handled = 0;
  f.dispatcher["runOnce"] = async event => {
    const { host, shared } = await f.dispatcher["discordHost"](event, manifest, [], new EventClock({ wallMs: 10_000 }));
    assert.equal(shared, true);
    await assert.rejects(host.dm(STRANGER, "Welcome"), { name: "HostError", message: camelRuleMessage.camel_app_dm_not_used });
    await assert.rejects(host.dm(USER, "Join discord.gg/cafe"), { name: "HostError", message: camelRuleMessage.camel_app_dm_invite });
    await assert.rejects(host.kick(GUILD, STRANGER, {}), { name: "HostError", message: camelRuleMessage.camel_app_kick_ban });
    await assert.rejects(host.setServerCommands([]), { name: "HostError", message: serverCommandRefusal("setServerCommands") });
    await assert.rejects(host.setServerForms({}), { name: "HostError", message: serverCommandRefusal("setServerForms") });
    handled++;
    return { ran: true, node: "test", outcome: { ok: true, wallMs: 0, logs: [] } };
  };
  for (const name of ["rules", "fixed"]) await f.command(name);
  assert.equal(handled, 2);
  // A permitted page save only writes definitions; even invite text in a definition sends nothing.
  const page: PageEvent = { kind: "page", bot: BOT, guild: GUILD, channel: null, user: { id: OWNER, name: "Owner" }, at: Date.now(), op: "method", name: "save", args: {},
    call: { id: "save", guild: { id: GUILD, name: "Cafe" }, user: { id: OWNER, name: "Owner" }, rights: "manager", channel: null, surface: "web", instance: null, preview: false } };
  const { host } = await f.dispatcher["discordHost"](page, manifest, [], new EventClock({ wallMs: 10_000 }));
  await host.setServerCommands([{ name: "rules", description: "Join discord.gg/cafe" }]);
  await host.setServerForms({ ticket: { ...form, title: "Join discord.gg/cafe" } });
  assert.deepEqual(f.fake.requests.filter(request => request.method !== "GET"), []);
});
