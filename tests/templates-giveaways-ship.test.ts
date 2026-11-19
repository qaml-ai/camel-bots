// lib/giveaways, the fixes from its review before it shipped: each one, as the
// server would meet it. The other two files have the acceptance scenarios (templates-giveaways.test.ts) and round 2's
// fixes (templates-giveaways-r2.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { checkBot, checkBotClean, components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { generator } from "../templates/lib/giveaways/draw.ts";

/** check's warning for the dashboard's member method (Join, Leave and Claim for the presser alone), until the catalog lists it. */
const MEMBER_METHOD = "ui.methods.giveaways_entry: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)";
const otherWarnings = (warnings: readonly string[]) => warnings.filter(warning => warning !== MEMBER_METHOD);
const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const BUSY = "slow down: camel allows 200 Discord actions per 10 seconds";
const bo = { id: IDS.bo, name: "Bo" };
const cy = { id: IDS.cy, name: "Cy" };

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const sends = (run: Run) => run.actions.filter(action => action.type === "send");
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const said = (run: Run) => textOf(run.actions.filter(action => action.type === "reply" || action.type === "edit").map(action => ("message" in action ? action.message : null)));

type Row = Record<string, unknown>;
const giveaway = (rig: TemplateRig, n = 1) => rig.query<Row>("select * from giveaways_giveaways where guild_id = ? and number = ?", IDS.guildA, n)[0]!;
const winners = (rig: TemplateRig, n = 1) => rig.query<{ user_id: string; status: string; round: number }>("select user_id, status, round from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", IDS.guildA, n);
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number }>("select kind, key, due from core_timers where module = 'giveaways' order by kind, key");
const problems = (rig: TemplateRig) => rig.query<{ purpose: string }>("select purpose from core_problems where module = 'giveaways'").map(row => row.purpose);
function setGiveaways(rig: TemplateRig, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, "giveaways", JSON.stringify(values));
}

/** The staff log's lines in these runs, without the "Skipped …" ones (a long log is cut at the end, so they come last). */
function logLines(runs: readonly Run[]): string[] {
  return runs.flatMap(run => sends(run)).filter(send => send.type === "send" && send.channel === IDS.levels)
    .flatMap(send => textOf(send.type === "send" ? send.message : null).split("\n")).filter(line => line && !line.startsWith("Skipped"));
}
/** What the bot said to everyone in the giveaway's channel in these runs. */
const announced = (runs: readonly Run[]) => textOf(runs.flatMap(run => sends(run)).filter(send => send.type === "send" && send.channel === IDS.general).map(send => (send.type === "send" ? send.message : null)));

async function start(rig: TemplateRig, options: Record<string, string | number> = {}): Promise<{ run: Run; post: string }> {
  const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options });
  ok(run);
  const post = sends(run)[0];
  return { run, post: post && "id" in post ? post.id : "" };
}

/** Fire core's timer alarm, giveaways' timers of these kinds made due (never the purge), until `done` holds (or `most` times). */
async function fireUntil(rig: TemplateRig, done: () => boolean, kinds: string[] = ["end"], most = 40): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < most && !done(); i++) {
    rig.exec(`update core_timers set due = ? where module = 'giveaways' and kind in (${kinds.map(() => "?").join(", ")})`, Date.now() - 1, ...kinds);
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
const ended = (rig: TemplateRig, n = 1) => () => giveaway(rig, n).status !== "running" && giveaway(rig, n).step === "";

// The draw order of the crowd's entrants: one entry each, so the draw picks the person at index floor(random() × people
// left) of those left (user id order), and a resumed or fresh run with the same key picks the same.
const SEED = "89abcdef0123456789abcdef01234567";
const person = (n: number) => ({ id: `30000000000000${String(1000 + n)}`, name: `M${n}` });
const nameOf = (id: string) => `M${Number(id.slice(-4)) - 1000}`;
const everyone = (count: number) => Array.from({ length: count }, (_, n) => person(n).id);
function drawOrder(people: readonly string[], round: number, count: number): string[] {
  const random = generator(SEED, round);
  const left = [...people].sort();
  const out: string[] = [];
  while (out.length < count && left.length) out.push(left.splice(Math.floor(random() * left.length), 1)[0]!);
  return out;
}
/** A giveaway for people who must have roleA, with `count` entrants from an hour ago and the draw key set to SEED. */
async function crowd(rig: TemplateRig, count: number, options: Record<string, string | number> = {}): Promise<string> {
  const { post } = await start(rig, { duration: "3d", role: IDS.roleA, ...options });
  rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) select ?, 1, '30000000000000' || (1000 + value), 'M' || value, 1, ? from (with recursive c(value) as (select 0 union all select value + 1 from c where value < ?) select value from c)", IDS.guildA, Date.now() - 3_600_000, count - 1);
  rig.exec("update giveaways_giveaways set entries = ?, tickets = ?, seed = ?", count, count, SEED);
  return post;
}

// A run may make 1,000 platform calls, and a pick costs about 4 (the pool's tickets, the pick, the member read, the save).
// So a draw that needs hundreds of picks (most entrants can't win) stops every PICKS_PER_RUN picks and goes on 2 s later.
// A /end or /reroll names a stop at the skip cap in its reply only when one run reaches the cap, which the shipped 100
// picks never do (the cap is 200 skips in a row). The tests of those replies raise the limit to WHOLE_CAP, above the
// cap (about 850 calls for a run of 206 picks, as before the limit). The CL tests below are the shipped limit's.
const PICKS = "export const PICKS_PER_RUN = 100;";
/** The bot's files with giveaways, PICKS_PER_RUN set to `picks`. */
async function withPicks(picks: number): Promise<Record<string, string>> {
  const { files: made } = await assembleTemplate(["giveaways"]);
  const config = "lib/giveaways/config.ts";
  assert.ok(made[config]!.includes(PICKS), "config.ts has PICKS_PER_RUN");
  made[config] = made[config]!.replace(PICKS, `export const PICKS_PER_RUN = ${picks};`);
  return made;
}
const WHOLE_CAP = 250;

const STOPPED_LINE = "⚠️ The draw for giveaway #1 stopped after 200 people in a row who couldn't win. Check who can enter, then use /reroll to draw again.";
const ROLE_LINE = "Check that the giveaway's role still exists.";

test("SF1 a /reroll after a stop that stops again says it stopped, never that nobody else could win", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await withPicks(WHOLE_CAP), pool);
  rig.discordActionCap = Infinity; // 250 picks a run is this test's own limit: live draws stop at 100.
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await crowd(rig, 450);
    // Nobody has the role (it was deleted): 200 skipped, 250 never drawn. The role is still gone for the reroll.
    await rig.command("giveaway end");
    await fireUntil(rig, ended(rig));
    assert.equal(winners(rig).length, 200);
    const reroll = await rig.command("giveaway reroll");
    ok(reroll);
    assert.equal(winners(rig).length, 400, "the reroll drew 200 more and stopped again");
    assert.match(said(reroll), /^The draw stopped early and found no one\. To draw more, use \/reroll\.$/m);
    assert.doesNotMatch(said(reroll), /Nobody else who entered/);
    assert.deepEqual(logLines([reroll]), ["🔁 Ada drew again for giveaway #1.", STOPPED_LINE, ROLE_LINE]);
  } finally { rig.close(); }
});

test("SF1 a /reroll of one winner that stops at the cap says so, and the old winner keeps the prize", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await withPicks(WHOLE_CAP), pool);
  rig.discordActionCap = Infinity; // 250 picks a run is this test's own limit: live draws stop at 100.
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await crowd(rig, 450);
    const first = drawOrder(everyone(450), 1, 1)[0]!;
    rig.roles.set(first, new Set([IDS.roleA]));
    await rig.command("giveaway end");
    await fireUntil(rig, ended(rig));
    assert.deepEqual(winners(rig).map(w => w.user_id), [first]);
    // Everyone else lacks the role: the redraw skips 200 in a row, with 249 never drawn.
    const reroll = await rig.command("giveaway reroll", { member: first });
    ok(reroll);
    assert.match(said(reroll), new RegExp(`^The draw stopped early and found no one new, so ${nameOf(first)} keeps the prize\\. To try again, use /reroll\\.$`, "m"));
    assert.doesNotMatch(said(reroll), /Nobody else who entered/);
    assert.deepEqual(logLines([reroll]), [`🔁 Ada redrew giveaway #1. ${nameOf(first)} keeps the prize.`, STOPPED_LINE, ROLE_LINE]);
    assert.equal(winners(rig).find(w => w.user_id === first)!.status, "won", "the old winner has the prize back");
  } finally { rig.close(); }
});

test("SF1 an unclaimed prize whose redraw stops at the cap: the log says it stopped, not that nobody is left to draw", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels, claimTime: 3_600_000 });
    await crowd(rig, 450);
    const first = drawOrder(everyone(450), 1, 1)[0]!;
    rig.roles.set(first, new Set([IDS.roleA]));
    await rig.command("giveaway end");
    await fireUntil(rig, ended(rig));
    // The hour to claim passes; the claim timer draws again, and everyone it finds has lost the role.
    rig.exec("update giveaways_winners set claim_by = ?", Date.now() - 1000);
    const redone = await fireUntil(rig, () => winners(rig).length > 1 && ended(rig)(), ["claim", "end"]);
    assert.equal(winners(rig).filter(w => w.round === 2).length, 200);
    assert.deepEqual(logLines(redone), [`${nameOf(first)} didn't claim giveaway #1 in time.`, STOPPED_LINE, ROLE_LINE]);
    assert.doesNotMatch(announced(redone), /Congratulations/, "nobody new was found, so nothing is announced");
  } finally { rig.close(); }
});

// The recipe for "only Manage Server can run giveaways" (README.md, "Where to change what"). Buttons have no `requires`,
// so the Cancel buttons' own check must change too, to Discord's permissions (which need `roles` in the manifest).
const MEMBER_CHECK = `(await ctx.discord.memberPermissions(guild, event.user.id))?.includes("manageServer")`;
const STAFF_LINE = `if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));`;

test("SF2 the README and index.ts name both staff checks in the Manage Server recipe, and the recipe works as written", { skip, timeout: 120_000 }, async () => {
  const readme = readFileSync(new URL("../templates/lib/giveaways/README.md", import.meta.url), "utf8");
  const row = readme.split("\n").find(line => line.startsWith("| Only Manage Server"))!;
  assert.ok(row, "the README has the row");
  for (const part of ['requires: ["manageServer"]', "`start`, `end`, `reroll` and `cancel`", "the `core.isStaff` line in `command`", "Cancel", "`interaction`", MEMBER_CHECK, "roles: true"]) {
    assert.ok(row.includes(part), `the README row names ${part}`);
  }
  const { files } = await assembleTemplate(["giveaways"]);
  const index = files["lib/giveaways/index.ts"]!;
  const comment = index.slice(0, index.indexOf("const COMMANDS"));
  for (const part of ["both checks", "`command`", "`interaction`", "memberPermissions", "manageServer", "roles: true"]) assert.ok(comment.includes(part), `the comment in index.ts names ${part}`);

  // The recipe, applied to the bot's own copy: Discord keeps the four commands to Manage Server, and the Cancel buttons check it.
  const recipe = (withRoles: boolean) => {
    let text = index;
    const swap = (from: string, to: string) => { assert.ok(text.includes(from), from); text = text.replace(from, to); };
    for (const staff of ["Start a giveaway", "End a giveaway now and draw", "Draw a new winner in place of one", "Stop a giveaway with no winners"]) {
      swap(`description: "Staff: ${staff}"`, `requires: ["manageServer"], description: "${staff}"`);
    }
    swap(`    ${STAFF_LINE}\n    if (event.name === "start")`, `    if (event.name === "start")`);
    swap(`      ${STAFF_LINE}\n      if (action === "ask-cancel")`, `      if (!${MEMBER_CHECK}) return ctx.reply(privately(TEXT.notStaff));\n      if (action === "ask-cancel")`);
    if (withRoles) swap("manifest: { ", "manifest: { roles: true, ");
    return { ...files, "lib/giveaways/index.ts": text };
  };
  const checked = await checkBotClean(recipe(true), { pool });
  // Past the dashboard's member method (giveaways_entry, proven in templates-giveaways-page-who.test.ts), nothing.
  assert.deepEqual([checked.problems, otherWarnings(checked.warnings)], [[], []], "the recipe's bot checks clean");
  const rig = await TemplateRig.start(recipe(true), pool);
  try {
    const mod = { user: bo, permissions: ["manageServer" as const] };
    assert.equal((await rig.command("giveaway start", { prize: "Nitro", duration: "1d" }, mod)).outcome.ok, true, "Bo, with Manage Server, starts one");
    const ask = await rig.command("giveaway cancel");
    assert.ok(components(ask.actions.flatMap(action => ("message" in action ? [action.message] : [])).at(-1)!).some(item => item.customId === "giveaways:cancel:1"));
    assert.match(said(await rig.click("giveaways:cancel:1", { user: { id: IDS.ada, name: "Ada" } })), /Giveaway #1 is cancelled\./);
    assert.equal(giveaway(rig).status, "cancelled");
    // Someone without Manage Server who sends the button's id is refused.
    await start(rig);
    assert.match(said(await rig.click("giveaways:cancel:2", { user: cy })), /^Only staff can run giveaways\./m);
    assert.equal(giveaway(rig, 2).status, "running");
  } finally { rig.close(); }
  // Without `roles: true` the call is refused, which is why the recipe names it.
  const without = await TemplateRig.start(recipe(false), pool);
  try {
    await start(without);
    const pressed = await without.click("giveaways:cancel:1", { user: { id: IDS.ada, name: "Ada" } });
    assert.equal(pressed.outcome.ok, false);
    assert.match(String(pressed.outcome.error), /memberPermissions/);
  } finally { without.close(); }
});

const cancelledText = /This giveaway was cancelled\. Nobody won\./;
const postEdits = (runs: readonly Run[], post: string) => runs.flatMap(run => edits(run)).filter(edit => edit.type === "edit" && edit.messageId === post);

test("SF3 a cancel whose post edit Discord slowed down is tried again 30 s on, until the post shows it", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    rig.refusals.set(`edit:${post}`, BUSY);
    const ask = await rig.command("giveaway cancel");
    const pressed = await rig.click("giveaways:cancel:1", { messageId: rig.lastMessageId(ask) });
    ok(pressed);
    assert.equal(giveaway(rig).status, "cancelled");
    assert.match(said(pressed), /Giveaway #1 is cancelled\./);
    // The post still shows Join and "Ends…", so one retry is set (the refresh timer), 30 s on.
    const retry = () => timers(rig).filter(timer => timer.kind === "refresh");
    assert.equal(retry().length, 1);
    assert.ok(Math.abs(retry()[0]!.due - (Date.now() + 30_000)) < 5_000);
    // Still slowed down at the retry: it is set again, and nothing else is.
    const again = await fireUntil(rig, () => false, ["refresh"], 1);
    assert.equal(postEdits(again, post).length, 0);
    assert.equal(retry().length, 1);
    assert.ok(Math.abs(retry()[0]!.due - (Date.now() + 30_000)) < 5_000);
    assert.deepEqual(timers(rig).filter(timer => timer.kind !== "refresh"), []);
    // Discord answers: the post becomes the cancelled card, with no buttons, and the retries stop.
    rig.refusals.delete(`edit:${post}`);
    const done = await fireUntil(rig, () => false, ["refresh"], 1);
    const [shown] = postEdits(done, post);
    assert.match(textOf(shown!.type === "edit" ? shown!.message : null), cancelledText);
    assert.deepEqual(components(shown!.type === "edit" ? shown!.message : null), []);
    assert.deepEqual(timers(rig), []);
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: cy })), /^This giveaway was cancelled\.$/m);
  } finally { rig.close(); }
});

test("NH1 the role lines a start adds by editing the post are tried again when Discord slowed that edit down", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // The first send leaves the rules' role mentions out (it would ping them); the edit after it adds them.
    rig.refusals.set("edit", BUSY);
    const { post } = await start(rig, { duration: "1d", role: IDS.roleA });
    const retry = timers(rig).filter(timer => timer.kind === "refresh");
    assert.equal(retry.length, 1, "one retry is set");
    assert.ok(Math.abs(retry[0]!.due - (Date.now() + 30_000)) < 5_000);
    rig.refusals.delete("edit");
    const [shown] = postEdits(await fireUntil(rig, () => false, ["refresh"], 1), post);
    assert.match(textOf(shown!.type === "edit" ? shown!.message : null), new RegExp(`Members with <@&${IDS.roleA}>`));
    assert.deepEqual(timers(rig).map(timer => timer.kind), ["end"], "only the end timer is left");
  } finally { rig.close(); }
});

test("NH2 a replaced winner who presses Claim while the redraw is still being drawn is told to try again, then that they were replaced", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { claimTime: 3_600_000 });
    const { post } = await start(rig, { duration: "1d" });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    ok(await rig.command("giveaway end"));
    const first = winners(rig)[0]!.user_id;
    const replaced = first === bo.id ? bo : cy;
    const other = first === bo.id ? cy : bo;
    // Staff replace them, and Discord slows the redraw down while it reads the other entrant.
    rig.refusals.set(`fetchMember:${other.id}`, BUSY);
    assert.match(said(await rig.command("giveaway reroll")), /^Drawing a new winner for giveaway #1\./m);
    assert.deepEqual([giveaway(rig).round, giveaway(rig).step], [2, "draw"]);
    assert.match(said(await rig.click("giveaways:claim:1", { user: replaced })), /^The winners are still being drawn\. Try again in a minute\.$/m);
    // The redraw finishes: now they hear that they were replaced.
    rig.refusals.delete(`fetchMember:${other.id}`);
    await fireUntil(rig, ended(rig));
    assert.deepEqual(winners(rig).filter(w => w.status === "won").map(w => w.user_id), [other.id]);
    assert.match(said(await rig.click("giveaways:claim:1", { user: replaced })), /^Staff drew a new winner in your place, so this prize isn't yours to claim\.$/m);
  } finally { rig.close(); }
});

test("NH3 the wait for Discord starts over when a step is done, and when staff run /end", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const waitedFor = () => Number(giveaway(rig).busy_since);
    const justNow = () => Math.abs(waitedFor() - Date.now()) < 5_000;
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    rig.refusals.set("fetchMember", BUSY);
    ok(await rig.command("giveaway end"));
    assert.ok(justNow(), "the draw's wait began just now");
    // It has waited 11 minutes at the draw. Then Discord lets the draw through and slows the post's edit down instead.
    rig.exec("update giveaways_giveaways set busy_since = ?", Date.now() - 11 * 60_000);
    rig.refusals.delete("fetchMember");
    rig.refusals.set(`edit:${post}`, BUSY);
    ok((await fireUntil(rig, () => false, ["end"], 1))[0]!);
    assert.equal(giveaway(rig).step, "post");
    assert.ok(justNow(), "the post's wait began just now, not 11 minutes ago");
    assert.deepEqual(problems(rig), [], "so /settings doesn't say it has waited 10 minutes");
    // Eleven minutes on, still waiting at the post, staff run /end to try now. That starts the clock again.
    rig.exec("update giveaways_giveaways set busy_since = ?", Date.now() - 11 * 60_000);
    ok(await rig.command("giveaway end"));
    assert.equal(giveaway(rig).step, "post");
    assert.ok(justNow(), "/end started the wait again");
    assert.deepEqual(problems(rig), [], "and nothing says it has waited 10 minutes");
  } finally { rig.close(); }
});

test("NH4 a slow-down on only the confirm card's edit doesn't undo the cancel: the giveaway stays cancelled", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    const ask = await rig.command("giveaway cancel");
    const card = rig.lastMessageId(ask);
    rig.refusals.set(`edit:${card}`, BUSY);
    const pressed = await rig.click("giveaways:cancel:1", { messageId: card });
    // The post and the log were done before the card's edit failed; a failed event would undo the saved cancel.
    assert.match(textOf(postEdits([pressed], post)[0]!.type === "edit" ? postEdits([pressed], post)[0]!.message : null), cancelledText);
    assert.match(logLines([pressed]).join("\n"), /🛑 Ada cancelled giveaway #1\. Nobody won\./);
    ok(pressed);
    assert.equal(giveaway(rig).status, "cancelled");
    assert.deepEqual(timers(rig), [], "no end timer is left to draw it");
    assert.match(said(await rig.click("giveaways:join:1", { messageId: post, user: cy })), /^This giveaway was cancelled\.$/m);
  } finally { rig.close(); }
});

test("NH6 the spec says what the code does: /reroll with no member fills empty places, and a stopped draw never says nobody could win", () => {
  const spec = readFileSync(new URL("../docs/templates/giveaways.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  const reroll = spec.slice(spec.indexOf("**`reroll [giveaway] [member]`**"), spec.indexOf("**`cancel [giveaway]`**"));
  for (const part of ["draws for the empty places", "stopped at its skip cap", "Drew <@b> for the empty place.", "The draw stopped early and found no one new, so {name} keeps the prize.", "The draw stopped early and found no one."]) {
    assert.ok(reroll.includes(part), `the reroll paragraph says ${part}`);
  }
  const rules = spec.slice(spec.indexOf("**Rules that change mid-giveaway**"), spec.indexOf("**Alts and spam**"));
  for (const part of ["200 skips in a row", "2,000", "stopped", "`reroll` draws on"]) assert.ok(rules.includes(part), `the rules bullet says ${part}`);
  assert.doesNotMatch(rules, /says nobody could win/);
});

test("NH5 skips in all are capped as well as skips in a row: 20 winners, 1 entrant in 151 eligible, and the draw stops at 2,000 skips", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(2300);
  // Every 151st pick is eligible: 150 skips between wins, never the 200 in a row that already stops a draw.
  const eligible = drawOrder(entrants, 1, 2300).filter((_, at) => at % 151 === 150);
  assert.equal(eligible.length, 15);
  // The rig answers a member read at once, so an event would meet the runtime's 1,000 calls before it ran short of time
  // (it never does in a server, where each read takes a moment): each run stops after PICKS_PER_RUN picks instead.
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 2300, { winners: 20 });
    for (const id of eligible) rig.roles.set(id, new Set([IDS.roleA]));
    const runs = [await rig.command("giveaway end"), ...(await fireUntil(rig, ended(rig), ["end"], 60))];
    assert.equal(giveaway(rig).step, "");
    const drawn = winners(rig);
    // 13 wins and 150 skips before each: 1,950 skips, then 50 more, and the 2,000th stops it with 287 never drawn.
    assert.equal(drawn.filter(w => w.status === "skipped").length, 2000);
    assert.deepEqual(drawn.filter(w => w.status === "won").map(w => w.user_id), eligible.slice(0, 13));
    const shown = postEdits(runs, post).pop()!;
    assert.match(textOf(shown.type === "edit" ? shown.message : null), /🏆 Won by (<@\d+>, ){11}<@\d+> and <@\d+>\./);
    assert.match(announced(runs), /The draw stopped early, so there are 13 winners instead of 20\. Staff can draw the rest\./);
    assert.doesNotMatch(announced(runs), /Only 13 could win/);
    assert.ok(logLines(runs).includes("⚠️ The draw for giveaway #1 stopped after 2,000 people who couldn't win. Check who can enter, then use /reroll to draw again."), logLines(runs).join("\n"));
  } finally { rig.close(); }
});

/** What the draw saved, in the order it was drawn (drawn_at is strictly later for each): who, the round, the outcome and why. */
const rows = (rig: TemplateRig) => rig.query<Row>("select user_id, round, status, reason, replaces, out_round from giveaways_winners where guild_id = ? and number = 1 order by round, drawn_at", IDS.guildA);
/** The rows a draw makes for these people in this order: a win for each in `wins`, a skip for the rest. */
const drawn = (order: readonly string[], wins: ReadonlySet<string>) => order.map(id => [id, wins.has(id) ? "won" : "skipped"]);
/** Who a round drew, in order, and how it went for each. */
const outcomes = (rig: TemplateRig, round: number) => rows(rig).filter(row => row.round === round).map(row => [row.user_id, row.status]);
const congrats = (runs: readonly Run[]) => runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general && /Congratulations/.test(textOf(send.message))).length;

test("CL1 a draw that needs more picks than one run can make goes on in the next: 600 entrants, 3 eligible, 3 winners, all found", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(600);
  const order = drawOrder(entrants, 1, 600);
  // Wins at the 121st, 261st and 401st pick: 400 picks and 397 skips before the third (never 200 in a row), which one run
  // can't make in 1,000 calls.
  const eligible = new Set([order[120]!, order[260]!, order[400]!]);
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 600, { winners: 3 });
    for (const id of eligible) rig.roles.set(id, new Set([IDS.roleA]));
    const end = await rig.command("giveaway end");
    ok(end);
    assert.match(said(end), /^Giveaway #1 is ending\./m, "the first run stops with the draw unfinished");
    assert.equal(giveaway(rig).step, "draw");
    assert.ok(timers(rig).find(t => t.kind === "end")!.due <= Date.now() + 2_500, "and goes on 2 s later");
    const runs = [end, ...(await fireUntil(rig, ended(rig)))];
    assert.ok(runs.length >= 4, `${runs.length} runs`);
    // Exactly the rows an uncut draw makes, in its order.
    assert.deepEqual(outcomes(rig, 1), drawn(order.slice(0, 401), eligible));
    assert.deepEqual([giveaway(rig).status, giveaway(rig).step, giveaway(rig).tries], ["ended", "", 0]);
    assert.deepEqual(problems(rig), []);
    const shown = postEdits(runs, post).pop()!;
    assert.match(textOf(shown.type === "edit" ? shown.message : null), new RegExp(`🏆 Won by ${[...eligible].map(id => `<@${id}>`).join(", ").replace(/, (<@\d+>)$/, " and $1")}\\.`));
    assert.equal(congrats(runs), 1, "one announcement");
    assert.equal(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.levels).length, 1, "one log");
    assert.doesNotMatch(announced(runs), /stopped|Only \d+ could win/);
    assert.ok(!timers(rig).some(t => t.kind === "end"));
  } finally { rig.close(); }
});

test("CL2 a draw cut every few picks has the rows of an uncut draw, in its order, and the same announcement", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(600);
  const order = drawOrder(entrants, 1, 600);
  // Wins at the 21st, 42nd and 70th pick: each lands on the last pick of a run of 7, and the third is the draw's end too.
  const eligible = new Set([order[20]!, order[41]!, order[69]!]);
  const draw = async (picks: number) => {
    const rig = await TemplateRig.start(await withPicks(picks), pool);
    try {
      setGiveaways(rig, { logChannel: IDS.levels });
      const post = await crowd(rig, 600, { winners: 3 });
      for (const id of eligible) rig.roles.set(id, new Set([IDS.roleA]));
      const end = await rig.command("giveaway end");
      ok(end);
      const runs = [end, ...(await fireUntil(rig, ended(rig)))];
      const last = postEdits(runs, post).pop()!;
      return { runs, rows: rows(rig), shown: /🏆[^\n]*/.exec(textOf(last.type === "edit" ? last.message : null))?.[0], told: congrats(runs), logged: logLines(runs) };
    } finally { rig.close(); }
  };
  const uncut = await draw(1_000_000);
  assert.equal(uncut.runs.length, 1, "with the limit set high the /end makes the whole draw");
  const cut = await draw(7);
  assert.equal(cut.runs.length, 10, "70 picks, 7 to a run");
  assert.deepEqual(uncut.rows.map(row => [row.user_id, row.status]), drawn(order.slice(0, 70), eligible));
  assert.deepEqual(cut.rows, uncut.rows);
  assert.match(String(cut.shown), /^🏆 Won by <@\d+>, <@\d+> and <@\d+>\.$/);
  assert.equal(cut.shown, uncut.shown);
  assert.deepEqual([cut.told, uncut.told], [1, 1], "one announcement each");
  assert.deepEqual(cut.logged, uncut.logged);
});

test("CL3 a /reroll that needs more picks than one run can make goes on in the next: it fills 2 empty places, then replaces a winner", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(600);
  const first = drawOrder(entrants, 1, 1)[0]!;
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 600, { winners: 3 });
    rig.roles.set(first, new Set([IDS.roleA]));
    // Round 1 finds one winner, then 200 skips in a row stop it: 201 picks, in 3 runs.
    const end = await rig.command("giveaway end");
    ok(end);
    const round1 = await fireUntil(rig, ended(rig));
    assert.equal(outcomes(rig, 1).length, 201);
    assert.deepEqual(outcomes(rig, 1)[0], [first, "won"]);
    assert.match(announced([end, ...round1]), /The draw stopped early, so there is 1 winner instead of 3\./);

    // The role is back for 2 of the 399 never drawn, deep in the next round's order: 251 picks, which one run can't make.
    const rest = entrants.filter(id => !rows(rig).some(row => row.user_id === id));
    assert.equal(rest.length, 399);
    const order = drawOrder(rest, 2, 399);
    const places = [order[120]!, order[250]!];
    for (const id of places) rig.roles.set(id, new Set([IDS.roleA]));
    const reroll = await rig.command("giveaway reroll");
    ok(reroll);
    assert.match(said(reroll), /^Drawing a new winner for giveaway #1\./m, "the command's run stops with the draw unfinished");
    assert.equal(giveaway(rig).step, "draw");
    const redone = await fireUntil(rig, ended(rig));
    assert.deepEqual(outcomes(rig, 2), drawn(order.slice(0, 251), new Set(places)));
    assert.deepEqual(rows(rig).filter(row => row.status === "won").map(row => row.user_id), [first, ...places]);
    const shown = postEdits(redone, post).pop()!;
    assert.match(textOf(shown.type === "edit" ? shown.message : null), new RegExp(`🏆 Won by <@${first}>, <@${places[0]}> and <@${places[1]}>\\.`));
    assert.equal(congrats([reroll, ...redone]), 1, "one announcement of the 2 new winners");
    assert.ok(announced([reroll, ...redone]).includes(`Congratulations <@${places[0]}> and <@${places[1]}>!`), announced([reroll, ...redone]));
    assert.deepEqual(logLines([reroll, ...redone]), [`🔁 Ada drew again for giveaway #1. ${nameOf(places[0]!)} and ${nameOf(places[1]!)} won.`]);

    // Replacing one of them draws on from the 148 never drawn: the 101st pick wins, so the draw takes 2 runs.
    const left = rest.filter(id => !outcomes(rig, 2).some(([user]) => user === id));
    assert.equal(left.length, 148);
    const third = drawOrder(left, 3, 148);
    const replaced = places[0]!, winner = third[100]!;
    rig.roles.set(winner, new Set([IDS.roleA]));
    const swap = await rig.command("giveaway reroll", { member: replaced });
    ok(swap);
    assert.match(said(swap), /^Drawing a new winner for giveaway #1\./m);
    const swapped = await fireUntil(rig, ended(rig));
    assert.deepEqual(outcomes(rig, 3), drawn(third.slice(0, 101), new Set([winner])));
    const rowOf = (id: string) => rows(rig).find(row => row.user_id === id)!;
    assert.deepEqual([rowOf(replaced).status, rowOf(replaced).out_round, rowOf(winner).status, rowOf(winner).replaces], ["replaced", 3, "won", replaced]);
    assert.equal(congrats([swap, ...swapped]), 1, "one announcement of the new winner");
    assert.ok(announced([swap, ...swapped]).includes(`Congratulations <@${winner}>! You won **Nitro** in place of ${nameOf(replaced)}.`), announced([swap, ...swapped]));
  } finally { rig.close(); }
});

test("CL4 a /reroll of one winner that stops at the cap over several runs: the old winner keeps the prize, said once in the log", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(450);
  const first = drawOrder(entrants, 1, 1)[0]!;
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await crowd(rig, 450);
    rig.roles.set(first, new Set([IDS.roleA]));
    ok(await rig.command("giveaway end"));
    assert.deepEqual(winners(rig).map(w => w.user_id), [first]);
    // Everyone else lacks the role: the redraw skips 200 in a row, 100 to a run, and stops with 249 never drawn.
    const reroll = await rig.command("giveaway reroll", { member: first });
    ok(reroll);
    assert.match(said(reroll), /^Drawing a new winner for giveaway #1\./m);
    assert.equal(winners(rig).length, 101, "the first run drew 100");
    assert.equal(winners(rig)[0]!.status, "replaced", "and the old winner is out until the redraw is done");
    const runs = await fireUntil(rig, ended(rig));
    assert.equal(winners(rig).length, 201);
    assert.equal(winners(rig)[0]!.status, "won", "the old winner has the prize back");
    assert.deepEqual(logLines([reroll, ...runs]), [`🔁 Ada redrew giveaway #1. ${nameOf(first)} keeps the prize.`, STOPPED_LINE, ROLE_LINE]);
    assert.equal(congrats([reroll, ...runs]), 0, "nobody new is announced");
  } finally { rig.close(); }
});

test("CL5 an unclaimed prize's redraw for 2 winners that needs more picks than one run can make goes on in the next", { skip, timeout: 300_000 }, async () => {
  const entrants = everyone(600);
  const [one, two] = drawOrder(entrants, 1, 2) as [string, string];
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels, claimTime: 3_600_000 });
    await crowd(rig, 600, { winners: 2 });
    for (const id of [one, two]) rig.roles.set(id, new Set([IDS.roleA]));
    ok(await rig.command("giveaway end"));
    assert.deepEqual(winners(rig).map(w => w.user_id), [one, two]);
    // Neither claims in the hour: the claim timer draws 2 new ones, at the 121st and 262nd pick of the next round.
    const rest = entrants.filter(id => id !== one && id !== two);
    const order = drawOrder(rest, 2, 598);
    const news = [order[120]!, order[261]!];
    for (const id of news) rig.roles.set(id, new Set([IDS.roleA]));
    rig.exec("update giveaways_winners set claim_by = ?", Date.now() - 1000);
    const redone = await fireUntil(rig, () => winners(rig).some(w => w.round === 2) && ended(rig)(), ["claim", "end"]);
    assert.ok(redone.length >= 3, `${redone.length} runs`);
    assert.deepEqual(outcomes(rig, 2), drawn(order.slice(0, 262), new Set(news)));
    assert.deepEqual(rows(rig).filter(row => row.status === "won").map(row => [row.user_id, row.replaces]), [[news[0], one], [news[1], two]]);
    assert.equal(congrats(redone), 1, "one announcement of the 2 new winners");
    assert.ok(announced(redone).includes(`Congratulations <@${news[0]}> and <@${news[1]}>! You won **Nitro** in place of ${nameOf(one)} and ${nameOf(two)}, who didn't claim it in time.`), announced(redone));
    assert.equal(logLines(redone).length, 1);
    assert.match(logLines(redone)[0]!, /didn't claim giveaway #1 in/);
    assert.deepEqual(problems(rig), []);
  } finally { rig.close(); }
});

const MISSING_ACCESS = "Discord PATCH /channels/200000000000000001/messages/2 failed: 403 (50001) Missing Access";

test("R6 M1 a channel that refuses post edits is asked once per 10 minutes: 25 presses of the private replies' Leave and Join again, their refresh timers, an end and a page Reroll", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // Five giveaways in #general, each joined by Bo on its post (edited at once), each with his private reply.
    const posts: string[] = [], privateReplies: string[] = [];
    for (let n = 1; n <= 5; n++) {
      const { post } = await start(rig, { duration: "1d" });
      const joined = await rig.click(`giveaways:join:${n}`, { messageId: post, user: bo });
      ok(joined);
      assert.equal(postEdits([joined], post).length, 1);
      posts.push(post);
      privateReplies.push(rig.lastMessageId(joined));
    }
    // Staff hide #general from the bot: Discord refuses every edit of the posts there. The private replies still change.
    for (const post of posts) rig.refusals.set(`edit:${post}`, MISSING_ACCESS);
    const asked = (runs: readonly Run[]) => runs.flatMap(run => run.calls).filter(call => call.method === "edit" && posts.includes(String(call.args[1]))).length;
    const key = `giveaways:refused:${IDS.guildA}:${IDS.general}`;
    const mark = () => rig.query<{ value: string }>("select value from kv where key = ?", key).map(row => Number(JSON.parse(row.value)));

    // 25 presses: Leave, then Join again, in turn on each private reply, each post's count 10 s old (so each would edit).
    const presses: Run[] = [];
    for (let turn = 0; turn < 5; turn++) {
      for (let n = 1; n <= 5; n++) {
        rig.exec("update giveaways_giveaways set shown_at = shown_at - 10000 where number = ?", n);
        const press = await rig.click(`giveaways:${turn % 2 ? "join" : "leave"}:${n}`, { messageId: privateReplies[n - 1], user: bo });
        ok(press);
        assert.match(said(press), turn % 2 ? /^You're in! Good luck\.$/m : /^You left the giveaway for \*\*Nitro\*\*\.$/m);
        presses.push(press);
      }
    }
    assert.equal(asked(presses), 1, "Discord was asked once in 25 presses");
    assert.equal(presses.flatMap(run => run.logs).filter(line => /couldn't edit giveaway/.test(line)).length, 1);
    assert.equal(mark().length, 1);
    assert.ok(Math.abs(mark()[0]! - Date.now()) < 60_000, "the mark holds the time Discord refused");
    // Join and Leave worked: Bo left last, so he is in none of them.
    for (let n = 1; n <= 5; n++) assert.equal(giveaway(rig, n).entries, 0);

    // Cy joins each on its post at once after: each sets the refresh timer, and the timers ask Discord nothing either.
    const later: Run[] = [];
    for (let n = 1; n <= 5; n++) {
      const join = await rig.click(`giveaways:join:${n}`, { messageId: posts[n - 1], user: cy });
      ok(join);
      assert.match(said(join), /^You're in! Good luck\.$/m);
      later.push(join);
    }
    assert.equal(timers(rig).filter(timer => timer.kind === "refresh").length, 5);
    later.push(...await fireUntil(rig, () => !timers(rig).some(timer => timer.kind === "refresh"), ["refresh"]));
    assert.deepEqual(timers(rig).filter(timer => timer.kind === "refresh"), []);
    // The end of #1 (with M1 in too): the round's post step asks nothing, and the round goes on to announce Cy or M1.
    ok(await rig.click("giveaways:join:1", { messageId: posts[0], user: person(1) }));
    const end = await rig.command("giveaway end", { giveaway: 1 });
    ok(end);
    later.push(end);
    assert.deepEqual([giveaway(rig, 1).status, giveaway(rig, 1).step], ["ended", ""]);
    assert.equal(congrats([end]), 1);
    // A Reroll from the page in that channel: the same.
    const first = winners(rig, 1).find(w => w.status === "won")!;
    const reroll = await rig.pageAs("owner", "method", "giveaways_run", { action: "reroll", giveaway: 1, member: first.user_id });
    ok(reroll);
    later.push(reroll);
    assert.match(String((reroll.outcome.result as { done: string }).done), /^Drew (Cy|M1) in place of (Cy|M1)\.$/);
    assert.equal(congrats([reroll]), 1);
    assert.equal(asked(later), 0, "nothing more asked of Discord while the mark holds");

    // Ten minutes on, the mark has run out: the next change asks once, is refused again, and the mark starts again.
    rig.exec("update kv set value = ? where key = ?", JSON.stringify(Date.now() - 10 * 60_000 - 1_000), key);
    rig.exec("update giveaways_giveaways set shown_at = shown_at - 10000");
    const after = await rig.click("giveaways:join:2", { messageId: privateReplies[1], user: bo });
    ok(after);
    assert.equal(asked([after]), 1);
    assert.ok(Math.abs(mark()[0]! - Date.now()) < 60_000, "the mark starts again");
    // The mark is this channel's alone: a giveaway in #levels edits its post as usual.
    const { post: elsewhere } = await start(rig, { duration: "1d", channel: IDS.levels });
    assert.equal(postEdits([await rig.click("giveaways:join:6", { messageId: elsewhere, channel: IDS.levels, user: bo })], elsewhere).length, 1);
  } finally { rig.close(); }
});
