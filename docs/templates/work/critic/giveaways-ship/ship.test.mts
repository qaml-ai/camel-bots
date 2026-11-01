// Ship review (after round 2's fixes): the 200-in-a-row skip cap stays exact across busy resumes; what staff read when a
// redraw stops at the cap; the Manage Server recipe after N3; a cancel whose post edit Discord slowed down.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ab24e5b74d4c8e0df";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const { generator } = await import(W + "/templates/lib/giveaways/draw.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const BUSY = "slow down: camel allows 200 Discord actions per 10 seconds";
const SEED = "89abcdef0123456789abcdef01234567";
const bo = { id: IDS.bo, name: "Bo" };
const id = (n: number) => `30000000000000${String(1000 + n)}`;
const everyone = (count: number) => Array.from({ length: count }, (_, n) => id(n));
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const said = (run: any) => run.actions.filter((a: any) => a.type === "reply" || a.type === "edit").map((a: any) => textOf(a.message)).join(" | ");
const giveaway = (rig: any) => rig.query("select * from giveaways_giveaways where number = 1")[0];
const rows = (rig: any) => rig.query("select user_id, status, round from giveaways_winners where number = 1 order by round, drawn_at, user_id");
const logOf = (runs: any[]) => runs.flatMap(sends).filter((s: any) => s.channel === IDS.levels).map((s: any) => textOf(s.message).split("\n").filter((l: string) => !l.startsWith("Skipped")).join(" / ")).join(" || ");
function setGiveaways(rig: any, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, 'giveaways', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
}
function drawOrder(people: readonly string[], round: number, count: number): string[] {
  const random = generator(SEED, round);
  const left = [...people].sort();
  const out: string[] = [];
  while (out.length < count && left.length) out.push(left.splice(Math.floor(random() * left.length), 1)[0]!);
  return out;
}
async function crowd(rig: any, count: number, options: Record<string, string | number> = {}) {
  const s = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", role: IDS.roleA, ...options });
  assert.equal(s.outcome.ok, true, s.outcome.error);
  rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) select ?, 1, '30000000000000' || (1000 + value), 'M' || value, 1, ? from (with recursive c(value) as (select 0 union all select value + 1 from c where value < ?) select value from c)", IDS.guildA, Date.now() - 3_600_000, count - 1);
  rig.exec("update giveaways_giveaways set entries = ?, tickets = ?, seed = ?", count, count, SEED);
  return sends(s)[0].id as string;
}
async function fire(rig: any, most = 40) {
  const runs: any[] = [];
  for (let i = 0; i < most; i++) {
    rig.exec("update core_timers set due = ? where module = 'giveaways' and kind = 'end'", Date.now() - 1);
    const r = await rig.alarm();
    if (!r) break;
    assert.equal(r.outcome.ok, true, r.outcome.error);
    runs.push(r);
    if (giveaway(rig).step === "") break;
  }
  return runs;
}

test("busy resumes inside a skip run, on a winner, and on the 200th skip: the same rows, in the same order, as an uncut draw", { timeout: 300_000 }, async () => {
  const entrants = everyone(1000);
  const eligible = new Set(entrants.filter((_, n) => n % 30 === 0));
  const uncut = async (busyAt: number | null, deleted = false) => {
    const rig = await TemplateRig.start(["giveaways"], pool);
    try {
      setGiveaways(rig, { logChannel: IDS.levels });
      await crowd(rig, 1000, { winners: 3 });
      if (!deleted) for (const u of eligible) rig.roles.set(u, new Set([IDS.roleA]));
      const order = drawOrder(entrants, 1, 1000);
      if (busyAt !== null) rig.refusals.set(`fetchMember:${order[busyAt]}`, BUSY);
      const end = await rig.command("giveaway end");
      if (busyAt !== null) {
        assert.equal(rows(rig).length, busyAt, `saved before the busy pick ${busyAt}`);
        assert.equal(giveaway(rig).step, "draw");
        rig.refusals.delete(`fetchMember:${order[busyAt]}`);
      }
      const runs = [end, ...(await fire(rig))];
      assert.equal(giveaway(rig).step, "");
      return { rows: rows(rig).map((r: any) => `${r.user_id}:${r.status}`), log: logOf(runs) };
    } finally { rig.close(); }
  };
  const base = await uncut(null);
  const firstWin = base.rows.findIndex(r => r.endsWith(":won"));
  const secondWin = base.rows.findIndex((r, i) => i > firstWin && r.endsWith(":won"));
  console.log(`uncut: ${base.rows.length} drawn, wins at ${firstWin} and ${secondWin}`);
  for (const k of [firstWin + 1, secondWin, Math.floor((firstWin + secondWin) / 2)]) {
    const cut = await uncut(k);
    assert.deepEqual(cut.rows, base.rows, `busy at pick ${k}`);
  }
  // A deleted role: the 200th pick is busy; after the resume the draw still stops at exactly 200.
  const stopBase = await uncut(null, true);
  const stopCut = await uncut(199, true);
  assert.equal(stopBase.rows.length, 200);
  assert.deepEqual(stopCut.rows, stopBase.rows);
  assert.deepEqual(stopCut.rows.map(r => r.split(":")[0]), drawOrder(entrants, 1, 200));
  console.log("stop log:", stopCut.log.slice(0, 400));
});

test("a reroll after a stop, the role still gone, stops again: what staff read", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    const post = await crowd(rig, 450);
    await rig.command("giveaway end");
    await fire(rig);
    const reroll = await rig.command("giveaway reroll");
    console.log("reroll reply:", said(reroll).split(" | ").filter((t: string) => !t.startsWith("## 🎁")).join(" | "));
    console.log("reroll log:", logOf([reroll]));
    console.log("reroll post:", textOf(reroll.actions.filter((a: any) => a.type === "edit" && a.messageId === post).pop()?.message).split("\n")[2]);
    console.log("rows:", rows(rig).length, "round", giveaway(rig).round);
  } finally { rig.close(); }
});

test("a member reroll that stops at the cap: what staff read", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels });
    await crowd(rig, 450);
    const first = drawOrder(everyone(450), 1, 1)[0]!;
    rig.roles.set(first, new Set([IDS.roleA]));
    await rig.command("giveaway end");
    await fire(rig);
    assert.equal(rows(rig)[0].user_id, first);
    const reroll = await rig.command("giveaway reroll", { member: first });
    console.log("member reroll reply:", said(reroll).split(" | ").filter((t: string) => !t.startsWith("## 🎁")).join(" | "));
    console.log("member reroll log:", logOf([reroll]));
  } finally { rig.close(); }
});

test("a claim redraw that stops at the cap: the staff log", { timeout: 300_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setGiveaways(rig, { logChannel: IDS.levels, claimTime: 3_600_000 });
    await crowd(rig, 450);
    const first = drawOrder(everyone(450), 1, 1)[0]!;
    rig.roles.set(first, new Set([IDS.roleA]));
    await rig.command("giveaway end");
    await fire(rig);
    rig.exec("update giveaways_winners set claim_by = ?", Date.now() - 1000);
    rig.exec("update core_timers set due = ? where kind = 'claim'", Date.now() - 1000);
    const claimRun = await rig.alarm();
    const runs = [claimRun, ...(await fire(rig))];
    console.log("claim redraw log:", logOf(runs));
    console.log("claim redraw announcement sends:", runs.flatMap(sends).filter((s: any) => s.channel === IDS.general).length);
  } finally { rig.close(); }
});

test("the README's Manage Server recipe, applied: a Manage Server moderator can't confirm a cancel", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways"]);
  const path = "lib/giveaways/index.ts";
  const swap = (from: string, to: string) => { assert.ok(files[path].includes(from), from); files[path] = files[path].replace(from, to); };
  swap(`description: "Staff: Start a giveaway", ephemeral: true,`, `description: "Start a giveaway", ephemeral: true, requires: ["manageServer"],`);
  swap(`description: "Staff: Stop a giveaway with no winners", ephemeral: true,`, `description: "Stop a giveaway with no winners", ephemeral: true, requires: ["manageServer"],`);
  swap(`    if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));\n    if (event.name === "start")`, `    if (event.name === "start")`);
  const rig = await TemplateRig.start(files, pool);
  try {
    const mod = { user: bo, permissions: ["manageServer"] as any };
    const start = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" }, mod);
    assert.equal(start.outcome.ok, true, start.outcome.error);
    const ask = await rig.command("giveaway cancel", {}, mod);
    console.log("Bo /cancel:", said(ask).split("\n")[0]);
    const press = await rig.click("giveaways:cancel:1", { user: bo });
    console.log("Bo presses Cancel giveaway:", said(press), "| status:", giveaway(rig).status);
  } finally { rig.close(); }
});

test("a cancel whose post edit Discord slowed down: what the post shows after", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    rig.refusals.set(`edit:${post}`, BUSY);
    await rig.command("giveaway cancel");
    const press = await rig.click("giveaways:cancel:1", { user: { id: IDS.ada, name: "Ada" } });
    console.log("confirm:", said(press), "| status:", giveaway(rig).status);
    rig.refusals.delete(`edit:${post}`);
    let later = 0;
    for (let i = 0; i < 5; i++) {
      rig.exec("update core_timers set due = ?", Date.now() - 1);
      const r = await rig.alarm();
      if (!r) break;
      later += r.actions.filter((a: any) => a.type === "edit" && a.messageId === post).length;
    }
    console.log("post edits later:", later, "| timers:", JSON.stringify(rig.query("select kind from core_timers where module = 'giveaways'")));
    console.log("Join on the stale post:", said(await rig.click("giveaways:join:1", { messageId: post, user: bo })));
  } finally { rig.close(); }
});
