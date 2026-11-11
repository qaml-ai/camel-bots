// The welcome template (templates/lib/welcome/, docs/templates/welcome.md): its acceptance scenarios (section 13),
// numbered as there, run through the real runtime as a preview runs a bot (tests/template-harness.ts). The test
// server here is "Server A": its member count, system channel, channels, roles and join times are set per test by
// `world` below (the preview host's own are a 3-person "Test server" with no system channel for member events).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, GuildMember, GuildRole, ServerInfo } from "../src/types.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A: string = IDS.guildA, B: string = IDS.guildB;
const WELCOME = "200000000000000041", START = "200000000000000042", LOBBY = "200000000000000043", RULES = "200000000000000044", LOG = "200000000000000045", BYE = "200000000000000046";
const MODERATOR = PREVIEW_ROLES[0]!.id, MEMBER = PREVIEW_ROLES[1]!.id;
const VERIFIED = "400000000000000009";
const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";
const BELOW = "Discord won't let the bot give a role: its app needs the Manage Roles permission in this server, and its app's highest role must be above the member's (and above any role it gives, takes or edits)";
const DAY = 86_400_000;

type Who = { id: string; name: string };
const who = (n: number, name: string): Who => ({ id: `3000000000000001${String(n).padStart(2, "0")}`, name });
const ann = who(1, "Ann"), dee = who(4, "Dee"), eve = who(5, "Eve");
const bo: Who = { id: IDS.bo, name: "Bo" }, cy: Who = { id: IDS.cy, name: "Cy" }, ada: Who = { id: IDS.ada, name: "Ada" };

// ---- The test server, as each test sets it ----

const world = {
  name: "Server A", members: 300, systemChannel: WELCOME as string | null, icon: null as string | null,
  joinedAt: new Map<string, number>(), roles: [] as GuildRole[], made: [] as GuildRole[], channels: [] as Array<{ id: string; name: string }>,
};
function resetWorld() {
  Object.assign(world, { name: "Server A", members: 300, systemChannel: WELCOME, icon: null, roles: [], made: [], channels: [] });
  world.joinedAt.clear();
}
const role = (id: string, name: string, position: number, more: Partial<GuildRole> = {}): GuildRole =>
  ({ id, name, color: 0, position, hoist: false, mentionable: false, managed: false, permissions: [], ...more });
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const original = { getServer: host.getServer!, fetchMember: host.fetchMember!, listRoles: host.listRoles!, createRole: host.createRole!, listChannels: host.listChannels! };
  host.getServer = async function (this: unknown, ...args: never[]) {
    const server = await original.getServer.apply(this, args) as ServerInfo;
    return { ...server, name: server.id === B ? "Server B" : world.name, members: world.members, systemChannel: world.systemChannel, icon: world.icon };
  };
  host.fetchMember = async function (this: unknown, ...args: never[]) {
    const member = await original.fetchMember.apply(this, args) as GuildMember;
    return { ...member, joinedAt: world.joinedAt.get(member.id) ?? member.joinedAt };
  };
  // Roles it made stay in the server for the next event (the preview keeps them only when told to).
  host.createRole = async function (this: unknown, ...args: never[]) {
    const made = await original.createRole.apply(this, args) as { id: string };
    const options = args[0] as unknown as { name: string; color?: number; mentionable?: boolean };
    world.made.push(role(made.id, options.name, 10 + world.made.length, { color: options.color ?? 0, mentionable: options.mentionable === true }));
    return made;
  };
  host.listRoles = async function (this: unknown, ...args: never[]) {
    const listed = await original.listRoles.apply(this, args) as GuildRole[];
    // The test's own roles replace any of the same id.
    const made = world.made.filter(found => !listed.some(known => known.id === found.id));
    return [...listed.filter(found => !world.roles.some(over => over.id === found.id)), ...made, ...world.roles].sort((a, b) => b.position - a.position);
  };
  host.listChannels = async function () {
    return world.channels.map((channel, position): ChannelInfo => ({ id: channel.id, guild: A, name: channel.name, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
}

// ---- Reading what happened ----

const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
/** The messages sent to a channel, as the bot wrote them. */
const sent = (run: Run, channel?: string) => called(run, "send").filter(call => channel === undefined || call.args[0] === channel).map(call => call.args[1]);
const sentIds = (run: Run, channel: string) => run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [action.id] : []));
/** Edits: [message id, message]. */
const edited = (run: Run) => called(run, "edit").map(call => [call.args[1] as string, call.args[2]] as const);
const deleted = (run: Run) => called(run, "delete").map(call => call.args[1] as string);
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method} ${call.args[1]} ${call.args[2]}`);
const reply = (run: Run) => textOf(lastMessage(run));
/** Welcome's page of /settings (its problems at the top, then its panel text). */
async function welcomePage(rig: TemplateRig, guild = A): Promise<unknown> {
  const panel = await rig.command("settings", {}, { guild });
  const page = await rig.click("core:s:go:welcome:0", { messageId: lastReplyId(panel)!.id, guild });
  ok(page);
  return lastMessage(page);
}
const lastReplyId = (run: Run) => [...run.actions].reverse().find(action => action.type === "reply") as { id: string } | undefined;
const json = (message: unknown) => JSON.stringify(message);

function setWelcome(rig: TemplateRig, values: Record<string, unknown>, guild = A) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'welcome'", guild);
  const merged = { ...(row ? JSON.parse(row.value) : {}), ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(merged));
}
const stateOf = (rig: TemplateRig, guild = A) => JSON.parse(rig.query<{ data: string }>("select data from welcome_state where guild_id = ?", guild)[0]?.data ?? "{}");
function patchState(rig: TemplateRig, change: Record<string, unknown>, guild = A) {
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", guild, JSON.stringify({ ...stateOf(rig, guild), ...change }));
}
const joinRow = (rig: TemplateRig, user: string, guild = A) => rig.query<Record<string, unknown>>("select * from welcome_joins where guild_id = ? and user_id = ?", guild, user)[0];
const timerDue = (rig: TemplateRig, kind: string) => rig.query<{ due: number }>("select due from core_timers where module = 'welcome' and kind = ?", kind)[0]?.due;
const queued = (rig: TemplateRig, kind: string) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'welcome' and kind = ?", kind)[0]!.n;
/** Bring these kinds of welcome's timers due now, and fire core's alarm. */
async function fire(rig: TemplateRig, ...kinds: string[]): Promise<Run> {
  // Preserve the requested order when several timers run in the same alarm.
  const due = Date.now() - kinds.length;
  for (const [index, kind] of kinds.entries()) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", due + index, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  ok(run);
  return run!;
}
/** Joins with no quiet spell, so they wait in a batch: the last card a few seconds ago. */
const busy = (rig: TemplateRig, guild = A) => patchState(rig, { lastCard: Date.now() - 5_000 }, guild);
const quiet = (rig: TemplateRig, guild = A) => patchState(rig, { lastCard: 0, batchDue: null, waveUntil: 0 }, guild);

/** Welcome with switches flipped in its config.ts (WELCOME_DM, say). */
async function withConfig(ids: string[], change: Record<string, string>): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(ids);
  let config = files["lib/welcome/config.ts"]!;
  for (const [from, to] of Object.entries(change)) {
    assert.ok(config.includes(from), from);
    config = config.replace(from, to);
  }
  return { ...files, "lib/welcome/config.ts": config };
}
/** A bot of catalog modules and test modules of its own (lib/<id>/index.ts), composed after them. */
async function withProbes(ids: string[], probes: Record<string, string>): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  // A module with a dashboard page (moderation's) needs bot.ts's ui export, as assembleTemplate writes it.
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, ...Object.keys(probes)], Object.keys(files).some(path => path.startsWith("ui/"))) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  return all;
}
/** Verification as welcome sees it (verification.md is being written again): its Verified role, and `verification:verified`. */
const VERIFICATION = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "verification", title: "Verification",
  manifest: { commands: [{ name: "pass", group: "verify", description: "Let someone in", options: [{ name: "user", description: "Who", type: "string", required: true }, { name: "old", description: "Not new here", type: "boolean" }] }] },
  async command(event, ctx, core) {
    const id = String(event.options.user);
    await core.emit("verification:verified", { guild: event.guild ?? "", user: { id, name: "Person " + id.slice(-2), avatar: "https://cdn.discordapp.com/embed/avatars/1.png" }, via: "button", newHere: event.options.old !== true });
    await ctx.reply({ content: "passed", ephemeral: true });
  },
  api: () => ({ verifiedRole: async () => "${VERIFIED}" }),
});`;
/** The logs module (the server log) showing every join and leave. */
const SERVER_LOG = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "logs", title: "Logs", api: () => ({ joinLog: async () => "all" as const }) });`;
/** Raid mode from a command, as moderation or verification would start and end it. */
const RAIDER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "raider", title: "Raider",
  manifest: { commands: [{ name: "raid", group: "raider", description: "Raid mode", options: [{ name: "on", description: "On", type: "boolean", required: true }] }] },
  async command(event, ctx, core) {
    if (event.options.on) await core.raid.start(event.guild ?? "", { by: "raider", reason: "a test", force: true });
    else await core.raid.end(event.guild ?? "", event.user.id);
    await ctx.reply({ content: "ok", ephemeral: true });
  },
});`;

/** A bot to test, its tables made (by a first event) and the test server as each test starts it. */
async function open(from: string[] | Record<string, string>): Promise<TemplateRig> {
  resetWorld();
  const rig = await TemplateRig.start(from, pool);
  ok(await rig.command("help"));
  return rig;
}

/** A join (Cy by default). `world.members` is Discord's count with the joiner in it: a card never shows less than the last number plus one. */
const join = (rig: TemplateRig, person: Who = cy, guild = A) => rig.member("join", { user: person, guild });
const leave = (rig: TemplateRig, person: Who = cy, guild = A) => rig.member("leave", { user: person, guild });
const avatar = (person: Who) => `https://cdn.discordapp.com/embed/avatars/${Number(person.id.slice(-1)) % 5}.png`;

// ---- Checks ----

test("welcome checks clean alone and in an all-in-one bot, within its size, command and typecheck limits (27)", { skip, timeout: 180_000 }, async () => {
  const welcome = await assembleTemplate(["welcome"]);
  const combined = await withProbes(["moderation", "welcome", "tickets", "leveling"], { verification: VERIFICATION });
  for (const [name, files] of [["welcome", welcome.files], ["moderation+verification+welcome+tickets+leveling", combined]] as const) {
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], `${name}: problems`);
    assert.deepEqual(checked.warnings, [], `${name}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.characters <= budget.limits.characters && budget.top <= budget.limits.top, JSON.stringify(budget));
    console.log(JSON.stringify({ template: name, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, characters: budget.characters } }));
  }
  const own = (await bundleSize(["welcome"], pool)).bytes - (await bundleSize([], pool)).bytes;
  console.log(JSON.stringify({ welcome: { ownBytes: own, target: BUNDLE_BUDGET.target("welcome"), most: BUNDLE_BUDGET.module("welcome") } }));
  assert.ok(own <= BUNDLE_BUDGET.module("welcome"), `welcome adds ${own} bytes`);
  // Its own commands' text, measured as Discord counts it (names, descriptions): well under 600 characters.
  const checked = await checkBotClean(welcome.files, { pool });
  assert.ok(checked.commands!.characters - (await checkBotClean((await assembleTemplate([])).files, { pool })).commands!.characters < 600);
  assert.equal(checked.manifest?.members, true);
  assert.equal(checked.manifest?.roles, true);
  assert.equal(checked.manifest?.messages, undefined, "no Manage Messages without WELCOME_DM");

  // Composed: the setup commands live side by side by group; a join, a menu press and /settings work together.
  const rig = await open(combined);
  try {
    assert.match(reply(await rig.command("welcome setup")), /👋 Welcome setup/);
    assert.ok(rig.version.manifest.commands!.some(command => command.group === "welcome" && command.name === "setup"));
    const card = sent(await rig.command("verify pass", { user: dee.id }), WELCOME)[0];
    assert.ok(card, "the verified newcomer's card");
    const panel = await rig.command("welcome menu");
    const made = await rig.click("welcome:mn:new", { messageId: lastReplyId(panel)!.id, values: ["colors"] });
    ok(made);
    const post = components(lastMessage(made)).find(found => String(found.customId).endsWith(":post"))!;
    const posted = await rig.click(String(post.customId), { messageId: lastReplyId(panel)!.id });
    const red = components(sent(posted)[0])[0]!;
    ok(await rig.click(String(red.customId), { messageId: posted.actions.find(action => action.type === "send")!.id as string, user: bo }));
    assert.match(reply(await rig.command("settings")), /General/);
  } finally { rig.close(); }
});

// ---- Joining ----

test("a join: the card in the system channel (1), apps get their roles only (2), roles before the card (3), the queue when Discord says slow down (4)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const first = await join(rig);
    ok(first);
    const [card] = sent(first, WELCOME);
    const text = textOf(card);
    assert.match(text, /## Welcome, Cy!/);
    assert.match(text, /Hi <@300000000000000003>, make yourself at home in \*\*Server A\*\*\. We're glad you're here!/);
    assert.match(json(card), new RegExp(`"thumbnail","url":"${avatar(cy).replace(/\./g, "\\.")}"`));
    assert.ok(components(card).some(found => found.customId === "welcome:hi" && found.label === "Say hi"));
    assert.match(text, /-# You're member #300\./);
    assert.deepEqual(roleCalls(first), [], "no role");
    assert.equal(called(first, "dm").length, 0, "no DM");
    console.log(JSON.stringify({ queriesPerJoin: { quietSpell: first.sql.length, discordCalls: first.calls.map(call => call.method) } }));

    // 2: an app joining gets the roles for bots, and no card.
    setWelcome(rig, { botRoles: [IDS.roleC] });
    const app = await rig.member("join", { user: who(9, "Some Bot"), bot: true });
    assert.deepEqual(roleCalls(app), [`addRole ${who(9, "").id} ${IDS.roleC}`]);
    assert.deepEqual(sent(app), []);

    // 3: roles for everyone, given before the card.
    setWelcome(rig, { autoRoles: [IDS.roleA, IDS.roleB] });
    quiet(rig);
    const given = await join(rig, dee);
    assert.deepEqual(roleCalls(given), [`addRole ${dee.id} ${IDS.roleA}`, `addRole ${dee.id} ${IDS.roleB}`]);
    assert.ok(given.calls.findIndex(call => call.method === "addRole") < given.calls.findIndex(call => call.method === "send"));

    // 4: Discord says slow down on the first role: both go into the queue (moderation lane), and the card still goes.
    quiet(rig);
    rig.refuseRoles.set(IDS.roleA, SLOW);
    const capped = await join(rig, eve);
    ok(capped);
    assert.equal(sent(capped, WELCOME).length, 1);
    assert.equal(queued(rig, "role"), 2);
    assert.deepEqual(rig.query("select distinct lane from core_queue where module = 'welcome'"), [{ lane: "moderation" }]);
  } finally { rig.close(); }
});

test("a delay before join roles (5), the steady count (18), milestones (19), a channel that refuses (20)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    setWelcome(rig, { autoRoles: [MEMBER], roleDelay: 600_000 });
    const delayed = await join(rig);
    assert.deepEqual(roleCalls(delayed), []);
    assert.ok(Math.abs(timerDue(rig, "role")! - (Date.now() + 600_000)) < 5_000);
    assert.deepEqual(roleCalls(await fire(rig, "role")), [`addRole ${cy.id} ${MEMBER}`]);
    // Someone who left before their delay is up: nothing is given, nothing fails.
    quiet(rig);
    await join(rig, dee);
    await leave(rig, dee);
    assert.deepEqual(roleCalls(await fire(rig, "role")), []);
    setWelcome(rig, { autoRoles: [], roleDelay: 0 });

    // 18: Discord's estimate stays at 60 across two joins (it counts the first): #60, then #61.
    const counted = await open(["welcome"]);
    try {
      world.members = 60;
      assert.match(textOf(sent(await join(counted, ann), WELCOME)[0]), /You're member #60\./);
      quiet(counted);
      assert.match(textOf(sent(await join(counted, dee), WELCOME)[0]), /You're member #61\./);
      // 19: an estimate of 100 makes the next card #100.
      quiet(counted);
      patchState(counted, { count: 0 });
      world.members = 100;
      assert.match(textOf(sent(await join(counted, eve), WELCOME)[0]), /-# 🎉 You're member #100! That's a milestone\./);
    } finally { counted.close(); }

    // 20: the welcome channel refuses three times; the fourth join tries nothing there; /settings shows it, with Recheck.
    world.members = 300;
    rig.refuse.set(WELCOME, "this bot isn't added to channel 200000000000000041");
    for (const person of [who(11, "P1"), who(12, "P2"), who(13, "P3")]) {
      quiet(rig);
      assert.equal(called(await join(rig, person), "send").length, 1);
    }
    quiet(rig);
    const fourth = await join(rig, who(14, "P4"));
    ok(fourth);
    assert.equal(called(fourth, "send").length, 0);
    const settings = await welcomePage(rig);
    assert.match(textOf(settings), /\*\*welcome\*\*[^\n]*The bot isn't added to <#200000000000000041>/);
    assert.ok(components(settings).some(found => found.customId === "core:s:recheck:welcome:welcome"));
  } finally { rig.close(); }
});

test("the batch: never pushed back (6), group cards (7), wave cards (8, 9), one decision a group (10), big servers wait longer (11)", { skip, timeout: 90_000 }, async () => {
  const rig = await open(["welcome"]);
  let decisions: number[] = [];
  rig.decide = async request => {
    const items = "items" in request ? request.items : [request];
    decisions.push(items.length);
    const result = () => ({ answers: { unfit: { type: "noul" as const, noul: 0.01 } } });
    return "items" in request ? { results: items.map(result) } : result();
  };
  try {
    setWelcome(rig, { logChannel: LOG });
    // 6: a card 20 s ago; Dee waits for a flush 40 s on; Eve, 30 s later, doesn't move it.
    patchState(rig, { lastCard: Date.now() - 20_000 });
    const waits = await join(rig, dee);
    assert.deepEqual(sent(waits, WELCOME), []);
    const due = timerDue(rig, "flush")!;
    assert.ok(Math.abs(due - (Date.now() + 40_000)) < 3_000, String(due - Date.now()));
    const second = await join(rig, eve);
    assert.equal(timerDue(rig, "flush"), due);
    console.log(JSON.stringify({ queriesPerJoin: { whileABatchWaits: second.sql.length } }));
    const pair = sent(await fire(rig, "flush"), WELCOME);
    assert.equal(pair.length, 1);
    assert.match(textOf(pair[0]), /## Welcome, everyone!\nHi <@300000000000000104> and <@300000000000000105>, make yourself at home/);

    // 7: four in one batch: all mentioned, four pictures, "4 new members."; six: mentioned, no pictures.
    for (const [size, gallery] of [[4, 4], [6, 0]] as const) {
      busy(rig);
      const people = Array.from({ length: size }, (_, at) => who(size * 10 + 20 + at, `G${at}`));
      for (const person of people) await join(rig, person);
      const card = sent(await fire(rig, "flush"), WELCOME)[0];
      for (const person of people) assert.match(textOf(card), new RegExp(`<@${person.id}>`));
      const items = (JSON.stringify(card).match(/"type":"gallery","items":\[([^\]]*)\]/)?.[1] ?? "").split("},").filter(Boolean);
      assert.equal(items.length, gallery, `${size}: gallery`);
      assert.match(textOf(card), new RegExp(`-# ${size} new members\\.`));
    }

    // 10: three waiting: one ctx.decide with 3 items.
    decisions = [];
    busy(rig);
    for (const at of [1, 2, 3]) await join(rig, who(90 + at, `D${at}`));
    await fire(rig, "flush");
    assert.deepEqual(decisions, [3]);

    // 8: twelve at once: a wave card, nobody named or pinged, no pictures or Say hi, no decision, one wave line in the log.
    decisions = [];
    busy(rig);
    for (let at = 0; at < 12; at++) await join(rig, who(30 + at, `W${at}`));
    // The log can become due during the joins and run beside the flush. Force that ordering.
    const waveRun = await fire(rig, "flush", "log");
    const wave = sent(waveRun, WELCOME)[0];
    assert.match(textOf(wave), /12 people just joined\. Welcome to \*\*Server A\*\*, all of you!/);
    assert.doesNotMatch(json(wave), /<@\d|"gallery"|welcome:hi/);
    assert.deepEqual(decisions, []);
    const log = [...sent(waveRun, LOG), ...sent(await fire(rig, "log"), LOG)].map(textOf).join("\n");
    assert.equal(log.match(/people joined since the last welcome/g)?.length, 1, log);

    // 9: two more within the next 10 minutes: a wave card too.
    busy(rig);
    await join(rig, who(50, "X1"));
    await join(rig, who(51, "X2"));
    assert.match(textOf(sent(await fire(rig, "flush"), WELCOME)[0]), /2 people just joined\./);

    // 11: 20,000 members (Discord's estimate) and a card 2 minutes ago: the flush is 13 minutes away.
    const big = await open(["welcome"]);
    try {
      world.members = 20_000;
      await join(big, ann);
      patchState(big, { lastCard: Date.now() - 120_000 });
      await join(big, dee);
      assert.ok(Math.abs(timerDue(big, "flush")! - (Date.now() + 13 * 60_000)) < 3_000);
    } finally { big.close(); }
  } finally { rig.close(); }
});

test("names: a pattern hides an ad without AI (15), the AI's 0.95 hides one and staff welcome them by name (16), no budget falls back (17)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  let asked = 0, answer: number | "throw" = 0.01;
  rig.decide = async request => {
    asked++;
    if (answer === "throw") throw new Error("the AI budget is used up for today");
    const result = () => ({ answers: { unfit: { type: "noul" as const, noul: answer as number } } });
    return "items" in request ? { results: request.items.map(result) } : result();
  };
  try {
    setWelcome(rig, { logChannel: LOG });
    const ad = await join(rig, who(1, "join discord.gg/abc"));
    const card = sent(ad, WELCOME)[0];
    assert.match(textOf(card), /## Welcome!\nWelcome to \*\*Server A\*\*, new member! We're glad you're here\./);
    assert.doesNotMatch(json(card), /<@\d|thumbnail/);
    assert.equal(asked, 0);

    // 16
    quiet(rig);
    answer = 0.95;
    const rude = who(2, "Rude Name");
    assert.match(textOf(sent(await join(rig, rude), WELCOME)[0]), /## Welcome!/);
    assert.equal(asked, 1);
    const log = await fire(rig, "log");
    const post = sent(log, LOG)[0];
    assert.match(textOf(post), new RegExp(`🙈 I left <@${rude.id}>'s name out of the welcome\\. It looked rude or like an ad\\.`));
    const button = components(post).find(found => found.customId === `welcome:log:name:${rude.id}`)!;
    assert.equal(button.label, "Welcome them by name");
    const logId = sentIds(log, LOG)[0]!;
    assert.match(reply(await rig.click(String(button.customId), { messageId: logId, channel: LOG, user: bo })), /Only the staff can do that\./);
    answer = 0.99;
    const byName = await rig.click(String(button.customId), { messageId: logId, channel: LOG });
    assert.match(reply(byName), /Done\. I welcomed them by name\./);
    const named = [...sent(byName, WELCOME), ...sent(await fire(rig, "flush"), WELCOME)];
    assert.match(textOf(named[0]), new RegExp(`## Welcome, Rude Name!\\nHi <@${rude.id}>`));
    assert.match(reply(await rig.click(String(button.customId), { messageId: logId, channel: LOG })), /They've been welcomed by name already\./);

    // 17: no AI budget: the name goes on the card.
    quiet(rig);
    answer = "throw";
    assert.match(textOf(sent(await join(rig, dee), WELCOME)[0]), /## Welcome, Dee!/);
  } finally { rig.close(); }
});

test("leaving: a quick leaver's single card is deleted, no goodbye (12); a group card drawn again, then deleted (13); a rejoin gets no second card (14); goodbyes (30)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    setWelcome(rig, { goodbye: true, logChannel: LOG, autoRoles: [MEMBER] });
    const card = sentIds(await join(rig), WELCOME)[0]!;
    const gone = await leave(rig);
    assert.deepEqual(deleted(gone), [card]);
    assert.deepEqual(sent(gone, WELCOME), [], "no goodbye");
    const row = joinRow(rig, cy.id)!;
    assert.ok(row.left_at);
    assert.equal(row.avatar, null);

    // 13
    busy(rig);
    for (const person of [ann, bo, dee]) await join(rig, person);
    const flushed = await fire(rig, "flush");
    const group = sentIds(flushed, WELCOME)[0]!;
    const less = await leave(rig, dee);
    const [[editedId, message]] = edited(less);
    assert.equal(editedId, group);
    assert.match(textOf(message), new RegExp(`Hi <@${ann.id}> and <@${bo.id}>, make yourself`));
    assert.doesNotMatch(textOf(message), new RegExp(dee.id));
    await leave(rig, ann);
    assert.deepEqual(deleted(await leave(rig, bo)), [group]);

    // 14: welcomed 2 days ago and left; back: roles, no card, "came back" in the log.
    quiet(rig);
    await join(rig, eve);
    rig.exec("update welcome_joins set joined_at = ?, welcomed_at = ? where user_id = ?", Date.now() - 2 * DAY, Date.now() - 2 * DAY, eve.id);
    // 30: a goodbye for someone who stayed 2 days, in the welcome channel (no goodbye channel set), then in its own.
    const bye = await leave(rig, eve);
    const count = stateOf(rig).count;
    assert.deepEqual(sent(bye, WELCOME), [`**Eve** left. We're ${count} now.`]);
    quiet(rig);
    // The group's join roles wait in the queue (a batch was waiting); with none waiting there, they go at once.
    rig.exec("delete from core_queue");
    const back = await join(rig, eve);
    assert.deepEqual(roleCalls(back), [`addRole ${eve.id} ${MEMBER}`]);
    assert.deepEqual(sent(back, WELCOME), []);
    assert.match(sent(await fire(rig, "log"), LOG).map(textOf).join("\n"), new RegExp(`📥 <@${eve.id}> came back\\. They left <t:\\d+:R>\\. No second welcome\\.`));
    // A rejoiner gets no goodbye (their new name was never checked); someone on a card does, in the goodbye channel.
    assert.deepEqual(sent(await leave(rig, eve)), []);
    setWelcome(rig, { goodbyeChannel: BYE });
    quiet(rig);
    const fay = who(30, "Fay");
    await join(rig, fay);
    rig.exec("update welcome_joins set joined_at = ?, welcomed_at = ? where user_id = ?", Date.now() - 2 * DAY, Date.now() - 2 * DAY, fay.id);
    assert.equal(sent(await leave(rig, fay), BYE).length, 1);
  } finally { rig.close(); }
});

// ---- Raids and the other modules ----

test("a raid: wave cards, held join roles, no DM; its end queues the roles of those still here (21)", { skip, timeout: 60_000 }, async () => {
  const files = await withConfig(["welcome"], { "export const WELCOME_DM: boolean = false;": "export const WELCOME_DM: boolean = true;" });
  const all = { ...files, "bot.ts": botTs(["welcome", "raider"]), "lib/raider/index.ts": RAIDER };
  const rig = await open(all);
  try {
    setWelcome(rig, { autoRoles: [MEMBER], dm: true });
    ok(await rig.command("raider raid", { on: true }));
    const runs = [];
    for (const person of [ann, dee, eve]) runs.push(await join(rig, person));
    assert.deepEqual(runs.flatMap(run => [...sent(run, WELCOME), ...roleCalls(run), ...called(run, "dm")]), []);
    assert.ok(Math.abs(timerDue(rig, "flush")! - (Date.now() + 10_000)) < 3_000, "GATHER_MS");
    assert.equal(joinRow(rig, ann.id)!.roles, "raid");
    const wave = sent(await fire(rig, "flush"), WELCOME)[0];
    assert.match(textOf(wave), /3 people just joined\./);
    assert.doesNotMatch(json(wave), /<@\d/);
    await leave(rig, eve);
    const ended = await rig.command("raider raid", { on: false });
    ok(ended);
    assert.deepEqual(rig.query<{ data: string }>("select data from core_queue where module = 'welcome' and kind = 'role' order by id").map(row => JSON.parse(row.data).user), [ann.id, dee.id]);
    // Outside a raid, the DM goes (WELCOME_DM on in code, Welcome DM on here).
    quiet(rig);
    assert.equal(called(await join(rig, who(60, "Fay")), "dm").length, 1);
  } finally { rig.close(); }
});

test("verification in the bot: its verified newcomers are welcomed (22), the rules have no I agree (23), its role is refused in menus; without it, 'once verified' welcomes on joining (36)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(await withProbes(["welcome"], { verification: VERIFICATION }));
  try {
    world.roles = [role(VERIFIED, "Verified", 4)];
    assert.deepEqual(sent(await join(rig), WELCOME), [], "no card on joining: verification lets them in");
    const passed = await rig.command("verify pass", { user: cy.id });
    assert.match(textOf(sent(passed, WELCOME)[0]), /## Welcome, Person 03!/);
    quiet(rig);
    assert.deepEqual(sent(await rig.command("verify pass", { user: ann.id, old: true }), WELCOME), [], "newHere false: no card");

    // 23: Rules say verifying is agreeing; no I agree, and no agreeing role in the rules panel.
    patchState(rig, { rules: ["Be kind."] });
    const rules = lastMessage(await rig.click("welcome:rules", { user: bo }));
    assert.match(textOf(rules), /You agree to these when you verify\./);
    assert.ok(!components(rules).some(found => found.customId === "welcome:agree"));
    const setup = await rig.command("welcome setup");
    const panel = await rig.click("welcome:su:rules", { messageId: lastReplyId(setup)!.id });
    assert.ok(!components(lastMessage(panel)).some(found => found.customId === "welcome:ru:role"));
    assert.match(textOf(lastMessage(panel)), /Members agree to these when they verify\./);
    // Its Verified role can't go in a menu or be given on joining.
    const roles = await rig.click("welcome:su:roles", { messageId: lastReplyId(setup)!.id, values: [VERIFIED] });
    assert.match(reply(roles), /is the role verification gives\. Giving it here would let people skip verifying, so I left it out\./);
  } finally { rig.close(); }

  const alone = await open(["welcome"]);
  try {
    setWelcome(alone, { when: "verified" });
    assert.equal(sent(await join(alone), WELCOME).length, 1);
    assert.match(reply(await alone.command("welcome setup")), /⚠️ Welcome them waits for verification, but this bot doesn't verify people\. I welcome them as they join instead\./);
  } finally { alone.close(); }
});

test("role checks against the other modules: a level reward (24), a staff role (25); the server log (logs) takes the plain lines (26)", { skip, timeout: 60_000 }, async () => {
  const LEVEL10 = "400000000000000010", MODS = "400000000000000011";
  const rig = await open(["welcome", "leveling"]);
  try {
    world.roles = [role(LEVEL10, "Level 10", 3), role(MODS, "Mods", 4)];
    ok(await rig.command("level level-reward", { level: 10, role: LEVEL10 }));
    const list = await rig.command("welcome menu");
    const opened = await rig.click("welcome:mn:new", { messageId: lastReplyId(list)!.id, values: ["empty"] });
    const roles = components(lastMessage(opened)).find(found => String(found.customId).endsWith(":roles"))!;
    const picked = await rig.click(String(roles.customId), { messageId: lastReplyId(list)!.id, values: [LEVEL10] });
    assert.match(reply(picked), new RegExp(`<@&${LEVEL10}> is a level reward\\. Members earn it by chatting, so I left it out\\.`));

    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ staffRoles: [MODS] }));
    const setup = await rig.command("welcome setup");
    const staff = await rig.click("welcome:su:roles", { messageId: lastReplyId(setup)!.id, values: [MODS] });
    assert.match(reply(staff), new RegExp(`<@&${MODS}> is one of this server's staff roles, so I left it out\\.`));
  } finally { rig.close(); }

  const moderated = await open(await withProbes(["welcome"], { logs: SERVER_LOG }));
  let answer = 0.01;
  moderated.decide = async request => {
    const result = () => ({ answers: { unfit: { type: "noul" as const, noul: answer } } });
    return "items" in request ? { results: request.items.map(result) } : result();
  };
  try {
    setWelcome(moderated, { logChannel: LOG });
    await join(moderated);
    await leave(moderated);
    quiet(moderated);
    answer = 0.95;
    await join(moderated, dee);
    const log = sent(await fire(moderated, "log"), LOG).map(textOf).join("\n");
    assert.doesNotMatch(log, /📥|📤/);
    assert.match(log, new RegExp(`🙈 I left <@${dee.id}>'s name out`));
  } finally { moderated.close(); }
});

// ---- Say hi and the log ----

test("Say hi edits the card's foot (28), and quick presses share one edit (29)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const posted = await join(rig);
    const card = sentIds(posted, WELCOME)[0]!;
    const hi = await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    assert.match(reply(hi), /You said hi to Cy\. 👋/);
    const [[id, message]] = edited(hi);
    assert.equal(id, card);
    assert.match(textOf(message), /-# You're member #300\. 👋 Bo said hi\.$/);
    assert.match(reply(await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo })), /You already said hi to Cy\./);
    assert.match(reply(await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: cy })), /This is your welcome! Say hello in the chat when you're ready\./);

    // 29: six presses within 3 s: at most two edits, the last naming all six.
    quiet(rig);
    const second = sentIds(await join(rig, dee), WELCOME)[0]!;
    const greeters = [ann, ...[2, 3, 4, 5, 6].map(n => who(40 + n, `H${n}`))];
    const presses = [];
    for (const person of greeters) presses.push(await rig.click("welcome:hi", { messageId: second, channel: WELCOME, user: person }));
    const timed = await fire(rig, "hi");
    const edits = [...presses, timed].flatMap(edited);
    assert.ok(edits.length <= 2, String(edits.length));
    assert.match(textOf(edits.at(-1)![1]), /👋 Ann, H2 and 4 others said hi\./);
  } finally { rig.close(); }
});

test("the join log: 30 joins in a minute are one post of 10 lines and the rest in one line (31)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    setWelcome(rig, { logChannel: LOG });
    for (let at = 0; at < 30; at++) await join(rig, who(at + 10, `L${at}`));
    const posts = sent(await fire(rig, "log"), LOG);
    assert.equal(posts.length, 1);
    const text = textOf(posts[0]);
    assert.equal(text.match(/📥/g)?.length, 10);
    assert.match(text, /🌊 And 20 more\./);
    assert.match(text, /joined\. Their account is \d+ years? old\. Member #301\./);
  } finally { rig.close(); }
});

// ---- Rules and I agree ----

test("rules: common rules (32), I agree gives the role (33), waits for agreeing (34), stands in for missing joins (35), 15 at most (37)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const setup = await rig.command("welcome setup");
    const panelId = lastReplyId(setup)!.id;
    const panel = await rig.click("welcome:su:rules", { messageId: panelId });
    assert.match(reply(panel), /No rules yet\. Add your own, or start from common ones\./);
    const common = await rig.click("welcome:ru:common", { messageId: panelId });
    assert.equal(stateOf(rig).rules.length, 7);
    assert.match(reply(common), /1\. Be kind\. No insults, hate or harassment\.[\s\S]*7\. Listen to the staff\. If you disagree, talk to them privately\./);

    // 33
    await rig.click("welcome:ru:role", { messageId: panelId, values: [MEMBER] });
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'welcome'")[0]!.value).agreeRole, MEMBER);
    const shown = await rig.click("welcome:rules", { user: bo });
    assert.match(reply(shown), /## 📜 Rules of Server A\n1\. Be kind/);
    assert.match(reply(shown), new RegExp(`-# Press I agree to get <@&${MEMBER}>\\.`));
    const rulesId = lastReplyId(shown)!.id;
    const agreed = await rig.click("welcome:agree", { messageId: rulesId, user: bo });
    assert.deepEqual(roleCalls(agreed), [`addRole ${bo.id} ${MEMBER}`]);
    assert.match(textOf(edited(agreed)[0]![1]), new RegExp(`Thanks for agreeing! 🎉 You now have <@&${MEMBER}>\\.`));
    assert.match(textOf(edited(await rig.click("welcome:agree", { messageId: rulesId, user: bo }))[0]![1]), /You've already agreed\. Thanks!/);

    // 34: Welcome them once they agree: no card on joining, the card at I agree.
    setWelcome(rig, { when: "rules", agreeRole: null });
    assert.deepEqual(sent(await join(rig), WELCOME), []);
    world.joinedAt.set(cy.id, Date.now());
    assert.equal(sent(await rig.click("welcome:agree", { messageId: rulesId, user: cy }), WELCOME).length, 1);

    // 35: joins don't reach the bot: I agree welcomes Dee (joined 2 days ago), not Ann (2 years ago).
    setWelcome(rig, { when: "auto" });
    patchState(rig, { joins: "no", joinsCheckedAt: Date.now() });
    quiet(rig);
    world.joinedAt.set(dee.id, Date.now() - 2 * DAY);
    world.joinedAt.set(ann.id, Date.now() - 730 * DAY);
    const deeAgrees = await rig.click("welcome:agree", { messageId: rulesId, user: dee });
    assert.match(textOf(sent(deeAgrees, WELCOME)[0]), /## Welcome, Dee!/);
    quiet(rig);
    const annAgrees = await rig.click("welcome:agree", { messageId: rulesId, user: ann });
    assert.deepEqual(sent(annAgrees, WELCOME), []);
    assert.match(textOf(edited(annAgrees)[0]![1]), /Thanks for agreeing! 🎉/);

    // 37: 15 rules: "Add a rule" adds nothing.
    patchState(rig, { rules: Array.from({ length: 15 }, (_, at) => `Rule ${at + 1}.`) });
    const full = await rig.click("welcome:ru:add", { messageId: panelId, modal: "welcome-rule", fields: { rule: "One more." } });
    assert.match(reply(full), /That's 15 rules, the most there can be\./);
    assert.equal(stateOf(rig).rules.length, 15);
  } finally { rig.close(); }
});

// ---- Role menus ----

/** Open "New menu from…" `preset` as the owner: the panel's message id and the new menu's id. */
async function newMenu(rig: TemplateRig, preset: string): Promise<{ panel: string; id: string; run: Run }> {
  const list = await rig.command("welcome menu");
  const panel = lastReplyId(list)!.id;
  const run = await rig.click("welcome:mn:new", { messageId: panel, values: [preset] });
  ok(run);
  const id = String(components(lastMessage(run)).find(found => String(found.customId).endsWith(":roles"))!.customId).split(":")[2]!;
  return { panel, id, run };
}
const menuRow = (rig: TemplateRig, id: string) => JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(id))[0]!.data);
const setMenu = (rig: TemplateRig, id: string, change: Record<string, unknown>) =>
  rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...menuRow(rig, id), ...change }), Number(id));
/** Post a menu here, as the owner: the posted message's id and its first message. */
async function post(rig: TemplateRig, menu: { panel: string; id: string }): Promise<{ id: string; message: unknown }> {
  const run = await rig.click(`welcome:mb:${menu.id}:post`, { messageId: menu.panel });
  ok(run);
  return { id: run.actions.find(action => action.type === "send")!.id as string, message: sent(run)[0] };
}

test("presets make the roles they lack (38), the color-order warning (39), a press gives and the private picker shows it (40), swaps (41)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const colors = await newMenu(rig, "colors");
    const made = colors.run.actions.flatMap(action => (action.type === "discord" && action.note.startsWith("Made role") ? [action.note.split(" ")[2]] : []));
    assert.deepEqual(made, ["Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Pink"]);
    assert.deepEqual(world.made.map(found => found.color), [0xed4245, 0xe67e22, 0xfee75c, 0x57f287, 0x3498db, 0x9b59b6, 0xeb459e]);
    const panel = reply(colors.run);
    assert.match(panel, /\*\*How many\*\* Just one \(picking another swaps it\)/);
    assert.match(panel, /Made <@&\d+>, <@&\d+> and 5 more\. Rename or recolor them in Server Settings > Roles\./);
    const [red, , , , blue] = menuRow(rig, colors.id).roles as Array<{ id: string }>;

    // 39: a colored @Member above every color role.
    world.roles = [role(MEMBER, "Member", 40, { color: 0x99aab5 })];
    assert.match(reply(await rig.click(`welcome:mb:${colors.id}:open`, { messageId: colors.panel })), new RegExp(`⚠️ A name shows the color of its highest colored role\\. <@&${MEMBER}> is colored and sits above these`));
    world.roles = [];

    // 40
    const posted = await post(rig, colors);
    const pressed = await rig.click(`welcome:r:${colors.id}:${red!.id}`, { messageId: posted.id, user: bo });
    assert.deepEqual(roleCalls(pressed), [`addRole ${bo.id} ${red!.id}`]);
    const picker = lastMessage(pressed) as { ephemeral?: boolean };
    assert.equal(picker.ephemeral, true);
    assert.match(textOf(picker), /> Added 🔴 \*\*Red\*\*\./);
    const redButton = components(picker).find(found => String(found.customId).includes(red!.id))!;
    assert.deepEqual([redButton.label, redButton.style], ["✓ Red", "success"]);

    // 41: Blue in the picker: Blue given before Red is taken.
    rig.exec("delete from welcome_clicks");
    const pickerId = lastReplyId(pressed)!.id;
    const swapped = await rig.click(`welcome:p:${colors.id}:${blue!.id}:s`, { messageId: pickerId, user: bo });
    assert.deepEqual(roleCalls(swapped), [`addRole ${bo.id} ${blue!.id}`, `removeRole ${bo.id} ${red!.id}`]);
    assert.match(textOf(edited(swapped)[0]![1]), /> Swapped 🔴 \*\*Red\*\* for 🔵 \*\*Blue\*\*\./);
    // Blue refused: Red (back on) stays, the refusal is said, and /settings shows it.
    rig.exec("delete from welcome_clicks");
    await rig.click(`welcome:p:${colors.id}:${red!.id}:s`, { messageId: pickerId, user: bo });
    rig.exec("delete from welcome_clicks");
    rig.refuseRoles.set(blue!.id, BELOW);
    const refused = await rig.click(`welcome:p:${colors.id}:${blue!.id}:s`, { messageId: pickerId, user: bo });
    assert.deepEqual(roleCalls(refused), [`addRole ${bo.id} ${blue!.id}`]);
    assert.ok(rig.roles.get(bo.id)!.has(red!.id));
    assert.match(textOf(edited(refused)[0]![1]), /I couldn't give you 🔵 \*\*Blue\*\*\. My role needs to be above it in the server's settings\. I've let the staff know\./);
    assert.match(textOf(await welcomePage(rig)), /\*\*role-menu\*\*/);
  } finally { rig.close(); }
});

test("menu rules: up to N (42), one for good (43), only for (44), a deleted role (45), too fast (46), the staff's own highest role (47)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const pronouns = await newMenu(rig, "pronouns");
    const [he, she, they] = menuRow(rig, pronouns.id).roles as Array<{ id: string }>;
    const posted = await post(rig, pronouns);
    rig.roles.set(bo.id, new Set([he!.id, she!.id]));
    const third = await rig.click(`welcome:r:${pronouns.id}:${they!.id}`, { messageId: posted.id, user: bo });
    assert.deepEqual(roleCalls(third), []);
    assert.match(reply(third), /You can have up to 2 from this menu\. Take one off first\./);

    // 43
    const teams = await newMenu(rig, "empty");
    const lions = { id: "400000000000000021", name: "Lions" }, tigers = { id: "400000000000000022", name: "Tigers" };
    setMenu(rig, teams.id, { mode: "forever", roles: [{ ...lions, emoji: "🦁" }, tigers] });
    rig.roles.set(bo.id, new Set([lions.id]));
    rig.exec("delete from welcome_clicks");
    const stays = await rig.click(`welcome:r:${teams.id}:${tigers.id}`, { messageId: posted.id, user: bo });
    assert.deepEqual(roleCalls(stays), []);
    assert.match(reply(stays), /You picked 🦁 \*\*Lions\*\*, and it stays\. Ask the staff if you need to change it\./);

    // 44
    setMenu(rig, teams.id, { mode: "any", only: VERIFIED, onlyName: "Verified" });
    const gated = await rig.click(`welcome:r:${teams.id}:${tigers.id}`, { messageId: posted.id, user: cy });
    assert.deepEqual(roleCalls(gated), []);
    assert.match(reply(gated), new RegExp(`This menu is for members with <@&${VERIFIED}>\\.`));

    // 45: its role was deleted: said, dropped from the menu, its message edited, and shown to staff.
    rig.refuseRoles.set(she!.id, "that role isn't in this server");
    rig.roles.set(cy.id, new Set());
    rig.exec("delete from welcome_clicks");
    const deletedRole = await rig.click(`welcome:r:${pronouns.id}:${she!.id}`, { messageId: posted.id, user: cy });
    assert.match(reply(deletedRole), /That role doesn't exist any more\. I've let the staff know\./);
    assert.ok(!(menuRow(rig, pronouns.id).roles as Array<{ id: string }>).some(found => found.id === she!.id));
    const [[editedId, menuMessage]] = edited(deletedRole);
    assert.equal(editedId, posted.id);
    assert.ok(!components(menuMessage).some(found => String(found.customId).includes(she!.id)));
    assert.match(textOf(await welcomePage(rig)), /\*\*role-menu\*\*/);

    // 46: the 11th press in a minute (each past the 2 s gap) is slowed, with no role action.
    for (let at = 0; at < 10; at++) {
      rig.exec("update welcome_clicks set last_at = 0");
      ok(await rig.click(`welcome:r:${pronouns.id}:${they!.id}`, { messageId: posted.id, user: ann }));
    }
    rig.exec("update welcome_clicks set last_at = 0");
    const eleventh = await rig.click(`welcome:r:${pronouns.id}:${they!.id}`, { messageId: posted.id, user: ann });
    assert.deepEqual(roleCalls(eleventh), []);
    assert.match(reply(eleventh), /Slow down a little\. Try again in a few seconds\./);

    // 47: a moderator (Manage Roles, not the owner) can't add a role above their own highest.
    const HIGH = "400000000000000030";
    world.roles = [role(HIGH, "Trusted", 5)];
    rig.roles.set(bo.id, new Set([MODERATOR]));
    const list = await rig.command("welcome menu", {}, { user: bo, permissions: ["manageRoles"] });
    const mine = await rig.click("welcome:mn:new", { messageId: lastReplyId(list)!.id, values: ["empty"], user: bo });
    const roles = components(lastMessage(mine)).find(found => String(found.customId).endsWith(":roles"))!;
    const above = await rig.click(String(roles.customId), { messageId: lastReplyId(list)!.id, values: [HIGH], user: bo });
    assert.match(reply(above), /You can only pick roles below your own highest role\./);
  } finally { rig.close(); }
});

test("menu looks and words: 23 roles get Choose roles (48), a role's emoji and note (49), the tour (50), changes edit the post and Delete deletes it (51), 10 at most (52)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const many = await newMenu(rig, "empty");
    setMenu(rig, many.id, { roles: Array.from({ length: 23 }, (_, at) => ({ id: `4000000000000001${String(at).padStart(2, "0")}`, name: `Game ${at}` })) });
    const posted = await post(rig, many);
    assert.deepEqual(components(posted.message).map(found => [found.customId, found.label]), [[`welcome:open:${many.id}`, "Choose roles"]]);

    // 49: Red gets 🍒 and a note.
    const colors = await newMenu(rig, "colors");
    const red = (menuRow(rig, colors.id).roles as Array<{ id: string }>)[0]!;
    const noted = await rig.click(`welcome:mb:${colors.id}:role`, { messageId: colors.panel, modal: "welcome-menu-role", values: [red.id], fields: { emoji: "🍒", note: "Bold and bright." } });
    ok(noted);
    const shown = await post(rig, colors);
    assert.match(textOf(shown.message), /🍒 \*\*Red\*\* Bold and bright\./);
    assert.equal(components(shown.message).find(found => String(found.customId).includes(red.id))!.emoji, "🍒");
    const bad = await rig.click(`welcome:mb:${colors.id}:role`, { messageId: colors.panel, modal: "welcome-menu-role", values: [red.id], fields: { emoji: "cherry" } });
    assert.match(reply(bad), /I couldn't use that emoji\. Paste a single emoji, like 🎮\./);

    // 50: two menus (and one with no roles, left out): step 1 of 2, Next, then Done.
    await newMenu(rig, "empty");
    const tour = await rig.command("welcome roles", {}, { user: bo });
    assert.match(reply(tour), /-# Step 1 of 2/);
    const tourId = lastReplyId(tour)!.id;
    const next = components(lastMessage(tour)).find(found => found.label === "Next ▶")!;
    const step2 = await rig.click(String(next.customId), { messageId: tourId, user: bo });
    assert.match(textOf(edited(step2)[0]![1]), /-# Step 2 of 2/);
    const done = components(edited(step2)[0]![1]).find(found => found.customId === "welcome:done")!;
    assert.match(textOf(edited(await rig.click(String(done.customId), { messageId: tourId, user: bo }))[0]![1]), /You're all set\. 🎉 Press Pick your roles any time to change them\./);

    // 51: changing a posted menu's roles edits its message at once; Delete (confirmed) deletes it and takes no roles.
    const changed = await rig.click(`welcome:mb:${colors.id}:roles`, { messageId: colors.panel, values: [red.id] });
    assert.equal(edited(changed).find(([id]) => id === shown.id)?.[0], shown.id);
    assert.match(reply(changed), /Saved\. The menu in <#200000000000000001> shows it now\. Members who already have a role keep it when you take it out of the menu\./);
    await rig.click(`welcome:mb:${colors.id}:delete`, { messageId: colors.panel });
    const gone = await rig.click(`welcome:mb:${colors.id}:confirm`, { messageId: colors.panel });
    assert.deepEqual(deleted(gone), [shown.id]);
    assert.deepEqual(roleCalls(gone), []);
    assert.match(reply(gone), /Deleted\. Members keep the roles they picked\./);

    // 52
    for (let at = 0; at < 8; at++) await newMenu(rig, "empty");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from welcome_menus")[0]!.n, 10);
    const list = await rig.command("welcome menu");
    const full = await rig.click("welcome:mn:new", { messageId: lastReplyId(list)!.id, values: ["empty"] });
    assert.match(reply(full), /That's 10 menus, the most a server can have\. Change or delete one first\./);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from welcome_menus")[0]!.n, 10);
  } finally { rig.close(); }
});

// ---- Setup, the Start here card, without joins ----

test("setup: the preview and checklist (53), Send a test (54), joins that don't arrive (55), channel notes (56), pictures (58)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    world.systemChannel = null;
    const setup = await rig.command("welcome setup");
    const panel = lastMessage(setup) as { ephemeral?: boolean; layout: unknown[] };
    assert.equal(panel.ephemeral, true);
    assert.equal(panel.layout.length, 2);
    assert.match(textOf(panel.layout[0]), /-# Preview\. Nobody gets it yet\. Pick a welcome channel below\.\n?[\s\S]*## Welcome, Ada!/);
    assert.ok(components(panel.layout[0]).every(found => found.disabled === true));
    assert.match(textOf(panel.layout[1]), /✅ Joins reach me\.\n⚠️ There's no welcome channel yet\. Pick one below\./);
    const id = lastReplyId(setup)!.id;
    const picked = await rig.click("welcome:su:channel", { messageId: id, values: [WELCOME] });
    assert.match(reply(picked), /> Saved\. Welcomes go to <#200000000000000041> now\./);
    assert.match(reply(picked), /✅ Welcomes go to <#200000000000000041>\./);

    // 54
    const tested = await rig.click("welcome:su:test", { messageId: id });
    assert.match(textOf(sent(tested, WELCOME)[0]), /## Welcome, Ada![\s\S]*-# A test from the welcome setup\./);
    assert.match(reply(tested), /> Sent a test to <#200000000000000041>\. It goes away in a minute\./);
    const testId = sentIds(tested, WELCOME)[0]!;
    assert.deepEqual(deleted(await fire(rig, "delete")), [testId]);
    rig.refuse.set(WELCOME, "the bot's Discord app lacks the Send Messages permission here (Missing Permissions)");
    const refused = await rig.click("welcome:su:test", { messageId: id });
    assert.match(reply(refused), /I couldn't send it\. The bot can't post in <#200000000000000041>/);
    assert.match(reply(refused), /⚠️ I can't post in <#200000000000000041>\. Add me to that channel, or pick another one below\./);
    rig.refuse.delete(WELCOME);

    // 56: #rules and #general as guide channels: their notes from their names, on the card's preview.
    world.channels = [{ id: RULES, name: "rules" }, { id: IDS.general, name: "general" }];
    const guide = await rig.click("welcome:su:guide", { messageId: id, values: [RULES, IDS.general] });
    assert.match(reply(guide), /\*\*Start here\*\*\n<#200000000000000044> Read these first\.\n<#200000000000000001> Say hi and chat\./);
    const notes = await rig.click("welcome:su:notes", { messageId: id, modal: "welcome-notes", fields: { note1: "-", note2: "Come say hi." } });
    assert.match(reply(notes), /\*\*Start here\*\*\n<#200000000000000044>\n<#200000000000000001> Come say hi\./);

    // 58: a Discord file link is refused; an image site's GIF goes on the card.
    const discordFile = await rig.click("welcome:su:message", { messageId: id, modal: "welcome-message", fields: { picture: "https://cdn.discordapp.com/attachments/1/2/a.png" } });
    assert.match(reply(discordFile), /Discord file links stop working after a day\. Use a link from an image site\./);
    assert.match(reply(await rig.click("welcome:su:message", { messageId: id, modal: "welcome-message", fields: { picture: "https://example.com/page" } })), /That link doesn't look like a picture\./);
    await rig.click("welcome:su:message", { messageId: id, modal: "welcome-message", fields: { picture: "https://media.example.com/hi.gif", message: "Hello {name}!" } });
    const card = sent(await join(rig), WELCOME)[0];
    assert.match(json(card), /"type":"gallery","items":\[\{"url":"https:\/\/media\.example\.com\/hi\.gif"\}\]/);
    assert.match(textOf(card), /Hello Cy!/);
  } finally { rig.close(); }

  // 55: Discord doesn't send joins (listMembers throws): setup and /settings say so; the Start here card, Rules and menus work.
  const blind = await open(["welcome"]);
  try {
    blind.refusals.set("listMembers", "this bot's app doesn't have Discord's Server Members intent");
    const setup = await blind.command("welcome setup");
    assert.match(reply(setup), /## 👋 Welcome setup\n\n⚠️ Discord isn't telling me when people join right now/);
    assert.match(textOf(await welcomePage(blind)), /Discord isn't telling me when people join right now/);
    const id = lastReplyId(setup)!.id;
    assert.match(reply(await blind.click("welcome:su:start", { messageId: id })), /> Posted\./);
    patchState(blind, { rules: ["Be kind."] });
    const rules = lastMessage(await blind.click("welcome:rules", { user: bo }));
    assert.ok(components(rules).some(found => found.customId === "welcome:agree"), "I agree stands in for joins");
    const menu = await newMenu(blind, "pings");
    assert.match(reply(menu.run), /Members can't ping these roles, so nobody can spam them\. For a bot to ping them/);
    const posted = await post(blind, menu);
    const first = components(posted.message)[0]!;
    assert.equal(roleCalls(await blind.click(String(first.customId), { messageId: posted.id, user: bo })).length, 1);
  } finally { blind.close(); }
});

test("the Start here card: posted, kept up to date by rules and /settings, moved by posting again (57)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const id = lastReplyId(setup)!.id;
    const posted = await rig.click("welcome:su:start", { messageId: id, channel: START });
    const card = sent(posted, START)[0];
    assert.match(textOf(card), /## 👋 Start here\nWelcome to \*\*Server A\*\*! Here's where to begin\./);
    const startId = sentIds(posted, START)[0]!;
    await rig.click("welcome:su:rules", { messageId: id, channel: START });
    const ruled = await rig.click("welcome:ru:add", { messageId: id, channel: START, modal: "welcome-rule", fields: { rule: "Be kind." } });
    const [[editedId, withRules]] = edited(ruled).filter(([found]) => found === startId);
    assert.equal(editedId, startId);
    assert.match(textOf(withRules), /📜|Rules/);
    assert.match(textOf(withRules), /-# New here\? Press Rules first\./);

    // The guide changed in /settings (settingsChanged): one edit.
    world.channels = [{ id: RULES, name: "rules" }];
    const settings = await rig.command("settings");
    const page = await rig.click("core:s:go:welcome:0", { messageId: lastReplyId(settings)!.id });
    const changed = await rig.click("core:s:set:welcome:guide", { messageId: lastReplyId(settings)!.id, values: [RULES] });
    ok(page);
    ok(changed);
    const [[, guided]] = edited(changed).filter(([found]) => found === startId);
    assert.match(textOf(guided), /<#200000000000000044> Read these first\./);

    // Posted again in #lobby: the one in #start is deleted.
    const moved = await rig.click("welcome:su:start", { messageId: id, channel: LOBBY });
    assert.equal(sent(moved, LOBBY).length, 1);
    assert.deepEqual(deleted(moved), [startId]);
    assert.match(textOf(edited(moved).at(-1)?.[1] ?? lastMessage(moved)), /Posted\. I removed the old one from <#200000000000000042>\./);
  } finally { rig.close(); }
});

test("servers A and B never mix: menus, rules, notes, counts, cards, batches and log lines (59)", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome"]);
  try {
    setWelcome(rig, { logChannel: LOG, guide: [RULES] });
    patchState(rig, { rules: ["A's rule."], notes: { [RULES]: { name: "rules", note: "A's note." } } });
    await newMenu(rig, "pings");
    await join(rig);
    busy(rig);
    await join(rig, dee);
    // Server B: nothing of A's.
    const other = await join(rig, ann, B);
    const card = sent(other, WELCOME)[0];
    assert.match(textOf(card), /## Welcome, Ann!\nHi <@300000000000000101>, make yourself at home in \*\*Server B\*\*/);
    assert.match(textOf(card), /You're member #300\./, "B's own count");
    assert.doesNotMatch(json(card), /A's note|welcome:rules|welcome:tour/);
    assert.equal(stateOf(rig, B).batchDue ?? null, null);
    assert.equal(rig.query("select * from welcome_log where guild_id = ?", B).length, 0);
    assert.equal(rig.query("select * from welcome_menus where guild_id = ?", B).length, 0);
    const rules = await rig.click("welcome:rules", { guild: B, channel: IDS.otherGeneral });
    assert.match(reply(rules), /There are no rules here yet\./);
    assert.match(reply(await rig.command("welcome roles", {}, { guild: B, channel: IDS.otherGeneral })), /There are no role menus here yet\./);
    // A's batch still waits, untouched.
    assert.ok(stateOf(rig).batchDue);
    assert.equal(joinRow(rig, dee.id)!.state, "waiting");
  } finally { rig.close(); }
});
