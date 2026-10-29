// The roblox template (templates/lib/roblox/): it checks clean alone and in an all-in-one, and roblox.md's acceptance
// scenarios (section 13, by number) run through the real runtime as a preview runs a bot (tests/template-harness.ts),
// with ctx.roblox faked (robloxFake): Ada (the owner) is linked to Roblox id 10 (ada_rbx, rank 255 in group 500 "Ace
// Military", Roblox's sign-in), Bo to 20 (bo_rbx, rank 50 Sergeant), Cy isn't linked. Verification, roster,
// applications, erlc and the bot's `custom` are probe modules here (they aren't built yet), as
// tests/templates-core.test.ts stands in for modules with its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { nicknameFor } from "../templates/lib/roblox/nickname.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, components, fakeUser, IDS, lastMessage, robloxFake, TemplateRig, textOf, withRoblox, type FakeRoblox, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
void createHmac;

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const dee = { id: "300000000000000004", name: "Dee" }, zed = { id: "300000000000000005", name: "Zed" };
/** Roles in guild A. */
const ROLE = {
  verified: "400000000000000100", recruit: "400000000000000101", private: "400000000000000110", corporal: "400000000000000140",
  sergeant: "400000000000000150", staffSergeant: "400000000000000160", lt: "400000000000000200", high: "400000000000000254",
  staff: "400000000000000302", level: "400000000000000303", police: "400000000000000304", gate: "400000000000000400",
} as const;
const LOG = "200000000000000051", RANKLOG = "200000000000000052", GAMECH = "200000000000000053";
const RANKS: Array<[number, string]> = [[0, "Guest"], [1, "Recruit"], [10, "Private"], [40, "Corporal"], [50, "Sergeant"], [60, "Staff Sergeant"], [200, "Lieutenant"], [254, "High Command"], [255, "Owner"]];
const BELOW = "Discord won't let the bot give a role: its app needs the Manage Roles permission in this server, and its app's highest role must be above the member's (and above any role it gives, takes or edits)";
const HOUR = 3_600_000, DAY = 86_400_000;

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const text = (run: Run) => textOf(lastMessage(run));
const sentTo = (run: Run, channel: string) => run.actions.filter(action => action.type === "send" && action.channel === channel).map(action => textOf((action as { message: unknown }).message));
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method === "addRole" ? "+" : "-"}${call.args[2]}`);
const sqlOf = (run: Run, pattern: RegExp) => run.sql.filter(statement => pattern.test(statement));
const held = (rig: TemplateRig, user: string) => [...(rig.roles.get(user) ?? [])].sort();
const person = (rig: TemplateRig, user: string) => rig.query<Record<string, string | number | null>>("select * from roblox_people where guild_id = ? and user_id = ?", IDS.guildA, user)[0];
const queued = (rig: TemplateRig) => rig.query<{ data: string; lane: string }>("select data, lane from core_queue where module = 'roblox' and kind = 'check'");
/** Let someone press again at once (the 5-second cooldowns). */
const noCooldowns = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

/** Group 500 and the three people. */
function aceMilitary(): FakeRoblox {
  const fake = robloxFake();
  fake.groups.set(500, { id: 500, name: "Ace Military", description: "", owner: { id: 10, type: "User" }, created: "2010-01-01T00:00:00Z", verified: false, roles: RANKS.map(([rank, name]) => ({ id: 5000 + rank, name, rank, memberCount: 10 })) });
  fakeUser(fake, 10, "ada_rbx");
  fakeUser(fake, 20, "bo_rbx", 5000, { displayName: "Bo Builder" });
  fake.links.set(IDS.ada, { id: 10, name: "ada_rbx", displayName: "ada_rbx", via: "oauth" });
  fake.links.set(IDS.bo, { id: 20, name: "bo_rbx", displayName: "Bo Builder", via: "oauth" });
  fake.links.set(IDS.cy, null);
  fake.ranks.set(10, new Map([[500, 255]]));
  fake.ranks.set(20, new Map([[500, 50]]));
  return fake;
}
/** Link someone to a new Roblox account made `days` ago, at `rank` in group 500 (none: not in it). */
function link(fake: FakeRoblox, user: string, id: number, name: string, options: { days?: number; rank?: number; via?: "oauth" | "profile" } = {}) {
  fakeUser(fake, id, name, options.days ?? 1000);
  fake.links.set(user, { id, name, displayName: name, via: options.via ?? "oauth" });
  fake.ranks.set(id, new Map(options.rank ? [[500, options.rank]] : []));
}

/** A bot of these modules (catalog ids), then probe modules (lib/<id>/index.ts), with config.ts switches flipped. */
async function botFiles(ids: string[], probes: Record<string, string> = {}, switches: Record<string, boolean> = {}): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, ...Object.keys(probes)]) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  for (const [name, on] of Object.entries(switches)) {
    const line = `export const ${name}: boolean = ${!on};`;
    assert.ok(all["lib/roblox/config.ts"]!.includes(line), name);
    all["lib/roblox/config.ts"] = all["lib/roblox/config.ts"]!.replace(line, `export const ${name}: boolean = ${on};`);
  }
  return all;
}
async function start(fake: FakeRoblox, files?: Record<string, string>): Promise<TemplateRig> {
  const rig = await TemplateRig.start(files ?? ["roblox"], withRoblox(pool, fake));
  ok(await rig.command("help"));
  return rig;
}

/** Roblox set up in guild A as setup leaves it (the military preset), straight in the database. */
function setUp(rig: TemplateRig, values: Record<string, unknown> = {}, binds: ReadonlyArray<readonly [kind: string, min: number, max: number, role: string]> = []) {
  const settings = { group: 500, ready: true, linkedRole: ROLE.verified, minAge: 30 * DAY, nickname: "{rank} | {roblox}", logChannel: LOG, rankLog: RANKLOG, ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'roblox', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(settings));
  rig.exec("insert into roblox_servers (guild_id, setup_at, setup_by, preset, group_name) values (?, ?, ?, 'military', 'Ace Military') on conflict (guild_id) do update set setup_at = excluded.setup_at", IDS.guildA, Date.now(), IDS.ada);
  binds.forEach(([kind, min, max, role], index) => rig.exec(
    "insert into roblox_binds (guild_id, id, kind, group_id, group_name, min_rank, max_rank, role_id) values (?, ?, ?, 500, 'Ace Military', ?, ?, ?)", IDS.guildA, 100 + index, kind, min, max, role));
}
/** Scenario 5's binds: a role for every rank from 1 to 254. */
const ALL_RANKS = [
  ["rank", 1, 1, ROLE.recruit], ["rank", 10, 10, ROLE.private], ["rank", 40, 40, ROLE.corporal], ["rank", 50, 50, ROLE.sergeant],
  ["rank", 60, 60, ROLE.staffSergeant], ["rank", 200, 200, ROLE.lt], ["rank", 254, 254, ROLE.high],
] as const;
/** Run the queue's drain (core's timer) until nothing is due now. */
async function drain(rig: TemplateRig): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 20 && rig.query("select 1 from core_queue where not_before <= ?", Date.now()).length; i++) {
    rig.exec("delete from core_lanes");
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
/** What /settings shows on the Roblox page (every page of it). */
async function settingsText(rig: TemplateRig): Promise<string> {
  const panel = await rig.command("settings");
  const id = rig.lastMessageId(panel);
  const first = await rig.click("core:s:go", { messageId: id, values: ["roblox"] });
  const second = await rig.click("core:s:go:roblox:1", { messageId: id });
  return `${text(first)}\n${text(second)}`;
}

// Probes: verification (its gate and the Roblox step), roster (rank roles, callsigns), and `probe` for applications,
// erlc and the bot's own `custom` (set-rank, rank-changed).
const VERIFICATION = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "verification", title: "Verification",
  manifest: { commands: [{ name: "pass", group: "vprobe", description: "Verify (probe)" }] },
  api: () => ({ verifiedRole: async () => "${ROLE.gate}" }),
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    const result = await core.module("roblox")!.check(guild, event.user.id);
    if (result.ok) {
      await ctx.discord.addRole(guild, event.user.id, "${ROLE.gate}");
      await core.emit("verification:verified", { guild, user: { id: event.user.id, name: event.user.name }, via: "roblox", newHere: true });
    }
    await ctx.reply({ content: "check " + JSON.stringify(result), ephemeral: true });
  },
});`;
const ROSTER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "roster", title: "Roster",
  manifest: { commands: [{ name: "callsign", group: "rprobe", description: "Set a callsign (probe)", options: [{ name: "member", description: "who", type: "user", required: true }, { name: "callsign", description: "it", type: "string", required: true }] }] },
  api: (ctx) => ({
    rankRoles: async () => [{ role: "${ROLE.police}", dept: "Police" }],
    callsignOf: async (guild, user) => ((await ctx.kv.get("callsign:" + user)) as string | null) ?? null,
  }),
  async command(event, ctx, core) {
    await ctx.kv.set("callsign:" + event.options.member, String(event.options.callsign));
    await core.emit("roster:changed", { guild: event.guild ?? "", user: String(event.options.member), dept: "police", kind: "callsign" });
    await ctx.reply({ content: "callsign set", ephemeral: true });
  },
});`;
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [
    { name: "decide", group: "probe", description: "An application decided", options: [{ name: "user", description: "who", type: "user", required: true }, { name: "role", description: "gave", type: "role", required: true }, { name: "number", description: "n", type: "integer", required: true }, { name: "reopen", description: "reopen", type: "boolean" }] },
    { name: "discordof", group: "probe", description: "erlc asks", options: [{ name: "id", description: "Roblox id", type: "integer", required: true }] },
    { name: "setrank", group: "probe", description: "custom ranks", options: [{ name: "user", description: "who", type: "user", required: true }, { name: "rank", description: "to", type: "string", required: true }] },
    { name: "account", group: "probe", description: "roblox.account", options: [{ name: "user", description: "who", type: "user", required: true }] },
  ] },
  on: { "roblox:rank-changed": (data, ctx, core) => { core.log("rank-changed", data.account.name, data.from.rank, data.to.rank, data.by || "roblox"); } },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    const say = (content: string) => ctx.reply({ content, ephemeral: true });
    const position = { id: "pos1", name: "Recruit" };
    if (event.name === "decide") {
      const data = { guild, number: Number(event.options.number), user: String(event.options.user), name: "Cy", position, by: event.user.id };
      if (event.options.reopen) await core.emit("applications:reopened", { ...data, was: "accepted" });
      else await core.emit("applications:decided", { ...data, outcome: "accepted", gaveRoles: [String(event.options.role)], tookRoles: [] });
      return say("decided");
    }
    if (event.name === "discordof") return say("discordOf " + await core.module("roblox")!.discordOf(guild, Number(event.options.id)));
    if (event.name === "account") return say("account " + JSON.stringify(await core.module("roblox")!.account(guild, String(event.options.user))));
    const [answer] = await core.emit("roblox:set-rank", { guild, user: String(event.options.user), rank: String(event.options.rank), by: "custom", reason: "20 hours on duty", from: "probe" });
    return say("set-rank " + JSON.stringify(answer));
  },
});`;

test("roblox checks clean alone, with nicknames on, and in an all-in-one: no problems, no warnings; sizes, commands and times", { skip, timeout: 300_000 }, async () => {
  const bots: Array<[string, Record<string, string>]> = [
    ["roblox", await botFiles(["roblox"])],
    ["roblox+NICKNAMES", await botFiles(["roblox"], {}, { NICKNAMES: true })],
    ["moderation+roblox+welcome+leveling+tickets", (await assembleTemplate(["moderation", "roblox", "welcome", "leveling", "tickets"])).files],
  ];
  const core = (await bundleSize([], pool)).bytes;
  for (const [name, files] of bots) {
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${name}: problems`);
    assert.deepEqual(checked.warnings, [], `${name}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.characters <= budget.limits.characters && budget.top <= budget.limits.top, JSON.stringify(budget));
    console.log(JSON.stringify({ bot: name, bundleBytes: checked.bundleBytes, moduleBytes: checked.bundleBytes - core, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters } }));
    if (name === "roblox") {
      const own = checked.bundleBytes - core;
      console.log(JSON.stringify({ roblox: own, target: BUNDLE_BUDGET.target("roblox"), ceiling: BUNDLE_BUDGET.module("roblox") }));
      assert.ok(own <= BUNDLE_BUDGET.module("roblox"), `roblox is ${own} bytes, over ${BUNDLE_BUDGET.module("roblox")}`);
      // 54. The default manifest: roles, members and robloxRanks; nothing that asks servers for more.
      const manifest = checked.manifest!;
      assert.equal(manifest.roles, true);
      assert.equal(manifest.members, true);
      assert.equal(manifest.robloxRanks, true);
      for (const flag of ["moderation", "webhooks", "messages", "channels", "manageRoles", "manageChannels"] as const) assert.equal(manifest[flag], undefined, flag);
      assert.deepEqual(manifest.commands!.map(command => command.name).sort(), ["game", "help", "rank", "settings", "setup", "update", "verify", "whois"]);
    }
    if (name === "roblox+NICKNAMES") assert.equal(checked.manifest!.moderation, true);
  }
});

test("roblox: before setup it only reads (1-2)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  const rig = await start(fake);
  try {
    // 1. /verify shows Bo his own account; nothing changes; a message runs no query of this module.
    const verify = await rig.command("verify", {}, { user: bo });
    ok(verify);
    assert.match(text(verify), /Your Roblox account[\s\S]*\*\*Bo Builder\*\* \(@bo\\_rbx\)\.[\s\S]*Staff haven't set up roles here yet\./);
    assert.deepEqual(roleCalls(verify), []);
    const message = await rig.message("hello", { user: bo });
    ok(message);
    assert.deepEqual(sqlOf(message, /roblox_/), []);
    assert.equal(fake.calls.filter(call => call.method !== "linked").length, 0);
    // 2. whois by username: the account and its age, no line for the server's group, and nobody linked here.
    const whois = await rig.command("whois", { username: "bo_rbx" }, { user: cy });
    ok(whois);
    assert.match(text(whois), /Bo Builder \(@bo\\_rbx\)/);
    assert.match(text(whois), /On Roblox since \w+ \d{4} \(13 years\)\./);
    assert.match(text(whois), /Nobody here has linked this account\./);
    assert.doesNotMatch(text(whois), /\*\*Ace Military\*\* ·/);
    assert.equal(components(lastMessage(whois)).length, 0, "no staff buttons");
    // /game before a game is set, and /settings before setup.
    assert.match(text(await rig.command("game")), /No game is set yet\./);
    assert.match(await settingsText(rig), /Not set up yet\. Run \/setup\./);
  } finally {
    rig.close();
  }
});

test("roblox: setup picks the group, applies the military preset, matches ranks by name, makes the missing roles (3-6, 9)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  fake.groups.set(600, { id: 600, name: "Ace Military Police", description: "", owner: null, created: "", verified: false, roles: [{ id: 6000, name: "Guest", rank: 0 }, { id: 6250, name: "Commander", rank: 250 }] });
  fake.ranks.set(10, new Map([[600, 250], [500, 255]]));
  fake.serverRoles = [
    { id: ROLE.recruit, name: "Recruit", color: 0, position: 4, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: ROLE.private, name: "[E-1] Private", color: 0, position: 3, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: ROLE.sergeant, name: "Sergeant 🎖️", color: 0, position: 2, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: ROLE.lt, name: "Lt.", color: 0, position: 1, hoist: false, mentionable: false, managed: false, permissions: [] },
    { id: "400000000000000999", name: "camelBot", color: 0, position: 9, hoist: false, mentionable: false, managed: true, permissions: [] },
  ];
  const rig = await start(fake);
  // ctx.decide: Lieutenant is @Lt. (90% sure); the rest none.
  rig.decide = async request => ({
    results: ("items" in request ? request.items : []).map(item => {
      const criteria = (item.questions.role as { criteria: Record<string, string> }).criteria;
      const lt = Object.entries(criteria).find(([, name]) => name === "Lt.")?.[0];
      const sure = (item.state as { rank: string }).rank === "Lieutenant" && lt;
      return { answers: { role: { type: "choice", choice: sure ? lt : "none", confidence: sure ? 0.9 : 0.6, probabilities: {} } } };
    }),
  }) as never;
  try {
    // 3. Step 1 lists the runner's groups, owners first; picking one sets Your Roblox group.
    const setup = await rig.command("setup");
    ok(setup);
    const select = components(lastMessage(setup)).find(component => component.type === "select")!;
    assert.deepEqual((select.options as Array<{ label: string }>).map(option => option.label), ["Ace Military · you're the owner", "Ace Military Police · Commander (250)"]);
    const id = rig.lastMessageId(setup);
    const picked = await rig.click(`roblox:setup:gsel:${IDS.ada}`, { messageId: id, values: ["500"] });
    ok(picked);
    assert.match(text(picked), /What is this server for\?[\s\S]*A military or staff group[\s\S]*A roleplay server[\s\S]*A game's community/);
    assert.equal(JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'roblox'")[0]!.value).group, 500);
    // Someone else's press is refused.
    assert.match(text(await rig.click(`roblox:setup:military:${IDS.ada}`, { messageId: id, user: bo })), /This setup isn't yours\. Run \/setup to get your own\./);

    // 4. The military preset: same-name ranks bound, the AI's suggestion shown, @Verified made with View Channels.
    const preset = await rig.click(`roblox:setup:military:${IDS.ada}`, { messageId: id });
    ok(preset);
    const binds = () => rig.query<{ min_rank: number; role_id: string; made: number }>("select min_rank, role_id, made from roblox_binds where kind = 'rank' order by min_rank");
    assert.deepEqual(binds().map(bind => [bind.min_rank, bind.role_id]), [[1, ROLE.recruit], [10, ROLE.private], [50, ROLE.sergeant]]);
    const verified = fake.serverRoles.find(role => role.name === "Verified")!;
    assert.deepEqual(verified.permissions, ["view"]);
    assert.match(text(preset), /These look like the same rank[\s\S]*`200` Lieutenant → <@&400000000000000200>/);
    const values = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'roblox'")[0]!.value);
    assert.equal(values.nickname, "{rank} | {roblox}");
    assert.equal(values.minAge, 30 * DAY);
    assert.equal(values.linkedRole, verified.id);
    const use = await rig.click(`roblox:setup:use:${IDS.ada}`, { messageId: id });
    ok(use);
    assert.deepEqual(binds().map(bind => bind.min_rank), [1, 10, 50, 200]);
    assert.match(text(use), /Matched 4 of 7 ranks to roles\. 3 ranks have no role yet \(High Command, Staff Sergeant and Corporal\)\./);

    // 5. Make roles for them: High Command, Staff Sergeant and Corporal, highest first, bound.
    const make = await rig.click(`roblox:setup:make:${IDS.ada}`, { messageId: id });
    ok(make);
    const made = fake.calls.filter(call => call.method === "createRole").map(call => (call.args.options as { name: string }).name);
    assert.deepEqual(made, ["Verified", "High Command", "Staff Sergeant", "Corporal"]);
    assert.deepEqual(binds().filter(bind => bind.made).map(bind => bind.min_rank), [40, 60, 254]);
    // 9. The setup card, with NICKNAMES false in code: nicknames are off, and the Nickname setting is hidden.
    assert.match(text(make), /⬜ \*\*Nicknames\*\* Off in this bot\. The bot's owner can turn them on\./);
    assert.match(text(make), /✅ \*\*Group\*\* Ace Military · 7 ranks · 90 members/);
    assert.match(text(make), /⬜ \*\*Ranking from Discord\*\* Needs a key\. See Ranking\./);
    const page = await settingsText(rig);
    assert.match(page, /Your Roblox group/);
    assert.doesNotMatch(page, /Nickname|Leave these nicknames alone/);
    // The Roles page: a line a rank, highest first; Remove a role takes a bind away (nobody loses the role).
    const roles = await rig.click(`roblox:setup:roles:${IDS.ada}`, { messageId: id });
    assert.match(text(roles), /`254` High Command → <@&\d+>[\s\S]*`200` Lieutenant → <@&400000000000000200>[\s\S]*`1` Recruit → <@&400000000000000101>/);
    const remove = await rig.click(`roblox:bind:del:${IDS.ada}`);
    const pick = components(lastMessage(remove)).find(component => component.type === "select")!;
    const recruit = (pick.options as Array<{ label: string; value: string }>).find(option => option.label.startsWith("@Recruit"))!;
    assert.match(text(await rig.click(`roblox:bind:del:${IDS.ada}:0`, { values: [recruit.value] })), /Removed\. Nobody loses <@&400000000000000101> now\./);
    assert.equal(binds().length, 6);

    // 6. Test it on me with the bot's role below @Verified: the runner is told, and /settings shows the problem.
    rig.refuseRoles.set(verified.id, BELOW);
    rig.roles.set(IDS.ada, new Set());
    noCooldowns(rig);
    const test = await rig.click(`roblox:setup:test:${IDS.ada}`, { messageId: id });
    ok(test);
    assert.match(text(test), new RegExp(`I couldn't give you <@&${verified.id}>`));
    assert.match(await settingsText(rig), /drag the bot's role above your rank roles/);
  } finally {
    rig.close();
  }
});

test("roblox: setup with verification in the bot, bind refusals, and the game page (7, 8, 10)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  fake.serverRoles = [{ id: "400000000000000300", name: "Officers", color: 0, position: 1, hoist: false, mentionable: false, managed: false, permissions: [] }];
  const rig = await start(fake, await botFiles(["roblox", "leveling"], { verification: VERIFICATION, roster: ROSTER }));
  try {
    rig.exec("insert into core_settings (guild, module, value) values (?, 'roblox', ?)", IDS.guildA, JSON.stringify({ group: 500 }));
    // 7. With verification: no panel button, no @Verified made, and no Role for linked members on the Roblox page.
    const setup = await rig.command("roblox setup");
    const id = rig.lastMessageId(setup);
    const preset = await rig.click(`roblox:setup:roleplay:${IDS.ada}`, { messageId: id });
    ok(preset);
    assert.ok(!fake.calls.some(call => call.method === "createRole" && (call.args.options as { name: string }).name === "Verified"));
    const card = await rig.command("roblox setup");
    assert.match(text(card), /Verification's panel links Roblox\. Set it up with \/verify setup\./);
    assert.ok(!components(lastMessage(card)).some(component => String(component.customId).includes(":panel:")));
    assert.doesNotMatch(await settingsText(rig), /Role for linked members/);

    // 8. Bind refusals: verification's role, a leveling reward, a roster rank.
    rig.exec("insert into leveling_rewards (guild_id, level, role_id) values (?, 10, ?)", IDS.guildA, ROLE.level);
    const refusal = async (role: string) => text(await rig.click(`roblox:bind:role:${IDS.ada}`, { values: [role] }));
    assert.match(await refusal(ROLE.gate), /is verification's role\. It opens the server, so it stays verification's\./);
    assert.match(await refusal(ROLE.level), /is a leveling reward\. A role follows either levels or Roblox, not both\./);
    assert.match(await refusal(ROLE.police), /is a Police rank on the roster\. A role follows either the roster or Roblox, not both\./);
    assert.match(await refusal(IDS.guildA), /@everyone can't be given\./);
    const before = rig.query("select * from roblox_binds").length;
    // A range from the form is saved.
    const kinds = await rig.click(`roblox:bind:role:${IDS.ada}`, { values: ["400000000000000300"] });
    assert.match(text(kinds), /What gives/);
    const ranged = await rig.click(`roblox:bk:r:400000000000000300:${IDS.ada}`, { modal: "roblox-bind", fields: { from: "100", to: "254", group: "" } });
    ok(ranged);
    assert.match(text(ranged), /now follows: Ranks 100-254\./);
    assert.equal(rig.query("select * from roblox_binds").length, before + 1);

    // 10. ER:LC's own place is refused as the status game, and nothing is saved.
    const erlc = await rig.click(`roblox:setup:gpick:${IDS.ada}`, { messageId: id, modal: "roblox-game", fields: { game: "2534724415" } });
    assert.match(text(erlc), /That's ER:LC itself, which thousands play at once\./);
    assert.equal(rig.query<{ game_universe: number }>("select game_universe from roblox_servers")[0]!.game_universe, 0);
  } finally {
    rig.close();
  }
});

test("roblox: members verify, get roles, unlink, relink, share an account, never link, join, wait for Roblox (11-13, 16-22)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  const rig = await start(fake, await botFiles(["roblox"], {}, { NICKNAMES: true }));
  try {
    setUp(rig, {}, ALL_RANKS);
    // 11. Bo presses Verify with Roblox: @Verified and @Sergeant, his nickname, the card, the log.
    const press = await rig.click("roblox:me", { user: bo });
    ok(press);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified, ROLE.sergeant].sort());
    assert.ok(press.calls.some(call => call.method === "setNickname" && call.args[2] === "Sergeant | bo_rbx"));
    assert.match(text(press), /You're verified 🎉[\s\S]*\*\*Bo Builder\*\* \(@bo\\_rbx\)\. Sergeant in \*\*Ace Military\*\*\./);
    assert.match(text(press), /You got <@&400000000000000100> and <@&400000000000000150>\. Your nickname is now \*\*Sergeant \\\| bo\\_rbx\*\*\./);
    assert.deepEqual(sentTo(press, LOG), ["🔗 <@300000000000000002> linked Roblox **bo\\_rbx** with Roblox's sign-in."]);
    // The same with words in the profile: only the log differs.
    link(fake, dee.id, 40, "dee_rbx", { rank: 10, via: "profile" });
    const words = await rig.click("roblox:me", { user: dee });
    assert.deepEqual(sentTo(words, LOG), ["🔗 <@300000000000000004> linked Roblox **dee\\_rbx** with words in their Roblox profile."]);
    assert.deepEqual(held(rig, dee.id), [ROLE.verified, ROLE.private].sort());
    // A second press: up to date.
    noCooldowns(rig);
    assert.match(text(await rig.click("roblox:me", { user: bo })), /Your roles are up to date[\s\S]*Nothing needed changing\./);
    assert.match(text(await rig.click("roblox:me", { user: bo })), /One moment\. Press again in a few seconds\./);

    // 12. Cy isn't linked: the link card (Link Roblox, Done, the profile words); Done without a link says so.
    const unlinked = await rig.click("roblox:me", { user: cy });
    assert.match(text(unlinked), /Link your Roblox account[\s\S]*press \*\*Link with Roblox\*\*[\s\S]*a few words in your Roblox profile\./);
    const buttons = JSON.stringify(lastMessage(unlinked));
    assert.match(buttons, /"url":"https:\/\/bots\.camelai\.com\/roblox\/link"/);
    assert.match(buttons, /"customId":"roblox:me:done"/);
    noCooldowns(rig);
    assert.match(text(await rig.click("roblox:me:done", { user: cy })), /I can't see a linked account yet\. Finish on camel's page, then press Done again\./);

    // 13. Cy links an account made 12 days ago: held, logged; staff let him in anyway.
    link(fake, cy.id, 30, "cy_rbx", { days: 12 });
    noCooldowns(rig);
    const young = await rig.click("roblox:me:done", { user: cy });
    assert.match(text(young), /Your Roblox account is 12 days old\. This server asks for accounts at least 30 days old\. You can verify from \w+ \d+\./);
    assert.match(text(young), /If you think this is a mistake, ask a staff member\./);
    assert.deepEqual(held(rig, IDS.cy), []);
    assert.deepEqual(sentTo(young, LOG).slice(-1), ["⏳ <@300000000000000003>'s Roblox account is 12 days old. This server asks for 30 days, so they didn't get roles."]);
    const whois = await rig.command("whois", { member: IDS.cy });
    assert.ok(components(lastMessage(whois)).some(component => component.customId === `roblox:who:l:${IDS.cy}`));
    const letIn = await rig.click(`roblox:who:l:${IDS.cy}`);
    ok(letIn);
    assert.deepEqual(held(rig, IDS.cy), [ROLE.verified]);
    assert.equal(person(rig, IDS.cy)!.allowed_by, IDS.ada);
    noCooldowns(rig);
    assert.match(text(await rig.command("whois", { member: IDS.cy })), /Let in past the age limit by <@300000000000000001>\./);

    // 16. Bo at Staff Sergeant leaves the group: the rank role goes, @Verified stays, the log says so.
    fake.ranks.get(20)!.set(500, 60);
    noCooldowns(rig);
    await rig.click("roblox:me", { user: bo });
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified, ROLE.staffSergeant].sort());
    fake.ranks.get(20)!.delete(500);
    noCooldowns(rig);
    const left = await rig.click("roblox:me", { user: bo });
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified]);
    assert.deepEqual(sentTo(left, LOG), ["🚪 <@300000000000000002> left Ace Military on Roblox. Their rank roles were taken."]);
    assert.match(text(left), /You're not in \*\*Ace Military\*\* on Roblox, so you have no rank roles\. Join it to get them\./);

    // 17. Bo unlinks on camel's page: his Roblox roles go, the row forgets the account, the log says so. His name in
    // the server isn't the one the bot set (the test server keeps names), so it's left alone.
    fake.ranks.get(20)!.set(500, 50);
    noCooldowns(rig);
    await rig.click("roblox:me", { user: bo });
    fake.links.set(IDS.bo, null);
    const unlink = await rig.command("update", { member: IDS.bo });
    ok(unlink);
    assert.deepEqual(held(rig, IDS.bo), []);
    assert.equal(person(rig, IDS.bo)!.roblox_id, 0);
    assert.equal(person(rig, IDS.bo)!.roblox_name, "");
    assert.ok(!unlink.calls.some(call => call.method === "setNickname"));
    assert.deepEqual(sentTo(unlink, LOG), ["✂️ <@300000000000000002> unlinked Roblox **bo\\_rbx**. Their Roblox roles were taken."]);

    // 18. Bo links again, to another account: the log shows both names, and the age check runs again.
    fake.links.set(IDS.bo, { id: 20, name: "bo_rbx", displayName: "Bo Builder", via: "oauth" });
    noCooldowns(rig);
    await rig.click("roblox:me", { user: bo });
    link(fake, IDS.bo, 21, "bo_alt", { days: 3, rank: 50 });
    noCooldowns(rig);
    const relink = await rig.click("roblox:me", { user: bo });
    assert.match(sentTo(relink, LOG).join("\n"), /🔁 <@300000000000000002> changed their Roblox account from \*\*bo\\_rbx\*\* to \*\*bo\\_alt\*\*\./);
    assert.ok(relink.calls.length >= 0 && fake.calls.some(call => call.method === "user" && call.args.user === 21));
    assert.match(text(relink), /Your Roblox account is 3 days old/);
    // Switched to an account that fails: the roles the old one gave go.
    assert.deepEqual(held(rig, IDS.bo), []);
    link(fake, IDS.bo, 20, "bo_rbx", { days: 5000, rank: 50 });
    noCooldowns(rig);
    await rig.click("roblox:me", { user: bo });

    // 19. Zed links Bo's account: held, told, and the log names Bo.
    link(fake, zed.id, 20, "bo_rbx", { rank: 50 });
    fake.users.set(20, { ...fake.users.get(20)!, created: new Date(Date.now() - 5000 * DAY).toISOString() });
    const shared = await rig.click("roblox:me", { user: zed });
    assert.match(text(shared), /This Roblox account is already linked to another member here\. If that's wrong, ask a staff member\./);
    assert.deepEqual(held(rig, zed.id), []);
    assert.deepEqual(sentTo(shared, LOG).slice(-1), ["⚠️ <@300000000000000005> linked **bo\\_rbx**, which is already linked to <@300000000000000002>. They didn't get Roblox roles."]);

    // 20. Cy never linked and holds @Sergeant from another bot: talking and being checked changes nothing.
    rig.roles.set(dee.id, new Set());
    const never = { id: "300000000000000006", name: "Eve" };
    fake.links.set(never.id, null);
    rig.roles.set(never.id, new Set([ROLE.sergeant]));
    ok(await rig.message("hi", { user: never }));
    const checks = await drain(rig);
    assert.ok(checks.length >= 1);
    assert.deepEqual(held(rig, never.id), [ROLE.sergeant]);
    assert.ok(!checks.some(run => run.calls.some(call => call.method === "setNickname" || call.method === "removeRole")));

    // 21. Dee, linked for another camel bot, joins: @Verified within the join event.
    rig.roles.delete(dee.id);
    const join = await rig.member("join", { user: dee });
    ok(join);
    assert.ok(held(rig, dee.id).includes(ROLE.verified));

    // 22. Roblox busy: said plainly, not a failure, and the next check is about an hour later.
    fake.fail.set("groups", "Roblox's rate limit for a user's groups is used up: try again in 30 s");
    noCooldowns(rig);
    const busy = await rig.click("roblox:me", { user: bo });
    ok(busy);
    assert.match(text(busy), /Roblox is busy right now\. Try again in a minute\./);
    const due = Number(person(rig, IDS.bo)!.checked_at) + 12 * HOUR;
    assert.ok(Math.abs(due - (Date.now() + HOUR)) < 60_000, `next check at ${new Date(due).toISOString()}`);
    fake.fail.clear();
  } finally {
    rig.close();
  }
});

test("roblox: chat checks members who are due, cheaply; unlink with Leave them; nicknames refused and shortened (14, 15, 17, 23, 24)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  const rig = await start(fake, await botFiles(["roblox"], {}, { NICKNAMES: true }));
  try {
    setUp(rig, {}, ALL_RANKS);
    await rig.click("roblox:me", { user: bo });
    // 15. Checked 2 hours ago: a message queues nothing.
    rig.exec("update roblox_people set checked_at = ? where user_id = ?", Date.now() - 2 * HOUR, IDS.bo);
    const recent = await rig.message("hello", { user: bo });
    ok(recent);
    assert.equal(queued(rig).length, 0);
    assert.equal(sqlOf(recent, /roblox_/).length, 1);
    // 14. Promoted on Roblox, and talking 13 hours after the last check: one statement and a queued check, no Roblox
    // call in the message; the check gives @Staff Sergeant, takes @Sergeant and says so in the rank log.
    fake.ranks.get(20)!.set(500, 60);
    rig.exec("update roblox_people set checked_at = ? where user_id = ?", Date.now() - 13 * HOUR, IDS.bo);
    const calls = fake.calls.length;
    const due = await rig.message("hello again", { user: bo });
    ok(due);
    assert.equal(sqlOf(due, /roblox_/).length, 1);
    assert.deepEqual(queued(rig).map(job => [JSON.parse(job.data).user, job.lane]), [[IDS.bo, "other"]]);
    assert.equal(fake.calls.length, calls, "no Roblox call in a message");
    assert.ok(!due.calls.some(call => call.method === "fetchMember" || call.method === "addRole"));
    const [job] = await drain(rig);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified, ROLE.staffSergeant].sort());
    assert.deepEqual(sentTo(job!, RANKLOG), ["🔄 <@300000000000000002> is now **Staff Sergeant** in Ace Military (was Sergeant). Changed on Roblox."]);

    // 23. Bo's highest role above the bot's: his roles change, the nickname fails once and isn't tried again.
    fake.ranks.get(20)!.set(500, 50);
    rig.refusals.set("setNickname", "Missing Permissions (50013): the bot's role must be above the member's");
    noCooldowns(rig);
    const refused = await rig.click("roblox:me", { user: bo });
    assert.deepEqual(roleCalls(refused).sort(), [`+${ROLE.sergeant}`, `-${ROLE.staffSergeant}`].sort());
    assert.match(text(refused), /I couldn't change your nickname\. Your highest role is above mine\./);
    assert.equal(person(rig, IDS.bo)!.nick_blocked, 1);
    noCooldowns(rig);
    const again = await rig.click("roblox:me", { user: bo });
    assert.ok(!again.calls.some(call => call.method === "setNickname"));
    rig.refusals.delete("setNickname");

    // 17. With When someone unlinks = Leave them: nothing is taken until staff update.
    setUp(rig, { onUnlink: "keep" });
    fake.links.set(IDS.bo, null);
    noCooldowns(rig);
    const kept = await rig.click("roblox:me", { user: bo });
    assert.deepEqual(roleCalls(kept), []);
    assert.deepEqual(sentTo(kept, LOG), ["✂️ <@300000000000000002> unlinked Roblox **bo\\_rbx**. Their roles stay until staff update them."]);
    assert.ok(held(rig, IDS.bo).includes(ROLE.verified));
    const staff = await rig.command("update", { member: IDS.bo });
    assert.deepEqual(held(rig, IDS.bo), []);
    assert.match(text(staff), /Updated <@300000000000000002>\. <@&\d+> and <@&\d+> were taken\./);
  } finally {
    rig.close();
  }
  // 24. A long display name at Lieutenant: 32 characters at most, the rank's initials, the display name cut.
  const nick = nicknameFor("{rank} | {display}", { roblox: "builderman", display: "A".repeat(30), rank: "Lieutenant", callsign: "", discord: "" });
  assert.ok(nick.length <= 32, nick);
  assert.ok(nick.startsWith("L | A"), nick);
  assert.equal(nicknameFor("{rank} | {roblox}", { roblox: "builderman", display: "", rank: "", callsign: "", discord: "" }), "builderman");
  assert.equal(nicknameFor("[{rank}] {display}", { roblox: "b", display: "Builder", rank: "[SGT] Sergeant", callsign: "", discord: "" }), "[[SGT] Sergeant] Builder");
  assert.equal(nicknameFor("{callsign} | {roblox}", { roblox: "builderman", display: "", rank: "", callsign: "P-12", discord: "" }), "P-12 | builderman");
});

test("roblox: staff update, Update everyone, whois buttons (25-27)", { skip, timeout: 180_000 }, async () => {
  const fake = aceMilitary();
  fake.secrets = ["ROBLOX_API_KEY"];
  const rig = await start(fake);
  try {
    setUp(rig, {}, ALL_RANKS);
    // 25. Cy isn't staff.
    assert.match(text(await rig.command("update", { member: IDS.bo }, { user: cy })), /Only staff can update other people\./);
    // 27. whois on Bo: staff see Update roles and Change rank; Cy sees neither.
    await rig.click("roblox:me", { user: bo });
    const staffView = components(lastMessage(await rig.command("whois", { member: IDS.bo }))).map(component => component.customId);
    assert.ok(staffView.includes(`roblox:who:u:${IDS.bo}`) && staffView.includes(`roblox:who:r:${IDS.bo}`), JSON.stringify(staffView));
    const cyView = components(lastMessage(await rig.command("whois", { member: IDS.bo }, { user: cy }))).map(component => component.customId);
    assert.deepEqual(cyView, []);
    assert.match(text(await rig.click(`roblox:who:u:${IDS.bo}`, { user: cy })), /Only staff can do that\./);

    // 26. 412 linked rows and no Server Members intent: 412 checks in lane `other`; raid mode says it waits.
    for (let i = 0; i < 411; i++) rig.exec("insert into roblox_people (guild_id, user_id, status, roblox_id, roblox_name, checked_at) values (?, ?, 'linked', ?, ?, ?)", IDS.guildA, String(700000000000000000n + BigInt(i)), 1000 + i, `p${i}`, Date.now());
    rig.refusals.set("listMembers", "ctx.discord.listMembers needs the Server Members intent");
    const confirm = await rig.command("update");
    assert.match(text(confirm), /I'll check the 412 members who linked Roblox here, about 60 a minute, so it takes about 7 minutes\./);
    assert.doesNotMatch(text(confirm), /other .* members/);
    const go = await rig.click(`roblox:all:${IDS.ada}`, { messageId: rig.lastMessageId(confirm) });
    ok(go);
    const jobs = queued(rig);
    assert.equal(jobs.length, 412);
    assert.ok(jobs.every(job => job.lane === "other"));
    assert.match(text(await rig.command("update")), /Update everyone is already running\. 0 of 412 done\./);
    // The end: when the last check is done, the log gets the summary (here with the rest marked done).
    rig.exec("delete from core_queue where module = 'roblox' and data not like ?", `%${IDS.bo}%`);
    rig.exec("update roblox_servers set everyone = json_set(everyone, '$.done', 411)");
    const end = await drain(rig);
    assert.ok(end.some(run => sentTo(run, LOG).some(line => /✅ Update everyone finished\. 412 checked, 0 changed, 0 left the group, 0 unlinked\./.test(line))), JSON.stringify(end.map(run => sentTo(run, LOG))));
    assert.match(await settingsText(rig), /Update everyone finished/);
  } finally {
    rig.close();
  }
});

test("roblox: Update everyone waits out raid mode, and with the intent looks at every member", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  const rig = await start(fake, await botFiles(["roblox"], { probe: `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "raid", group: "probe", description: "raid" }] },
  async command(event, ctx, core) { await core.raid.start(event.guild ?? "", { by: "probe", reason: "test", ms: 600000 }); await ctx.reply({ content: "raid", ephemeral: true }); } });` }));
  try {
    setUp(rig, {}, ALL_RANKS);
    await rig.click("roblox:me", { user: bo });
    // With the intent: the other members are counted and looked at too.
    const confirm = await rig.command("roblox update");
    assert.match(text(confirm), /I'll also look at the other \d+ members for anyone who linked for another camel bot\./);
    ok(await rig.command("probe raid"));
    const raid = await rig.command("roblox update");
    assert.match(text(raid), /Raid mode is on, so this waits until it ends\./);
    ok(await rig.click(`roblox:all:${IDS.ada}`, { messageId: rig.lastMessageId(raid) }));
    const scan = await rig.alarm();
    assert.ok(scan);
    // The scan queued Ada and Cy (no rows here yet); during raid mode the checks wait.
    assert.equal(queued(rig).length, 3);
    const waited = await rig.alarm();
    assert.ok(waited && !waited.calls.some(call => call.method === "addRole"));
    assert.equal(queued(rig).length, 3);
  } finally {
    rig.close();
  }
});

test("roblox: rank changes with canRank, the rank log and the read-back hold (28-37)", { skip, timeout: 180_000 }, async () => {
  const fake = aceMilitary();
  const rig = await start(fake, await botFiles(["roblox"], { probe: PROBE }));
  try {
    setUp(rig, {}, ALL_RANKS);
    await rig.click("roblox:me", { user: bo });
    // 28. No key yet.
    assert.match(text(await rig.command("roblox rank", { member: IDS.bo })), /Ranking from Discord isn't set up yet\. The bot's owner adds a key on the bot's page\./);
    fake.secrets = ["ROBLOX_API_KEY"];
    await rig.update(await botFiles(["roblox"], { probe: PROBE }));
    // Cy stands in for Ed: staff (a staff role), linked to Roblox 50 at Lieutenant (200).
    const settings = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core'", IDS.guildA)[0]?.value ?? "{}");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ ...settings, staffRoles: [ROLE.staff] }));
    rig.roles.set(IDS.cy, new Set([ROLE.staff]));
    link(fake, IDS.cy, 50, "ed_rbx", { rank: 200 });

    // 29. Ed opens Bo's card: Promote says Staff Sergeant; the select has the ranks below Ed's, Bo's own left out.
    const open = await rig.command("roblox rank", { member: IDS.bo, reason: "Passed NCO training" }, { user: cy });
    ok(open);
    assert.match(text(open), /bo\\_rbx · Sergeant \(50\)[\s\S]*In \*\*Ace Military\*\*\. Linked to <@300000000000000002> here\./);
    assert.match(text(open), /You can give ranks below Lieutenant \(200\)\. Changes go to <#200000000000000052>\./);
    const parts = components(lastMessage(open));
    assert.equal(parts.find(part => String(part.customId).endsWith(":u"))!.label, "Promote to Staff Sergeant");
    const options = (parts.find(part => part.type === "select")!.options as Array<{ label: string }>).map(option => option.label);
    assert.deepEqual([...options].sort(), ["Corporal (40)", "Private (10)", "Recruit (1)", "Staff Sergeant (60)"]);
    const up = String(parts.find(part => String(part.customId).endsWith(":u"))!.customId);
    // Someone else pressing Ed's card is refused.
    assert.match(text(await rig.click(up, { user: bo })), /This isn't yours\./);
    fake.ranksApply = false;
    const promote = await rig.click(up, { user: cy, messageId: rig.lastMessageId(open) });
    ok(promote);
    const set = fake.calls.filter(call => call.method === "setRank");
    assert.deepEqual(set.map(call => [call.args.group, call.args.user, call.args.role]), [[500, 20, 60]]);
    assert.match(String((set[0]!.args.options as { reason: string }).reason), /^Cy: Passed NCO training$/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified, ROLE.staffSergeant].sort());
    assert.deepEqual(sentTo(promote, RANKLOG), ["📈 **Promoted** bo\\_rbx (<@300000000000000002>) from **Sergeant** to **Staff Sergeant** in Ace Military. By <@300000000000000003>. “Passed NCO training”"]);
    assert.match(text(promote), /✅ bo\\_rbx is now \*\*Staff Sergeant\*\*\. Their Discord roles are updated\./);
    assert.equal(rig.query("select * from roblox_ranks where to_rank = 60").length, 1);
    assert.ok(promote.logs.some(line => /rank-changed bo_rbx 50 60 300000000000000003/.test(line)), promote.logs.join("\n"));

    // 30. Roblox's read lags: within the hold Bo keeps @Staff Sergeant and nothing is logged; after it, Roblox wins.
    noCooldowns(rig);
    const within = await rig.click("roblox:me", { user: bo });
    assert.deepEqual(roleCalls(within), []);
    assert.deepEqual(sentTo(within, RANKLOG), []);
    rig.exec("update roblox_people set ranked_at = ? where user_id = ?", Date.now() - 11 * 60_000, IDS.bo);
    noCooldowns(rig);
    const after = await rig.click("roblox:me", { user: bo });
    assert.deepEqual(held(rig, IDS.bo), [ROLE.verified, ROLE.sergeant].sort());
    assert.deepEqual(sentTo(after, RANKLOG), ["🔄 <@300000000000000002> is now **Sergeant** in Ace Military (was Staff Sergeant). Changed on Roblox."]);
    // whois's small line: the last rank change made or seen.
    noCooldowns(rig);
    assert.match(text(await rig.command("roblox whois", { member: IDS.bo })), /-# Demoted to Sergeant, <t:\d+:R>\./);
    fake.ranksApply = true;

    // 31-34. canRank's rules.
    link(fake, dee.id, 41, "dee_rbx", { rank: 200 });
    const card = (member: string, user = cy) => rig.command("roblox rank", { member }, { user });
    assert.match(text(await card(dee.id)), /You can only change ranks below your own \(Lieutenant, 200\)\./);
    assert.match(text(await card(IDS.cy)), /You can't change your own rank\./);
    fake.links.set(IDS.cy, null);
    assert.match(text(await card(IDS.bo)), /Link your Roblox account first with \/roblox verify, so I can check your rank\./);
    link(fake, IDS.cy, 50, "ed_rbx", { rank: 200 });
    fake.ranks.set(10, new Map());
    assert.match(text(await card(IDS.bo, ada)), /You're not in Ace Military, so you can't change ranks in it\./);
    fake.ranks.set(10, new Map([[500, 255]]));

    // 35. Roblox refuses the key: plain words and a problem on /settings; camel's breaker: paused.
    const fresh = async () => components(lastMessage(await card(IDS.bo))).find(part => String(part.customId).endsWith(":u"))!.customId as string;
    fake.fail.set("setRank", "Roblox refused the API key in ROBLOX_API_KEY: it is wrong, expired or revoked. Its owner makes a new one at create.roblox.com (Open Cloud, API keys) and saves it on the bot's page");
    assert.match(text(await rig.click(await fresh(), { user: cy })), /Roblox didn't accept the key\. The bot's owner makes a new one and saves it on the bot's page\./);
    assert.match(await settingsText(rig), /Roblox didn't accept the ranking key/);
    fake.fail.set("setRank", "camel bots stopped this bot's bans and kicks and Roblox rank changes for 29 more min (until 2026-10-29T12:00:00.000Z): more than 60 Roblox ranks changed in 10 minutes, its limit against runaway bots.");
    assert.match(text(await rig.click(await fresh(), { user: cy })), /Rank changes are paused for 30 minutes because this bot changed many ranks, or removed many members, in a short time\./);
    fake.fail.set("setRank", "Roblox refused the rank change (400: Request was invalid)");
    assert.match(text(await rig.click(await fresh(), { user: cy })), /Roblox refused this change\. The key's account can only give ranks below its own/);
    fake.fail.delete("setRank");

    // 36. Someone not in the group: refused, and setRank isn't called.
    link(fake, zed.id, 60, "zed_rbx");
    const calls = fake.calls.filter(call => call.method === "setRank").length;
    assert.match(text(await card(zed.id)), /zed\\_rbx isn't in Ace Military\. They join the group first, then you can rank them\./);
    assert.equal(fake.calls.filter(call => call.method === "setRank").length, calls);

    // 37. A card older than 15 minutes.
    const old = await fresh();
    rig.exec("update roblox_cards set made_at = ?", Date.now() - 16 * 60_000);
    assert.match(text(await rig.click(old, { user: cy })), /This card expired\. Run \/roblox rank again\./);
  } finally {
    rig.close();
  }
});

test("roblox: seams with verification, applications, the roster, erlc and custom (38-47)", { skip, timeout: 180_000 }, async () => {
  const fake = aceMilitary();
  const files = await botFiles(["roblox"], { verification: VERIFICATION, roster: ROSTER, probe: PROBE }, { NICKNAMES: true });
  const rig = await start(fake, files);
  try {
    setUp(rig, { linkedRole: null }, ALL_RANKS);
    // 39. With verification, Bo (linked, not verified) gets no Roblox roles from a check.
    rig.exec("update roblox_people set checked_at = 0");
    ok(await rig.message("hi", { user: bo }));
    await drain(rig);
    assert.deepEqual(held(rig, IDS.bo), []);
    assert.equal(person(rig, IDS.bo)!.status, "linked");
    // 38. Cy (unlinked) verifies: unlinked first; after linking, check is ok and verification:verified gives @Sergeant.
    const first = await rig.command("vprobe pass", {}, { user: cy });
    assert.match(text(first), /check \{"ok":false,"why":"unlinked"/);
    link(fake, IDS.cy, 30, "cy_rbx", { rank: 50 });
    const pass = await rig.command("vprobe pass", {}, { user: cy });
    ok(pass);
    assert.match(text(pass), /check \{"ok":true,"account":\{"id":30,"name":"cy_rbx"/);
    assert.deepEqual(held(rig, IDS.cy), [ROLE.gate, ROLE.sergeant].sort());
    // 40. An account 3 days old: young, with the staff reason.
    link(fake, zed.id, 31, "zed_rbx", { days: 3, rank: 1 });
    assert.match(text(await rig.command("vprobe pass", {}, { user: zed })), /"why":"young".*"staffText":"their Roblox account is 3 days old \(this server asks for 30\)"/);

    // 44. Rank from accepted applications off: a bound role among those given is logged once, and no rank changes.
    fake.secrets = ["ROBLOX_API_KEY"];
    await rig.update(files);
    const off = await rig.command("probe decide", { user: IDS.bo, role: ROLE.private, number: 11 });
    assert.deepEqual(sentTo(off, RANKLOG), [`⚠️ Application #11 gave <@&${ROLE.private}>, which follows ranks in Ace Military. Rank from accepted applications is off, so <@&${ROLE.private}> goes at their next check.`]);
    assert.deepEqual(sentTo(await rig.command("probe decide", { user: IDS.bo, role: ROLE.private, number: 11 }), RANKLOG), []);
    assert.ok(!fake.calls.some(call => call.method === "setRank"));

    // 41. On: Dee (rank 1) accepted with @Private (rank 10 alone): ranked at once, and the rank log says so.
    setUp(rig, { linkedRole: null, rankFromApplications: true });
    link(fake, dee.id, 40, "dee_rbx", { rank: 1 });
    rig.roles.set(dee.id, new Set([ROLE.gate]));
    const accepted = await rig.command("probe decide", { user: dee.id, role: ROLE.private, number: 12 });
    ok(accepted);
    assert.deepEqual(fake.calls.filter(call => call.method === "setRank").map(call => [call.args.user, call.args.role]), [[40, 10]]);
    assert.deepEqual(sentTo(accepted, RANKLOG), ["📝 <@300000000000000004> was accepted (application #12), so they're now **Private** in Ace Military."]);
    // Not in the group yet: pending; their checks keep @Private; set at the first check after they join.
    const eve = { id: "300000000000000006", name: "Eve" };
    link(fake, eve.id, 42, "eve_rbx");
    rig.roles.set(eve.id, new Set([ROLE.gate, ROLE.private]));
    const pending = await rig.command("probe decide", { user: eve.id, role: ROLE.private, number: 13 });
    assert.deepEqual(sentTo(pending, RANKLOG), ["📝 <@300000000000000006> was accepted (application #13). They'll be made **Private** in Ace Military once they link and join the group."]);
    assert.equal(rig.query("select * from roblox_pending where user_id = ?", eve.id).length, 1);
    await rig.command("roblox update", { member: eve.id });
    assert.ok(held(rig, eve.id).includes(ROLE.private), "kept while pending");
    fake.ranks.get(42)!.set(500, 1);
    const joined = await rig.command("roblox update", { member: eve.id });
    assert.ok(joined.outcome.ok);
    assert.deepEqual(fake.calls.filter(call => call.method === "setRank").map(call => call.args.user), [40, 42]);
    assert.equal(rig.query("select * from roblox_pending where user_id = ?", eve.id).length, 0);
    assert.ok(held(rig, eve.id).includes(ROLE.private));
    // 43. An application never lowers a rank: Bo (50) given @Recruit.
    const lower = await rig.command("probe decide", { user: IDS.bo, role: ROLE.recruit, number: 14 });
    ok(lower);
    assert.equal(fake.calls.filter(call => call.method === "setRank").length, 2);
    // 42. A pending rank: reopened, the row goes; 31 days old instead, the ⌛ line, and @Private goes at the next check.
    link(fake, zed.id, 43, "zed_rbx");
    rig.roles.set(zed.id, new Set([ROLE.gate, ROLE.private]));
    await rig.command("probe decide", { user: zed.id, role: ROLE.private, number: 15 });
    ok(await rig.command("probe decide", { user: zed.id, role: ROLE.private, number: 15, reopen: true }));
    assert.equal(rig.query("select * from roblox_pending where user_id = ?", zed.id).length, 0);
    await rig.command("probe decide", { user: zed.id, role: ROLE.private, number: 16 });
    rig.exec("update roblox_pending set at = ? where user_id = ?", Date.now() - 31 * DAY, zed.id);
    rig.exec("delete from core_state where name = 'sweep_day'");
    const swept = await rig.schedule("core:sweep");
    ok(swept);
    assert.deepEqual(sentTo(swept, RANKLOG), ["⌛ <@300000000000000005>'s rank from application #16 was dropped. They didn't join Ace Military within 30 days."]);
    await rig.command("roblox update", { member: zed.id });
    assert.ok(!held(rig, zed.id).includes(ROLE.private));

    // 45. custom's roblox:set-rank: without a key, refused; with one, done (rules 5 and 6 only).
    fake.secrets = [];
    await rig.update(files);
    assert.match(text(await rig.command("probe setrank", { user: IDS.bo, rank: "60" })), /set-rank \{"ok":false,"text":"Ranking from Discord isn't set up yet/);
    fake.secrets = ["ROBLOX_API_KEY"];
    await rig.update(files);
    assert.match(text(await rig.command("probe setrank", { user: IDS.bo, rank: "Staff Sergeant" })), /set-rank \{"ok":true,"from":\{"rank":50,"name":"Sergeant"\},"to":\{"rank":60,"name":"Staff Sergeant"\}\}/);
    assert.match(text(await rig.command("probe setrank", { user: IDS.bo, rank: "Owner" })), /Nobody can be given the owner's rank from Discord\./);

    // 46. The roster gives Bo callsign P-12: a check is queued, and his nickname becomes "P-12 | bo_rbx".
    setUp(rig, { linkedRole: null, nickname: "{callsign} | {roblox}" });
    rig.roles.set(IDS.bo, new Set([ROLE.gate]));
    ok(await rig.command("rprobe callsign", { member: IDS.bo, callsign: "P-12" }));
    assert.equal(queued(rig).filter(job => JSON.parse(job.data).user === IDS.bo).length, 1);
    const named = await drain(rig);
    assert.ok(named.some(run => run.calls.some(call => call.method === "setNickname" && call.args[2] === "P-12 | bo_rbx")));

    // 47. erlc asks who Roblox id 20 is here; roster reads Bo's account.
    assert.match(text(await rig.command("probe discordof", { id: 20 })), /discordOf 300000000000000002/);
    assert.match(text(await rig.command("probe account", { user: IDS.bo })), /"id":20,"name":"bo_rbx".*"inGroup":true,"rank":60/);
  } finally {
    rig.close();
  }
});

test("roblox: the game status post, edited only when a number changes (48)", { skip, timeout: 120_000 }, async () => {
  const fake = aceMilitary();
  fake.games.set(9000, { id: 9000, rootPlaceId: 9001, name: "Ace Military Base", description: "", creator: { id: 500, name: "Ace Military", type: "Group" }, playing: 1234, visits: 12_345_678, maxPlayers: 30, favorites: 45_678, created: "2020-01-01T00:00:00Z", updated: "2026-10-01T00:00:00Z" });
  const rig = await start(fake);
  try {
    setUp(rig, {}, ALL_RANKS);
    const setup = await rig.command("setup");
    const id = rig.lastMessageId(setup);
    const picked = await rig.click(`roblox:setup:gpick:${IDS.ada}`, { messageId: id, modal: "roblox-game", fields: { game: "https://www.roblox.com/games/9001/Ace-Military-Base" } });
    ok(picked);
    assert.match(text(picked), /The game is \*\*Ace Military Base\*\*\. Pick a channel for its status post\./);
    const posted = await rig.click(`roblox:setup:gch:${IDS.ada}`, { messageId: id, values: [GAMECH] });
    ok(posted);
    const card = sentTo(posted, GAMECH)[0]!;
    assert.match(card, /🎮 Ace Military Base[\s\S]*🟢 \*\*1,234\*\* playing now[\s\S]*👀 \*\*12,345,678\*\* visits · ⭐ \*\*45,678\*\* favourites[\s\S]*Today's peak \*\*1,234\*\*/);
    assert.match(JSON.stringify(posted.actions), /https:\/\/www\.roblox\.com\/games\/9001/);
    assert.match(text(await rig.command("game", {}, { user: bo })), /1,234\*\* playing now/);
    // The timer: nothing changed, no edit; a new player count, one edit.
    const same = await rig.alarm();
    assert.ok(same && !same.actions.some(action => action.type === "edit"));
    fake.games.get(9000)!.playing = 1300;
    const next = await rig.alarm();
    assert.ok(next && next.actions.some(action => action.type === "edit" && /1,300/.test(textOf(action.message))), JSON.stringify(next?.actions.map(action => action.type)));
  } finally {
    rig.close();
  }
});
