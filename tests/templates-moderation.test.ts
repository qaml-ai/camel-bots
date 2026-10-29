// The moderation template (templates/lib/moderation): its catalog entry checks clean alone and with leveling; its
// commands need their Discord permissions and do what they say; warnings add up the ladder and expire; automod's cheap
// rules and its AI check catch, delete, warn and log, let staff be, and STOP leveling; servers stay apart; a mod log
// that can't be posted to breaks nothing. Run through the real runtime as a preview runs a bot (tests/template-harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { missingPermissions } from "../src/discord/commands.ts";
import type { BotHost, DecisionItem, FetchedMessage } from "../src/types.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ADA = { id: IDS.ada, name: "Ada" }; // the test server's owner
const BO = { id: IDS.bo, name: "Bo" };
const CY = { id: IDS.cy, name: "Cy" };
/** The preview's test roles (src/app/preview.ts PREVIEW_ROLES): Moderator above Member. */
const MODERATOR = "100000000000000011";
const MEMBER = "100000000000000012";
const LOG = IDS.spam;

// The harness's preview host reads no history and never refuses a ban: these tests give it both.
const history: FetchedMessage[] = [];
const refusals = new Map<string, string>();
const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
for (const method of ["kick", "ban", "unban", "timeout", "deleteMessage"]) {
  const real = host[method]!;
  host[method] = async function (this: unknown, ...args: unknown[]) {
    const refusal = refusals.get(method);
    if (refusal) throw new Error(refusal);
    return real.apply(this, args);
  };
}
const realFetch = host.fetchMessages!;
host.fetchMessages = async function (this: unknown, ...args: unknown[]) {
  await realFetch.apply(this, args);
  return history.filter(message => message.id);
};
test.afterEach(() => { history.length = 0; refusals.clear(); });

/** A message id from `ago` ms ago, as Discord makes them. */
const snowflake = (ago: number) => ((BigInt(Date.now() - ago - 1_420_070_400_000) << 22n) + BigInt(Math.floor(Math.random() * 4000))).toString();
const fetched = (author: { id: string; name: string }, content: string, ago: number, bot = false): FetchedMessage =>
  ({ id: snowflake(ago), content, author: { ...author, avatar: "", bot }, at: Date.now() - ago });

const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const logged = (run: Run) => calls(run, "send").filter(call => call.args[0] === LOG).map(call => (call.args[1] as { embeds: Array<{ title: string; description: string }> }).embeds[0]!);
const deleted = (run: Run) => calls(run, "deleteMessage").length;
const dmText = (run: Run) => calls(run, "dm").map(call => String(call.args[1])).join("\n");
/** The text of a run's last reply (a command's answer; the mod log's sends come after it), or its last edit's. */
const reply = (run: Run) => {
  const answered = run.actions.filter(action => action.type === "reply").at(-1);
  return answered && "message" in answered ? textOf(answered.message) : textOf(lastMessage(run));
};
const warnings = (rig: TemplateRig, guild: string, user: string) => rig.query<{ id: number; rule: string; moderator_id: string }>("select id, rule, moderator_id from moderation_warnings where guild_id = ? and user_id = ? order by id", guild, user);
/** Moderation's settings in a server, stored as /settings stores them. */
const setModeration = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'moderation', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));

/** A rig with core's tables made (by /help) and the mod log set in server A. */
async function rigWith(ids: string[], settings: Record<string, unknown> = {}): Promise<TemplateRig> {
  const rig = await TemplateRig.start(ids, pool);
  await rig.command("help");
  setModeration(rig, IDS.guildA, { logChannel: LOG, ...settings });
  return rig;
}

/** ctx.decide answering every message with these scores (noul: a probability; harassment: a level of 0-3). */
function decideWith(rig: TemplateRig, scores: Record<string, number>, asked: DecisionItem[] = []): DecisionItem[] {
  rig.decide = (async request => {
    const answer = (item: DecisionItem) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions).map(([id, question]) => [id, question.type === "score"
        ? { type: "score" as const, score: scores[id] ?? 0, confidence: 0.9, probabilities: [] }
        : { type: "noul" as const, noul: scores[id] ?? 0.01 }])) };
    };
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  }) as BotHost["decide"];
  return asked;
}

test("the catalog entry checks clean, alone and with leveling: no problems, no warnings; its size and typecheck time", { skip, timeout: 120_000 }, async () => {
  for (const ids of [["moderation"], ["moderation", "leveling"]]) {
    const { files, problems, modules } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    assert.equal(modules[0], "moderation", "moderation comes first: it can STOP a message");
    assert.match(files["NOTES.md"]!, /\*\*Moderation\*\* \(`lib\/moderation\/`\)[\s\S]*Commands: `mod warn`, `mod warnings`/);
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids}: warnings`);
    assert.ok(checked.commands!.characters <= checked.commands!.limits.characters);
    console.log(JSON.stringify({ template: ids.join("+"), files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: checked.commands }));
  }
});

test("commands: each needs its Discord permission (Alex, with none, is refused them all); the owner's do what they say, privately, and are logged", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"]);
  try {
    // A bot of moderation alone has its commands without the group (COMMAND_NAMES); core's are /settings and /help.
    const mod = (rig.version.manifest.commands ?? []).filter(command => command.name !== "settings" && command.name !== "help");
    const needs = Object.fromEntries(mod.map(command => [command.name, missingPermissions(command, { permissions: "0" } as never)]));
    assert.deepEqual(needs, {
      warn: ["Timeout Members"], warnings: ["Timeout Members"], unwarn: ["Timeout Members"], timeout: ["Timeout Members"],
      kick: ["Kick Members"], ban: ["Ban Members"], unban: ["Ban Members"], purge: ["Manage Messages"],
    });
    assert.ok(mod.every(command => command.ephemeral));

    const warned = await rig.command("warn", { member: IDS.bo, reason: "spamming" });
    assert.equal(warned.outcome.ok, true, warned.outcome.error);
    assert.equal(reply(warned), `Warned <@${IDS.bo}>: warning #1, 1 active warning.`);
    assert.match(dmText(warned), /You were warned in \*\*Test server\*\*: spamming\nYou have 1 active warning\./);
    assert.deepEqual(logged(warned).map(entry => entry.title), ["Warned"]);
    assert.match(logged(warned)[0]!.description, new RegExp(`Member\\*\\*: <@${IDS.bo}> \\(Bo\\)[\\s\\S]*By\\*\\*: <@${IDS.ada}>[\\s\\S]*Why\\*\\*: spamming[\\s\\S]*Warning #1 · 1 active`));
    assert.match(reply(await rig.command("warnings", { member: IDS.bo })), new RegExp(`Bo: 1 active warning[\\s\\S]*\\*\\*#1\\*\\* <t:\\d+:R> · <@${IDS.ada}>: spamming[\\s\\S]*Warnings last 4w 2d`));
    assert.match(reply(await rig.command("unwarn", { member: IDS.bo, number: 1 })), new RegExp(`Warning #1 removed from <@${IDS.bo}>`));
    assert.match(reply(await rig.command("unwarn", { member: IDS.bo, number: 1 })), /has no warning #1/);
    await rig.command("warn", { member: IDS.bo, reason: "a" });
    await rig.command("warn", { member: IDS.bo, reason: "b" });
    assert.match(reply(await rig.command("unwarn", { member: IDS.bo })), /2 warnings removed/);
    assert.match(reply(await rig.command("warnings", { member: IDS.bo })), /has no active warnings/);

    const timedOut = await rig.command("timeout", { member: IDS.bo, duration: "10m", reason: "being loud" });
    assert.deepEqual(calls(timedOut, "timeout").map(call => call.args), [[IDS.guildA, IDS.bo, 600, { reason: "being loud (by Ada)" }]]);
    assert.equal(reply(timedOut), `Timed out <@${IDS.bo}> for 10m.`);
    assert.match(dmText(timedOut), /timed out in \*\*Test server\*\* for 10m: being loud/);
    assert.deepEqual(logged(timedOut).map(entry => entry.title), ["Timed out for 10m"]);
    const lifted = await rig.command("timeout", { member: IDS.bo, duration: "0" });
    assert.deepEqual(calls(lifted, "timeout").map(call => call.args[2]), [null]);
    assert.match(reply(lifted), /Lifted <@300000000000000002>'s timeout/);
    const bad = await rig.command("timeout", { member: IDS.bo, duration: "soon" });
    assert.match(reply(bad), /duration: a time like 10m/);
    assert.deepEqual(calls(bad, "timeout"), []);

    const kicked = await rig.command("kick", { member: IDS.cy, reason: "rude" });
    assert.deepEqual(kicked.calls.map(call => call.method).filter(method => method === "dm" || method === "kick"), ["dm", "kick"], "told before they're out");
    assert.equal(reply(kicked), `Kicked <@${IDS.cy}>.`);
    const banned = await rig.command("ban", { member: IDS.cy, reason: "raiding", days: 2 });
    assert.deepEqual(calls(banned, "ban").map(call => call.args), [[IDS.guildA, IDS.cy, { reason: "raiding (by Ada)", deleteMessageSeconds: 172_800 }]]);
    assert.match(reply(banned), /Banned <@300000000000000003>, deleting their messages of the last 2 days/);
    assert.match(reply(await rig.command("ban", { member: IDS.cy, days: 9 })), /days: a whole number from 0 to 7/);
    const unbanned = await rig.command("unban", { member: IDS.cy });
    assert.deepEqual(calls(unbanned, "unban").map(call => call.args), [[IDS.guildA, IDS.cy, { reason: "No reason given (by Ada)" }]]);
    assert.deepEqual(logged(unbanned).map(entry => entry.title), ["Unbanned"]);

    // Purge: the newest of the last 100 here, people's only, a member's with `member`.
    history.push(fetched(BO, "one", 50_000), fetched(CY, "two", 40_000), fetched({ id: "900000000000000123", name: "Pip" }, "beep", 30_000, true), fetched(BO, "three", 20_000), fetched(CY, "four", 10_000));
    const purged = await rig.command("purge", { count: 3 });
    assert.equal(purged.outcome.ok, true, purged.outcome.error);
    assert.deepEqual(calls(purged, "deleteMessages").map(call => call.args[1]), [[history[1]!.id, history[3]!.id, history[4]!.id]]);
    assert.equal(reply(purged), "Deleted 3 messages.");
    assert.deepEqual(logged(purged).map(entry => entry.title), ["Purged 3 messages"]);
    const theirs = await rig.command("purge", { count: 5, member: IDS.bo });
    assert.deepEqual(calls(theirs, "deleteMessages").map(call => call.args[1]), [[history[0]!.id, history[3]!.id]]);
    history.length = 0;
    assert.match(reply(await rig.command("purge", { count: 5 })), /Nothing to delete in the last 100 messages here/);
  } finally { rig.close(); }
});

test("refusals: the owner, yourself, a role not below yours, and Discord's own (the bot's role too low, not banned) are explained", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"]);
  try {
    rig.roles.set(IDS.bo, new Set([MODERATOR]));
    rig.roles.set(IDS.cy, new Set([MEMBER]));
    assert.equal(reply(await rig.command("warn", { member: IDS.ada, reason: "x" }, { user: BO, permissions: ["timeout"] })), "Nobody can warn the server's owner.");
    assert.equal(reply(await rig.command("warn", { member: IDS.ada, reason: "x" })), "You can't warn yourself.");
    const up = await rig.command("kick", { member: IDS.bo }, { user: CY, permissions: ["kick"] });
    assert.equal(reply(up), "You can only kick members whose highest role is below yours.");
    assert.deepEqual(calls(up, "kick"), []);
    assert.deepEqual(warnings(rig, IDS.guildA, IDS.ada), []);
    // A moderator above them may.
    assert.equal(calls(await rig.command("kick", { member: IDS.cy }, { user: BO, permissions: ["kick"] }), "kick").length, 1);
    refusals.set("ban", "Discord won't let the bot ban this member: its app needs the Ban Members permission in this server, and its app's highest role must be above the member's (and above any role it gives, takes or edits; Server Settings > Roles, drag the app's role up). Nobody can do this to the server's owner.");
    const refused = await rig.command("ban", { member: IDS.cy, reason: "x" });
    assert.equal(refused.outcome.ok, true, refused.outcome.error);
    assert.match(reply(refused), /^Discord won't let the bot ban Cy: the bot needs Ban Members, and its role must be above theirs \(Server Settings > Roles\)/);
    assert.deepEqual(logged(refused), [], "nothing done, nothing logged");
    refusals.set("unban", "that user isn't banned in this server");
    assert.equal(reply(await rig.command("unban", { member: IDS.cy })), "Cy isn't banned here.");
  } finally { rig.close(); }
});

test("strikes: 3 warnings time out for an hour, 5 kick, each past a step takes it again; a ban step from /settings; a refused step is said", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"]);
  try {
    const runs: Run[] = [];
    for (let n = 1; n <= 5; n++) runs.push(await rig.command("warn", { member: IDS.bo, reason: `strike ${n}` }));
    assert.deepEqual(runs.map(run => calls(run, "timeout").map(call => call.args[2])), [[], [], [3600], [3600], []]);
    assert.deepEqual(runs.map(run => calls(run, "kick").length), [0, 0, 0, 0, 1]);
    assert.match(reply(runs[2]!), /warning #3, 3 active warnings\. At 3 warnings: timed out for 1h\./);
    assert.match(dmText(runs[2]!), /You have 3 active warnings\.\n⏳ You were timed out in \*\*Test server\*\* for 1h: 3 warnings/);
    assert.deepEqual(runs[4]!.calls.map(call => call.method).filter(method => method === "dm" || method === "kick"), ["dm", "kick"]);
    assert.match(logged(runs[4]!)[0]!.description, /Warning #5 · 5 active · kicked/);
    setModeration(rig, IDS.guildA, { logChannel: LOG, banAt: 6 });
    assert.equal(calls(await rig.command("warn", { member: IDS.bo, reason: "six" }), "ban").length, 1);
    // The bot's role below theirs: the warning stays, the reply and the log say why the step wasn't taken.
    refusals.set("timeout", "Discord won't let the bot time out this member: its app needs the Timeout Members permission in this server, and its app's highest role must be above the member's");
    await rig.command("warn", { member: IDS.cy, reason: "a" });
    await rig.command("warn", { member: IDS.cy, reason: "b" });
    const third = await rig.command("warn", { member: IDS.cy, reason: "c" });
    assert.match(reply(third), /At 3 warnings they'd be timed out for 1h, but: Discord won't let the bot time out Cy/);
    assert.match(logged(third)[0]!.description, /Warning #9 · 3 active · couldn't be timed out for 1h/);
    assert.doesNotMatch(dmText(third), /timed out/, "not told of a timeout that didn't happen");
    assert.equal(warnings(rig, IDS.guildA, IDS.cy).length, 3);
  } finally { rig.close(); }
});

test("warnings expire after 30 days, a setting (0s keeps them forever); each server's warnings and lists are its own", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"]);
  try {
    await rig.command("warn", { member: IDS.bo, reason: "old one" });
    await rig.command("warn", { member: IDS.bo, reason: "old two" });
    rig.exec("update moderation_warnings set at = at - ? where guild_id = ?", 31 * 86_400_000, IDS.guildA);
    const third = await rig.command("warn", { member: IDS.bo, reason: "new" });
    assert.match(reply(third), /warning #3, 1 active warning\.$/);
    assert.deepEqual(calls(third, "timeout"), [], "the old two don't count");
    const listed = reply(await rig.command("warnings", { member: IDS.bo }));
    assert.match(listed, /Bo: 1 active warning[\s\S]*#3/);
    assert.doesNotMatch(listed, /old/);
    setModeration(rig, IDS.guildA, { logChannel: LOG, warnExpiry: 0 });
    const forever = await rig.command("warn", { member: IDS.bo, reason: "fourth" });
    assert.match(reply(forever), /4 active warnings/);
    assert.equal(calls(forever, "timeout").length, 1);
    // Server B: its own numbers, counts, words and mod log (none set there).
    const elsewhere = await rig.command("warn", { member: IDS.bo, reason: "elsewhere" }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.equal(reply(elsewhere), `Warned <@${IDS.bo}>: warning #1, 1 active warning.`);
    assert.deepEqual(logged(elsewhere), []);
    setModeration(rig, IDS.guildA, { logChannel: LOG, blockedWords: "heck", ai: "off" });
    assert.equal(deleted(await rig.message("oh heck", { user: CY, guild: IDS.guildB, channel: IDS.otherGeneral })), 0);
    assert.equal(deleted(await rig.message("oh heck", { user: CY })), 1);
  } finally { rig.close(); }
});

test("automod's cheap rules: each catches, deletes (and warns when set to), logs and STOPs leveling; a clean message costs one query and no Discord call", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "leveling"], { timeoutAt: 0, kickAt: 0, links: "delete", blockedWords: "darn, heck" });
  try {
    const xp = (user: string) => rig.query<{ xp: number }>("select xp from leveling_members where guild_id = ? and user_id = ?", IDS.guildA, user)[0]?.xp ?? 0;
    const cases: Array<[string, string, string]> = [
      ["scam", "FREE NITRO for everyone https://dlscord-gift.com/claim", "Automod deleted a message and warned them"],
      ["invites", "come join discord.gg/coolserver", "Automod deleted a message and warned them"],
      ["links", "look https://example.com/page", "Automod deleted a message"],
      ["words", "oh h3cccck no", "Automod deleted a message and warned them"],
      ["mentions", `<@${IDS.ada}> <@${IDS.cy}> <@&${IDS.roleA}> <@&${IDS.roleB}> <@&${IDS.roleC}> @everyone hi`, "Automod deleted a message and warned them"],
      ["caps", "WHY IS EVERYONE SO QUIET IN HERE", "Automod deleted a message"],
    ];
    for (const [rule, text, title] of cases) {
      const before = warnings(rig, IDS.guildA, IDS.bo).length;
      const run = await rig.message(text, { user: BO });
      assert.equal(run.outcome.ok, true, run.outcome.error);
      assert.deepEqual(calls(run, "deleteMessage").map(call => call.args[0]), [IDS.general], rule);
      assert.deepEqual(logged(run).map(entry => entry.title), [title], rule);
      assert.match(logged(run)[0]!.description, new RegExp(`By\\*\\*: Automod[\\s\\S]*Where\\*\\*: <#${IDS.general}>[\\s\\S]*\`\`\`\\n`), rule);
      assert.equal(warnings(rig, IDS.guildA, IDS.bo).length - before, title.endsWith("warned them") ? 1 : 0, rule);
      assert.equal(xp(IDS.bo), 0, `${rule}: STOP kept leveling from counting it`);
    }
    assert.deepEqual(warnings(rig, IDS.guildA, IDS.bo).map(warning => warning.rule), ["scam", "invites", "words", "mentions"]);
    // Repeats: the third of the same within 30 s.
    const repeats = [];
    for (let n = 0; n < 3; n++) repeats.push(await rig.message("buy my stuff", { user: CY }));
    assert.deepEqual(repeats.map(deleted), [0, 0, 1]);
    assert.match(logged(repeats[2]!)[0]!.description, /the same message again and again \(3 times within 30s\)/);
    // What isn't caught.
    for (const fine of ["see https://www.youtube.com/watch?v=1 and https://cdn.discordapp.com/x.png", "checkmate, darning socks", "I LOVE THIS", "say hi to <@300000000000000003>"]) {
      assert.equal(deleted(await rig.message(fine, { user: CY })), 0, fine);
    }
    // A clean message: core's two queries, repeats' one, leveling's one; one decide, no Discord call.
    const asked = decideWith(rig, {});
    const clean = await rig.message("what a lovely afternoon", { user: { id: "300000000000000009", name: "Di" } });
    assert.equal(clean.sql.length, 4, clean.sql.join("\n"));
    assert.deepEqual(clean.calls, []);
    assert.equal(asked.length, 1);
    assert.ok(xp("300000000000000009") > 0);
    // "Only log it": kept, logged, and leveling counts it.
    setModeration(rig, IDS.guildA, { logChannel: LOG, caps: "log" });
    const flagged = await rig.message("THIS IS VERY LOUD INDEED", { user: BO });
    assert.equal(deleted(flagged), 0);
    assert.deepEqual(logged(flagged).map(entry => entry.title), ["Automod flagged a message"]);
    assert.match(logged(flagged)[0]!.description, /\[Jump to it\]\(https:\/\/discord\.com\/channels\/100000000000000001\/200000000000000001\/\d+\) \(kept\)/);
    assert.ok(xp(IDS.bo) > 0);
  } finally { rig.close(); }
});

test("the AI check: one decide of the four rules; acts at the line, logs between the lines, lets be below; short messages skip it; a failing decide judges nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { timeoutAt: 0, kickAt: 0 });
  try {
    const asked = decideWith(rig, { toxic: 0.9 });
    const at = await rig.message("you are the worst person here", { user: BO });
    assert.equal(asked.length, 1);
    assert.deepEqual(Object.keys(asked[0]!.questions), ["toxic", "spam", "nsfw", "harassment"]);
    assert.equal(asked[0]!.state, "you are the worst person here");
    assert.equal(deleted(at), 1);
    assert.match(logged(at)[0]!.description, /Automod: toxic language \(toxic 0\.90\)/);
    assert.deepEqual(warnings(rig, IDS.guildA, IDS.bo).map(warning => warning.rule), ["toxic"]);
    decideWith(rig, { toxic: 0.75 });
    const between = await rig.message("you are kind of annoying", { user: BO });
    assert.equal(deleted(between), 0);
    assert.deepEqual(logged(between).map(entry => entry.title), ["Automod flagged a message"]);
    decideWith(rig, { toxic: 0.3, spam: 0.2 });
    const below = await rig.message("you are a bit late today", { user: BO });
    assert.deepEqual([deleted(below), logged(below).length], [0, 0]);
    decideWith(rig, { harassment: 3 });
    assert.match(logged(await rig.message("leave the server, nobody wants you", { user: CY }))[0]!.description, /harassing someone \(harassment 1\.00\)/);
    const none = decideWith(rig, { toxic: 1 });
    await rig.message("ok lol", { user: BO });
    assert.equal(none.length, 0, "too short to judge");
    // Settings move the lines and the action.
    setModeration(rig, IDS.guildA, { logChannel: LOG, aiActAt: 0.8, ai: "delete", timeoutAt: 0, kickAt: 0 });
    decideWith(rig, { nsfw: 0.85 });
    const moved = await rig.message("something rather explicit", { user: CY });
    assert.deepEqual([deleted(moved), logged(moved)[0]!.title], [1, "Automod deleted a message"]);
    rig.decide = async () => { throw new Error("this bot's AI budget is used up for today"); };
    const failing = await rig.message("a perfectly normal message", { user: BO });
    assert.equal(failing.outcome.ok, true, failing.outcome.error);
    assert.ok(failing.logs.some(line => /the AI check failed, so a message wasn't judged: this bot's AI budget is used up/.test(line)));
    assert.equal(deleted(failing), 0);
  } finally { rig.close(); }
});

test("automod lets be the owner, staff, trusted roles, bots and the channels it skips", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { trustedRoles: [IDS.roleA], freeChannels: [IDS.levels] });
  try {
    const invite = "join discord.gg/elsewhere";
    assert.equal(deleted(await rig.message(invite, { user: ADA })), 0, "the owner");
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    assert.equal(deleted(await rig.message(invite, { user: BO })), 0, "a trusted role");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleB] }));
    rig.roles.set(IDS.cy, new Set([IDS.roleB]));
    assert.equal(deleted(await rig.message(invite, { user: CY })), 0, "staff");
    // (Ada, Bo and Cy only: the preview host makes anyone else the event's user the test server's owner.)
    rig.roles.clear();
    const bot = await rig.message(invite, { user: BO, fromBot: true });
    assert.deepEqual([deleted(bot), bot.sql.length], [0, 1], "a bot's: nothing past core's migration check");
    const skipped = await rig.message(invite, { user: BO, channel: IDS.levels });
    assert.deepEqual([deleted(skipped), skipped.sql.length], [0, 2], "a channel automod skips");
    assert.equal(deleted(await rig.message(invite, { user: BO })), 1, "anyone else");
    // The panel says the ladder and where the word list is.
    const opened = await rig.command("settings");
    assert.match(reply(opened), /⚙️ General[\s\S]*Staff roles/);
    const panelId = rig.lastMessageId(opened);
    const panel = await rig.click("core:s:go", { messageId: panelId, values: ["moderation"] });
    assert.match(reply(panel), /⚙️ Moderation[\s\S]*\*\*Strikes\*\*: 3 → timed out for 1h · 5 → kicked \(warnings last 4w 2d\)/);
    assert.ok(components(lastMessage(panel)).some(component => component.customId === "core:s:set:moderation:logChannel"));
    // Every page of its settings is a message Discord takes.
    const pages = Number(/Page 1 of (\d+)/.exec(reply(panel))?.[1]);
    assert.ok(pages >= 2 && pages <= 6, String(pages));
    for (let page = 1; page < pages; page++) {
      const shown = await rig.click(`core:s:go:moderation:${page}`, { messageId: panelId });
      assert.equal(shown.outcome.ok, true, shown.outcome.error);
      assert.match(reply(shown), new RegExp(`Page ${page + 1} of ${pages}`));
    }
    assert.match(reply(rig.runs.at(-1)!), /AI: log at/);
  } finally { rig.close(); }
});

const NOT_ADDED = `this bot isn't added to channel ${LOG} (#mod-log): it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own`;

test("a mod log that can't be posted to breaks nothing: automod still deletes and STOPs; a delete Discord refuses is shown in /settings", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "leveling"], { ai: "off" });
  try {
    rig.refuse.set(LOG, NOT_ADDED);
    const runs: Run[] = [];
    for (const code of ["a", "b", "c", "d"]) runs.push(await rig.message(`discord.gg/${code}`, { user: code < "c" ? BO : CY }));
    for (const run of runs) assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(runs.map(deleted), [1, 1, 1, 1]);
    assert.deepEqual(runs.map(run => calls(run, "send").length), [1, 1, 1, 0], "core.post stops after 3 refusals");
    assert.deepEqual(rig.query("select user_id from leveling_members"), [], "STOP all the same");
    // Discord refuses the delete (no Manage Messages): logged, shown on Moderation's page, and leveling counts it.
    rig.refuse.delete(LOG);
    rig.exec("delete from core_problems");
    refusals.set("deleteMessage", "the bot's Discord app lacks the Manage Messages permission here (in this server, or this channel's permissions deny it)");
    const before = warnings(rig, IDS.guildA, IDS.bo).length;
    const kept = await rig.message("discord.gg/again", { user: BO });
    assert.equal(kept.outcome.ok, true, kept.outcome.error);
    assert.deepEqual(logged(kept).map(entry => entry.title), ["Automod couldn't delete a message"]);
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'moderation'"), [{ purpose: "automod-delete" }]);
    const panel = await rig.command("settings");
    const page = await rig.click("core:s:go", { messageId: rig.lastMessageId(panel), values: ["moderation"] });
    assert.match(reply(page), /⚠️ \*\*automod-delete\*\*[^\n]*Couldn't delete a message in <#200000000000000001>: the bot needs Manage Messages there/);
    assert.equal(warnings(rig, IDS.guildA, IDS.bo).length, before, "no warning for a message still there");
    assert.ok(rig.query<{ xp: number }>("select xp from leveling_members where user_id = ?", IDS.bo)[0]!.xp > 0);
  } finally { rig.close(); }
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("the cheap rules' patterns: scams and lookalikes, invites and allowed sites, whole words with leetspeak, mentions, caps", async () => {
  const rules = await lib("moderation/rules.ts");
  const { share } = await lib("moderation/ai.ts");
  const { ladder, stepFor } = await lib("moderation/strikes.ts");
  for (const scam of ["https://dlscord.com/gift", "https://discord-nitro.ru/x", "https://discordapp.gift/abc", "https://steamcommunlty.com/trade", "https://stearncommunity.ru", "https://steamcommunity.com.ru/id", "https://discord.com@evil-discord-gift.example/x"]) {
    assert.ok(rules.findScam(scam), scam);
  }
  for (const fine of ["https://discord.com/channels/1/2/3", "https://discordbotlist.com/bots/x", "https://cdn.discordapp.com/a.png", "https://steamcommunity.com/id/me", "https://discord.gift/realgift free nitro!", "free nitro tomorrow?"]) {
    assert.equal(rules.findScam(fine), null, fine);
  }
  assert.equal(rules.findScam("Free Discord Nitro for 3 months: https://gift-drop.example/claim"), "free discord nitro");
  assert.equal(rules.findInvite("join https://discord.gg/Camel today", ["discord.gg/camel"]), null);
  assert.equal(rules.findInvite("or discord.com/invite/other", ["discord.gg/camel"]), "discord.com/invite/other");
  assert.equal(rules.findLink("https://m.youtube.com/x and https://evil.example", ["youtube.com"]), "evil.example");
  assert.equal(rules.findLink("https://discord.gg/x", []), null, "invites are the invites rule's");
  const words = ["heck", "free nitro"];
  for (const said of ["HECK", "h3ck", "heeeck!", "hecks", "Ｈéck", "get free-nitro"]) assert.ok(rules.findWord(said, words), said);
  for (const said of ["checkmate", "hecking", "nitro is nice"]) assert.equal(rules.findWord(said, words), null, said);
  assert.equal(rules.countMentions(`<@${IDS.ada}> <@!${IDS.ada}> <@&${IDS.roleA}> @here`), 3);
  assert.equal(rules.capsShare("SHORT"), null);
  assert.equal(rules.capsShare("HELLO THERE friend"), 10 / 16);
  assert.equal(rules.textKey("Buy  my STUFF"), rules.textKey("buy my stuff"));
  assert.equal(share({ type: "score", instructions: "", criteria: ["a", "b", "c", "d"] }, { type: "score", score: 1.5, confidence: 1, probabilities: [] }), 0.5);
  const steps = ladder({ banAt: 0, kickAt: 5, timeoutAt: 3, timeoutFor: 60_000 });
  assert.deepEqual([2, 3, 4, 5, 9].map(count => stepFor(count, steps)?.action ?? null), [null, "timeout", "timeout", "kick", "kick"]);
});
