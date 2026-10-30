// Critic round 2: busy (rate-capped) reads at every point of a draw, reroll and claim redraw; a crash after a busy stop;
// a busy edit of the post at the end.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const { generator, pickFrom } = await import(W + "/templates/lib/giveaways/draw.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const BUSY = "slow down: camel allows 200 Discord actions per 10 seconds";
const SEED = "89abcdef0123456789abcdef01234567";
const person = (n: number) => ({ id: `30000000000000${String(1000 + n)}`, name: `P${n}` });
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const said = (run: any) => run.actions.filter((a: any) => a.type === "reply" || a.type === "edit").map((a: any) => textOf(a.message)).join(" | ");
const giveaway = (rig: any, n = 1) => rig.query("select * from giveaways_giveaways where number = ?", n)[0];
const winners = (rig: any, n = 1) => rig.query("select user_id, status, round, reason, replaces, out_round from giveaways_winners where number = ? order by round, drawn_at, user_id", n);
const endTimer = (rig: any) => rig.query("select due from core_timers where module = 'giveaways' and kind = 'end'")[0]?.due;
function setGiveaways(rig: any, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, "giveaways", JSON.stringify(values));
}
async function fire(rig: any, times = 10) {
  const runs: any[] = [];
  for (let i = 0; i < times; i++) {
    rig.exec("update core_timers set due = ? where module = 'giveaways' and kind = 'end'", Date.now() - 1);
    const r = await rig.alarm();
    if (!r) break;
    assert.equal(r.outcome.ok, true, r.outcome.error);
    runs.push(r);
    if (giveaway(rig).step === "") break;
  }
  return runs;
}
/** The order the draw takes people in (round `round`), every one of them, from `entries`. */
function order(entries: Array<{ user: string; tickets: number }>, round = 1): string[] {
  const random = generator(SEED, round);
  let left = [...entries];
  const out: string[] = [];
  while (left.length) {
    const total = left.reduce((sum, e) => sum + e.tickets, 0);
    const picked = pickFrom(left, Math.floor(random() * total))!;
    out.push(picked.user);
    left = left.filter(e => e.user !== picked.user);
  }
  return out;
}
/** A giveaway with `count` entrants (an hour ago), its key set to SEED. */
async function setUp(rig: any, count: number, options: Record<string, string | number> = {}) {
  const s = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options });
  assert.equal(s.outcome.ok, true, s.outcome.error);
  const post = sends(s)[0].id;
  for (let n = 0; n < count; n++) rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 1, ?, ?, 1, ?)", IDS.guildA, person(n).id, person(n).name, Date.now() - 3_600_000);
  rig.exec("update giveaways_giveaways set entries = ?, tickets = ?, seed = ?", count, count, SEED);
  return post;
}
const entrants = (count: number) => Array.from({ length: count }, (_, n) => ({ user: person(n).id, tickets: 1 }));

test("busy on the 1st, 2nd and last (3rd) pick: nothing saved for them, 30 s on, then the same 3 as an uncut draw, announced once", { timeout: 120_000 }, async () => {
  const expected = order(entrants(10)).slice(0, 3);
  for (const k of [0, 1, 2]) {
    const rig = await TemplateRig.start(["giveaways"], pool);
    try {
      setGiveaways(rig, { logChannel: IDS.levels });
      await setUp(rig, 10, { winners: 3 });
      rig.refusals.set(`fetchMember:${expected[k]}`, BUSY);
      const end = await rig.command("giveaway end");
      assert.match(said(end), /is ending/);
      assert.equal(winners(rig).length, k, `k=${k}: saved before the busy one`);
      assert.deepEqual([giveaway(rig).step, giveaway(rig).tries, giveaway(rig).status], ["draw", 0, "running"]);
      assert.ok(Math.abs(endTimer(rig) - (Date.now() + 30_000)) < 5_000);
      assert.equal(sends(end).length, 0, "no announcement, no log");
      rig.refusals.delete(`fetchMember:${expected[k]}`);
      const runs = await fire(rig);
      assert.deepEqual(winners(rig).map((w: any) => w.user_id).sort(), [...expected].sort(), `k=${k}`);
      const all = runs.flatMap(sends);
      assert.equal(all.filter((s: any) => s.channel === IDS.general).length, 1, "one announcement");
      assert.equal(all.filter((s: any) => s.channel === IDS.levels).length, 1, "one log");
    } finally { rig.close(); }
  }
});

test("busy on the 50th pick of a draw where everyone skips: 49 saved, then the 50th skipped and the cap holds across the resume", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await setUp(rig, 60, { role: IDS.roleA }); // nobody has roleA now
    const drawOrder = order(entrants(60));
    rig.refusals.set(`fetchMember:${drawOrder[49]}`, BUSY);
    await rig.command("giveaway end");
    assert.equal(winners(rig).length, 49);
    rig.refusals.delete(`fetchMember:${drawOrder[49]}`);
    const runs = await fire(rig);
    const w = winners(rig);
    assert.equal(w.length, 50);
    assert.deepEqual(w.map((x: any) => x.user_id).sort(), drawOrder.slice(0, 50).sort());
    assert.ok(w.every((x: any) => x.status === "skipped" && x.reason === "role"));
    assert.equal(runs.flatMap(sends).filter((s: any) => s.channel === IDS.general).length, 1);
    console.log("announcement:", textOf(runs.flatMap(sends).find((s: any) => s.channel === IDS.general).message));
  } finally { rig.close(); }
});

test("busy during a reroll: the old winner is out, refusals while paused, then one announcement of the new winner", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await setUp(rig, 5);
    await rig.command("giveaway end");
    const first = winners(rig)[0].user_id;
    assert.equal(first, order(entrants(5))[0]);
    rig.refusals.set("fetchMember", BUSY);
    const reroll = await rig.command("giveaway reroll", { member: first });
    console.log("reroll reply:", said(reroll));
    assert.match(said(reroll), /Drawing a new winner for giveaway #1/);
    assert.deepEqual([giveaway(rig).round, giveaway(rig).step], [2, "draw"]);
    assert.equal(winners(rig).find((w: any) => w.user_id === first).status, "replaced");
    console.log("reroll again:", said(await rig.command("giveaway reroll", { giveaway: 1 })));
    console.log("cancel:", said(await rig.command("giveaway cancel", { giveaway: 1 })));
    console.log("results:", said(await rig.click("giveaways:results:1", { messageId: post, user: { id: first, name: "P" } })));
    console.log("old winner claim:", said(await rig.click("giveaways:claim:1", { messageId: post, user: { id: first, name: "P" } })));
    rig.refusals.delete("fetchMember");
    const runs = await fire(rig);
    const announced = runs.flatMap(sends).filter((s: any) => s.channel === IDS.general);
    assert.equal(announced.length, 1);
    console.log("announcement:", textOf(announced[0].message));
    const fresh = winners(rig).filter((w: any) => w.round === 2 && w.status === "won");
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].replaces, first);
    // Round 2's order: the 5 less the first winner.
    assert.equal(fresh[0].user_id, order(entrants(5).filter(e => e.user !== first), 2)[0]);
  } finally { rig.close(); }
});

test("busy during a reroll that then finds nobody else who can win: the old winner is restored; what staff hear", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    await setUp(rig, 2); // no staff log
    await rig.command("giveaway end");
    const first = winners(rig)[0].user_id;
    const other = entrants(2).map(e => e.user).find(u => u !== first)!;
    rig.roles.set(other, new Set([IDS.roleC]));
    setGiveaways(rig, { blockedRoles: [IDS.roleC] });
    rig.refusals.set("fetchMember", BUSY);
    const reroll = await rig.command("giveaway reroll", { member: first });
    console.log("reroll reply:", said(reroll));
    rig.refusals.delete("fetchMember");
    const runs = await fire(rig);
    console.log("after resume, sends:", runs.flatMap(sends).length, "| edits:", runs.flatMap((r: any) => r.actions.filter((a: any) => a.type === "edit")).map((a: any) => textOf(a.message)).join(" / "));
    assert.deepEqual(winners(rig).map((w: any) => [w.user_id === first ? "first" : "other", w.status]), [["first", "won"], ["other", "skipped"]]);
    console.log("list:", said(await rig.command("giveaway list")));
    // The same winner can be rerolled again later (out_round left at 2).
    console.log("winners rows:", JSON.stringify(winners(rig)));
  } finally { rig.close(); }
});

test("busy during a claim redraw: expired, paused, then one announcement; redraws counted once", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels, claimTime: 3_600_000 });
    await setUp(rig, 4);
    await rig.command("giveaway end");
    const first = winners(rig)[0].user_id;
    rig.exec("update giveaways_winners set claim_by = ?", Date.now() - 1000);
    rig.exec("update core_timers set due = ? where kind = 'claim'", Date.now() - 1000);
    rig.refusals.set("fetchMember", BUSY);
    const claimRun = await rig.alarm();
    assert.equal(claimRun.outcome.ok, true);
    assert.deepEqual([giveaway(rig).round, giveaway(rig).step, giveaway(rig).redraws], [2, "draw", 1]);
    assert.equal(winners(rig).find((w: any) => w.user_id === first).status, "expired");
    assert.ok(Math.abs(endTimer(rig) - (Date.now() + 30_000)) < 5_000);
    rig.refusals.delete("fetchMember");
    const runs = await fire(rig);
    const announced = runs.flatMap(sends).filter((s: any) => s.channel === IDS.general);
    assert.equal(announced.length, 1);
    console.log("claim redraw announcement:", textOf(announced[0].message));
    assert.equal(giveaway(rig).redraws, 1);
    console.log("timers:", JSON.stringify(rig.query("select kind, key from core_timers where module = 'giveaways' order by kind, key")));
  } finally { rig.close(); }
});

test("a crash (writes undone) after a busy stop and a resumed run that announced: the redo names the same winners", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways"]);
  const path = "lib/giveaways/index.ts";
  const from = `    if (timer.kind === "end") await runRound(ctx, core, timer.guild, number);`;
  assert.ok(files[path].includes(from));
  files[path] = files[path].replace(from, `    if (timer.kind === "end") {\n      await runRound(ctx, core, timer.guild, number);\n      if ((await ctx.sql.query("select name from sqlite_master where name = 'crash_once'")).length) throw new Error("the event died");\n    }`);
  const rig = await TemplateRig.start(files, pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await setUp(rig, 10, { winners: 3 });
    const expected = order(entrants(10)).slice(0, 3);
    rig.refusals.set(`fetchMember:${expected[1]}`, BUSY);
    await rig.command("giveaway end");
    assert.equal(winners(rig).length, 1);
    rig.refusals.delete(`fetchMember:${expected[1]}`);
    rig.exec("create table crash_once (x integer primary key)");
    rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1);
    const crashed = await rig.alarm();
    console.log("crashed run sends:", sends(crashed).map((s: any) => `${s.channel}: ${textOf(s.message).split("\n")[0]}`).join(" || "));
    console.log("after crash:", JSON.stringify([giveaway(rig).step, giveaway(rig).status, winners(rig).length]));
    rig.exec("drop table crash_once");
    const runs = await fire(rig);
    const redo = runs.flatMap(sends).filter((s: any) => s.channel === IDS.general);
    console.log("redo sends:", redo.map((s: any) => textOf(s.message).split("\n")[0]).join(" || "));
    assert.deepEqual(winners(rig).map((w: any) => w.user_id).sort(), [...expected].sort());
  } finally { rig.close(); }
});

test("a busy edit of the post at the end: does the post ever show the end?", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const post = await setUp(rig, 3);
    rig.refusals.set(`edit:${post}`, BUSY);
    const end = await rig.command("giveaway end");
    console.log("end reply:", said(end).slice(0, 200));
    rig.refusals.delete(`edit:${post}`);
    const runs = await fire(rig);
    const postEdits = [end, ...runs].flatMap((r: any) => r.actions.filter((a: any) => a.type === "edit" && a.messageId === post));
    console.log("post edits after the busy one:", postEdits.length, "| step:", giveaway(rig).step, "| status:", giveaway(rig).status, "| end timer:", endTimer(rig));
    console.log("logs:", end.logs.filter((l: string) => /giveaways/.test(l)).join(" / ").slice(0, 300));
  } finally { rig.close(); }
});
