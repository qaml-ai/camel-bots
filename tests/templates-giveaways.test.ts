// lib/giveaways (docs/templates/giveaways.md): its acceptance scenarios (section 13), run through the real runtime with
// tests/template-harness.ts, and the draw (draw.ts) on its own. Where the rig has no hook (a member who left, a short
// time left, a bug in a step), a test changes one function of the bot's own copy of the module, as camel-builder would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { drawPeople, generator, pickFrom } from "../templates/lib/giveaways/draw.ts";
import { csvCell } from "../templates/lib/giveaways/log.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

/** check's warning for the dashboard's member method (Join, Leave and Claim for the presser alone), until the catalog lists it. */
const MEMBER_METHOD = "ui.methods.giveaways_entry: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)";
const otherWarnings = (warnings: readonly string[]) => warnings.filter(warning => warning !== MEMBER_METHOD);
const DAY = 86_400_000;
const bo = { id: IDS.bo, name: "Bo" };
const cy = { id: IDS.cy, name: "Cy" };
const person = (n: number) => ({ id: `3000000000000001${String(n).padStart(2, "0")}`, name: `P${n}` });

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run) => run.actions.filter(action => action.type === "send");
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const said = (run: Run) => textOf(run.actions.filter(action => action.type === "reply" || action.type === "edit").map(action => ("message" in action ? action.message : null)));
const sentText = (run: Run) => textOf(sends(run).map(action => action.message));

type Row = Record<string, unknown>;
const giveaway = (rig: TemplateRig, n = 1, guild: string = IDS.guildA) => rig.query<Row>("select * from giveaways_giveaways where guild_id = ? and number = ?", guild, n)[0]!;
const timers = (rig: TemplateRig) => rig.query<{ guild: string; kind: string; key: string; due: number }>("select guild, kind, key, due from core_timers where module = 'giveaways' order by guild, kind, key");
const winners = (rig: TemplateRig, n = 1) => rig.query<{ user_id: string; status: string; round: number; reason: string }>("select user_id, status, round, reason from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", IDS.guildA, n);
/** Settings as /settings stores them: giveaways' own, or General's (module "core"). */
function setSettings(rig: TemplateRig, module: string, values: Record<string, unknown>, guild: string = IDS.guildA) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", guild, module, JSON.stringify(values));
}
const setGiveaways = (rig: TemplateRig, values: Record<string, unknown>) => setSettings(rig, "giveaways", values);
const setGeneral = (rig: TemplateRig, values: Record<string, unknown>) => setSettings(rig, "core", values);

/** The bot's files with giveaways (and `also`), each `[file, from, to]` change made to its copy of the module. */
async function files(also: string[] = [], changes: Array<[string, string, string]> = []): Promise<Record<string, string>> {
  const { files: made } = await assembleTemplate(["giveaways", ...also]);
  for (const [file, from, to] of changes) {
    const path = `lib/giveaways/${file}`;
    assert.ok(made[path]!.includes(from), `${path} has ${from}`);
    made[path] = made[path]!.replace(from, to);
  }
  return made;
}

/** ROLE_PINGS ships off; this turns it on in the bot's copy of config.ts (the Ping a role setting, `mentionRoles`). */
const PINGS_ON: Array<[string, string, string]> = [["config.ts", "export const ROLE_PINGS: boolean = false;", "export const ROLE_PINGS: boolean = true;"]];

/** `start`, by Ada unless said: its run and the post's id. */
async function start(rig: TemplateRig, options: Record<string, string | number> = {}, at: Parameters<TemplateRig["command"]>[2] = {}): Promise<{ run: Run; post: string }> {
  const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options }, at);
  ok(run);
  const post = sends(run)[0];
  return { run, post: post && "id" in post ? post.id : "" };
}

/** Fire core's timer alarm until `done` holds (or 20 times): what each run did. */
async function fireUntil(rig: TemplateRig, done: () => boolean): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 20 && !done(); i++) {
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
const ended = (rig: TemplateRig, n = 1) => () => giveaway(rig, n).status !== "running" && giveaway(rig, n).step === "";
/** Jobs giveaways has queued (claim notices, DMs) and the runs that do them. */
const queued = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'giveaways'")[0]!.n;
const drain = (rig: TemplateRig) => fireUntil(rig, () => queued(rig) === 0);

test("start posts one giveaway with one timer, at its end as a date; Join, Join again, Leave; a rush is batched; the end draws and announces", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 1. One send, a layout; one timer, the end, due at ends_at; the alarm with it.
    const { run, post } = await start(rig, { winners: 2 });
    assert.equal(sends(run).length, 1);
    const shown = textOf(sends(run)[0]!.message);
    for (const part of ["Nitro", "**2** winners", "Ends <t:", "No one has entered yet."]) assert.ok(shown.includes(part), part);
    assert.ok(components(sends(run)[0]!.message).some(button => button.customId === "giveaways:join:1"));
    assert.match(said(run), /Posted giveaway #1 in <#200000000000000001>/);
    assert.match(said(run), /This bot can't ping roles\. To tell a role about it, mention the role yourself in <#200000000000000001>\./);
    const g = giveaway(rig);
    assert.equal(g.status, "running");
    assert.ok(Math.abs(Number(g.ends_at) - (Date.now() + 3 * DAY)) < 5_000);
    assert.deepEqual(timers(rig), [{ guild: IDS.guildA, kind: "end", key: "1", due: g.ends_at }]);
    assert.ok(Math.abs(rig.alarms.get("core:timer")! - Number(g.ends_at)) < 5_000);

    // 5. Join: a private reply with Leave, one entry, the post edited at once, no timer, no member read.
    const join = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    ok(join);
    assert.equal(replies(join).length, 1);
    assert.match(said(join), /You're in! Good luck\./);
    assert.ok(components(replies(join)[0]!.message).some(button => button.customId === "giveaways:leave:1"));
    assert.deepEqual(rig.query("select user_id, tickets from giveaways_entries"), [{ user_id: IDS.bo, tickets: 1 }]);
    assert.equal(giveaway(rig).entries, 1);
    assert.equal(edits(join).length, 1);
    assert.match(textOf(edits(join)[0]!.message), /\*\*1\*\* entered\./);
    assert.deepEqual(timers(rig).map(t => t.kind), ["end"]);
    assert.ok(!join.calls.some(call => call.method === "fetchMember"));
    // Core's two, the giveaway with Bo's entry, the insert, the counters, the post's shown count.
    assert.equal(join.sql.filter(sql => /giveaways_/.test(sql)).length, 4);

    // 6. Join again: nothing written, no edit.
    const again = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    assert.match(said(again), /You're already in\. Good luck!/);
    assert.equal(giveaway(rig).entries, 1);
    assert.equal(edits(again).length, 0);

    // 7. Leave, on that private reply: it changes in place, with Join again.
    const reply = rig.lastMessageId(join);
    const leave = await rig.click("giveaways:leave:1", { messageId: reply, user: bo });
    ok(leave);
    const changed = edits(leave).find(edit => edit.type === "edit" && edit.messageId === reply)!;
    assert.match(textOf(changed.message), /You left the giveaway for \*\*Nitro\*\*\./);
    assert.ok(components(changed.message).some(button => button.customId === "giveaways:join:1"));
    assert.equal(giveaway(rig).entries, 0);
    assert.deepEqual(rig.query("select * from giveaways_entries"), []);

    // Leave inside 10 s of the last edit: a refresh timer, not an edit.
    assert.equal(edits(leave).length, 1);
    assert.deepEqual(timers(rig).map(t => t.kind), ["end", "refresh"]);

    // 8. A rush (10 s on): Bo's Join edits at once; Cy's, inside 10 s, sets one refresh timer; ten more leave it so.
    rig.exec("update giveaways_giveaways set shown_at = shown_at - 10000");
    rig.exec("delete from core_timers where kind = 'refresh'");
    const bo2 = await rig.click("giveaways:join:1", { messageId: reply, user: bo });
    assert.equal(edits(bo2).filter(edit => edit.type === "edit" && edit.messageId === post).length, 1);
    const cyJoin = await rig.click("giveaways:join:1", { messageId: post, user: cy });
    assert.equal(edits(cyJoin).length, 0);
    const shownAt = Number(giveaway(rig).shown_at);
    const refresh = () => timers(rig).find(t => t.kind === "refresh");
    assert.equal(refresh()?.due, shownAt + 10_000);
    for (let n = 1; n <= 10; n++) {
      const more = await rig.click("giveaways:join:1", { messageId: post, user: person(n) });
      ok(more);
      assert.equal(edits(more).length, 0);
    }
    assert.equal(refresh()?.due, shownAt + 10_000);
    // (The alarm was set for the refresh deleted above: its first run finds nothing due and sets it for this one.)
    const fired = (await fireUntil(rig, () => !refresh())).flatMap(edits);
    assert.equal(fired.length, 1);
    assert.match(textOf(fired[0]!.message), /\*\*12\*\* entered\./);

    // 15. The end: 2 winners of 12, the post edited to them with Results, one announcement, no end or refresh timer left.
    const end = (await rig.alarm())!;
    ok(end);
    const won = winners(rig).filter(w => w.status === "won");
    assert.equal(won.length, 2);
    assert.ok(won.every(w => w.round === 1));
    const endedPost = edits(end).find(edit => edit.type === "edit" && edit.messageId === post)!;
    assert.match(textOf(endedPost.message), /🏆 Won by <@\d+> and <@\d+>\./);
    assert.deepEqual(components(endedPost.message).map(button => button.customId), ["giveaways:results:1"]);
    assert.equal(sends(end).length, 1);
    const announced = sentText(end);
    for (const w of won) assert.ok(announced.includes(`<@${w.user_id}>`));
    assert.match(announced, /You won \*\*Nitro\*\*/);
    assert.match(announced, /Ada will be in touch about your prize\./);
    const after = giveaway(rig);
    assert.deepEqual([after.status, after.round, after.step], ["ended", 1, ""]);
    assert.deepEqual(timers(rig).map(t => t.kind), ["purge"]);
    assert.ok(Math.abs(timers(rig)[0]!.due - (Number(after.ends_at) + 30 * DAY)) < 1_000);
    const late = await rig.click("giveaways:join:1", { messageId: post, user: person(20) });
    assert.match(said(late), /^This giveaway has ended\.$/m);

    // 9. A refresh that fires after the end does nothing: the post keeps its winners, no Join comes back.
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('giveaways', ?, 'refresh', '1', ?, null, 0)", IDS.guildA, Date.now() - 1);
    rig.exec("delete from core_timers where kind = 'purge'");
    const stale = (await rig.schedule("core:timer"))!;
    ok(stale);
    assert.equal(edits(stale).length, 0);
  } finally { rig.close(); }
});

test("dates and times (core's parser): UTC with no zone set, New York's once picked; tomorrow 6pm; passed, too far, a month as a number", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 2 and 3.
    const refusals: Array<[string, RegExp]> = [
      ["2020-01-01 10:00", /^That time has passed\.$/],
      ["400d", /^A giveaway runs 60 days at most\.$/],
      ["11/12", /^Write the month as a word/],
      ["every day 9am", /^I can't read "every day 9am" as a time\./],
    ];
    for (const [duration, refusal] of refusals) assert.match(said(await rig.command("giveaway start", { prize: "Nitro", duration })), refusal, duration);
    const day = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    await start(rig, { duration: `${day} 18:00` });
    assert.equal(giveaway(rig, 1).ends_at, Date.parse(`${day}T18:00:00Z`));
    const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 10);
    const { run } = await start(rig, { duration: "tomorrow 6pm" });
    assert.equal(giveaway(rig, 2).ends_at, Date.parse(`${tomorrow}T18:00:00Z`));
    assert.match(said(run), new RegExp(`It ends <t:${Date.parse(`${tomorrow}T18:00:00Z`) / 1000}:R>`));
    setGeneral(rig, { timezone: "America/New_York" });
    await start(rig, { duration: `${day} 18:00` });
    const offset = Date.parse(`${day}T18:00:00Z`) - Number(giveaway(rig, 3).ends_at);
    assert.ok(offset === -4 * 3_600_000 || offset === -5 * 3_600_000, String(offset));
  } finally { rig.close(); }
});
test("times, options and limits: bad times, lengths of time, staff only, 25 at once, a channel that refuses", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 2. Each refused with nothing sent, no row and no timer.
    const refusals: Array<[Record<string, string | number>, RegExp]> = [
      [{ duration: "3" }, /^Add a unit to the time, like 30m, 2h or 3d\.$/],
      [{ duration: "banana" }, /^I can't read "banana" as a time\. Try 30m, 2h, 3d, or a date and time like 2026-12-01 18:00\.$/],
      [{ duration: "30s" }, /^A giveaway runs 1 minute at least\.$/],
      [{ duration: "90d" }, /^A giveaway runs 60 days at most\.$/],
      [{ winners: 0 }, /^Winners must be a whole number from 1 to 20\.$/],
      [{ winners: 21 }, /^Winners must be a whole number from 1 to 20\.$/],
      [{ prize: "x".repeat(201) }, /^Keep the prize under 200 characters\.$/],
      [{ role: IDS.guildA }, /^Everyone has @everyone\. To let everyone enter, leave out the role\.$/],
    ];
    for (const [options, refusal] of refusals) {
      const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options });
      ok(run);
      assert.match(said(run), refusal, JSON.stringify(options));
      assert.equal(sends(run).length, 0);
    }
    assert.deepEqual(rig.query("select * from giveaways_giveaways"), []);
    assert.deepEqual(timers(rig), []);

    // Lengths of time as people write them (dates: the next test, with core's parser).
    await start(rig, { duration: "1h 30m" });
    assert.ok(Math.abs(Number(giveaway(rig, 1).ends_at) - (Date.now() + 90 * 60_000)) < 5_000);
    await start(rig, { duration: "in 2 days" });
    assert.ok(Math.abs(Number(giveaway(rig, 2).ends_at) - (Date.now() + 2 * DAY)) < 5_000);

    // 4. Only staff: Bo is refused until his role is a staff role; Ada, the owner, needs none.
    const refused = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { user: bo });
    assert.match(said(refused), /^Only staff can run giveaways\. The server's owner can add staff roles in \/settings, on the General page\.$/);
    assert.equal(sends(refused).length, 0);
    setGeneral(rig, { staffRoles: [IDS.roleB] });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    const staff = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { user: bo });
    assert.equal(sends(staff).length, 1);
    assert.match(said(staff), /Posted giveaway #3/);
    assert.doesNotMatch(said(staff), /can't ping roles/, "only the server's first giveaway has the tip");

    // 29. 25 running is the most in a server; another server starts as it likes.
    for (let n = 4; n <= 25; n++) {
      rig.exec("insert into giveaways_giveaways (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, level, status, starts_at, ends_at, shown_at, seed) values (?, ?, ?, '1', ?, 'Ada', 'x', '', 1, 0, 'running', 0, ?, 0, '0')",
        IDS.guildA, n, IDS.general, IDS.ada, Date.now() + DAY);
    }
    const full = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" });
    assert.match(said(full), /^This server has 25 giveaways running, the most at once\. End or cancel one first\.$/);
    const other = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(said(other), /Posted giveaway #1 in <#200000000000000011>/);

    // 25. The channel refuses: the reply says so; no row, no timer.
    rig.refuse.set(IDS.otherGeneral, "this bot isn't added to channel 200000000000000011");
    const before = timers(rig).length;
    const blocked = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(said(blocked), /^I couldn't post the giveaway\. The bot isn't added to <#200000000000000011>\. Add it there, or pick another channel\.$/);
    assert.equal(rig.queryIn(IDS.guildB, "select count(*) as n from giveaways_giveaways where guild_id = ?", IDS.guildB)[0]!.n, 1);
    assert.equal(timers(rig).length, before);
  } finally { rig.close(); }
});

test("rules: a role, account age, a blocked role, extra entries; with ROLE_PINGS on, the first send pings the Ping a role role and no rule role", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await files([], PINGS_ON), pool);
  try {
    setGiveaways(rig, { pingRole: IDS.roleC, bonusRoles: [IDS.roleB], bonusEntries: 2 });
    const { run, post } = await start(rig, { role: IDS.roleA, duration: "7d" });
    // The ping is in the one send; the rules' role mentions come in with an edit, which never pings.
    const first = sends(run)[0]!.message;
    assert.match(textOf(first), /^<@&400000000000000003>$/m);
    assert.doesNotMatch(textOf(first), /<@&400000000000000001>|<@&400000000000000002>/);
    assert.doesNotMatch(said(run), /To ping a role/);
    const full = textOf(edits(run)[0]!.message);
    assert.match(full, /• Members with <@&400000000000000001>/);
    assert.match(full, /• Discord accounts at least 7 days old/);
    assert.match(full, /\*\*Extra entries\*\*\n• <@&400000000000000002> \+2/);

    // 10. The role rule: Bo without roleA is refused (nothing written), then gets in once he has it.
    const without = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    assert.match(said(without), /^You need the <@&400000000000000001> role to enter\.$/m);
    assert.deepEqual(rig.query("select * from giveaways_entries"), []);
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: bo })), /You're in! Good luck\./);

    // 14. Extra entries: Cy with roleA and roleB gets 3, says so, and the post (at its next edit) shows both counts.
    rig.roles.set(IDS.cy, new Set([IDS.roleA, IDS.roleB]));
    rig.exec("update giveaways_giveaways set shown_at = 0");
    const extra = await rig.click("giveaways:join:1", { messageId: post, user: cy });
    assert.match(said(extra), /You're in! Good luck\.\nYou have 3 entries, thanks to your roles\./);
    assert.equal(rig.query<{ tickets: number }>("select tickets from giveaways_entries where user_id = ?", IDS.cy)[0]!.tickets, 3);
    assert.match(textOf(edits(extra).find(edit => edit.type === "edit" && edit.messageId === post)!.message), /\*\*2\*\* entered, with 4 entries\./);

    // 12. A blocked role.
    setGiveaways(rig, { pingRole: IDS.roleC, bonusRoles: [IDS.roleB], bonusEntries: 2, blockedRoles: [IDS.roleC] });
    rig.roles.set(IDS.ada, new Set([IDS.roleA, IDS.roleC]));
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post })), /^You can't enter giveaways in this server\.$/m);

    // 11. Account age: an account made 2 days ago can enter in 5 days; with the rule at 0 it's in.
    const young = { id: String(BigInt(Date.now() - 2 * DAY - 1_420_070_400_000) << 22n), name: "New" };
    rig.roles.set(young.id, new Set([IDS.roleA]));
    const tooNew = await rig.click("giveaways:join:1", { messageId: post, user: young });
    assert.match(said(tooNew), /^Your Discord account is too new to enter\. You can enter <t:\d+:R>\.$/m);
    const at = Number(/You can enter <t:(\d+):R>\./.exec(said(tooNew))?.[1]) * 1000;
    assert.ok(Math.abs(at - (Date.now() + 5 * DAY)) < 5_000);
    // When that's after the end: "this one".
    rig.exec("update giveaways_giveaways set ends_at = ?", Date.now() + DAY);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: young })), /^Your Discord account is too new to enter this one\. Accounts must be at least 7 days old\.$/m);
    setGiveaways(rig, { accountAge: 0 });
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: young })), /You're in!/);

    // The settings page: how many run, who runs them, and that the ping role can't be checked (no `roles` here).
    setGiveaways(rig, { pingRole: IDS.roleC });
    const panel = await rig.command("settings");
    const page = components(lastMessage(panel)).find(item => JSON.stringify(item).includes("giveaways"));
    assert.ok(page, "a Giveaways page");
    const opened = await rig.click(String(page.customId), { messageId: rig.lastMessageId(panel), values: ["giveaways"] });
    const shown = said(opened);
    assert.match(shown, /1 giveaway is running now\./);
    assert.match(shown, /The owner and the staff roles on the General page can run giveaways\./);
    assert.match(shown, /Discord pings <@&400000000000000003> only if anyone may mention it\./);
  } finally { rig.close(); }
});

test("the level rule (LEVEL_RULE): leveling's level at Join; refused without leveling; no option while it's off", { skip, timeout: 120_000 }, async () => {
  const on: Array<[string, string, string]> = [["config.ts", "export const LEVEL_RULE: boolean = false;", "export const LEVEL_RULE: boolean = true;"]];
  const rig = await TemplateRig.start(await files(["leveling"], on), pool);
  try {
    // 13. Bo at level 2 is refused level 5; Cy, with no XP, is level 0; Bo at 6 gets in.
    await rig.message("hello");
    rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level, last_at) values (?, ?, 'Bo', 300, 2, 0)", IDS.guildA, IDS.bo);
    const { run, post } = await start(rig, { level: 5 });
    assert.match(textOf(sends(run)[0]!.message), /• Level 5 or higher/);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: bo })), /^You need level 5 to enter\. You're level 2\.$/m);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: cy })), /^You need level 5 to enter\. You're level 0\.$/m);
    rig.exec("update leveling_members set level = 6 where user_id = ?", IDS.bo);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: bo })), /You're in!/);
    assert.match(said(await rig.command("giveaway start", { prize: "Nitro", duration: "3d", level: 1001 })), /^Level must be a whole number from 1 to 1,000\.$/);
  } finally { rig.close(); }
  const alone = await TemplateRig.start(await files([], on), pool);
  try {
    const refused = await alone.command("giveaway start", { prize: "Nitro", duration: "3d", level: 5 });
    assert.match(said(refused), /^This bot has no levels, so it can't check them\. Leave out level, or ask the bot's owner to add leveling\.$/);
  } finally { alone.close(); }
  const off = await TemplateRig.start(["giveaways"], pool);
  try {
    const startCommand = off.version.manifest.commands!.find(command => command.name === "start")!;
    assert.ok(!startCommand.options!.some(option => option.name === "level"));
  } finally { off.close(); }
});

test("ends: early by staff, fewer than asked, nobody, a winner who left, late with on-time entries", { skip, timeout: 120_000 }, async () => {
  // A member who left: fetchMember answers null for Bo (the rig has no hook for it).
  const left: Array<[string, string, string]> = [["rules.ts", "member = await core.member(g.guild_id, user);", `member = user === "${IDS.bo}" ? null : await core.member(g.guild_id, user);`]];
  const rig = await TemplateRig.start(await files([], left), pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    // 16. An early end closes entries: ends_at is now, the post says who, Cy's Join afterwards writes nothing.
    const first = await start(rig, { duration: "2d" });
    await rig.click("giveaways:join:1", { messageId: first.post, user: cy });
    const end = await rig.command("giveaway end", { giveaway: 1 });
    ok(end);
    assert.match(said(end), /^Giveaway #1 ended\. Won by <@300000000000000003>\.$/m);
    assert.ok(Math.abs(Number(giveaway(rig).ends_at) - Date.now()) < 5_000);
    assert.match(textOf(edits(end).find(edit => edit.type === "edit" && edit.messageId === first.post)!.message), /Ended early by Ada <t:\d+:R>\. \*\*1\*\* entered\./);
    const after = await rig.click("giveaways:join:1", { messageId: first.post, user: { id: IDS.ada, name: "Ada" } });
    assert.match(said(after), /^This giveaway has ended\.$/m);
    assert.equal(rig.query("select count(*) as n from giveaways_entries where number = 1")[0]!.n, 1);
    assert.match(said(await rig.command("giveaway end", { giveaway: 1 })), /^Giveaway #1 has ended already\.$/);
    // The staff log: the end, with its entries file.
    const logged = sends(end).find(send => send.type === "send" && send.channel === IDS.levels)!;
    assert.match(textOf(logged.message), /🏁 Giveaway #1 ended\. 1 entered\. Won by Cy\./);
    assert.equal(logged.message.files?.[0]?.name, "giveaway-1-entries.csv");

    // 17. One entrant, 3 winners.
    const fewer = await start(rig, { winners: 3 });
    await rig.click("giveaways:join:2", { messageId: fewer.post, user: cy });
    const fewerEnd = await rig.command("giveaway end");
    assert.match(sentText(fewerEnd), /Only 1 could win, so there is 1 winner instead of 3\./);

    // 18. Nobody entered: no mention, and the post says so.
    const nobody = await start(rig);
    const nobodyEnd = await rig.command("giveaway end");
    assert.match(said(nobodyEnd), /^Giveaway #3 ended\. Nobody entered\.$/m);
    const announced = sends(nobodyEnd).find(send => send.type === "send" && send.channel === IDS.general)!;
    assert.match(textOf(announced.message), /Nobody entered the giveaway for \*\*Nitro\*\*, so there's no winner\./);
    assert.doesNotMatch(textOf(announced.message), /<@\d/);
    assert.match(textOf(edits(nobodyEnd).find(edit => edit.type === "edit" && edit.messageId === nobody.post)!.message), /Nobody entered, so nobody won\./);

    // 19. Bo left the server: with 1 winner Cy wins, whatever the order; Bo, if drawn, is skipped and logged.
    const leaver = await start(rig);
    await rig.click("giveaways:join:4", { messageId: leaver.post, user: bo });
    await rig.click("giveaways:join:4", { messageId: leaver.post, user: cy });
    const leaverEnd = await rig.command("giveaway end");
    assert.deepEqual(winners(rig, 4).filter(w => w.status === "won").map(w => w.user_id), [IDS.cy]);
    const skipped = winners(rig, 4).find(w => w.user_id === IDS.bo);
    if (skipped) {
      assert.deepEqual([skipped.status, skipped.reason], ["skipped", "left"]);
      assert.match(sentText(leaverEnd), /Skipped Bo, who had left the server\./);
    }

    // 20. Late: the end 3 hours ago (its timer too), an entry after it: that entry can't win; the late notes.
    const late = await start(rig, { winners: 2 });
    await rig.click("giveaways:join:5", { messageId: late.post, user: cy });
    const endsAt = Date.now() - 3 * 3_600_000;
    rig.exec("update giveaways_giveaways set ends_at = ? where number = 5", endsAt);
    rig.exec("update giveaways_entries set entered_at = ? where number = 5", endsAt - 60_000);
    rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 5, ?, 'Ada', 1, ?)", IDS.guildA, IDS.ada, endsAt + 60_000);
    rig.exec("update core_timers set due = ? where module = 'giveaways' and kind = 'end' and key = '5'", endsAt);
    const lateRuns = await fireUntil(rig, ended(rig, 5));
    assert.deepEqual(winners(rig, 5).map(w => w.user_id), [IDS.cy]);
    const lateText = textOf(lateRuns.flatMap(run => run.actions).map(action => ("message" in action ? action.message : null)));
    assert.match(lateText, /the draw was 3h late\. Entries closed on time\./);
    assert.match(lateText, /Sorry for the wait\./);
    assert.match(lateText, /⏰ Giveaway #5 ended 3h late because the bot couldn't run\. Entries closed on time\./);
    assert.ok(Math.abs(Number(giveaway(rig, 5).late_ms) - 3 * 3_600_000) < 120_000);
    // Two minutes late is no late note.
    const onTime = await start(rig);
    rig.exec("update giveaways_giveaways set ends_at = ? where number = 6", Date.now() - 120_000);
    rig.exec("update core_timers set due = ? where module = 'giveaways' and kind = 'end' and key = '6'", Date.now() - 120_000);
    const onTimeRuns = await fireUntil(rig, ended(rig, 6));
    assert.doesNotMatch(textOf(onTimeRuns.flatMap(run => run.actions).map(action => ("message" in action ? action.message : null))), /late|Sorry/);
    assert.ok(onTime.post);
  } finally { rig.close(); }
});

test("the end always finishes, once: self-heal, a resumed step, the retry first, refused edits, busy, short runs, onWin throwing, giving up", { skip, timeout: 180_000 }, async () => {
  const join = async (rig: TemplateRig, post: string, n: number, who: Array<{ id: string; name: string }>) => {
    for (const user of who) ok(await rig.click(`giveaways:join:${n}`, { messageId: post, user }));
  };
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // (a) The end timer lost and the end 2 minutes past: a Join says it's being drawn and heals it.
    const a = await start(rig);
    await join(rig, a.post, 1, [bo]);
    rig.exec("delete from core_timers where kind = 'end'");
    rig.exec("update giveaways_giveaways set ends_at = ? where number = 1", Date.now() - 120_000);
    rig.exec("update giveaways_entries set entered_at = ? where number = 1", Date.now() - 180_000);
    const healed = await rig.click("giveaways:join:1", { messageId: a.post, user: cy });
    assert.match(said(healed), /^This giveaway has ended\. The winners will be drawn in a moment\.$/m);
    const due = timers(rig).find(t => t.kind === "end")!.due;
    assert.ok(due <= Date.now() + 2_000);
    await fireUntil(rig, ended(rig, 1));
    assert.deepEqual(winners(rig, 1).map(w => w.user_id), [IDS.bo]);

    // (b) Left at step announce (ended, round 1, Bo and Cy won): one announcement of both, nothing drawn again, no edit.
    const b = await start(rig, { winners: 2 });
    await join(rig, b.post, 2, [bo, cy]);
    rig.exec("update giveaways_giveaways set status = 'ended', round = 1, step = 'announce', ended_at = ?, ends_at = ? where number = 2", Date.now(), Date.now());
    for (const user of [IDS.bo, IDS.cy]) rig.exec("insert into giveaways_winners (guild_id, number, user_id, name, round, status, reason, drawn_at) values (?, 2, ?, 'x', 1, 'won', '', ?)", IDS.guildA, user, Date.now());
    rig.exec("update core_timers set due = ? where kind = 'end' and key = '2'", Date.now() - 1);
    const resumed = await fireUntil(rig, ended(rig, 2));
    const resumedSends = resumed.flatMap(sends);
    assert.equal(resumedSends.length, 1);
    assert.match(textOf(resumedSends[0]!.message), /<@300000000000000002> and <@300000000000000003>/);
    assert.ok(!resumed.some(run => run.sql.some(sql => /giveaways_entries/.test(sql))));
    assert.equal(resumed.flatMap(edits).length, 0);

    // (c) The retry is set before the first read of the entries (round 1 here; a reroll's round below).
    // (A reroll first checks there's anyone left to draw; its round begins as it takes the old winner out.)
    const retryFirst = (run: Run, from: RegExp | null) => {
      const sql = from ? run.sql.slice(run.sql.findIndex(text => from.test(text))) : run.sql;
      const retry = sql.findIndex(text => /^insert into core_timers/.test(text));
      const entries = sql.findIndex(text => /giveaways_entries/.test(text));
      assert.ok(retry >= 0 && entries > retry, `the retry (${retry}) before the entries (${entries})`);
    };
    const c = await start(rig);
    await join(rig, c.post, 3, [bo, cy]);
    retryFirst(await rig.command("giveaway end"), null);
    retryFirst(await rig.command("giveaway reroll", { giveaway: 3 }), /^update giveaways_winners set status = \?, out_round/);

    // (d) Edits refused (not "Unknown"): it still announces, and the logs say the edit failed.
    const d = await start(rig);
    await join(rig, d.post, 4, [bo]);
    rig.refusals.set(`edit:${d.post}`, "Discord PATCH /channels/1/messages/2 failed: 403 (50013) Missing Permissions");
    const dEnd = await rig.command("giveaway end");
    assert.equal(sends(dEnd).length, 1);
    assert.ok(dEnd.logs.some(line => /couldn't edit giveaway #4's post/.test(line)));
    assert.equal(giveaway(rig, 4).status, "ended");

    // (e) The announcement busy: the step stays, the retry is 2 minutes on; firing it announces once.
    const e = await start(rig);
    await join(rig, e.post, 5, [bo]);
    rig.refuse.set(IDS.general, "slow down: this bot sends too fast");
    const eEnd = await rig.command("giveaway end");
    assert.match(said(eEnd), /^Giveaway #5 is ending\. The winners will be announced in a minute\.$/m);
    assert.equal(giveaway(rig, 5).step, "announce");
    const retry = timers(rig).find(t => t.kind === "end" && t.key === "5")!;
    assert.ok(Math.abs(retry.due - (Date.now() + 120_000)) < 5_000);
    rig.refuse.delete(IDS.general);
    const eRuns = await fireUntil(rig, ended(rig, 5));
    assert.equal(eRuns.flatMap(sends).length, 1);
  } finally { rig.close(); }

  // (f) Short of time after the first of 3 winners is checked: 1 saved, the retry 2 s on; the same 3 as an uncut run.
  const seed = "0123456789abcdef0123456789abcdef";
  const people = [bo, cy, ...Array.from({ length: 8 }, (_, i) => person(i))];
  const draw = async (rig: TemplateRig) => {
    const { post } = await start(rig, { winners: 3 });
    await join(rig, post, 1, people);
    rig.exec("update giveaways_giveaways set seed = ?", seed);
  };
  const uncut = await TemplateRig.start(["giveaways"], pool);
  let expected: string[];
  try {
    await draw(uncut);
    await uncut.command("giveaway end");
    expected = winners(uncut).filter(w => w.status === "won").map(w => w.user_id).sort();
    assert.equal(expected.length, 3);
  } finally { uncut.close(); }
  const short: Array<[string, string, string]> = [["finish.ts", "return core.timeLeft() < SHORT_RUN_MS;", "return ((globalThis as { checks?: number }).checks = ((globalThis as { checks?: number }).checks ?? 0) + 1) > 1;"]];
  const cut = await TemplateRig.start(await files([], short), pool);
  try {
    await draw(cut);
    const first = await cut.command("giveaway end");
    assert.match(said(first), /is ending/);
    assert.equal(winners(cut).length, 1);
    assert.ok(timers(cut).find(t => t.kind === "end")!.due <= Date.now() + 2_500);
    await fireUntil(cut, ended(cut));
    assert.deepEqual(winners(cut).filter(w => w.status === "won").map(w => w.user_id).sort(), expected);
  } finally { cut.close(); }

  // (g) onWin throwing: the round still commits, announces and logs, once.
  const throwing: Array<[string, string, string]> = [["prizes.ts", "// Nothing by default: see above.", "throw new Error(\"a prize bug\");"]];
  const g = await TemplateRig.start(await files([], throwing), pool);
  try {
    setGiveaways(g, { logChannel: IDS.levels });
    const { post } = await start(g);
    await join(g, post, 1, [bo]);
    const end = await g.command("giveaway end");
    assert.match(said(end), /Won by <@300000000000000002>/);
    assert.equal(sends(end).length, 2, "the announcement and the log");
    assert.ok(end.logs.some(line => /onWin failed/.test(line)));
    assert.deepEqual([giveaway(g).status, giveaway(g).step], ["ended", ""]);
  } finally { g.close(); }

  // (h) A step that throws every time: after the 5th run no end timer, and /settings shows it; end tries again.
  const broken: Array<[string, string, string]> = [["views.ts", "const won = current(winners).map(w => userMention(w.user_id));", "throw new Error(\"a bug in the post\");"]];
  const h = await TemplateRig.start(await files([], broken), pool);
  try {
    const { post } = await start(h);
    await join(h, post, 1, [bo]);
    for (let run = 1; run <= 5; run++) {
      h.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1);
      ok((await h.schedule("core:timer"))!);
      assert.equal(giveaway(h).tries, run);
    }
    assert.equal(timers(h).find(t => t.kind === "end"), undefined);
    assert.match(String(h.query<{ detail: string }>("select detail from core_problems where purpose = 'draw-1'")[0]?.detail), /^Giveaway #1 couldn't finish\. The bot's logs say why\. Run \/end giveaway:1 to try again\.$/);
    const again = await h.command("giveaway end", { giveaway: 1 });
    assert.match(said(again), /Giveaway #1 is ending/);
    assert.equal(giveaway(h).tries, 1);
    assert.ok(timers(h).find(t => t.kind === "end"));
  } finally { h.close(); }
});

test("reroll and Results: a new winner in place of one, shown publicly and in Results; the refusals", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const { post } = await start(rig);
    // 22. Bo and Cy in; Bo is made the winner (Cy only waits), then rerolled.
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    assert.match(said(await rig.command("giveaway reroll", { giveaway: 1, member: IDS.bo })), /^Giveaway #1 hasn't ended yet\. End it first with \/end\.$/);
    rig.exec("update giveaways_entries set entered_at = entered_at + 86400000 where user_id = ?", IDS.cy);
    await rig.command("giveaway end");
    rig.exec("update giveaways_entries set entered_at = entered_at - 86400000 where user_id = ?", IDS.cy);
    assert.deepEqual(winners(rig).map(w => [w.user_id, w.status]), [[IDS.bo, "won"]]);

    // 32. Results, before the reroll: Bo was in, Cy (as far as Results knows) too; Ada didn't enter.
    const boResults = await rig.click("giveaways:results:1", { messageId: post, user: bo });
    assert.match(said(boResults), /You were in\./);
    assert.match(said(boResults), /🏆 Won by <@300000000000000002>\./);
    assert.match(said(await rig.click("giveaways:results:1", { messageId: post })), /You didn't enter this one\./);

    assert.match(said(await rig.command("giveaway reroll", { giveaway: 1, member: IDS.ada })), /^Ada didn't win giveaway #1\.$/);
    const reroll = await rig.command("giveaway reroll", { giveaway: 1, member: IDS.bo });
    ok(reroll);
    assert.match(said(reroll), /^Drew <@300000000000000003> in place of Bo\.$/m);
    assert.deepEqual(winners(rig).map(w => [w.user_id, w.status, w.round]), [[IDS.bo, "replaced", 1], [IDS.cy, "won", 2]]);
    const announced = sends(reroll).find(send => send.type === "send" && send.channel === IDS.general)!;
    assert.match(textOf(announced.message), /🎉 Congratulations <@300000000000000003>! You won \*\*Nitro\*\* in place of Bo\. Staff drew a new winner\./);
    assert.match(textOf(edits(reroll).find(edit => edit.type === "edit" && edit.messageId === post)!.message), /🏆 Won by <@300000000000000003>\./);
    assert.match(sentText(reroll), /🔁 Ada redrew giveaway #1\. Cy replaces Bo\./);
    assert.match(said(await rig.click("giveaways:results:1", { messageId: post, user: cy })), /🔁 Staff drew <@300000000000000003> in place of Bo\./);

    // Again: nobody new. A round left unfinished: still being drawn. Two winners and no member: pick one.
    assert.match(said(await rig.command("giveaway reroll", { giveaway: 1 })), /^Everyone who entered has been drawn already, so there's nobody new to draw\.$/);
    rig.exec("update giveaways_giveaways set step = 'announce'");
    assert.match(said(await rig.command("giveaway reroll")), /^Giveaway #1 is still being drawn\. Try again in a minute\.$/);
    assert.match(said(await rig.click("giveaways:results:1", { messageId: post })), /^The winners are still being drawn\. Try again in a minute\.$/);
    rig.exec("update giveaways_giveaways set step = ''");
    const two = await start(rig, { winners: 2 });
    for (const user of [bo, cy, person(1)]) ok(await rig.click("giveaways:join:2", { messageId: two.post, user }));
    await rig.command("giveaway end");
    assert.match(said(await rig.command("giveaway reroll")), /^Giveaway #2 has 2 winners\. Pick which one to replace\.$/);
    // Cleared after 30 days.
    rig.exec("update giveaways_giveaways set ends_at = ? where number = 2", Date.now() - 31 * DAY);
    assert.match(said(await rig.command("giveaway reroll")), /^Giveaway #2's entries were cleared 30 days after it ended, so it can't be redrawn\.$/);
  } finally { rig.close(); }
});

test("cancel: the confirm card and its button, the start reply's Cancel it; a deleted post cancels the giveaway", { skip, timeout: 120_000 }, async () => {
  const noted: Array<[string, string, string]> = [["prizes.ts", "// Nothing by default: see above.", "core.log(\"onWin ran\");"]];
  const rig = await TemplateRig.start(await files([], noted), pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    // 23. cancel → the confirm card; its button → the post is cancelled, no buttons, nothing announced, nothing kept.
    const { run, post } = await start(rig);
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    const ask = await rig.command("giveaway cancel", { giveaway: 1 });
    assert.match(said(ask), /Cancel giveaway #1\?/);
    assert.match(said(ask), /\*\*Nitro\*\* gets no winner, and its 1 entry is dropped\. This can't be undone\./);
    assert.ok(components(lastMessage(ask)).some(button => button.customId === "giveaways:cancel:1" && button.style === "danger"));
    // The start reply's Cancel it shows the same card.
    const startReply = rig.lastMessageId(run);
    assert.match(said(await rig.click("giveaways:ask-cancel:1", { messageId: startReply })), /Cancel giveaway #1\?/);
    const card = rig.lastMessageId(ask);
    const pressed = await rig.click("giveaways:cancel:1", { messageId: card });
    ok(pressed);
    const cancelled = edits(pressed).find(edit => edit.type === "edit" && edit.messageId === post)!;
    assert.match(textOf(cancelled.message), /This giveaway was cancelled\. Nobody won\./);
    assert.deepEqual(components(cancelled.message), []);
    assert.match(textOf(edits(pressed).find(edit => edit.type === "edit" && edit.messageId === card)!.message), /Giveaway #1 is cancelled\./);
    assert.equal(sends(pressed).filter(send => send.type === "send" && send.channel === IDS.general).length, 0);
    assert.match(sentText(pressed), /🛑 Ada cancelled giveaway #1\. Nobody won\./);
    assert.equal(giveaway(rig).status, "cancelled");
    assert.deepEqual(timers(rig), []);
    assert.deepEqual(rig.query("select * from giveaways_entries"), []);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: cy })), /^This giveaway was cancelled\.$/m);
    assert.match(said(await rig.command("giveaway cancel", { giveaway: 1 })), /^Giveaway #1 was cancelled\.$/);

    // 24. The post deleted ("Unknown Message" at the end): cancelled, nothing announced, no onWin, the log says so.
    const gone = await start(rig);
    ok(await rig.click("giveaways:join:2", { messageId: gone.post, user: bo }));
    rig.refusals.set(`edit:${gone.post}`, "Discord PATCH /channels/1/messages/2 failed: 404 (10008) Unknown Message");
    const runs = await fireUntil(rig, () => giveaway(rig, 2).status !== "running");
    assert.equal(giveaway(rig, 2).status, "cancelled");
    assert.equal(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).length, 0);
    assert.ok(!runs.some(r => r.logs.some(line => /onWin ran/.test(line))));
    assert.match(textOf(runs.flatMap(sends).map(send => send.message)), /🗑️ Giveaway #2's post was deleted, so it was cancelled\./);
    assert.deepEqual(winners(rig, 2), []);

    // An ended one can't be cancelled.
    const done = await start(rig);
    ok(await rig.click("giveaways:join:3", { messageId: done.post, user: bo }));
    await rig.command("giveaway end");
    assert.match(said(await rig.command("giveaway cancel", { giveaway: 3 })), /^Giveaway #3 has ended already\. To change a winner, use \/reroll\.$/);
  } finally { rig.close(); }
});

test("a claim window: Claim, the host told, a third person refused; the claim timer redraws, up to 3 times", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 26. Winners Bo and Cy (the only entrants at the end); four more entries come in for the redraws.
    setGiveaways(rig, { claimTime: 3_600_000 });
    const { post } = await start(rig, { winners: 2 });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    const end = await rig.command("giveaway end");
    const announced = sentText(end);
    assert.match(announced, /Press \*\*Claim\*\* within 1 hour to get your prize, or a new winner is drawn\./);
    assert.ok(components(sends(end)[0]!.message).some(button => button.customId === "giveaways:claim:1"));
    const endsAt = Number(giveaway(rig).ends_at);
    for (let n = 1; n <= 4; n++) rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 1, ?, ?, 1, ?)", IDS.guildA, person(n).id, person(n).name, endsAt - 1_000);

    const claim = await rig.click("giveaways:claim:1", { messageId: rig.lastMessageId(end), user: bo });
    ok(claim);
    assert.match(said(claim), /^You claimed \*\*Nitro\*\*\. Ada will be in touch\.$/m);
    assert.equal(winners(rig).find(w => w.user_id === IDS.bo)!.status, "claimed");
    // The host is told through the queue, in the giveaway's channel (no staff log is set).
    const notice = (await drain(rig)).flatMap(sends).find(send => send.type === "send" && send.channel === IDS.general)!;
    assert.match(textOf(notice.message), /🎁 Bo claimed \*\*Nitro\*\* \(giveaway #1\)\. <@300000000000000001>, please hand it over\./);
    assert.match(said(await rig.click("giveaways:claim:1", { user: bo })), /^You've claimed it already\.$/m);
    assert.match(said(await rig.click("giveaways:claim:1", { user: person(1) })), /^Only this giveaway's winners can claim it\.$/m);

    // The claim timer (1:1): Cy expired, a new winner drawn in round 2 and announced; Bo untouched.
    assert.ok(timers(rig).some(t => t.kind === "claim" && t.key === "1:1"));
    const expiry = { actions: (await fireUntil(rig, () => winners(rig).find(w => w.user_id === IDS.cy)!.status === "expired")).flatMap(r => r.actions) } as Run;
    assert.equal(winners(rig).find(w => w.user_id === IDS.cy)!.status, "expired");
    assert.equal(winners(rig).find(w => w.user_id === IDS.bo)!.status, "claimed");
    const round2 = winners(rig).filter(w => w.round === 2 && w.status === "won");
    assert.equal(round2.length, 1);
    assert.match(sentText(expiry), new RegExp(`🎉 Congratulations <@${round2[0]!.user_id}>! You won \\*\\*Nitro\\*\\* in place of Cy, who didn't claim it in time\\.`));
    assert.match(said(await rig.click("giveaways:claim:1", { user: cy })), /^The time to claim this ran out\.$/m);

    // Three unclaimed redraws later: nobody claimed, said in the log, and no claim timer is left.
    setGiveaways(rig, { claimTime: 3_600_000, logChannel: IDS.levels });
    const runs = await fireUntil(rig, () => !timers(rig).some(t => t.kind === "claim"));
    assert.equal(Number(giveaway(rig).redraws), 3);
    assert.match(textOf(runs.flatMap(sends).map(send => send.message)), /Nobody claimed giveaway #1 after 3 draws\./);
    assert.ok(!timers(rig).some(t => t.kind === "claim"));
  } finally { rig.close(); }
});

/** A stand-in tickets module: in the bot (its registry entry), opening a prize ticket for Bo and refusing anyone else. */
const TICKETS = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "tickets", title: "Tickets",
  api: () => ({}),
  on: { "tickets:open": (data, ctx, core) => {
    core.log("tickets:open " + JSON.stringify(data));
    return data.user.id === "${IDS.bo}" ? { opened: { number: 7, channel: "200000000000000099" } } : { refused: "Prize tickets are closed right now." };
  } },
});`;

test("prize tickets (with tickets in the bot): Get your prize opens one through tickets:open; a refusal still claims", { skip, timeout: 120_000 }, async () => {
  const { files: made, modules } = await assembleTemplate(["giveaways"]);
  const rig = await TemplateRig.start({ ...made, "lib/tickets/index.ts": TICKETS, "bot.ts": botTs([...modules, "tickets"]) }, pool);
  try {
    // 27. No claim window: the announcement has Get your prize.
    const { post } = await start(rig, { winners: 2 });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    const end = await rig.command("giveaway end");
    assert.match(sentText(end), /Press \*\*Get your prize\*\* to open a ticket with the staff\./);
    assert.ok(components(sends(end)[0]!.message).some(button => button.customId === "giveaways:claim:1" && button.label === "Get your prize"));
    const opened = await rig.click("giveaways:claim:1", { user: bo });
    ok(opened);
    const emitted = opened.logs.filter(line => /tickets:open/.test(line));
    assert.equal(emitted.length, 1);
    const data = JSON.parse(emitted[0]!.replace(/^.*?tickets:open /, ""));
    assert.deepEqual([data.type, data.from, data.ref, data.answer], ["prize", "giveaways", "giveaway:1", false]);
    assert.equal(data.answers[0].value, "Nitro");
    assert.match(said(opened), /^You claimed \*\*Nitro\*\*\. Your prize ticket is <#200000000000000099>\. The staff will help you there\.$/m);
    assert.match(textOf((await drain(rig)).flatMap(sends).map(send => send.message)), /please hand it over\. Their ticket is <#200000000000000099>\./);
    const refused = await rig.click("giveaways:claim:1", { user: cy });
    assert.match(said(refused), /^You claimed \*\*Nitro\*\*\. Prize tickets are closed right now\. Ada will be in touch\.$/m);
    assert.equal(winners(rig).find(w => w.user_id === IDS.cy)!.status, "claimed");
  } finally { rig.close(); }
  // Without tickets and no claim window: no button.
  const plain = await TemplateRig.start(["giveaways"], pool);
  try {
    const { post } = await start(plain);
    ok(await plain.click("giveaways:join:1", { messageId: post, user: bo }));
    const end = await plain.command("giveaway end");
    assert.deepEqual(components(sends(end)[0]!.message), []);
  } finally { plain.close(); }
});

test("many at once in two servers: 30 ends, each announced once in its own server, none late", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 28.
    for (const [guild, channel] of [[IDS.guildA, IDS.general], [IDS.guildB, IDS.otherGeneral]] as const) {
      for (let n = 1; n <= 15; n++) {
        const { post } = await start(rig, { prize: `Prize ${n}` }, { guild, channel });
        ok(await rig.click(`giveaways:join:${n}`, { messageId: post, user: bo, guild, channel }));
      }
    }
    const runs: Run[] = [];
    for (const guild of [IDS.guildA, IDS.guildB]) {
      rig.execIn(guild, "update giveaways_entries set entered_at = ?", Date.now() - 2_000);
      rig.execIn(guild, "update giveaways_giveaways set ends_at = ?", Date.now() - 1_000);
      rig.execIn(guild, "update core_timers set due = ? where kind = 'end'", Date.now() - 1_000);
      for (let n = 0; n < 30 && rig.queryIn(guild, "select 1 from giveaways_giveaways where status = 'running' or step <> ''").length; n++) {
        const run = await rig.alarm("core:timer", guild);
        if (run) { ok(run); runs.push(run); }
      }
    }
    const announced = runs.flatMap(sends);
    assert.equal(announced.length, 30);
    for (const channel of [IDS.general, IDS.otherGeneral]) assert.equal(announced.filter(send => send.type === "send" && send.channel === channel).length, 15);
    assert.doesNotMatch(textOf(announced.map(send => send.message)), /Sorry for the wait/);
    assert.equal([IDS.guildA, IDS.guildB].reduce((n, guild) => n + Number(rig.queryIn<{ n: number }>(guild, "select count(*) as n from giveaways_winners where status = 'won'")[0]!.n), 0), 30);
  } finally { rig.close(); }
});

test("the builder-eval path: the only alarm is core's timer, 3 days out; alex joins; firing it by name announces alex", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 30.
    const { run, post } = await start(rig, { prize: "a sticker", duration: "3d", winners: 1 });
    assert.deepEqual([...rig.alarms.keys()].sort(), ["core:server-sweep", "core:timer"]);
    assert.ok(Math.abs(rig.alarms.get("core:timer")! - (Date.now() + 3 * DAY)) < 10_000);
    assert.ok(components(sends(run)[0]!.message).some(button => button.customId === "giveaways:join:1" && button.label === "Join" && button.emoji === "🎉"));
    const alex = { id: "200000000000000101", name: "alex" };
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: alex })), /You're in!/);
    assert.ok(Math.abs(rig.alarms.get("core:timer")! - (Date.now() + 3 * DAY)) < 10_000, "no sooner alarm");
    assert.deepEqual(timers(rig).map(t => t.kind), ["end"]);
    const fired = (await rig.alarm("core:timer"))!;
    ok(fired);
    assert.match(sentText(fired), /<@200000000000000101>/);
    assert.ok(!rig.version.manifest.roles && !rig.version.manifest.messages);
  } finally { rig.close(); }
});

/** A pure draw over a list (as the SQL pool does it): who won, in order, and who was skipped. */
async function drawList(seed: string, round: number, entries: Array<{ user: string; tickets: number }>, need: number, skip: (user: string) => boolean, stopAfter = Infinity, saved: Array<{ user: string; won: boolean }> = []) {
  const drawn = [...saved];
  let checks = 0;
  const pool = {
    tickets: async () => entries.filter(e => !drawn.some(d => d.user === e.user)).reduce((sum, e) => sum + e.tickets, 0),
    pick: async (x: number) => pickFrom(entries.filter(e => !drawn.some(d => d.user === e.user)), x),
  };
  const done = await drawPeople(generator(seed, round), saved.length, saved.filter(d => d.won).length, need, pool,
    async e => { const won = !skip(e.user); drawn.push({ user: e.user, won }); return won; }, () => ++checks > stopAfter);
  return { done, drawn };
}

test("the draw (draw.ts): the same key, round and entries give the same winners; a resumed draw picks the same; weighted by entries; nobody twice", async () => {
  // 31.
  const seed = "fedcba9876543210fedcba9876543210";
  const entries = Array.from({ length: 30 }, (_, i) => ({ user: `u${String(i).padStart(2, "0")}`, tickets: 1 + (i % 3) }));
  const skipSome = (user: string) => user.endsWith("7");
  const once = await drawList(seed, 1, entries, 5, skipSome);
  assert.equal(once.done, true);
  assert.deepEqual((await drawList(seed, 1, entries, 5, skipSome)).drawn, once.drawn);
  assert.equal(once.drawn.filter(d => d.won).length, 5);
  assert.equal(new Set(once.drawn.map(d => d.user)).size, once.drawn.length, "nobody twice");
  assert.notDeepEqual((await drawList(seed, 2, entries, 5, skipSome)).drawn, once.drawn, "another round, other picks");
  // Cut after k people, then resumed from the k saved: the same people, in the same order.
  for (const k of [1, 2, 3]) {
    const cut = await drawList(seed, 1, entries, 5, skipSome, k);
    assert.equal(cut.done, false);
    assert.equal(cut.drawn.length, k);
    const resumed = await drawList(seed, 1, entries, 5, skipSome, Infinity, cut.drawn);
    assert.deepEqual(resumed.drawn, once.drawn);
  }
  // Weighted by entries: tickets 1, 1 and 2 are picked first about 25%, 25% and 50% of the time.
  const firsts = new Map<string, number>();
  const three = [{ user: "a", tickets: 1 }, { user: "b", tickets: 1 }, { user: "c", tickets: 2 }];
  const rounds = 100_000;
  for (let round = 0; round < rounds; round++) {
    const random = generator(seed, round);
    const first = pickFrom(three, Math.floor(random() * 4))!;
    firsts.set(first.user, (firsts.get(first.user) ?? 0) + 1);
  }
  for (const [user, share] of [["a", 0.25], ["b", 0.25], ["c", 0.5]] as const) {
    assert.ok(Math.abs(firsts.get(user)! / rounds - share) < 0.01, `${user}: ${firsts.get(user)! / rounds}`);
  }
  // Nobody left: done, with whoever there was.
  const short = await drawList(seed, 1, entries.slice(0, 2), 5, () => false);
  assert.deepEqual([short.done, short.drawn.length], [true, 2]);
});

test("composition and limits: giveaways alone and with other modules check clean; no roles or messages; GIVEAWAYS_DM", { skip, timeout: 300_000 }, async () => {
  // 33. Alone and with moderation, tickets, welcome and leveling (economy isn't built yet): bundle, typecheck, lint.
  for (const ids of [["giveaways"], ["giveaways", "moderation", "tickets", "welcome", "leveling"]]) {
    const { files: made, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    const checked = await checkBotClean(made, { pool });
    assert.deepEqual(checked.problems, [], ids.join(" "));
    // Past the dashboard's member method (giveaways_entry, proven in templates-giveaways-page-who.test.ts), nothing.
    assert.deepEqual(otherWarnings(checked.warnings), [], ids.join(" "));
    assert.ok(!checked.handlers!.includes("message") || ids.length > 1, "no message handler of its own");
    console.log(JSON.stringify({ ids, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: checked.commands?.characters }));
  }
  const alone = await TemplateRig.start(["giveaways"], pool);
  try {
    const manifest = alone.version.manifest;
    assert.equal(manifest.roles, undefined);
    assert.equal(manifest.messages, undefined);
    assert.equal(manifest.mentionRoles, undefined, "ROLE_PINGS ships off");
    const own = manifest.commands!.filter(command => ["start", "end", "reroll", "cancel", "list"].includes(command.name));
    const characters = own.reduce((sum, command) => sum + command.name.length + command.description.length
      + (command.options ?? []).reduce((all, option) => all + option.name.length + option.description.length, 0), 0);
    assert.ok(characters <= 500, String(characters));
  } finally { alone.close(); }

  // GIVEAWAYS_DM: `messages: true`, and a win queues one DM job per winner, sent with the claim button carrying the server.
  const dm = await TemplateRig.start(await files([], [["config.ts", "export const GIVEAWAYS_DM: boolean = false;", "export const GIVEAWAYS_DM: boolean = true;"]]), pool);
  try {
    assert.equal(dm.version.manifest.messages, true);
    setSettings(dm, "giveaways", { claimTime: 3_600_000 });
    const { post } = await start(dm, { winners: 2 });
    for (const user of [bo, cy]) ok(await dm.click("giveaways:join:1", { messageId: post, user }));
    await dm.command("giveaway end");
    assert.equal(dm.query<{ n: number }>("select count(*) as n from core_queue where module = 'giveaways' and kind = 'dm' and lane = 'dm'")[0]!.n, 2);
    const runs = await fireUntil(dm, () => dm.query<{ n: number }>("select count(*) as n from core_queue where module = 'giveaways'")[0]!.n === 0);
    const dms = runs.flatMap(run => run.calls.filter(call => call.method === "dm"));
    assert.equal(dms.length, 2);
    assert.match(textOf(dms[0]!.args[1]), /🎉 You won \*\*Nitro\*\* in \*\*Test server\*\*!/);
    assert.ok(components(dms[0]!.args[1]).some(button => button.customId === `giveaways:claim:1:${IDS.guildA}`));
  } finally { dm.close(); }
});

test("Ping a role (ROLE_PINGS on) in a bot that can read roles (welcome's `roles`): a role nobody may mention gets the how-to in /settings", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await files(["welcome"], PINGS_ON), pool);
  try {
    // The preview server's "Member" role isn't mentionable (welcome's pings picker makes its Giveaways role so too).
    const member = "100000000000000012";
    setGiveaways(rig, { pingRole: member });
    const panel = await rig.command("settings");
    const page = components(lastMessage(panel)).find(item => JSON.stringify(item).includes("giveaways"))!;
    const opened = await rig.click(String(page.customId), { messageId: rig.lastMessageId(panel), values: ["giveaways"] });
    assert.match(said(opened), /<@&100000000000000012> can't be pinged yet\. In Discord, open Server Settings, then Roles, and pick the role\. Turn on "Allow anyone to @mention this role"\./);
    // A mentionable one ("Moderator") needs no line.
    setGiveaways(rig, { pingRole: "100000000000000011" });
    const again = await rig.command("settings");
    const page2 = components(lastMessage(again)).find(item => JSON.stringify(item).includes("giveaways"))!;
    const fine = await rig.click(String(page2.customId), { messageId: rig.lastMessageId(again), values: ["giveaways"] });
    assert.doesNotMatch(said(fine), /can't be pinged|only if anyone may mention/);
  } finally { rig.close(); }
});

// Critic round 1: each blocker and should-fix, as the server would meet it.

test("a member read Discord slowed down at the draw decides nothing: Bo, who lost the role, doesn't win, and the draw goes on 30 s later", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const { post } = await start(rig, { role: IDS.roleA, duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    rig.roles.set(IDS.bo, new Set());
    rig.refusals.set("fetchMember", "slow down: camel allows 200 Discord actions per 10 seconds");
    const busy = await rig.command("giveaway end");
    assert.match(said(busy), /^Giveaway #1 is ending\. The winners will be announced in a minute\.$/m);
    assert.deepEqual(winners(rig), [], "nothing saved for Bo");
    assert.equal(giveaway(rig).step, "draw");
    assert.equal(giveaway(rig).tries, 0, "being slowed down is no failure");
    assert.ok(Math.abs(timers(rig).find(t => t.kind === "end")!.due - (Date.now() + 30_000)) < 5_000);
    assert.equal(sends(busy).length, 0);
    // Discord answers again: Bo is skipped for the role he lost, and nobody wins.
    rig.refusals.delete("fetchMember");
    await fireUntil(rig, ended(rig));
    assert.deepEqual(winners(rig).map(w => [w.user_id, w.status, w.reason]), [[IDS.bo, "skipped", "role"]]);
    // Another error reading someone still keeps them ("unchecked").
    const second = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:2", { messageId: second.post, user: cy }));
    setGiveaways(rig, { logChannel: IDS.levels, blockedRoles: [IDS.roleC] });
    rig.refusals.set(`fetchMember:${IDS.cy}`, "Discord GET /guilds/1/members/2 failed: 403 (50001) Missing Access");
    const kept = await rig.command("giveaway end", { giveaway: 2 });
    assert.deepEqual(winners(rig, 2).map(w => [w.status, w.reason]), [["won", "unchecked"]]);
    assert.match(sentText(kept), /Couldn't check Cy's roles, so they were kept\./);
  } finally { rig.close(); }
});

test("a deleted role: everyone entered is skipped, nobody could win, and the staff log names the role in words (no role ping anywhere)", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels, pingRole: IDS.roleC });
    const { run, post } = await start(rig, { role: IDS.roleA });
    // 60 entrants who had the role when they joined (an hour ago); the role is gone now, so nobody has it.
    for (let n = 0; n < 60; n++) {
      rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 1, ?, ?, 1, ?)", IDS.guildA, `30000000000000${String(1000 + n)}`, `M${n}`, Date.now() - 3_600_000);
    }
    rig.exec("update giveaways_giveaways set entries = 60, tickets = 60");
    const runs = [await rig.command("giveaway end"), ...(await fireUntil(rig, ended(rig)))];
    // Everyone entered was drawn and skipped, so "nobody could win" is true (the skip cap, 200 in a row, isn't reached).
    const drawn = winners(rig);
    assert.equal(drawn.length, 60);
    assert.ok(drawn.every(w => w.status === "skipped" && w.reason === "role"));
    const all = runs.flatMap(r => r.actions);
    const postEdit = all.filter(action => action.type === "edit" && action.messageId === post).pop()!;
    assert.match(textOf("message" in postEdit ? postEdit.message : null), /Nobody who entered could win\. Press Results to see why\./);
    const logged = textOf(all.filter(action => action.type === "send" && action.channel === IDS.levels).map(action => ("message" in action ? action.message : null)));
    assert.match(logged, /Check that the giveaway's role still exists\./);
    assert.match(logged, /Skipped M\d+, who no longer had the giveaway's role\./);
    // ROLE_PINGS ships off, so a Ping a role left in the settings pings nothing: no send mentions a role.
    const sent = [...sends(run), ...all.filter(action => action.type === "send")].map(action => textOf("message" in action ? action.message : null));
    assert.deepEqual(sent.flatMap(text => text.match(/<@&\d+>/g) ?? []), []);
    // The ended post keeps no ping line.
    assert.doesNotMatch(textOf("message" in postEdit ? postEdit.message : null), /<@&400000000000000003>/);
  } finally { rig.close(); }
});

test("a reroll with nobody else who can win: the winner stays, said plainly; unknown skip reasons get a plain line", { skip, timeout: 120_000 }, async () => {
  // A rule of camel-builder's own in `eligible`: Ada (the owner) can't win, with a reason log.ts doesn't know.
  const noOwner: Array<[string, string, string]> = [["rules.ts", "  if (!member) return { status: \"skipped\", reason: \"left\", joined_at: null };", `  if (!member) return { status: "skipped", reason: "left", joined_at: null };\n  if (user === "${IDS.ada}") return { status: "skipped", reason: "owner", joined_at: member.joinedAt };`]];
  const rig = await TemplateRig.start(await files([], noOwner), pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const { post } = await start(rig);
    for (const user of [bo, { id: IDS.ada, name: "Ada" }]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    // Ada's entry counts only for the reroll (after the end at the first draw, then moved back): Bo wins the end.
    rig.exec("update giveaways_entries set entered_at = entered_at + ? where user_id = ?", DAY, IDS.ada);
    await rig.command("giveaway end");
    rig.exec("update giveaways_entries set entered_at = entered_at - ? where user_id = ?", 2 * DAY, IDS.ada);
    assert.deepEqual(winners(rig).map(w => [w.user_id, w.status]), [[IDS.bo, "won"]]);
    // Rerolling Bo: Ada is all that's left and can't win, so Bo keeps it, on the post and in the reply.
    const reroll = await rig.command("giveaway reroll", { member: IDS.bo });
    assert.match(said(reroll), /^Nobody else who entered could win, so Bo keeps the prize\.$/m);
    assert.match(sentText(reroll), /🔁 Ada redrew giveaway #1\. Nobody else who entered could win, so Bo keeps the prize\./);
    assert.match(sentText(reroll), /Skipped Ada, who couldn't win this one\./);
    assert.deepEqual(winners(rig).map(w => [w.user_id, w.status]), [[IDS.bo, "won"], [IDS.ada, "skipped"]]);
    assert.match(textOf(edits(reroll).find(edit => edit.type === "edit" && edit.messageId === post)!.message), /🏆 Won by <@300000000000000002>\./);
    assert.equal(sends(reroll).filter(send => send.type === "send" && send.channel === IDS.general).length, 0, "no announcement");
    // Too new to be here (Time in the server raised since they joined) has its own line.
    const second = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:2", { messageId: second.post, user: cy }));
    setGiveaways(rig, { logChannel: IDS.levels, memberAge: 60 * DAY });
    assert.match(sentText(await rig.command("giveaway end", { giveaway: 2 })), /Skipped Cy, who joined the server too recently\./);
  } finally { rig.close(); }
});

test("copy names commands as they're typed: /end alone, /giveaway end beside another module", { skip, timeout: 180_000 }, async () => {
  for (const [also, prefix] of [[[], "/"], [["leveling"], "/giveaway "]] as const) {
    const rig = await TemplateRig.start(await files([...also]), pool);
    try {
      assert.match(said(await rig.command("giveaway list")), new RegExp(`^No giveaways are running\\. Staff start one with ${prefix}start\\.$`, "m"));
      const { post } = await start(rig);
      assert.match(said(await rig.command("giveaway reroll", { giveaway: 1 })), new RegExp(`End it first with ${prefix}end\\.$`, "m"));
      ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
      await rig.command("giveaway end");
      assert.match(said(await rig.command("giveaway cancel", { giveaway: 1 })), new RegExp(`To change a winner, use ${prefix}reroll\\.$`, "m"));
    } finally { rig.close(); }
  }
});

test("the README's recipes as camel-builder would follow them: Manage Server only, and extra entries per role", { skip, timeout: 180_000 }, async () => {
  // Only Manage Server: `requires` on all four staff commands, and the one isStaff line dropped.
  const required: Array<[string, string, string]> = ["Start a giveaway", "End a giveaway now and draw", "Draw a new winner in place of one", "Stop a giveaway with no winners"]
    .map(what => ["index.ts", `description: "Staff: ${what}", ephemeral: true,`, `description: "${what}", ephemeral: true, requires: ["manageServer"],`]);
  required.push(["index.ts", "    if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));\n", ""]);
  const made = await files([], required);
  const checked = await checkBotClean(made, { pool });
  assert.deepEqual([checked.problems, otherWarnings(checked.warnings)], [[], []]);
  const rig = await TemplateRig.start(made, pool);
  try {
    for (const name of ["start", "end", "reroll", "cancel"]) {
      assert.equal((await rig.command(`giveaway ${name}`, { prize: "x", duration: "1d" }, { user: bo })).outcome.reason, "refused", name);
    }
    assert.match(said(await rig.command("giveaway start", { prize: "x", duration: "1d" }, { user: bo, permissions: ["manageServer"] })), /Posted giveaway #1/);
  } finally { rig.close(); }

  // Extra entries per role: the map, read in ticketsFor and in needsMember (so a Join reads the member).
  const perRole: Array<[string, string, string]> = [
    ["config.ts", `export const PRIZE_TYPE = "prize";`, `export const PRIZE_TYPE = "prize";\nexport const EXTRA_BY_ROLE: Readonly<Record<string, number>> = { "${IDS.roleB}": 4 };`],
    ["rules.ts", `import { TEXT } from "./config.ts";`, `import { EXTRA_BY_ROLE, TEXT } from "./config.ts";`],
    ["rules.ts", "  return 1 + (hasAnyRole(roles, s.bonusRoles) ? s.bonusEntries : 0);", "  return 1 + Math.max(hasAnyRole(roles, s.bonusRoles) ? s.bonusEntries : 0, ...roles.map(role => EXTRA_BY_ROLE[role] ?? 0));"],
    // The whole line, as the README tells camel-builder to find it.
    ["rules.ts", "const needsMember = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || g.level > 0 || s.memberAge > 0 || s.blockedRoles.length || s.bonusRoles.length);", "const needsMember = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || g.level > 0 || s.memberAge > 0 || s.blockedRoles.length || s.bonusRoles.length || Object.keys(EXTRA_BY_ROLE).length);"],
  ];
  const extra = await TemplateRig.start(await files([], perRole), pool);
  try {
    extra.roles.set(IDS.bo, new Set([IDS.roleB]));
    const { post } = await start(extra);
    assert.match(said(await extra.click("giveaways:join:1", { messageId: post, user: bo })), /You have 5 entries, thanks to your roles\./);
  } finally { extra.close(); }
});

test("the entries file can't carry a formula; DMs Discord slowed down are tried again, not called closed", { skip, timeout: 120_000 }, async () => {
  assert.equal(csvCell("=HYPERLINK(\"http://x\")"), `"'=HYPERLINK(""http://x"")"`);
  assert.deepEqual(["+1", "-2", "@here", "Ada", "a,b"].map(csvCell), ["'+1", "'-2", "'@here", "Ada", '"a,b"']);
  const dm = await TemplateRig.start(await files([], [["config.ts", "export const GIVEAWAYS_DM: boolean = false;", "export const GIVEAWAYS_DM: boolean = true;"]]), pool);
  try {
    setSettings(dm, "giveaways", { logChannel: IDS.levels });
    const { post } = await start(dm);
    ok(await dm.click("giveaways:join:1", { messageId: post, user: bo }));
    await dm.command("giveaway end");
    dm.refusals.set("dm", "Discord POST /users/@me/channels failed: 503 Service Unavailable");
    const runs = await fireUntil(dm, () => dm.query<{ tries: number }>("select tries from core_queue where module = 'giveaways'").length === 0 || dm.runs.length > 40);
    assert.ok(!runs.some(run => /Couldn't DM/.test(sentText(run))), "not called closed");
    dm.refusals.set("dm", "Discord POST /users/@me/channels failed: 403 (50007) Cannot send messages to this user");
    dm.exec("update core_queue set not_before = 0");
    const closed = await fireUntil(dm, () => dm.query("select * from core_queue where module = 'giveaways'").length === 0);
    assert.match(textOf(closed.flatMap(sends).map(send => send.message)), /Couldn't DM Bo\. They were mentioned in the channel\./);
  } finally { dm.close(); }
});

test("tidying and switches: an edit refused backs off; the daily sweep keeps numbers going; ROLE_PINGS on pings the chosen role", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const { post } = await start(rig);
    rig.refusals.set(`edit:${post}`, "Discord PATCH /channels/1/messages/2 failed: 403 (50013) Missing Permissions");
    const before = Number(giveaway(rig).shown_at);
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    assert.ok(Number(giveaway(rig).shown_at) > before - 1 && Number(giveaway(rig).shown_entries) === 0, "shown_at moved, the count not");
    const cyJoin = await rig.click("giveaways:join:1", { messageId: post, user: cy });
    assert.equal(edits(cyJoin).length, 0, "the next Join waits for the refresh");
    rig.refusals.delete(`edit:${post}`);
    await rig.command("giveaway end");
    await start(rig);
    // A year on: the daily sweep deletes both, but keeps the newest, so the next is #3, not #1 again.
    rig.exec("update giveaways_giveaways set status = 'ended', ends_at = ?", Date.now() - 400 * DAY);
    ok((await rig.schedule("core:sweep"))!);
    assert.deepEqual(rig.query("select number from giveaways_giveaways"), [{ number: 2 }]);
    assert.deepEqual(rig.query("select * from giveaways_entries"), []);
    assert.deepEqual(rig.query("select * from giveaways_winners"), []);
    assert.match(said(await rig.command("giveaway start", { prize: "x", duration: "1d" })), /Posted giveaway #3/);
  } finally { rig.close(); }
  // Off, as shipped: no `mentionRoles`, and a Ping a role left in the settings pings nobody and isn't on the page.
  const off = await TemplateRig.start(["giveaways"], pool);
  try {
    assert.equal(off.version.manifest.mentionRoles, undefined);
    setGiveaways(off, { pingRole: IDS.roleC });
    const { run } = await start(off);
    assert.doesNotMatch(textOf(sends(run)[0]!.message), /<@&/);
    assert.match(said(run), /This bot can't ping roles\. To tell a role about it, mention the role yourself in <#200000000000000001>\./);
    const panel = await off.command("settings");
    const page = components(lastMessage(panel)).find(item => JSON.stringify(item).includes("giveaways"))!;
    const opened = await off.click(String(page.customId), { messageId: off.lastMessageId(panel), values: ["giveaways"] });
    assert.doesNotMatch(said(opened), /Ping a role|only if anyone may mention|can't be pinged/);
  } finally { off.close(); }
  // On: the manifest asks for it, the start pings the role, and with no role picked the first giveaway says how.
  const on = await TemplateRig.start(await files([], PINGS_ON), pool);
  try {
    assert.equal(on.version.manifest.mentionRoles, true);
    assert.match(said((await start(on)).run), /To ping a role when a giveaway starts, pick it in \/settings, on the Giveaways page\./);
    setGiveaways(on, { pingRole: IDS.roleC });
    const { run } = await start(on);
    assert.match(textOf(sends(run)[0]!.message), /^<@&400000000000000003>$/m);
    assert.doesNotMatch(said(run), /To ping a role|can't ping roles/);
  } finally { on.close(); }
});

test("a Winner message without {winners} still mentions the winners in the channel, on a line of its own", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await files(), pool);
  try {
    setGiveaways(rig, { message: "We have a winner for **{prize}**!" });
    const { post } = await start(rig, { duration: "2d" });
    await rig.click("giveaways:join:1", { messageId: post, user: cy });
    const end = await rig.command("giveaway end", { giveaway: 1 });
    ok(end);
    const announced = sends(end).map(send => textOf(send.message)).find(text => text.includes("We have a winner"));
    assert.ok(announced, "the announcement was sent");
    assert.match(announced, new RegExp(`We have a winner for \\*\\*Nitro\\*\\*!\\n<@${IDS.cy}>`));
  } finally { rig.close(); }
});
