// Critic round 2: the daily sweep across two servers; every role mention in every non-private send of a full flow;
// the CSV cell guard.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const { csvCell } = await import(W + "/templates/lib/giveaways/log.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const DAY = 86_400_000;
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const said = (run: any) => run.actions.filter((a: any) => a.type === "reply" || a.type === "edit").map((a: any) => textOf(a.message)).join(" | ");
function setSettings(rig: any, module: string, values: Record<string, unknown>, guild: string = IDS.guildA) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", guild, module, JSON.stringify(values));
}

test("the daily sweep across two servers", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const at = { guild: IDS.guildB, channel: IDS.otherGeneral };
    for (let n = 1; n <= 6; n++) {
      const s = await rig.command("giveaway start", { prize: `A${n}`, duration: "3d" });
      await rig.click(`giveaways:join:${n}`, { messageId: sends(s)[0].id, user: bo });
    }
    const sb = await rig.command("giveaway start", { prize: "B1", duration: "3d" }, at);
    await rig.click("giveaways:join:1", { messageId: sends(sb)[0].id, user: bo, ...at });
    for (const n of [1, 3, 4, 6]) await rig.command("giveaway end", { giveaway: n });
    await rig.command("giveaway end", { giveaway: 1 }, at);
    rig.exec("update giveaways_giveaways set status = 'cancelled' where guild_id = ? and number = 2", IDS.guildA);
    // A: #1 ended 400 days ago, #2 cancelled 400 days ago, #3 ended 31 days ago, #4 ended 29 days ago, #5 running
    // (stuck, its end 400 days ago), #6 ended 400 days ago but the newest. B: its only giveaway, ended 400 days ago.
    const ago = (days: number) => Date.now() - days * DAY;
    for (const [n, days] of [[1, 400], [2, 400], [3, 31], [4, 29], [5, 400], [6, 400]] as const) rig.exec("update giveaways_giveaways set ends_at = ? where guild_id = ? and number = ?", ago(days), IDS.guildA, n);
    rig.exec("update giveaways_giveaways set ends_at = ? where guild_id = ?", ago(400), IDS.guildB);
    const before = rig.query("select guild_id, number, status from giveaways_giveaways order by guild_id, number");
    console.log("before:", JSON.stringify(before.map((r: any) => `${r.guild_id.slice(-1)}#${r.number}:${r.status}`)));
    const run = await rig.schedule("core:sweep");
    assert.equal(run.outcome.ok, true, run.outcome.error);
    const kept = rig.query("select guild_id, number from giveaways_giveaways order by guild_id, number").map((r: any) => `${r.guild_id.slice(-1)}#${r.number}`);
    const entries = rig.query("select guild_id, number from giveaways_entries order by guild_id, number").map((r: any) => `${r.guild_id.slice(-1)}#${r.number}`);
    const drawn = rig.query("select guild_id, number from giveaways_winners order by guild_id, number").map((r: any) => `${r.guild_id.slice(-1)}#${r.number}`);
    console.log("kept:", kept, "entries:", entries, "winners:", drawn, "sql:", run.sql.filter((s: string) => /giveaways/.test(s)).length);
    assert.deepEqual(kept, ["1#3", "1#4", "1#5", "1#6", "2#1"]);
    assert.deepEqual(entries, ["1#4", "1#5"]);
    assert.deepEqual(drawn, ["1#3", "1#4"]);
    // A second sweep the same day does nothing more (not daily).
    const again = await rig.schedule("core:sweep");
    console.log("second sweep giveaways sql:", again.sql.filter((s: string) => /giveaways_/.test(s)).length);
    const next = await rig.command("giveaway start", { prize: "B2", duration: "3d" }, at);
    assert.match(said(next), /Posted giveaway #2/);
    // Results on a swept giveaway's post.
    console.log("results on swept #1:", said(await rig.click("giveaways:results:1", { user: bo })));
  } finally { rig.close(); }
});

test("role mentions in every send of a full flow (ping role, rule role, blocked, extra entries, claim, reroll, cancel, log)", { timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways", "tickets"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    setSettings(rig, "giveaways", { logChannel: IDS.levels, pingRole: IDS.roleC, blockedRoles: [IDS.roleB], bonusRoles: [IDS.roleA], bonusEntries: 2, claimTime: 3_600_000 });
    const runs: any[] = [];
    const go = async (r: Promise<any>) => { const run = await r; runs.push(run); return run; };
    const s = await go(rig.command("giveaway start", { prize: "Nitro", duration: "3d", winners: 2, role: IDS.roleA }));
    const post = sends(s)[0].id;
    for (const p of [bo, cy, { id: IDS.ada, name: "Ada" }]) { rig.roles.set(p.id, new Set([IDS.roleA])); await go(rig.click("giveaways:join:1", { messageId: post, user: p })); }
    await go(rig.command("giveaway end"));
    const w = rig.query("select user_id from giveaways_winners where status = 'won'");
    await go(rig.click("giveaways:claim:1", { messageId: post, user: { id: w[0].user_id, name: "W" } }));
    await go(rig.command("giveaway reroll", { member: w[1].user_id }));
    const s2 = await go(rig.command("giveaway start", { prize: "Two", duration: "3d", role: IDS.roleA }));
    await go(rig.command("giveaway cancel", { giveaway: 2 }));
    await go(rig.click("giveaways:cancel:2", {}));
    rig.exec("update giveaways_winners set claim_by = ? where status = 'won'", Date.now() - 1000);
    rig.exec("update core_timers set due = ? where kind = 'claim'", Date.now() - 1000);
    const a = await rig.alarm(); if (a) runs.push(a);
    const mentions: string[] = [];
    for (const run of runs) for (const send of sends(run)) {
      const text = textOf(send.message);
      for (const m of text.match(/<@&\d+>/g) ?? []) mentions.push(`${send.channel === IDS.levels ? "log" : "channel"}: ${m} in "${text.split("\n")[0].slice(0, 60)}"`);
    }
    console.log("role mentions in sends:\n" + mentions.join("\n"));
    assert.deepEqual(mentions.map(m => m.split(" in ")[0]), [`channel: <@&${IDS.roleC}>`, `channel: <@&${IDS.roleC}>`]);
  } finally { rig.close(); }
});

test("CSV cells", () => {
  for (const cell of ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", " =1", "Ada", "a,b", "say \"hi\"", "=a,b", "＝1", "%0A=1"]) console.log(JSON.stringify(cell), "→", JSON.stringify(csvCell(cell)));
});
