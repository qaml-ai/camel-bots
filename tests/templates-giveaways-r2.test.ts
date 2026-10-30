// lib/giveaways, after its second review: each fix, as the server would
// meet it. The first file (templates-giveaways.test.ts) has the acceptance scenarios; this one has what the second review found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { generator } from "../templates/lib/giveaways/draw.ts";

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
const sentText = (run: Run) => textOf(sends(run).map(action => action.message));

type Row = Record<string, unknown>;
const giveaway = (rig: TemplateRig, n = 1) => rig.query<Row>("select * from giveaways_giveaways where guild_id = ? and number = ?", IDS.guildA, n)[0]!;
const winners = (rig: TemplateRig, n = 1) => rig.query<{ user_id: string; status: string; round: number; reason: string; replaces: string | null; out_round: number | null }>("select user_id, status, round, reason, replaces, out_round from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", IDS.guildA, n);
const timers = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number }>("select kind, key, due from core_timers where module = 'giveaways' order by kind, key");
const queued = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'giveaways'")[0]!.n;
function setGiveaways(rig: TemplateRig, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, "giveaways", JSON.stringify(values));
}

/** The bot's files with giveaways, each `[file, from, to]` change made to its copy of the module. */
async function files(changes: Array<[string, string, string]> = []): Promise<Record<string, string>> {
  const { files: made } = await assembleTemplate(["giveaways"]);
  for (const [file, from, to] of changes) {
    const path = `lib/giveaways/${file}`;
    assert.ok(made[path]!.includes(from), `${path} has ${from}`);
    made[path] = made[path]!.replace(from, to);
  }
  return made;
}

async function start(rig: TemplateRig, options: Record<string, string | number> = {}): Promise<{ run: Run; post: string }> {
  const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options });
  ok(run);
  const post = sends(run)[0];
  return { run, post: post && "id" in post ? post.id : "" };
}

/** Fire core's timer alarm until `done` holds (or `most` times): what each run did. */
async function fireUntil(rig: TemplateRig, done: () => boolean, most = 20): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < most && !done(); i++) {
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
const ended = (rig: TemplateRig, n = 1) => () => giveaway(rig, n).status !== "running" && giveaway(rig, n).step === "";
/** Jobs the queue holds back after Discord said wait are due a minute on: make them due now. */
const dueNow = (rig: TemplateRig) => rig.exec("update core_queue set not_before = 0");

test("S2 a busy edit of the ended post is tried again: the post shows the end and Results, and the winners are announced once", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const { post } = await start(rig, { duration: "1d" });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    rig.refusals.set(`edit:${post}`, BUSY);
    const end = await rig.command("giveaway end");
    assert.match(said(end), /^Giveaway #1 is ending\. The winners will be announced in a minute\.$/m);
    // The post still shows Join, so the step stays and goes on 30 s later; being slowed down is no failure.
    assert.deepEqual([giveaway(rig).step, giveaway(rig).status, giveaway(rig).tries], ["post", "running", 0]);
    assert.ok(Math.abs(timers(rig).find(t => t.kind === "end")!.due - (Date.now() + 30_000)) < 5_000);
    assert.equal(sends(end).length, 0, "no announcement before the post shows the end");

    rig.refusals.delete(`edit:${post}`);
    const runs = await fireUntil(rig, ended(rig));
    const shown = runs.flatMap(edits).filter(edit => edit.type === "edit" && edit.messageId === post).pop()!;
    const first = winners(rig)[0]!.user_id;
    assert.match(textOf("message" in shown ? shown.message : null), new RegExp(`🏆 Won by <@${first}>\\.`));
    assert.ok(components("message" in shown ? shown.message : {}).some(button => button.customId === "giveaways:results:1"), "Results is on the post");
    assert.equal(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).length, 1, "one announcement");
    assert.equal(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.levels).length, 1, "one log");
    assert.equal(giveaway(rig).status, "ended");
    assert.ok(!timers(rig).some(t => t.kind === "end"));

    // A redraw's edit of the post is retried the same way, and its winner announced once.
    rig.refusals.set(`edit:${post}`, BUSY);
    const reroll = await rig.command("giveaway reroll", { member: first });
    assert.match(said(reroll), /^Drawing a new winner for giveaway #1\./m);
    assert.deepEqual([giveaway(rig).round, giveaway(rig).step], [2, "post"]);
    rig.refusals.delete(`edit:${post}`);
    const again = await fireUntil(rig, ended(rig));
    const second = winners(rig).find(w => w.round === 2)!.user_id;
    assert.notEqual(second, first);
    const redrawn = again.flatMap(edits).filter(edit => edit.type === "edit" && edit.messageId === post).pop()!;
    assert.match(textOf("message" in redrawn ? redrawn.message : null), new RegExp(`🏆 Won by <@${second}>\\.`));
    assert.equal(again.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).length, 1, "one announcement of the new winner");
  } finally { rig.close(); }
});

test("S3 the host's claim notice, slowed down by Discord, is tried again and not lost", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { claimTime: 3_600_000, logChannel: IDS.levels });
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    await rig.command("giveaway end");
    rig.refusals.set(`send:${IDS.levels}`, BUSY);
    const claim = await rig.click("giveaways:claim:1", { messageId: post, user: bo });
    ok(claim);
    assert.match(said(claim), /^You claimed \*\*Nitro\*\*\. Ada will be in touch\.$/m);
    assert.equal(winners(rig)[0]!.status, "claimed");
    assert.equal(queued(rig), 1, "the notice waits in the queue");

    // Discord is still slow: the notice stays queued, uncounted.
    const slow = await rig.alarm();
    ok(slow!);
    assert.equal(sends(slow!).length, 0);
    assert.equal(queued(rig), 1);
    assert.equal(rig.query<{ tries: number }>("select tries from core_queue where module = 'giveaways'")[0]!.tries, 0, "being slowed down is no failure");

    // Discord answers: the host is told, in the staff log, once.
    rig.refusals.delete(`send:${IDS.levels}`);
    dueNow(rig);
    const runs = await fireUntil(rig, () => queued(rig) === 0);
    const told = runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.levels);
    assert.equal(told.length, 1);
    assert.match(textOf(told[0]!.message), new RegExp(`🎁 Bo claimed \\*\\*Nitro\\*\\* \\(giveaway #1\\)\\. <@${IDS.ada}>, please hand it over\\.`));
    assert.ok(!sentText(slow!).includes("claimed"));
  } finally { rig.close(); }
});

test("N3 the Cancel buttons check for staff: a member sending their ids is refused and nothing is cancelled", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: cy }));
    const asked = await rig.click("giveaways:ask-cancel:1", { user: bo });
    assert.match(said(asked), /^Only staff can run giveaways\./m);
    assert.ok(!asked.actions.some(action => "message" in action && components(action.message).some(item => item.customId === "giveaways:cancel:1")), "no confirm button for Bo");
    const cancelled = await rig.click("giveaways:cancel:1", { messageId: post, user: bo });
    assert.match(said(cancelled), /^Only staff can run giveaways\./m);
    assert.equal(giveaway(rig).status, "running");
    assert.equal(rig.query("select * from giveaways_entries").length, 1, "the entries stay");
    assert.ok(timers(rig).some(t => t.kind === "end"), "the end timer stays");
    assert.equal(edits(cancelled).length, 0, "the post isn't touched");
    // Staff (Ada, the owner) still can.
    const confirm = await rig.click("giveaways:ask-cancel:1");
    assert.ok(confirm.actions.some(action => "message" in action && components(action.message).some(item => item.customId === "giveaways:cancel:1")));
    assert.match(said(await rig.click("giveaways:cancel:1")), /Giveaway #1 is cancelled\./);
    assert.equal(giveaway(rig).status, "cancelled");
  } finally { rig.close(); }
});

test("N2 numbers are formatted with core's formatNumber, never toLocaleString, and still read '1,000'", { skip, timeout: 120_000 }, async () => {
  const { files: made } = await assembleTemplate(["giveaways"]);
  const using = Object.entries(made).filter(([path, text]) => path.startsWith("lib/giveaways/") && /toLocale/.test(text)).map(([path]) => path);
  assert.deepEqual(using, []);
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const refused = await rig.command("giveaway start", { prize: "Nitro", duration: "1d", about: "x".repeat(1001) });
    assert.match(said(refused), /^Keep the about text under 1,000 characters\.$/m);
  } finally { rig.close(); }
});

test("N4 a start Discord slowed down says so in plain words, and saves nothing", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    rig.refusals.set(`send:${IDS.general}`, BUSY);
    const busy = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    ok(busy);
    assert.equal(said(busy), "I couldn't post the giveaway because Discord is busy right now. Try again in a minute.");
    assert.doesNotMatch(said(busy), /slow down|camel allows/);
    assert.deepEqual(rig.query("select * from giveaways_giveaways"), []);
    assert.deepEqual(timers(rig), []);
    rig.refusals.delete(`send:${IDS.general}`);
    assert.match(said((await start(rig)).run), /Posted giveaway #1/);
  } finally { rig.close(); }
});

test("N5 a blank prize is refused, with nothing posted", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    for (const prize of ["", "   "]) {
      const refused = await rig.command("giveaway start", { prize, duration: "1d" });
      ok(refused);
      assert.equal(said(refused), "Say what they win.");
      assert.equal(sends(refused).length, 0);
    }
    assert.deepEqual(rig.query("select * from giveaways_giveaways"), []);
  } finally { rig.close(); }
});

test("N6 a winner staff replaced who presses Claim is told so, not that the time ran out", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { claimTime: 3_600_000 });
    const { post } = await start(rig, { duration: "1d" });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    await rig.command("giveaway end");
    const first = winners(rig)[0]!.user_id;
    await rig.command("giveaway reroll", { member: first });
    assert.equal(winners(rig).find(w => w.user_id === first)!.status, "replaced");
    const pressed = await rig.click("giveaways:claim:1", { user: first === bo.id ? bo : cy });
    assert.equal(said(pressed), "Staff drew a new winner in your place, so this prize isn't yours to claim.");
    assert.equal(winners(rig).find(w => w.user_id === first)!.status, "replaced", "nothing changed");
  } finally { rig.close(); }
});

test("N8 the daily sweep keeps a server's newest giveaway with its winners, and deletes the older ones whole", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    for (const [number, user] of [[1, bo], [2, cy]] as const) {
      const { post } = await start(rig, { duration: "1d" });
      ok(await rig.click(`giveaways:join:${number}`, { messageId: post, user }));
      await rig.command("giveaway end");
    }
    assert.deepEqual(winners(rig, 1).map(w => w.user_id), [IDS.bo]);
    assert.deepEqual(winners(rig, 2).map(w => w.user_id), [IDS.cy]);
    // Both ended over a year ago.
    rig.exec("update giveaways_giveaways set ends_at = ?", Date.now() - 400 * 86_400_000);
    ok((await rig.schedule("core:sweep"))!);
    assert.deepEqual(rig.query("select number from giveaways_giveaways"), [{ number: 2 }]);
    assert.deepEqual(winners(rig, 1), [], "the older one is gone whole");
    assert.deepEqual(winners(rig, 2).map(w => [w.user_id, w.status]), [[IDS.cy, "won"]], "the newest keeps its winners");
    assert.deepEqual(rig.query("select * from giveaways_entries"), [], "entries go at 30 days");
  } finally { rig.close(); }
});

test("N10 a redraw's announcement names the winner it replaced once, whether staff rerolled or the prize went unclaimed", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { claimTime: 3_600_000 });
    const { post } = await start(rig, { duration: "1d" });
    for (const user of [bo, cy]) ok(await rig.click("giveaways:join:1", { messageId: post, user }));
    // A third entrant (Di), so there are people left to draw twice.
    rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 1, '300000000000000099', 'Di', 1, ?)", IDS.guildA, Date.now() - 3_600_000);
    rig.exec("update giveaways_giveaways set entries = 3, tickets = 3");
    await rig.command("giveaway end");
    const names = new Map([[bo.id, "Bo"], [cy.id, "Cy"], ["300000000000000099", "Di"]]);
    const first = names.get(winners(rig)[0]!.user_id)!;
    const countNames = (text: string) => text.match(/\b(Bo|Cy|Di)\b/g)?.length ?? 0;

    // The prize goes unclaimed: the claim timer draws someone else.
    const redone = await fireUntil(rig, () => Number(giveaway(rig).redraws) === 1);
    const unclaimed = textOf(redone.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).map(send => send.message));
    assert.match(unclaimed, new RegExp(`^🎉 Congratulations <@\\d+>! You won \\*\\*Nitro\\*\\* in place of ${first}, who didn't claim it in time\\.$`, "m"));
    assert.equal(countNames(unclaimed), 1, unclaimed);

    // Staff reroll the new winner: one "in place of", then "Staff drew a new winner."
    const second = winners(rig).find(w => w.round === 2)!.user_id;
    const rerolled = await rig.command("giveaway reroll", { member: second });
    ok(rerolled);
    const staff = sentText(rerolled);
    assert.match(staff, new RegExp(`^🎉 Congratulations <@\\d+>! You won \\*\\*Nitro\\*\\* in place of ${names.get(second)}\\. Staff drew a new winner\\.$`, "m"));
    assert.equal(countNames(staff), 1, staff);
  } finally { rig.close(); }
});

test("N7 a draw Discord keeps slowing down shows in /settings after 10 minutes, goes on trying, and clears when it's done", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const problems = () => rig.query<{ purpose: string; detail: string }>("select purpose, detail from core_problems where module = 'giveaways'");
    const { post } = await start(rig, { duration: "1d" });
    ok(await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    rig.refusals.set("fetchMember", BUSY);
    const end = await rig.command("giveaway end");
    assert.match(said(end), /is ending/);
    // The first wait is noted, and says nothing yet.
    assert.ok(Math.abs(Number(giveaway(rig).busy_since) - Date.now()) < 5_000);
    assert.deepEqual(problems(), []);

    // Ten minutes on and still slowed down: /settings says so, and the draw keeps its retry and its tries.
    rig.exec("update giveaways_giveaways set busy_since = ?", Date.now() - 11 * 60_000);
    ok((await rig.alarm())!);
    assert.deepEqual(problems().map(p => p.purpose), ["draw-1"]);
    assert.match(problems()[0]!.detail, /^Giveaway #1 is waiting for Discord, which keeps asking the bot to slow down\. The bot keeps trying\. To try now, run \/end giveaway:1\.$/);
    assert.deepEqual([giveaway(rig).step, giveaway(rig).tries], ["draw", 0]);
    assert.ok(Math.abs(timers(rig).find(t => t.kind === "end")!.due - (Date.now() + 30_000)) < 5_000);

    // Discord answers: the draw finishes and the note goes.
    rig.refusals.delete("fetchMember");
    await fireUntil(rig, ended(rig));
    assert.deepEqual(problems(), []);
    assert.equal(giveaway(rig).busy_since, 0);
    assert.equal(winners(rig).length, 1);
  } finally { rig.close(); }
});

// The draw order of S4's entrants: one entry each, so the draw picks the person at index floor(random() × people left)
// of those left (user id order), and a resumed or fresh run with the same key picks the same.
const SEED = "89abcdef0123456789abcdef01234567";
const person = (n: number) => ({ id: `30000000000000${String(1000 + n)}`, name: `M${n}` });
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
const everyone = (count: number) => Array.from({ length: count }, (_, n) => person(n).id);

// /end names a stop at the skip cap in its reply only when one run reaches the cap, which the shipped PICKS_PER_RUN (100)
// never does (the cap is 200 skips in a row). So these two raise it above the cap: a run of 206 picks is about 850
// calls, as it was before the limit. templates-giveaways-ship.test.ts has the shipped limit's own tests (CL).
const wholeCap = () => files([["config.ts", "export const PICKS_PER_RUN = 100;", "export const PICKS_PER_RUN = 250;"]]);

test("S4 skips are counted in a row, not in all: 1000 entrants, 34 of them eligible, 3 winners, and all 3 are found", { skip, timeout: 240_000 }, async () => {
  const entrants = everyone(1000);
  const eligible = new Set(entrants.filter((_, n) => n % 30 === 0));
  // The premise: more than the old cap of 50 skips come before the third winner, and never 200 in a row.
  const order = drawOrder(entrants, 1, 600);
  const expected: string[] = [];
  let run = 0, longest = 0, skipsBefore = 0;
  for (const id of order) {
    if (expected.length === 3) break;
    if (eligible.has(id)) { expected.push(id); run = 0; } else { run++; skipsBefore++; longest = Math.max(longest, run); }
  }
  assert.equal(expected.length, 3);
  assert.ok(skipsBefore > 50 && longest < 200, `the seed's draw: ${skipsBefore} skips in all, ${longest} in a row`);

  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 1000, { winners: 3 });
    for (const id of eligible) rig.roles.set(id, new Set([IDS.roleA]));
    const runs = [await rig.command("giveaway end"), ...(await fireUntil(rig, ended(rig)))];
    const drawn = winners(rig);
    assert.deepEqual(drawn.filter(w => w.status === "won").map(w => w.user_id).sort(), [...expected].sort());
    assert.equal(drawn.filter(w => w.status === "skipped").length, skipsBefore, "everyone skipped on the way is kept");
    const shown = runs.flatMap(edits).filter(edit => edit.type === "edit" && edit.messageId === post).pop()!;
    assert.match(textOf("message" in shown ? shown.message : null), /🏆 Won by <@\d+>, <@\d+> and <@\d+>\./);
    const told = textOf(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).map(send => send.message));
    assert.doesNotMatch(told, /stopped|Only \d+ could win/);
    assert.doesNotMatch(textOf(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.levels).map(send => send.message)), /stopped after/);
  } finally { rig.close(); }
});

test("S4 a draw that stops at 200 skips in a row says so, never 'nobody could win', and /reroll draws on from the people never drawn", { skip, timeout: 240_000 }, async () => {
  const rig = await TemplateRig.start(await wholeCap(), pool);
  rig.discordActionCap = Infinity; // 250 picks a run is this test's own limit: live draws stop at 100.
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 250);
    // Nobody has the role (it was deleted): the draw stops after 200 in a row, with 50 never drawn.
    const end = await rig.command("giveaway end");
    const runs = [end, ...(await fireUntil(rig, ended(rig)))];
    assert.equal(winners(rig).length, 200);
    assert.ok(winners(rig).every(w => w.status === "skipped"));
    assert.equal(giveaway(rig).status, "ended");
    const shown = runs.flatMap(edits).filter(edit => edit.type === "edit" && edit.messageId === post).pop()!;
    assert.match(textOf("message" in shown ? shown.message : null), /The draw stopped before it found a winner\. Staff can draw again\./);
    const told = textOf(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).map(send => send.message));
    assert.match(told, /The draw for \*\*Nitro\*\* stopped before it found a winner\. Staff can draw again\./);
    const logged = textOf(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.levels).map(send => send.message));
    assert.match(logged, /⚠️ The draw for giveaway #1 stopped after 200 people in a row who couldn't win\. Check who can enter, then use \/reroll to draw again\./);
    for (const text of [textOf("message" in shown ? shown.message : null), told, logged]) assert.doesNotMatch(text, /Nobody who entered/);
    assert.ok(logged.indexOf("stopped after") < logged.indexOf("Skipped M"), "the stop is above the skips, which a long log cuts");
    assert.match(said(end), /^Giveaway #1 ended, but the draw stopped early\. It found no winner\. To draw more, use \/reroll\.$/m);

    // The role is back for the 50 never drawn: /reroll draws for the empty place, from them only.
    const drawn = new Set(winners(rig).map(w => w.user_id));
    const rest = everyone(250).filter(id => !drawn.has(id));
    assert.equal(rest.length, 50);
    for (const id of rest) rig.roles.set(id, new Set([IDS.roleA]));
    const reroll = await rig.command("giveaway reroll");
    const winner = drawOrder(rest, 2, 1)[0]!;
    assert.match(said(reroll), new RegExp(`^Drew <@${winner}> for the empty place\\.$`, "m"));
    assert.deepEqual(winners(rig).filter(w => w.status === "won").map(w => [w.user_id, w.round]), [[winner, 2]]);
    const redone = textOf(reroll.actions.filter(action => action.type === "edit" && action.messageId === post).map(action => ("message" in action ? action.message : null)));
    assert.match(redone, new RegExp(`🏆 Won by <@${winner}>\\.`));
    assert.match(sentText(reroll), new RegExp(`🎉 Congratulations <@${winner}>! You won \\*\\*Nitro\\*\\*\\.`));
    assert.doesNotMatch(sentText(reroll), /in place of/);
    assert.match(textOf(reroll.actions.filter(action => action.type === "send" && action.channel === IDS.levels).map(action => ("message" in action ? action.message : null))), /🔁 Ada drew again for giveaway #1\. M\d+ won\./);
    // Nobody is left empty now: a plain /reroll replaces the one winner.
    assert.match(said(await rig.command("giveaway reroll")), /^Drew <@\d+> in place of M\d+\.$/m);
  } finally { rig.close(); }
});

test("S4 a draw that stops after finding some: the announcement says it stopped early, and /reroll fills the empty place", { skip, timeout: 240_000 }, async () => {
  const entrants = everyone(250);
  const order = drawOrder(entrants, 1, 250);
  const first = order[5]!;
  const rig = await TemplateRig.start(await wholeCap(), pool);
  rig.discordActionCap = Infinity; // 250 picks a run is this test's own limit: live draws stop at 100.
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await crowd(rig, 250, { winners: 2 });
    rig.roles.set(first, new Set([IDS.roleA]));
    const end = await rig.command("giveaway end");
    const runs = [end, ...(await fireUntil(rig, ended(rig)))];
    // The 5 skipped before the winner, and the 200 in a row after him: his win started the count again.
    assert.deepEqual(winners(rig).map(w => w.status), [...Array(5).fill("skipped"), "won", ...Array(200).fill("skipped")]);
    const told = textOf(runs.flatMap(sends).filter(send => send.type === "send" && send.channel === IDS.general).map(send => send.message));
    assert.match(told, new RegExp(`Congratulations <@${first}>`));
    assert.match(told, /The draw stopped early, so there is 1 winner instead of 2\. Staff can draw the rest\./);
    assert.doesNotMatch(told, /Only 1 could win/);
    assert.match(said(end), new RegExp(`^Giveaway #1 ended, but the draw stopped early\\. Won by <@${first}>\\. To draw more, use /reroll\\.$`, "m"));

    const rest = entrants.filter(id => !winners(rig).some(w => w.user_id === id));
    for (const id of rest) rig.roles.set(id, new Set([IDS.roleA]));
    const reroll = await rig.command("giveaway reroll");
    const second = drawOrder(rest, 2, 1)[0]!;
    assert.match(said(reroll), new RegExp(`^Drew <@${second}> for the empty place\\.$`, "m"));
    assert.deepEqual(winners(rig).filter(w => w.status === "won").map(w => w.user_id).sort(), [first, second].sort());
    assert.match(sentText(reroll), new RegExp(`Congratulations <@${second}>`));
    assert.doesNotMatch(sentText(reroll), /instead of 2|in place of/);
  } finally { rig.close(); }
});
