import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Agents } from "@camelai/run";
import { Bots, PREVIEW_CHANNELS, PREVIEW_GUILD, PREVIEW_PEOPLE, PREVIEW_VOICE, type BotsDeps, type PreviewInput } from "../src/api/bots.ts";
import { Drafts } from "../src/api/drafts.ts";
import { ApiError } from "../src/api/http.ts";
import { createNode } from "../src/app/index.ts";
import type { PreviewRequest, PreviewResult } from "../src/app/dispatcher.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { TestServerCounts, type TestServerCounter, type TestServerKind } from "../src/app/test-server-counts.ts";
import type { CopySource, ServerCopies, ServerCopy } from "../src/app/server-copy.ts";
import { Versions } from "../src/app/versions.ts";
import { Permissions } from "../src/discord/api.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { ChannelInfo, GuildRole } from "../src/types.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { ed25519, FakeRest } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });
const options = { skip, timeout: 120_000 };
const OWNER = { id: "300000000000000555", name: "Ana" };
const BOT = "preview-copy";
const APP = "500000000000000555", APP_USER = "500000000000000556";
const GUILD = "100000000000000555", GONE_GUILD = "100000000000000556";
const WELCOME = "200000000000000555", ROLES = "200000000000000556", VOICE = "200000000000000557";
const CATEGORY = "200000000000000558", PRIVATE = "200000000000000559", STAGE = "200000000000000560";
const MEMBERS = "400000000000000555", ADMIN = "400000000000000556", APP_ROLE = "400000000000000557", MANAGED = "400000000000000558";

const role = (id: string, name: string, position: number, permissions: GuildRole["permissions"], managed = false): GuildRole => ({
  id, name, position, permissions, color: 0, hoist: false, mentionable: false, managed,
});
const copy: ServerCopy = {
  guild: GUILD, readAt: 0, ownerRoles: [MEMBERS], botRole: { id: APP_ROLE, name: "camel", position: 3 },
  server: { id: GUILD, name: "Cozy Corner", icon: null, owner: OWNER.id, members: 42, online: 7, boosts: 0, level: 0, systemChannel: WELCOME, createdAt: 0 },
  channels: ([
    [WELCOME, "welcome", "text"], [ROLES, "roles", "text"], [VOICE, "Music", "voice"],
  ] as const).map(([id, name, type], position): ChannelInfo => ({
    id, name, type, position, guild: GUILD, topic: null, category: null, slowmode: 0, nsfw: false, overwrites: [],
  })),
  roles: [
    role(ADMIN, "Admin", 4, ["administrator"]), role(APP_ROLE, "camel", 3, ["manageRoles"], true),
    role(MEMBERS, "Members", 1, ["kick"]), role(GUILD, "@everyone", 0, ["view", "send", "useCommands"]),
  ],
};

test("Bots.preview uses copied event guilds, picks and permissions, and keeps the made-up fallback", options, async t => {
  const db = (await testDatabase()).pool();
  const camel = await fakeCamelRun();
  t.after(() => camel.close());
  const drafts = new Drafts(db, bot => `bot-${bot}`, camel.v2DraftsConfig);
  const requests: PreviewRequest[] = [];
  const deps: BotsDeps = {
    db, drafts, versions: new Versions(db), pool,
    admin: { directory: { bot: async () => ({ id: BOT, name: "copybot" }) } } as unknown as BotsDeps["admin"],
    rest: {} as BotsDeps["rest"], release: async () => {},
    dispatcher: { preview: async (request: PreviewRequest): Promise<PreviewResult> => {
      requests.push(request);
      return { outcome: { ok: true, wallMs: 1, logs: [] }, actions: [], costUsd: 0 };
    } } as BotsDeps["dispatcher"],
  };
  const copies = { read: async (owner: string, bot: string) => {
    assert.equal(owner, OWNER.id);
    assert.equal(bot, BOT);
    return { source: { kind: "copy", guild: GUILD, name: copy.server.name, iconUrl: null, chosen: false }, copy };
  } } as ServerCopies;
  const reads = t.mock.method(copies, "read");
  const bots = new Bots({ ...deps, copies });
  await db.query("insert into users (id, name) values ($1, $2)", [OWNER.id, OWNER.name]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'copybot')", [BOT]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER.id]);
  const files = { "bot.ts": `
    export const manifest = {
      members: true, voice: true, listen: true,
      commands: [
        { name: "pick", description: "Pick a channel and role", options: [
          { name: "channel", description: "Channel", type: "channel" },
          { name: "category", description: "Category", type: "channel", channelTypes: ["category"] },
          { name: "role", description: "Role", type: "role" },
        ] },
        { name: "kick", description: "Needs kick permission", requires: ["kick"] },
        { name: "send", description: "Needs send permission", requires: ["send"] },
      ],
    };
    export default { message() {}, command() {}, interaction() {}, member() {}, voice() {}, speech() {} };
  ` };
  const { commit } = await drafts.write(BOT, Object.entries(files).map(([path, content]) => ({ path, content })));
  await bots.saveDraft(BOT, files, { id: commit!, seq: 0 });

  const inputs: PreviewInput[] = [
    { kind: "message", content: "copybot hi" }, { kind: "member", action: "join" },
    { kind: "voice", action: "join" }, { kind: "speech", content: "copybot hello" },
    { kind: "command", command: "pick", options: { channel: "welcome", role: "Members" } },
  ];
  for (const input of inputs) {
    const before = requests.length;
    const beforeReads = reads.mock.calls.length;
    const run = await bots.preview(OWNER, BOT, input);
    assert.equal(run.outcome?.ok, true, JSON.stringify(run));
    assert.equal(requests.length, before + 1, input.kind);
    assert.equal(requests.at(-1)!.event.kind, input.kind);
    assert.equal(requests.at(-1)!.event.guild, GUILD, input.kind);
    assert.equal(reads.mock.calls.length, beforeReads + 1, "one copy read per preview");
    assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1)!.copied)), {
      source: { kind: "copy", guild: GUILD, name: copy.server.name, iconUrl: null, chosen: false }, copy,
    }, "the dispatched copy is plain JSON");
  }
  const command = requests.at(-1)!.event;
  assert.equal(command.kind, "command");
  if (command.kind !== "command") assert.fail("expected a command");
  assert.deepEqual(command.options, { channel: WELCOME, role: MEMBERS });
  assert.deepEqual(command.resolved, {
    channels: { [WELCOME]: { id: WELCOME, name: "welcome" } }, roles: { [MEMBERS]: { id: MEMBERS, name: "Members" } },
  });
  const simulated = await bots.preview(OWNER, BOT, { kind: "command", command: "pick", options: { channel: "general", role: "Member" } });
  assert.equal(simulated.outcome?.ok, true);
  const picked = requests.at(-1)!;
  if (picked.event.kind !== "command") assert.fail("expected a command");
  const channel = String(picked.event.options.channel), roleId = String(picked.event.options.role);
  assert.match(channel, /^\d{17,20}$/);
  assert.match(roleId, /^\d{17,20}$/);
  assert.notEqual(channel, roleId);
  assert.deepEqual(picked.event.resolved, {
    channels: { [channel]: { id: channel, name: "general" } }, roles: { [roleId]: { id: roleId, name: "Member" } },
  });
  assert.equal(picked.copied?.copy?.channels.find(c => c.id === channel)?.type, "text");
  assert.deepEqual(picked.copied?.copy?.roles.find(r => r.id === roleId)?.permissions, []);
  assert.ok(picked.copied?.copy);
  const host = new RecordingDiscordHost(picked.event, { copy: picked.copied.copy, manifest: { channels: true, roles: true } });
  assert.equal((await host.getChannel(channel)).name, "general");
  assert.ok((await host.listRoles(GUILD)).some(r => r.id === roleId && r.name === "Member"));
  const notice = simulated.outcome!.logs.map(log => log.message).join(" ");
  assert.match(notice, /stand-in/i);
  for (const part of ["general", "Member", channel, roleId, "read_test_server"]) assert.ok(notice.includes(part), notice);
  await bots.preview(OWNER, BOT, { kind: "command", command: "pick", options: { channel: "#GENERAL", role: "@member" } });
  const repeated = requests.at(-1)!.event;
  assert.ok(repeated.kind === "command");
  assert.deepEqual(repeated.options, { channel, role: roleId });
  assert.ok(!copy.channels.some(c => c.id === channel) && !copy.roles.some(r => r.id === roleId));

  const unknown = "12345678901234567";
  await bots.preview(OWNER, BOT, { kind: "command", command: "pick", options: { category: unknown } });
  assert.equal(requests.at(-1)!.copied?.copy?.channels.find(c => c.id === unknown)?.type, "category");
  assert.ok(!copy.channels.some(c => c.id === unknown));

  const beforeRefusals = requests.length;
  await assert.rejects(bots.preview(OWNER, BOT, { kind: "command", command: "pick", options: { channel: "123" } }), error =>
    error instanceof ApiError && error.message === `channel: "123" isn't one of Cozy Corner's (welcome, roles, Music, try, lounge or games): give one of those, or a Discord id. Call read_test_server and retry with a listed id.`);

  const refused = await bots.preview(OWNER, BOT, { kind: "command", command: "kick", as: "alex" });
  assert.equal(refused.outcome?.reason, "refused");
  const refusalEnd = ". Refused before the bot's code ran, as Discord refuses it live: the preview checked the command's permission, and it works; the bot didn't run. To run the handler, preview it without as (you are the server's owner)";
  assert.equal(refused.outcome?.error, `Discord refuses /kick for Alex: it needs Kick Members, and Alex has only what @everyone has in Cozy Corner${refusalEnd}`);
  assert.equal(requests.length, beforeRefusals, "refused input never reaches the dispatcher");
  // The owner can run it, but the UI must still say which permissions Alex and Sam lack.
  const ownerRun = await bots.preview(OWNER, BOT, { kind: "command", command: "kick" });
  assert.equal(ownerRun.outcome?.ok, true);
  assert.deepEqual(ownerRun.requires, ["Kick Members"]);
  const allowed = await bots.preview(OWNER, BOT, { kind: "command", command: "send", as: "alex" });
  assert.equal(allowed.outcome?.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.requires, undefined);
  const clicked = await bots.preview(OWNER, BOT, { kind: "interaction", customId: "hello", as: "alex" });
  assert.equal(clicked.outcome?.ok, true);
  const interaction = requests.at(-1)!.event;
  if (interaction.kind !== "interaction") assert.fail("expected an interaction");
  assert.equal(interaction.guild, GUILD);
  assert.equal(interaction.user.id, PREVIEW_PEOPLE.alex.id);
  assert.deepEqual(interaction.permissions, ["view", "send", "useCommands"]);

  const madeUpCopy = { source: { kind: "made-up", chosen: false }, copy: null } as const;
  for (const { fallback, copied } of [
    { fallback: new Bots(deps), copied: undefined },
    { fallback: new Bots({ ...deps, copies: { ...copies, read: async () => madeUpCopy } }), copied: madeUpCopy },
    { fallback: new Bots({ ...deps, copies: { ...copies, read: async () => { throw new Error("Copy unavailable"); } } }), copied: undefined },
  ]) {
    for (const input of inputs) {
      const madeUp = input.kind === "command" ? { ...input, options: { channel: "general", role: "Member" } } : input;
      const run = await fallback.preview(OWNER, BOT, madeUp);
      assert.equal(run.outcome?.ok, true, JSON.stringify(run));
      assert.equal(requests.at(-1)!.event.guild, PREVIEW_GUILD, input.kind);
      assert.deepEqual(requests.at(-1)!.copied, copied);
      assert.equal(Object.hasOwn(requests.at(-1)!, "copied"), copied !== undefined);
    }
    const run = await fallback.preview(OWNER, BOT, { kind: "command", command: "kick", as: "alex" });
    assert.equal(run.outcome?.reason, "refused");
    assert.equal(run.outcome?.error, `Discord refuses /kick for Alex: it needs Kick Members, and Alex has no permissions in the test server${refusalEnd}`);
    await assert.rejects(fallback.preview(OWNER, BOT, { kind: "command", command: "pick", options: { channel: "welcome" } }),
      /"welcome" isn't one of the test server's \(try, general, lounge or games\)/);
  }
});

test("a node's dispatcher previews its server copy and falls back when Discord loses the server", options, async t => {
  const counts: Parameters<TestServerCounter["add"]>[] = [];
  t.mock.method(TestServerCounts.prototype, "add", (...args: Parameters<TestServerCounter["add"]>) => { counts.push(args); });
  const rest = await new FakeRest().start();
  t.after(() => rest.stop());
  rest.handler = request => {
    if (request.method !== "GET") return undefined;
    const path = request.path.split("?")[0];
    if (path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (path === `/guilds/${GONE_GUILD}` || path?.startsWith(`/guilds/${GONE_GUILD}/`)) return { status: 404, body: { code: 10004, message: "Unknown Guild" } };
    if (path === `/guilds/${GUILD}`) return { body: {
      id: GUILD, name: "Cozy Corner", owner_id: OWNER.id, icon: null, system_channel_id: WELCOME,
      approximate_member_count: 42, approximate_presence_count: 7, premium_subscription_count: 0, premium_tier: 0,
    } };
    if (path === `/guilds/${GUILD}/channels`) return { body: [
      { id: CATEGORY, name: "Community", type: 4, position: 0 },
      { id: WELCOME, name: "welcome", type: 0, parent_id: CATEGORY, position: 0 },
      { id: ROLES, name: "roles", type: 0, parent_id: CATEGORY, position: 1 },
      { id: VOICE, name: "Music", type: 2, parent_id: CATEGORY, position: 2 },
      { id: STAGE, name: "Talks", type: 13, parent_id: CATEGORY, position: 3 },
      { id: PRIVATE, name: "private", type: 0, position: 3, permission_overwrites: [
        { id: GUILD, type: 0, allow: "0", deny: String(Permissions.VIEW_CHANNEL) },
      ] },
    ] };
    if (path === `/guilds/${GUILD}/roles`) return { body: [
      { id: GUILD, name: "@everyone", position: 0, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.USE_APPLICATION_COMMANDS) },
      { id: MEMBERS, name: "Members", position: 1, permissions: String(Permissions.KICK_MEMBERS) },
      { id: MANAGED, name: "Managed", position: 2, managed: true, permissions: "0" },
      { id: APP_ROLE, name: "camel", position: 3, managed: true, permissions: String(Permissions.MANAGE_ROLES) },
      { id: ADMIN, name: "Admin", position: 4, permissions: String(Permissions.ADMINISTRATOR) },
    ] };
    if (path === `/guilds/${GUILD}/members/${APP_USER}`) return { body: { roles: [APP_ROLE] } };
    if (path === `/guilds/${GUILD}/members/${OWNER.id}`) return { body: { roles: [MEMBERS] } };
    return undefined;
  };
  const camel = await fakeCamelRun();
  t.after(() => camel.close());
  const { pool: makePool } = await testDatabase();
  const node = await createNode({
    node: "preview-copy-node", database: makePool(), objects: new MemoryObjectStore(), port: 0,
    internalSecret: "preview-copy-test", pool,
    discord: { token: "fake-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: camel.url, apiKey: camel.apiKey, fetch: camel.fetch, configureCredits: false },
    voice: { webhookSecret: `whsec_${Buffer.from("preview copy").toString("base64")}` },
  });
  t.after(() => node.crash());
  const reads = t.mock.method(node.copies, "read");
  await node.db.query("insert into users (id, name) values ($1, $2)", [OWNER.id, OWNER.name]);
  const add = async (bot: string, guild: string) => {
    await node.directory.upsertBot({ id: bot, name: bot });
    await node.db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER.id]);
    await node.directory.bind(bot, guild, [ROLES]);
  };
  await add(BOT, GUILD);
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = { channels: true, roles: true };
    export default {
      async message(event, ctx) {
        const channels = await ctx.discord.listChannels();
        const server = await ctx.discord.getServer();
        const guild = server.id;
        const roles = await ctx.discord.listRoles(guild);
        const member = await ctx.discord.fetchMember(guild, event.user.id);
        const botRole = await ctx.discord.botRole();
        let refusal = "";
        try { await ctx.discord.addRole(guild, event.user.id, "${ADMIN}"); }
        catch (error) { refusal = error.message; }
        await ctx.discord.send("${WELCOME}", "Use <#${ROLES}>, #roles and #nonexistent.");
        await ctx.reply(JSON.stringify({
          channels: channels.map(c => [c.id, c.name, c.type]), roles: roles.map(r => [r.id, r.name]),
          server: { name: server.name, systemChannel: server.systemChannel }, member: member.roles, botRole, refusal,
        }));
      },
    };
  ` }, "bot.ts", { pool });
  const request = (bot: string, guild: string): PreviewRequest => ({
    bot, owner: OWNER.id, store: `${bot}--preview-1`, script, manifest,
    event: { kind: "message", bot, guild, channel: PREVIEW_CHANNELS.try, user: OWNER, at: Date.now(), message: { id: "600000000000000555", content: "hello", mentionsBot: true } },
    preview: { generation: 1, code: "saved", actor: "person" },
  });
  const summary = (run: PreviewResult) => {
    assert.equal(run.outcome.ok, true, JSON.stringify(run));
    const reply = run.actions.find(action => action.type === "reply");
    assert.ok(reply?.type === "reply" && reply.message.content, JSON.stringify(run));
    return JSON.parse(reply.message.content) as {
      channels: Array<[string, string, string]>; roles: Array<[string, string]>;
      server: { name: string; systemChannel: string }; member: string[]; botRole: ServerCopy["botRole"]; refusal: string;
    };
  };
  const run = await node.dispatcher.preview(request(BOT, GUILD));
  assert.deepEqual(counts, ["run_copy_auto", "caught_role_refused", "caught_plain_channel", "caught_missing_channel"]
    .map(kind => [kind, { owner: OWNER.id, bot: BOT, actor: "person" }]));
  assert.equal(reads.mock.calls.length, 1, "a caller without a copy still reads it");
  const seen = summary(run);
  assert.deepEqual(new Set(seen.channels.map(channel => channel[1])), new Set(["Community", "welcome", "roles", "Music", "Talks", "try", "Lounge", "Games"]));
  assert.ok(seen.channels.some(([id, name, type]) => id === WELCOME && name === "welcome" && type === "text"));
  assert.ok(!seen.channels.some(([id]) => id === PRIVATE || id === PREVIEW_CHANNELS.general));
  assert.deepEqual(seen.roles, [[ADMIN, "Admin"], [APP_ROLE, "camel"], [MANAGED, "Managed"], [MEMBERS, "Members"], [GUILD, "@everyone"]]);
  assert.deepEqual(seen.server, { name: "Cozy Corner", systemChannel: WELCOME });
  assert.deepEqual(seen.member, [MEMBERS]);
  assert.deepEqual(seen.botRole, { id: APP_ROLE, name: "camel", position: 3 });
  assert.ok(seen.refusal.startsWith("Discord won't let the bot give that role to that member: its app needs the Manage Roles permission in this server, and its app's highest role must be above the member's (and above any role it gives, takes or edits; Server Settings > Roles, drag the app's role up). Nobody can do this to the server's owner."), seen.refusal);
  const sentAt = run.actions.findIndex(action => action.type === "send" && action.channel === WELCOME);
  assert.ok(sentAt >= 0);
  const sent = run.actions[sentAt];
  assert.ok(sent.type === "send");
  assert.equal(sent.message.content, `Use <#${ROLES}>, #roles and #nonexistent.`);
  assert.match(sent.warning ?? "", /the live bot isn't added to #welcome/);
  for (const [id, name] of [[WELCOME, "#welcome"], [ROLES, "#roles"]]) {
    assert.ok(run.actions.slice(0, sentAt).some(action => action.type === "discord" && action.id === id && action.name === name && action.note === ""), name);
  }
  assert.deepEqual(run.outcome.logs.filter(log => log.message.includes("Says ")).map(log => [log.level, log.message]), [
    ["warn", `camel: Says #roles as plain text: write <#${ROLES}> so it links.`],
    ["warn", "camel: Says #nonexistent, but Cozy Corner has no #nonexistent channel."],
  ], "the channel mention itself adds no warning");
  assert.deepEqual(await node.copies.source(OWNER.id, BOT), { kind: "copy", guild: GUILD, name: "Cozy Corner", iconUrl: null, chosen: false });

  // Older callers can omit guild entirely; they still get the copy, as a null guild does.
  for (const guild of [null, undefined]) {
    const noGuild = request(BOT, GUILD);
    if (guild === null) noGuild.event.guild = null;
    else delete (noGuild.event as { guild?: string | null }).guild;
    assert.deepEqual(summary(await node.dispatcher.preview(noGuild)), seen);
  }

  const passed = { ...copy, server: { ...copy.server, name: "Passed copy" } };
  const beforeReads = reads.mock.calls.length;
  const supplied = JSON.parse(JSON.stringify({ ...request(BOT, GUILD), copied: {
    source: { kind: "copy", guild: GUILD, name: "Passed copy", iconUrl: null, chosen: false }, copy: passed,
  } })) as PreviewRequest;
  assert.equal(summary(await node.dispatcher.preview(supplied)).server.name, "Passed copy");
  supplied.copied = { source: { kind: "made-up", chosen: true, problem: "You don't manage Cozy Corner anymore" }, copy: null };
  const noCopy = await node.dispatcher.preview(supplied);
  assert.deepEqual(new Set(summary(noCopy).channels.map(channel => channel[1])), new Set(["try", "general", "Lounge", "Games"]));
  assert.ok(noCopy.outcome.logs.some(log => log.message === "camel: You don't manage Cozy Corner anymore, so this test used the made-up server."));
  assert.equal(reads.mock.calls.length, beforeReads, "a supplied copy or made-up result is never read again");

  const voice = await bundleBot({ "bot.ts": `
    export const manifest = { listen: true };
    export default {
      async message(event, ctx) {
        const joined = [];
        for (const channel of ["${VOICE}", "${STAGE}", "${PREVIEW_VOICE.lounge}", "${PREVIEW_VOICE.games}"]) {
          joined.push(await ctx.voice.join(channel));
        }
        let refusal = "";
        try { await ctx.voice.join("${WELCOME}"); } catch (error) { refusal = error.message; }
        await ctx.reply(JSON.stringify({ joined, refusal }));
      },
      speech() {},
    };
  ` }, "bot.ts", { pool });
  const voiced = await node.dispatcher.preview({ ...request(BOT, GUILD), script: voice.script, manifest: voice.manifest });
  assert.equal(voiced.outcome.ok, true, JSON.stringify(voiced));
  const reply = voiced.actions.find(action => action.type === "reply");
  assert.ok(reply?.type === "reply" && reply.message.content);
  const voiceResult = JSON.parse(reply.message.content);
  assert.deepEqual(voiceResult.joined, [VOICE, STAGE, PREVIEW_VOICE.lounge, PREVIEW_VOICE.games].map(channel => ({ channel, guild: GUILD })));
  assert.match(voiceResult.refusal, /isn't a voice channel.*copied voice or stage channel, Lounge or Games/);
  for (const label of ["voice channel Music", "stage channel Talks", "voice channel Lounge", "voice channel Games"]) {
    assert.ok(voiced.actions.some(action => action.type === "discord" && action.note.startsWith(`Joined ${label} to listen`)), label);
  }

  // A different guild avoids the first server's 30-second cache, without timing-dependent sleeps.
  const goneBot = "preview-copy-gone";
  await add(goneBot, GONE_GUILD);
  await node.db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Gone Corner', false)", [GONE_GUILD]);
  const fallback = await node.dispatcher.preview(request(goneBot, PREVIEW_GUILD));
  assert.deepEqual(new Set(summary(fallback).channels.map(channel => channel[1])), new Set(["try", "general", "Lounge", "Games"]));
  assert.ok(fallback.outcome.logs.some(log => log.level === "warn" && log.message === "camel: camelBot isn't in Gone Corner anymore, so this test used the made-up server."));
  assert.deepEqual(await node.copies.source(OWNER.id, goneBot), { kind: "made-up", chosen: false, problem: "camelBot isn't in Gone Corner anymore", tried: { name: "Gone Corner", app: "camelBot", gone: true } });

  await t.test("run counts use the copy actually used and who ran it", async () => {
    const empty = await bundleBot({ "bot.ts": "export const manifest = {}; export default { message() {}, agent() {} };" }, "bot.ts", { pool });
    const cases: Array<{ source: CopySource; copy: ServerCopy | null; kind: TestServerKind; guild?: string }> = [
      { source: { kind: "copy", guild: GUILD, name: "Cozy Corner", iconUrl: null, chosen: true }, copy, kind: "run_copy_picked" },
      { source: { kind: "copy", guild: GUILD, name: "Cozy Corner", iconUrl: null, chosen: false }, copy, kind: "run_copy_auto" },
      { source: { kind: "made-up", chosen: false }, copy: null, kind: "run_made_up" },
      { source: { kind: "made-up", chosen: true }, copy: null, kind: "run_made_up" },
      { source: { kind: "made-up", chosen: true, tried: { name: "Cozy Corner", app: "camelBot", gone: true } }, copy: null, kind: "run_gone" },
      { source: { kind: "made-up", chosen: false, tried: { name: "Cozy Corner", app: "camelBot", gone: false } }, copy: null, kind: "run_failed" },
      { source: { kind: "made-up", chosen: true, tried: { name: "Cozy Corner", app: "camelBot", gone: false, notManager: true } }, copy: null, kind: "run_not_manager" },
      { source: { kind: "copy", guild: GUILD, name: "Cozy Corner", iconUrl: null, chosen: true }, copy, guild: PREVIEW_GUILD, kind: "run_made_up" },
    ];
    for (const entry of cases) for (const actor of ["person", "builder", ""] as const) {
      counts.length = 0;
      const input = { ...request(BOT, entry.guild ?? GUILD), script: empty.script, manifest: empty.manifest,
        copied: { source: entry.source, copy: entry.copy } };
      if (actor) input.preview = { generation: 1, code: "saved", actor };
      else delete input.preview;
      assert.equal((await node.dispatcher.preview(input)).outcome.ok, true);
      assert.deepEqual(counts, [[entry.kind, { owner: OWNER.id, bot: BOT, actor }]]);
    }
    counts.length = 0;
    const noOwner = { ...request(BOT, GUILD), script: empty.script, manifest: empty.manifest, copied: { source: cases[0].source, copy } };
    delete noOwner.owner;
    assert.equal((await node.dispatcher.preview(noOwner)).outcome.ok, true);
    assert.deepEqual(counts, []);
    // A failed copy-service read is not a made-up source that was read successfully.
    reads.mock.mockImplementation(async () => { throw new Error("Copy service unavailable"); });
    assert.equal((await node.dispatcher.preview({ ...request(BOT, GUILD), script: empty.script, manifest: empty.manifest })).outcome.ok, true);
    assert.deepEqual(counts, []);
  });

  await t.test("caught counts include agent events, once per channel name, and only roles at or above the bot", async () => {
    const catches = await bundleBot({ "bot.ts": `
      export const manifest = { roles: true, manageRoles: true };
      async function check(event, ctx) {
        await ctx.discord.send("${WELCOME}", "#roles #missing #roles");
        await ctx.discord.send("${WELCOME}", "#missing #roles");
        for (const call of ["addRole", "removeRole"]) {
          for (const role of ["${ADMIN}", "${APP_ROLE}", "${MANAGED}"]) {
            try { await ctx.discord[call]("${GUILD}", "${OWNER.id}", role); } catch {}
          }
        }
        for (const role of ["${ADMIN}", "${APP_ROLE}", "${MANAGED}"]) {
          try { await ctx.discord.editRole(role, { name: "Changed" }); } catch {}
          try { await ctx.discord.deleteRole(role); } catch {}
        }
      }
      export default { message: check, agent: check };
    ` }, "bot.ts", { pool });
    const input: PreviewRequest = { ...request(BOT, GUILD), script: catches.script, manifest: catches.manifest,
      copied: { source: { kind: "copy", guild: GUILD, name: "Cozy Corner", iconUrl: null, chosen: true },
        copy: { ...copy, roles: [...copy.roles, role(MANAGED, "Managed", 2, [], true)] } } };
    for (const agent of [false, true]) {
      counts.length = 0;
      if (agent) input.event = { kind: "agent", bot: BOT, guild: GUILD, channel: PREVIEW_CHANNELS.try, user: OWNER, at: Date.now(),
        agent: { name: "helper", key: "one" }, turn: "turn-one", phase: "done", text: "Done", messages: [], data: {} };
      assert.equal((await node.dispatcher.preview(input)).outcome.ok, true);
      assert.deepEqual(counts, [...(agent ? [] : ["run_copy_picked"]), "caught_plain_channel", "caught_missing_channel", ...Array(8).fill("caught_role_refused")]
        .map(kind => [kind, { owner: OWNER.id, bot: BOT, actor: "person" }]));
    }
    counts.length = 0;
    delete input.owner;
    assert.equal((await node.dispatcher.preview(input)).outcome.ok, true);
    assert.deepEqual(counts, []);
  });
});
