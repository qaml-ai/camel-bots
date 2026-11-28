// Security regressions with fake Discord and a counting pool: no network or database.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db.ts";
import { CommandRegistrar, GuildSettlements, botCommand, commandRevision } from "../src/discord/commands.ts";
import { MemoryBotDirectory, type BotDirectory } from "../src/discord/directory.ts";
import { releaseBot, moveBot, removeBot, bindBot, unbindBot, leaveGuild } from "../src/discord/admin.ts";
import { AppUnavailable, type DiscordApps } from "../src/discord/apps.ts";
import { DiscordApiError, RateLimitedError, type DiscordRest } from "../src/discord/rest.ts";
import { ServerCommandWorker, syncOwnGuildCommands } from "../src/discord/server-command-sync.ts";
import { SERVER_COMMAND_CREATE_REFUSAL, SERVER_COMMAND_DAY_REFUSAL, withServerCommandLock, type ServerCommands } from "../src/discord/server-commands.ts";
import { HostError } from "../src/discord/manage.ts";

const bot = { id: "b0000000000000001", name: "mochi" }, other = { id: "b0000000000000002", name: "pebble" };
const app = "300000000000000001", guild = "100000000000000001";
const page = [{ name: "rules", description: "Page" }];
const manifest = { commands: [{ name: "fixed", description: "New manifest" }] };
const apiError = (status: number, code: number) => new DiscordApiError("PUT", "/commands", status, { code, message: "Discord refused the commands" });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("own-app lifecycle operations never call guild Discord endpoints, including unavailable-token cleanup", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot({ ...bot, app }); await directory.bind(bot.id, guild, []);
  let unavailable = false, globals = 0;
  const rest = {
    get: async (path: string) => { assert.ok(!path.includes(`/applications/${app}/guilds/`)); return []; },
    put: async (path: string, { body }: any) => { assert.ok(!path.includes("/guilds/")); globals++; return body; },
  } as unknown as DiscordRest;
  const apps = { client: async () => { if (unavailable) throw new AppUnavailable(app, "needs_token"); return { rest, generation: 1 }; },
    syncInstallLink: async () => {}, setEntryPoint: async () => {}, setRegistrationProblem: async () => {} } as unknown as DiscordApps;
  directory.serverCommands = { deferGuilds: async (_app: string, guilds: string[]) => ({ queued: guilds, creates_deferred: [] }), get: async () => assert.fail("lifecycle must not read page sets") } as unknown as ServerCommands;
  const admin = { directory, apps, registrar: new CommandRegistrar({ directory, rest, applicationId: "shared" }) };
  await releaseBot(admin, bot.id, manifest);
  await releaseBot(admin, bot.id, {}); // rollback and token resync use the same release path
  await moveBot(admin, bot.id, null);
  await moveBot(admin, bot.id, app);
  await unbindBot(admin, bot.id, guild);
  await bindBot(admin, bot.id, guild, []);
  assert.ok(globals > 0);
  unavailable = true;
  await releaseBot(admin, bot.id, manifest);
  await removeBot(admin, bot.id);
  assert.equal(await directory.bot(bot.id), null);
});

for (const [status, code] of [[403, 50001], [404, 10004]]) test(`own/shared workers record ${code} and finish the absent server`, async () => {
  for (const own of [false, true]) {
    const directory: BotDirectory = new MemoryBotDirectory();
    await directory.createBot({ ...bot, ...(own ? { app } : {}) });
    await directory.bind(bot.id, guild, []); await directory.setManifest(bot.id, manifest);
    const errors: string[] = [];
    directory.serverCommands = { get: async () => ({ commands: page, revision: 2 }),
      failed: async (_bot: string, _guild: string, revision: number, error: string) => { assert.equal(revision, 2); errors.push(error); },
      missing: async (missingApp: string, missingGuild: string) => { assert.equal(missingApp, app); assert.equal(missingGuild, guild); },
    } as unknown as ServerCommands;
    const rest = { get: async () => { throw apiError(status!, code!); } } as unknown as DiscordRest;
    if (own) await syncOwnGuildCommands(rest, app, guild, directory);
    else assert.match((await new CommandRegistrar({ directory, rest, applicationId: app }).syncPageCommands(guild)).skipped!, /Discord refused/);
    assert.equal(errors.length, 1); assert.match(errors[0]!, /Discord refused/);
  }
});

test("a rejected shared page set retries its manifest once and still updates the next bot", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  for (const profile of [bot, other]) { await directory.createBot(profile); await directory.bind(profile.id, guild, []); await directory.setManifest(profile.id, manifest); }
  const statuses: unknown[][] = [], writes: any[] = [];
  directory.serverCommands = { get: async (id: string) => id === bot.id ? { commands: page, revision: 3 } : null,
    synced: async (...args: unknown[]) => { statuses.push(args); }, failed: async () => assert.fail("not a whole-server failure"),
  } as unknown as ServerCommands;
  const rest = { get: async () => [bot, other].map(profile => ({ ...botCommand(profile, { commands: [{ name: "fixed", description: "Old" }] }), id: profile.id })),
    patch: async (_path: string, { body }: any) => { writes.push(body); if (body.options.some((o: any) => o.name === "rules")) throw apiError(400, 50035); return body; },
  } as unknown as DiscordRest;
  await assert.rejects(new CommandRegistrar({ directory, rest, applicationId: app }).syncPageCommands(guild), /Discord refused/);
  assert.deepEqual(writes.map(w => [w.name, w.options.map((o: any) => o.name)]), [["mochi", ["fixed", "rules"]], ["mochi", ["fixed"]], ["pebble", ["fixed"]]]);
  assert.match(statuses[0]![3] as string, /Discord refused/);
});

test("a rejected own page set retries once without guild commands, preserving global manifest commands", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot({ ...bot, app }); await directory.bind(bot.id, guild, []); await directory.setManifest(bot.id, manifest);
  let error = "";
  directory.serverCommands = { get: async () => ({ commands: page, revision: 4 }), charge: async () => {},
    failed: async (_bot: string, _guild: string, _revision: number, words: string) => { error = words; },
  } as unknown as ServerCommands;
  const writes: any[] = [];
  const rest = { get: async () => [{ ...page[0], id: "old", type: 1, description: "Old" }],
    put: async (path: string, { body }: any) => { assert.ok(path.includes("/guilds/")); writes.push(body); if (body.length) throw apiError(400, 50035); return body; },
  } as unknown as DiscordRest;
  await assert.rejects(syncOwnGuildCommands(rest, app, guild, directory), /Discord refused/);
  assert.deepEqual(writes.map(w => w.map((c: any) => c.name)), [["rules"], []]);
  assert.match(error, /Discord refused/);
});

test("a transient fallback failure still retries, while a daily limit keeps its cooldown", async () => {
  for (const ownApp of [false, true]) for (const code of [50035, 30034]) {
    const directory: BotDirectory = new MemoryBotDirectory();
    await directory.createBot({ ...bot, ...(ownApp ? { app } : {}) });
    await directory.bind(bot.id, guild, []); await directory.setManifest(bot.id, manifest);
    directory.serverCommands = { get: async () => ({ commands: page, revision: 5 }),
      charge: async () => {}, failed: async () => {}, synced: async () => {},
    } as unknown as ServerCommands;
    let writes = 0;
    const write = async () => { throw ++writes === 1 ? apiError(400, code) : apiError(503, 0); };
    const rest = { get: async () => ownApp ? [{ ...page[0], description: "Old", id: "existing" }]
      : [{ ...botCommand(bot, manifest), id: "existing" }], put: write, patch: write } as unknown as DiscordRest;
    await assert.rejects(ownApp ? syncOwnGuildCommands(rest, app, guild, directory)
      : new CommandRegistrar({ directory, rest, applicationId: app }).syncPageCommands(guild),
    error => error instanceof DiscordApiError && (code === 30034 ? error.code === 30034 : error.status === 503));
    assert.equal(writes, 2);
  }
});

test("a parked page create still syncs another bot's pages, releases, installs and unbinds immediately", async () => {
  for (const error of [SERVER_COMMAND_CREATE_REFUSAL, apiError(400, 30034).message]) {
    const directory: BotDirectory = new MemoryBotDirectory();
    const installed = { id: "installed", name: "installed" }, pageOnly = { id: "page-only", name: "page-only" };
    for (const profile of [bot, other, installed, pageOnly]) {
      await directory.createBot(profile); await directory.bind(profile.id, guild, []);
      await directory.setManifest(profile.id, profile === bot || profile === pageOnly ? {} : manifest);
    }
    const statuses = new Map<string, string | null>(), writes: string[] = [];
    directory.serverCommands = {
      queueRevision: async () => 1, deferGuilds: async () => ({ queued: [], creates_deferred: [guild] }), createRetry: async () => error,
      get: async (id: string) => id === bot.id || id === pageOnly.id ? { commands: page, revision: 1, sync_error: id === bot.id ? error : null } : null,
      chargeCreate: async (id: string) => { assert.equal(id, pageOnly.id, "only the refused bot waits"); },
      synced: async (id: string, _guild: string, _revision: number, error: string | null) => { statuses.set(id, error); },
    } as unknown as ServerCommands;
    const rest = {
      get: async () => [{ ...botCommand(other, { commands: [{ name: "fixed", description: "Old" }] }), id: "old" }, { name: "removed", id: "gone" }],
      delete: async () => { writes.push("DELETE removed"); },
      patch: async (_path: string, { body }: any) => { writes.push(`PATCH ${body.name}`); return body; },
      post: async (_path: string, { body }: any) => { writes.push(`POST ${body.name}`); return body; },
    } as unknown as DiscordRest;
    await new CommandRegistrar({ directory, rest, applicationId: app }).syncGuild(guild);
    assert.deepEqual(writes, ["DELETE removed", "PATCH pebble", "POST installed", "POST page-only"]);
    assert.equal(statuses.get(bot.id), error);
    assert.equal(statuses.get(pageOnly.id), null);
  }
});

test("a daily deferral expiring after enqueue still syncs the page set", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot(bot); await directory.bind(bot.id, guild, []); await directory.setManifest(bot.id, {});
  let pageReads = 0, retryReads = 0;
  directory.serverCommands = {
    queueRevision: async () => 1,
    deferGuilds: async () => ({ queued: [], creates_deferred: [guild] }),
    createRetry: async () => { retryReads++; return null; }, // Midnight passed after the enqueue statement.
    get: async () => { pageReads++; return { commands: page, revision: 1 }; },
    synced: async () => {},
    requeueChanged: async () => assert.fail("a deferred scope must never use the manifest-only path"),
  } as unknown as ServerCommands;
  const rest = {
    get: async () => [{ ...botCommand(bot, {}, page), id: "existing" }],
    delete: async () => assert.fail("the page-only command must survive midnight"),
  } as unknown as DiscordRest;
  const result = await new CommandRegistrar({ directory, rest, applicationId: app }).syncGuild(guild);
  assert.deepEqual(result.unchanged, [bot.name]);
  assert.equal(pageReads, 1);
  assert.equal(retryReads, 1, "only the page sync rereads the create delay");
});

test("own-app daily refusals defer only new names while applying edits and removals", async () => {
  for (const failure of [new HostError(SERVER_COMMAND_DAY_REFUSAL), apiError(400, 30034)]) {
    for (const parked of [false, true]) {
      const directory: BotDirectory = new MemoryBotDirectory();
      await directory.createBot({ ...bot, app }); await directory.bind(bot.id, guild, []); await directory.setManifest(bot.id, {});
      const desired = [...page, { name: "new", description: "New" }];
      const writes: string[][] = [], statuses: string[] = [];
      directory.serverCommands = { get: async () => ({ commands: desired, revision: 1 }),
        createRetry: async () => parked ? failure.message : null,
        charge: async (bot: string, app: string, guild: string, names: string[]) => {
          if (names.length && failure instanceof HostError) throw failure;
          assert.ok(!parked || !names.length);
        },
        failed: async (_bot: string, _guild: string, _revision: number, error: string) => { statuses.push(error); },
        synced: async (_bot: string, _guild: string, _revision: number, error: string) => { statuses.push(error); },
      } as unknown as ServerCommands;
      const rest = { get: async () => [{ ...page[0], description: "Old", id: "existing" }, { name: "removed", description: "Old", id: "gone" }],
        put: async (_path: string, { body }: any) => {
          writes.push(body.map((command: any) => command.name));
          if (body.some((command: any) => command.name === "new")) throw failure;
          assert.equal(body[0].description, "Page"); return body;
        },
      } as unknown as DiscordRest;
      const sync = syncOwnGuildCommands(rest, app, guild, directory);
      if (parked) await sync; else await assert.rejects(sync, failure);
      assert.deepEqual(writes.at(-1), ["rules"]);
      assert.equal(statuses[0], failure.message);
    }
  }
});

test("the worker records unavailable clients, retries failures with bounded backoff, and waits until tomorrow for 30034", async () => {
  for (const [failure, attempts, delay] of [
    [new AppUnavailable(app, "needs_token"), 1, null],
    [apiError(403, 50001), 1, null], [apiError(404, 10004), 1, null],
    [apiError(400, 50035), 2, null], [apiError(401, 0), 1, null], [apiError(403, 50013), 1, null], [apiError(404, 10063), 1, null],
    [new TypeError("offline"), 1, 30_000], [apiError(500, 0), 2, 60_000], [new Error("still offline"), 20, 300_000],
    [new RateLimitedError("/commands", 100, false), 1, 1_100], [apiError(400, 30034), 1, "tomorrow"],
  ] as const) {
    let updated: any[] | undefined, recorded = false;
    const db = { query: async (sql: string, args: any[]) => {
      if (sql.startsWith("update server_command_syncs q")) return { rows: [{ app_id: app, guild_id: guild, revision: 2, claim: "3", attempts }] };
      if (sql.startsWith("select c.bot_id")) return { rows: [{ bot_id: bot.id, revision: 7 }] };
      if (sql.startsWith("update bot_server_commands")) { recorded = true; assert.equal(args[2], 7); }
      if (sql.startsWith("update server_command_syncs set error")) updated = args;
      return { rows: [] };
    } } as unknown as Db;
    const before = Date.now();
    await new ServerCommandWorker(db, async () => { throw failure; }).runDue();
    assert.ok(recorded); assert.deepEqual(updated!.slice(0, 4), [app, guild, 2, "3"]);
    if (delay === "tomorrow") {
      const tomorrow = new Date(before); tomorrow.setUTCHours(24, 0, 1, 0);
      assert.ok(Math.abs(updated![5] - (tomorrow.getTime() - before)) < 1000);
    } else assert.equal(updated![5], delay);
  }
});

test("a 300-server release and queued writes never occupy more than three pooled connections", async () => {
  let active = 0, peak = 0;
  const db = {
    connect: async () => {
      peak = Math.max(peak, ++active);
      return { query: async () => ({ rows: [] }), release: () => { active--; } };
    },
    query: async (sql: string, args?: unknown[]) => {
      peak = Math.max(peak, ++active);
      try {
        await tick();
        if (sql.includes("insert into server_command_locks")) return { rows: [{ owner: args?.[1] }] };
        return { rows: [] };
      } finally {
        active--;
      }
    },
  } as unknown as Db;
  const guilds = Array.from({ length: 300 }, (_, i) => String(100000000000000000n + BigInt(i)));
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot(bot);
  directory.publicGuilds = async () => guilds; directory.botGuilds = async () => guilds;
  directory.guildBots = async () => [{ bot, channels: [], manifest }];
  directory.withCommandLock = (app, guild, work) => withServerCommandLock(db, app, guild, () => work(directory));
  directory.serverCommands = {
    deferGuilds: async (_app: string, bound: string[]) => { const client = await db.connect(); await tick(); client.release(); return { queued: bound, creates_deferred: [] }; },
    get: async () => ({ commands: page, revision: 1 }), synced: async () => {},
  } as unknown as ServerCommands;
  let reads = 0;
  const rest = { get: async () => { reads++; await tick(); return [{ ...botCommand(bot, manifest, page), id: "kept" }]; } } as unknown as DiscordRest;
  const registrar = new CommandRegistrar({ directory, rest, applicationId: app });
  await releaseBot({ directory, registrar }, bot.id, manifest);
  assert.equal(reads, 0, "the release only enqueues servers with page rows");
  assert.equal(active, 0); assert.equal(peak, 1);
  await Promise.all(guilds.map(guild => registrar.syncPageCommands(guild)));
  assert.equal(reads, 300); assert.equal(active, 0); assert.ok(peak <= 3, `expected peak <= 3, got ${peak}`);
});

test("interactive release and page syncs pass a 300-server bulk fan-out with at most three connections", async () => {
  const directory: BotDirectory = new MemoryBotDirectory();
  await directory.createBot(bot); await directory.createBot(other);
  const guilds = Array.from({ length: 300 }, (_, i) => `bulk-${i}`);
  directory.publicGuilds = async id => id === bot.id ? guilds : [];
  directory.botGuilds = async id => id === bot.id ? guilds : ["interactive-release"];
  directory.guildBots = async () => [];
  const enqueues: string[][] = [];
  let active = 0, peak = 0;
  let bulkReads = 0;
  const query = async (guild: string) => {
    if (!guild.startsWith("bulk-")) return;
    bulkReads++;
    peak = Math.max(peak, ++active);
    try { await tick(); } finally { active--; }
  };
  directory.serverCommands = { deferGuilds: async (_app: string, guilds: string[]) => {
    enqueues.push(guilds);
    for (const guild of guilds.length === 1 ? guilds : []) await query(guild);
    return { queued: [], creates_deferred: [] };
  },
    queueRevision: async (_app: string, guild: string) => { await query(guild); return null; },
    requeueChanged: async () => {},
  } as unknown as ServerCommands;
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const occupied = new Promise<void>(resolve => { started = resolve; });
  const reads: string[] = [];
  const rest = { get: async (path: string) => {
    const guild = path.split("/")[4]!;
    reads.push(guild); peak = Math.max(peak, ++active);
    if (reads.length === 3) started();
    try { await gate; return []; } finally { active--; }
  } } as unknown as DiscordRest;
  const registrar = new CommandRegistrar({ directory, rest, applicationId: app });
  const sync = registrar.syncGuild.bind(registrar), pending: Promise<unknown>[] = [];
  registrar.syncGuild = (...args) => { const result = sync(...args); pending.push(result); return result; };
  await releaseBot({ directory, registrar }, bot.id, manifest);
  await occupied;
  const interactive = releaseBot({ directory, registrar }, other.id, manifest);
  const pageSave = registrar.syncPageCommands("bulk-299"); // Even when a release already queued this same server.
  try {
    await tick(); // Flush eligibility reads while every bulk slot is gated; no clock waits.
    assert.ok(enqueues.some(guilds => guilds.includes("interactive-release")), "a second release can enqueue while bulk Discord writes are blocked");
    assert.equal(reads.length, 3);
    assert.equal(bulkReads, 6, "queued public servers have not acquired a connection for either eligibility read");
  } finally { release(); }
  await Promise.all([interactive, pageSave, ...pending]);
  assert.deepEqual(new Set(reads.slice(3, 5)), new Set(["interactive-release", "bulk-299"]));
  assert.equal(reads.filter(guild => guild.startsWith("bulk-")).length, 301);
  assert.equal(peak, 3); assert.equal(active, 0);
  assert.equal(bulkReads, 600);
});

test("an own app keeps its binding if leaving fails, and unbinds only after leaving or a 404", async () => {
  for (const failure of [new Error("offline"), apiError(403, 50013), apiError(404, 10004), null]) {
    const directory = new MemoryBotDirectory();
    await directory.createBot({ ...bot, app }); await directory.bind(bot.id, guild, []);
    let called = false;
    const rest = { delete: async (path: string) => {
      called = true; assert.equal(path, `/users/@me/guilds/${guild}`);
      assert.ok(await directory.binding(bot.id, guild), "binding survives until Discord accepts the leave");
      if (failure) throw failure;
    } } as unknown as DiscordRest;
    const apps = { client: async () => ({ rest }) } as unknown as DiscordApps;
    const admin = { directory, apps, registrar: new CommandRegistrar({ directory, rest, applicationId: app }) };
    if (failure && !(failure instanceof DiscordApiError && failure.status === 404)) {
      await assert.rejects(leaveGuild(admin, bot.id, guild), failure);
      assert.ok(await directory.binding(bot.id, guild));
    } else {
      await leaveGuild(admin, bot.id, guild);
      assert.equal(await directory.binding(bot.id, guild), null);
    }
    assert.ok(called);
  }
});

test("guild settlements evict the least recently used entry and use a compact command revision", () => {
  const memo = new GuildSettlements(), value = { revision: "1", sent: "sent", kept: "kept" };
  for (let i = 0; i < 512; i++) memo.set(String(i), value);
  memo.get("0"); memo.set("512", value);
  assert.equal(memo.size, 512); assert.ok(memo.has("0")); assert.ok(!memo.has("1"));
  assert.equal(commandRevision(manifest.commands).length, 64);
  assert.notEqual(commandRevision(manifest.commands), commandRevision(page));
});
