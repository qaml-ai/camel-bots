import assert from "node:assert/strict";
import { test } from "node:test";
import type { BotEvent, BotModal, CommandEvent, OutgoingMessage, PageEvent } from "../src/types.ts";
import type { Db } from "../src/db.ts";
import { ServerCommandCache, ServerCommands, checkServerCommands, checkServerForms, serverCommandCaller, serverCommandRefusal, withServerCommandLock } from "../src/discord/server-commands.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { HostError } from "../src/discord/manage.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { PreviewCommandLimiter } from "../src/app/preview-server-commands.ts";
import { commandWork } from "../src/discord/command-work.ts";

const BOT = "b0000000000000001", GUILD = "100000000000000001", USER = "200000000000000001";
const form: BotModal = { title: "Ticket", fields: [{ id: "question", label: "What happened?" }] };
const command = { name: "rules", description: "Read the rules" };
const page = (): PageEvent => ({ kind: "page", bot: BOT, guild: GUILD, channel: null, at: Date.now(), user: { id: USER, name: "Ana" }, op: "method", name: "save", args: {},
  call: { id: "call-0001", user: { id: USER, name: "Ana" }, rights: "owner", guild: { id: GUILD, name: "Cafe" }, channel: null, surface: "web", instance: null, preview: false } });
const refuses = (fn: () => unknown, message: string) => assert.throws(fn, { name: "HostError", message });

test("enqueue delegates bot and optional server scope to the audit", async t => {
  const store = new ServerCommands({} as Db);
  const calls: unknown[][] = [];
  t.mock.method(store, "audit", async (...args: unknown[]) => { calls.push(args); });
  await store.enqueue(BOT);
  await store.enqueue(BOT, GUILD);
  assert.deepEqual(calls, [[BOT, undefined], [BOT, GUILD]]);
});

test("guild deferral returns queued and parked scopes from one database statement", async () => {
  let queries = 0;
  const db = { query: async (_sql: string, args: unknown[]) => {
    queries++;
    assert.deepEqual(args.slice(0, 2), [null, ["queued", "parked", "legacy"]]);
    assert.equal(typeof args[2], "number");
    assert.ok((args[2] as number) > 0);
    return { rows: [{ guild_id: "queued", creates_deferred: false }, { guild_id: "parked", creates_deferred: true }] };
  } } as unknown as Db;
  const store = new ServerCommands(db);
  assert.deepEqual(await store.deferGuilds(null, ["queued", "parked", "legacy"]), { queued: ["queued"], creates_deferred: ["parked"] });
  assert.equal(queries, 1);
  assert.deepEqual(await store.deferGuilds(null, []), { queued: [], creates_deferred: [] });
  assert.equal(queries, 1, "an empty scope needs no query");
});

test("a bulk server lock waits behind interactive command work", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const occupied = Array.from({ length: 3 }, () => commandWork(() => gate));
  const order: string[] = [];
  const db = {
    query: async (sql: string, args: unknown[]) => {
      if (sql.includes("insert into server_command_locks")) return { rows: [{ owner: args[1] }] };
      return { rows: [] };
    },
  } as unknown as Db;
  const bulk = withServerCommandLock(db, "app", GUILD, async () => { order.push("bulk"); }, "bulk");
  const interactive = commandWork(async () => { order.push("interactive"); });
  release();
  await Promise.all([...occupied, bulk, interactive]);
  assert.deepEqual(order, ["interactive", "bulk"]);
});

test("both host setters share the event action cap, including unchanged sets and refused writes", async () => {
  const directory = new MemoryBotDirectory();
  await directory.createBot({ id: BOT, name: "mochi" });
  for (const preview of [false, true]) for (const changed of [false, true]) {
    let calls = 0;
    const write = async () => {
      if (++calls === 2) throw new HostError("write refused");
      return { commands: [], forms: {}, changed };
    };
    const host = preview ? new RecordingDiscordHost(page(), { maxActionsPerEvent: 3, serverCommands: write })
      : new DiscordBotHost({ event: page(), directory, rest: { within() { return this; } } as unknown as DiscordRest,
        applicationId: "app", limiter: new SendLimiter(), maxActionsPerEvent: 3, serverCommands: { replace: write } as unknown as ServerCommands });
    await host.setServerCommands([]);
    await assert.rejects(host.setServerForms({}), /write refused/);
    await host.setServerForms({});
    await assert.rejects(host.setServerCommands([]), /at most 3 Discord actions per event/);
    await assert.rejects(host.setServerForms({}), /at most 3 Discord actions per event/);
    assert.equal(calls, 3, "over-budget calls never reach the store");
  }
});

test("the preview change limiter scopes bot/server pairs and expires a rolling hour with live words and metrics", () => {
  const limiter = new PreviewCommandLimiter();
  for (let i = 0; i < 20; i++) limiter.take(BOT, GUILD, i * 1000);
  takeLimitHits();
  refuses(() => limiter.take(BOT, GUILD, 60_000), "Commands changed 20 times this hour. Try again in 59 minutes.");
  assert.deepEqual(takeLimitHits(), [{ limit: "server_commands", bot: BOT, owner: null, value: 20, n: 1 }]);
  limiter.take("another-bot", GUILD, 60_000);
  limiter.take(BOT, "another-server", 60_000);
  limiter.take(BOT, GUILD, 3_600_000);
  refuses(() => limiter.take(BOT, GUILD, 3_600_000), "Commands changed 20 times this hour. Try again in 1 minutes.");
});

test("preview events share their change budget while unchanged commands and forms stay free", async () => {
  const event = page(); event.bot = "preview-rate-test";
  for (let i = 0; i < 20; i++) {
    const host = new RecordingDiscordHost(event);
    await host.setServerCommands([command]);
    await host.setServerCommands([command]);
    await host.setServerForms({});
  }
  const host = new RecordingDiscordHost(event);
  await host.setServerCommands([]);
  await assert.rejects(host.setServerForms({ ticket: form }), /Commands changed 20 times this hour/);
});

test("server commands validate names, clashes, fields, descriptions and forms with words", () => {
  const check = (value: unknown) => checkServerCommands(value, { commands: [{ name: "fixed", description: "Fixed" }, { name: "add", group: "staff", description: "Add" }], modals: { manifest: form } }, { ticket: form });
  assert.deepEqual(check([{ ...command, form: "ticket", ephemeral: true }, { name: "規則", description: "規則", form: "manifest" }]).map(c => c.name), ["rules", "規則"]);
  refuses(() => check({}), "Commands must be a list. Use [] to remove this server's commands.");
  refuses(() => check([null]), "Each command needs a name and a description.");
  refuses(() => check([{ ...command, guild: "another" }]), "A server command takes only name, description, form and ephemeral. Remove the other fields.");
  for (const name of ["", "UPPER", "a b", "a".repeat(33)]) refuses(() => check([{ ...command, name }]), "A command name must be 1-32 letters (lowercase; any script), digits, -, _ or '.");
  refuses(() => check([command, command]), "/rules is listed twice. Give each command a different name.");
  for (const name of ["camel", "help", "settings"]) refuses(() => check([{ ...command, name }]), `/${name} is reserved. Choose another name.`);
  for (const name of ["fixed", "staff", "add"]) refuses(() => check([{ ...command, name }]), `/${name} is already a manifest command or group. Choose another name.`);
  for (const description of ["", " ", "a\u2028b", "x".repeat(101), 7]) refuses(() => check([{ ...command, description }]), "/rules needs a description of 1 to 100 characters on one line.");
  assert.equal(check([{ ...command, description: "x".repeat(100) }]).length, 1);
  for (const name of ["missing", "", "toString", 3]) refuses(() => check([{ ...command, form: name }]), "/rules must name a manifest form or a form saved for this server. Call setServerForms first.");
  refuses(() => check([{ ...command, ephemeral: "yes" }]), "/rules: ephemeral must be true or false.");
  assert.equal(check(Array.from({ length: 10 }, (_, i) => ({ ...command, name: `r${i}` }))).length, 10);
  refuses(() => check(Array.from({ length: 11 }, (_, i) => ({ ...command, name: `r${i}` }))), "A server can have at most 10 page commands. Remove a command before adding another.");
});

test("server forms use modalComponents and enforce the count and UTF-8 JSON byte limit", () => {
  assert.deepEqual(checkServerForms({ ticket: form }), { ticket: form });
  refuses(() => checkServerForms([]), "Forms must be an object with a name for each form. Use {} to remove this server's forms.");
  refuses(() => checkServerForms({ "BAD NAME": form }), "A form name must be 1-32 lowercase letters, digits, - or _. Choose another name.");
  refuses(() => checkServerForms({ ticket: { title: "Ticket", fields: [] } }), "forms.ticket.fields needs 1 to 5");
  refuses(() => checkServerForms({ ticket: { title: "Ticket", fields: [{ type: "text", content: "Nothing asked" }] } }), "forms.ticket asks nothing: it needs a field besides text");
  assert.equal(Object.keys(checkServerForms(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, form])))).length, 10);
  refuses(() => checkServerForms(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, form]))), "A server can have at most 10 page forms. Remove a form before adding another.");
  const exact = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}`, { title: "Ticket", fields: [{ id: "question", label: "Question", value: "x".repeat(3000) }] }]));
  exact.f0!.fields[0]!.value += "x".repeat(16384 - Buffer.byteLength(JSON.stringify(exact)));
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 16384);
  assert.deepEqual(checkServerForms(exact), exact);
  exact.f0!.fields[0]!.value += "x";
  refuses(() => checkServerForms(exact), "This server's forms take more than 16 KB of JSON. Shorten the forms or remove one.");
  const large = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, { ...form, fields: [{ ...form.fields[0], value: "é".repeat(1000) }] }]));
  takeLimitHits();
  refuses(() => checkServerForms(large), "This server's forms take more than 16 KB of JSON. Shorten the forms or remove one.");
  const hits = takeLimitHits();
  assert.ok(hits.some(hit => hit.limit === "server_commands" && hit.value === 16384));
});

test("both per-server count refusals report limitHit with the bot and limit", () => {
  takeLimitHits();
  assert.throws(() => checkServerCommands(Array.from({ length: 11 }, (_, i) => ({ ...command, name: `c${i}` })), {}, {}, BOT), HostError);
  assert.throws(() => checkServerForms(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, form])), BOT), HostError);
  assert.deepEqual(takeLimitHits(), [{ limit: "server_commands", bot: BOT, owner: null, value: 10, n: 2 }]);
});

test("both hosts check rights on every call and select only call.guild.id", async () => {
  const directory = new MemoryBotDirectory();
  await directory.createBot({ id: BOT, name: "mochi" });
  const writes: unknown[][] = [];
  const store = { replace: async (...args: unknown[]) => { writes.push(args); return { commands: args[3] === "commands" ? args[4] : [], forms: args[3] === "forms" ? args[4] : {} }; } } as unknown as ServerCommands;
  const rest = { within() { return this; } } as unknown as DiscordRest;
  for (const ownApp of [false, true]) {
    await directory.setApp(BOT, ownApp ? "300000000000000001" : null);
    const event = page();
    const live = new DiscordBotHost({ event, directory, rest, applicationId: "300000000000000001", limiter: new SendLimiter(), serverCommands: store, ownApp });
    const preview = new RecordingDiscordHost(event, { ownApp, commandPrefix: "mochi" });
    for (const rights of ["owner", "manager"] as const) {
      event.call.rights = rights;
      for (const host of [live, preview]) {
        await host.setServerForms({ ticket: form });
        assert.deepEqual(await host.setServerCommands([command]), [ownApp ? "/rules" : "/mochi rules"]);
      }
    }
    event.call.rights = "member";
    for (const host of [live, preview]) {
      await assert.rejects(host.setServerCommands([]), { name: "HostError", message: serverCommandRefusal("setServerCommands") });
      await assert.rejects(host.setServerForms({}), { name: "HostError", message: serverCommandRefusal("setServerForms") });
    }
  }
  assert.ok(writes.length > 0);
  assert.ok(writes.every(args => args[0] === BOT && args[1] === GUILD && args[2] === USER));
  const data = page(); data.op = "data";
  const wrongGuild = page(); wrongGuild.call.guild.id = "other";
  const noGuild = page(); noGuild.guild = ""; noGuild.call.guild.id = "";
  const schedule: BotEvent = { kind: "schedule", bot: BOT, guild: GUILD, channel: null, user: null, at: 0, name: "tick", scheduledAt: 0, firedAt: 0 };
  const message: BotEvent = { kind: "message", bot: BOT, guild: GUILD, channel: "400000000000000001", at: 0, user: { id: USER, name: "Ana" }, message: { id: "500000000000000001", content: "save", mentionsBot: true } };
  const before = writes.length;
  for (const event of [data, wrongGuild, noGuild, schedule, message]) for (const method of ["setServerCommands", "setServerForms"] as const) {
    refuses(() => serverCommandCaller(event, method), serverCommandRefusal(method));
    for (const host of [new RecordingDiscordHost(event), new DiscordBotHost({ event, directory, rest, applicationId: "300000000000000001", limiter: new SendLimiter(), serverCommands: store })]) {
      await assert.rejects(method === "setServerCommands" ? host.setServerCommands([]) : host.setServerForms({}), { name: "HostError", message: serverCommandRefusal(method) });
    }
  }
  assert.equal(writes.length, before, "refused callers never reach storage");
  const unavailable = new DiscordBotHost({ event: page(), directory, rest, applicationId: "300000000000000001", limiter: new SendLimiter() });
  await assert.rejects(unavailable.setServerCommands([]), { name: "HostError", message: "Server commands aren't available on this node. Try again later." });
  await assert.rejects(unavailable.setServerForms({}), { name: "HostError", message: "Server forms aren't available on this node. Try again later." });
});

test("live and preview message checks accept stored buttons and selects only with this server's forms", async () => {
  const directory = new MemoryBotDirectory();
  await directory.createBot({ id: BOT, name: "mochi" });
  let sent = 0;
  const rest = { within() { return this; }, patch: async () => { sent++; return { id: "500000000000000001" }; } } as unknown as DiscordRest;
  const event: CommandEvent = { kind: "command", bot: BOT, guild: GUILD, channel: "400000000000000001", at: 0, user: { id: USER, name: "Ana" }, name: "panel", options: {}, interaction: { id: "600000000000000001", token: "test" } };
  const components: OutgoingMessage[] = [
    { components: [{ type: "row", components: [{ type: "button", label: "Open", customId: "open", modal: "ticket" }] }] },
    { components: [{ type: "row", components: [{ type: "select", customId: "choose", modal: "ticket", options: [{ label: "One", value: "one" }] }] }] },
  ];
  for (const message of components) for (const here of [true, false]) {
    const current = { ...event, guild: here ? GUILD : "100000000000000002" };
    const names = here ? ["ticket"] : [];
    const hosts = [new RecordingDiscordHost(current, { serverModalNames: names }),
      new DiscordBotHost({ event: current, directory, rest, applicationId: "300000000000000001", limiter: new SendLimiter(), modals: [], serverModalNames: names })];
    for (const host of hosts) {
      if (here) await host.reply(current, message);
      else await assert.rejects(host.reply(current, message), { name: "HostError", message: /the manifest has no modal "ticket"/ });
    }
  }
  assert.equal(sent, 2, "refused buttons and selects send nothing");
});

test("preview records changes, validates form references and makes an unchanged set free", async () => {
  const host = new RecordingDiscordHost(page(), { commandPrefix: "mochi" });
  await assert.rejects(host.setServerCommands([{ ...command, form: "ticket" }]), HostError);
  await host.setServerForms({ ticket: form });
  await host.setServerCommands([{ ...command, form: "ticket" }]);
  await host.setServerForms({ ticket: { fields: form.fields, title: form.title } });
  await host.setServerCommands([{ description: command.description, name: "rules", form: "ticket" }]);
  assert.equal(host.actions.length, 2);
  assert.deepEqual(host.actions.map(action => action.type === "discord" && action.note), ["Set this server's forms: ticket", "Set this server's commands: /mochi rules"].map(note => `${note} (a preview changes nothing in Discord)`));
  await assert.rejects(host.setServerForms({}), { name: "HostError", message: "/rules opens this form. Change /rules first." });
  assert.equal(host.actions.length, 2, "a refused removal records no preview change");
  await host.setServerCommands([command]);
  await host.setServerForms({});
  assert.equal(host.actions.length, 4);
});

test("cache scopes both keys, expires at ten seconds, and cannot refill after an invalidated in-flight read", async () => {
  let now = 0, reads = 0;
  const cache = new ServerCommandCache(() => now);
  const read = async () => { reads++; return { commands: [command], forms: {} }; };
  const first = await cache.get(BOT, GUILD, read); first.commands.length = 0;
  assert.equal((await cache.get(BOT, GUILD, read)).commands.length, 1);
  now = 9999; await cache.get(BOT, GUILD, read); assert.equal(reads, 1);
  now = 10000; await cache.get(BOT, GUILD, read); assert.equal(reads, 2);
  await cache.get("other", GUILD, read); await cache.get(BOT, "other", read); assert.equal(reads, 4);
  cache.drop(BOT, GUILD); await cache.get(BOT, GUILD, read); assert.equal(reads, 5);
  cache.drop(BOT);
  let finish!: (value: { commands: typeof command[]; forms: {} }) => void;
  const pending = cache.get(BOT, GUILD, () => new Promise(resolve => { finish = resolve; }));
  await Promise.resolve(); cache.drop(BOT, GUILD); finish({ commands: [], forms: {} }); await pending;
  assert.equal((await cache.get(BOT, GUILD, read)).commands.length, 1);
  cache.drop(undefined, GUILD); await cache.get("other", GUILD, read); assert.equal(reads, 7);
  cache.drop();
  await assert.rejects(cache.get(BOT, GUILD, async () => { throw new Error("read failed"); }), /read failed/);
  assert.equal((await cache.get(BOT, GUILD, read)).commands.length, 1, "a failed read does not poison the cache");
});

test("DB-row lease lock avoids session pinning, releases after failures, and propagates acquire errors", async () => {
  const calls: Array<[string, unknown[]]> = [];
  let failAcquire = false, failRelease = false;
  const db = {
    connect: () => { throw new Error("must not check out a pinned PoolClient"); },
    query: async (sql: string, args: unknown[]) => {
      calls.push([sql, args]);
      assert.ok(!sql.includes("pg_advisory_lock"), "must never use session-level pg_advisory_lock");
      if (failAcquire && sql.includes("insert into server_command_locks")) throw new Error("connection lost");
      if (failRelease && sql.includes("delete from server_command_locks")) throw new Error("connection lost");
      if (sql.includes("insert into server_command_locks")) return { rows: [{ owner: args[1] }] };
      return { rows: [] };
    },
  } as unknown as Db;

  await assert.rejects(withServerCommandLock(db, "app", GUILD, async sql => { assert.equal(sql, db); throw new Error("write failed"); }), /write failed/);
  assert.equal(calls.length, 2);
  assert.match(calls[0]![0], /insert into server_command_locks/i);
  assert.match(calls[1]![0], /delete from server_command_locks/i);
  assert.equal(calls[0]![1][0], calls[1]![1][0], "same lock_key");
  assert.equal(calls[0]![1][1], calls[1]![1][1], "same lease owner");

  failRelease = true; calls.length = 0;
  await withServerCommandLock(db, "app", GUILD, async () => {});
  assert.equal(calls.length, 2);

  failRelease = false; failAcquire = true; calls.length = 0;
  await assert.rejects(withServerCommandLock(db, "app", GUILD, async () => assert.fail("must not enter")), /connection lost/);
  assert.equal(calls.length, 1);
});

test("page text strips Discord's invisible characters before checks and refuses C0/C1 controls with words", () => {
  for (const invisible of ["\u200b", "\u200d", "\ufe0f", "\u2060"]) {
    assert.throws(() => checkServerCommands([{ ...command, description: invisible }], {}, {}), /description of 1 to 100/);
    assert.throws(() => checkServerForms({ ticket: { ...form, title: invisible } }), /must not be empty/);
    assert.throws(() => checkServerForms({ ticket: { ...form, fields: [{ id: "q", label: invisible }] } }), /must not be empty/);
    assert.equal(checkServerCommands([{ ...command, description: `a${invisible}`.repeat(100) }], {}, {})[0]!.description, "a".repeat(100));
  }
  for (const control of ["\0", "\n", "\r", "\u001f", "\u007f", "\u0085", "\u009f"]) {
    for (const key of ["name", "description", "form"]) assert.throws(() => checkServerCommands([{ ...command, [key]: `x${control}` }], {}, {}), /control characters/);
    for (const value of [
      { [`bad${control}`]: form }, { ticket: { ...form, title: `Title${control}` } },
      { ticket: { ...form, fields: [{ id: "q", label: `Label${control}` }] } },
      { ticket: { ...form, fields: [{ id: "q", label: "Question", description: `Description${control}` }] } },
      { ticket: { ...form, fields: [{ id: "q", label: "Question", value: `Short${control}` }] } },
    ]) assert.throws(() => checkServerForms(value), /control characters/);
    if (control !== "\n") for (const field of [
      { type: "text", content: `Text${control}` },
      { id: "paragraph", label: "Question", style: "paragraph", value: `Text${control}` },
    ]) assert.throws(() => checkServerForms({ ticket: { ...form, fields: [field, ...form.fields] } }), /control characters/);
  }
});

test("stored text and paragraph values allow newlines and normalize CRLF in live and preview validation", async () => {
  const { previewCommandChange } = await import("../src/app/preview-server-commands.ts");
  for (const newline of ["\n", "\r\n"]) {
    const forms = { ticket: { title: "Ticket", fields: [
      { type: "text", content: `First${newline}Second` },
      { id: "question", label: "Question", style: "paragraph", value: `One${newline}Two` },
    ] } };
    const expected = { ticket: { title: "Ticket", fields: [
      { type: "text", content: "First\nSecond" },
      { id: "question", label: "Question", style: "paragraph", value: "One\nTwo" },
    ] } };
    assert.deepEqual(checkServerForms(forms), expected);
    const saved = previewCommandChange({ commands: [], forms: {} }, "forms", forms, {}, BOT);
    assert.deepEqual(saved.forms, expected);
    assert.equal(previewCommandChange(saved, "forms", forms, {}, BOT).changed, false);
  }
});

test("cache misses have constant clock work and sweep only when the ten-second window expires", async () => {
  let now = 1, clocks = 0;
  const cache = new ServerCommandCache(() => { clocks++; return now; });
  const read = async () => ({ commands: [], forms: {} });
  for (let i = 0; i < 500; i++) await cache.get(BOT, String(i), read);
  assert.equal(clocks, 500, "the old sweep called the clock once per cached entry on every miss");
  now += 10_000;
  await cache.get(BOT, "new", read);
  assert.equal(clocks, 501);
});

test("ordinary sends and manifest forms never load server forms; unknown modal names load them lazily once", async () => {
  const directory = new MemoryBotDirectory();
  await directory.createBot({ id: BOT, name: "mochi" });
  let reads = 0;
  const store = { read: async (bot: string, guild: string) => {
    assert.equal(bot, BOT); assert.equal(guild, GUILD); reads++; return { commands: [], forms: { ticket: form } };
  } } as unknown as ServerCommands;
  const rest = { within() { return this; }, patch: async () => ({ id: "500000000000000001" }), post: async () => ({ id: "500000000000000001" }) } as unknown as DiscordRest;
  const event: CommandEvent = { kind: "command", bot: BOT, guild: GUILD, channel: "400000000000000001", at: 0, user: { id: USER, name: "Ana" }, name: "panel", options: {}, interaction: { id: "600000000000000001", token: "test" } };
  const host = new DiscordBotHost({ event, directory, rest, applicationId: "300000000000000001", limiter: new SendLimiter(), modals: ["fixed"], serverCommands: store });
  const button = (modal: string): OutgoingMessage => ({ components: [{ type: "row", components: [{ type: "button", customId: "open", label: "Open", modal }] }] });
  assert.equal(reads, 0);
  await host.reply(event, "Hello"); await host.reply(event, button("fixed"));
  assert.equal(reads, 0);
  await host.reply(event, button("ticket")); await host.reply(event, button("ticket"));
  assert.equal(reads, 1);
  await assert.rejects(host.reply(event, button("missing")), /the manifest has no modal "missing"/);
  assert.equal(reads, 1);
});

test("an unchanged legacy preview set still has its text checked", async () => {
  const { previewCommandChange } = await import("../src/app/preview-server-commands.ts");
  for (const description of ["\u200b", "bad\u0085text"]) {
    const commands = [{ ...command, description }];
    assert.throws(() => previewCommandChange({ commands, forms: {} }, "commands", commands, {}, BOT), /description of 1 to 100|control characters/);
  }
});
