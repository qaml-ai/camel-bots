import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { components, IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const person = (n: number) => ({ id: `3000000000000001${String(n).padStart(2, "0")}`, name: `P${n}` });
function setSettings(rig: any, module: string, values: Record<string, unknown>, guild: string = IDS.guildA) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", guild, module, JSON.stringify(values));
}
function dump(label: string, run: any) {
  console.log(`\n=== ${label} (ok=${run?.outcome?.ok}${run?.outcome?.error ? " " + run.outcome.error : ""}) sql=${run?.sql?.length} discord=${run?.calls?.map((c: any) => c.method).join(",")}`);
  for (const a of run?.actions ?? []) {
    const where = a.type === "send" ? `send #${a.channel}` : a.type === "edit" ? `edit ${a.messageId}` : a.type;
    const btns = components(a.message ?? {}).filter((c: any) => c.type === "button").map((c: any) => `[${c.emoji ?? ""}${c.label}|${c.customId}]`).join(" ");
    console.log(`--- ${where}${a.message?.ephemeral ? " (private)" : ""}\n${textOf(a.message)}${btns ? "\n" + btns : ""}`);
  }
  for (const l of run?.logs ?? []) if (/giveaways/.test(l)) console.log("LOG " + l.slice(0, 200));
}
async function fire(rig: any, label: string, times = 5) {
  for (let i = 0; i < times; i++) { const r = await rig.alarm(); if (!r) break; dump(`${label} alarm ${i}`, r); }
}

test("day one: small server, no setup", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    dump("Bo /list before anything", await rig.command("giveaway list", {}, { user: bo }));
    dump("Bo start (not staff)", await rig.command("giveaway start", { prize: "Nitro", duration: "1d" }, { user: bo }));
    dump("Ada start date", await rig.command("giveaway start", { prize: "Nitro", duration: "2026-12-01 18:00" }));
    dump("Ada start tomorrow", await rig.command("giveaway start", { prize: "Nitro", duration: "tomorrow 6pm" }));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    dump("Ada start 1d", s);
    const post = s.actions.find((a: any) => a.type === "send").id;
    const j = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    dump("Bo join", j);
    const young = { id: String((BigInt(Date.now() - 2 * 86_400_000 - 1_420_070_400_000) << 22n)), name: "Newbie" };
    dump("young join", await rig.click("giveaways:join:1", { messageId: post, user: young }));
    dump("Cy join", await rig.click("giveaways:join:1", { messageId: post, user: cy }));
    dump("Bo /list", await rig.command("giveaway list", {}, { user: bo }));
    dump("Ada reroll while running", await rig.command("giveaway reroll"));
    rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1000);
    await fire(rig, "end");
    dump("Bo results", await rig.click("giveaways:results:1", { messageId: post, user: bo }));
    dump("Ada results", await rig.click("giveaways:results:1", { messageId: post, user: { id: IDS.ada, name: "Ada" } }));
    dump("Ada end (none running)", await rig.command("giveaway end"));
    dump("Ada cancel (none running)", await rig.command("giveaway cancel"));
    dump("Ada cancel 1 (ended)", await rig.command("giveaway cancel", { giveaway: 1 }));
    dump("Ada reroll", await rig.command("giveaway reroll"));
    dump("Bo /list after", await rig.command("giveaway list", {}, { user: bo }));
  } finally { rig.close(); }
});

test("bigger server: log, claim window, rules, ping role, many entrants", { timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways", "tickets"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    setSettings(rig, "giveaways", { logChannel: IDS.levels, claimTime: 3_600_000, bonusRoles: [IDS.roleB], bonusEntries: 2, blockedRoles: [IDS.roleC], pingRole: IDS.roleA, memberAge: 86_400_000 });
    const s = await rig.command("giveaway start", { prize: "Steam key", duration: "2h", winners: 3, role: IDS.roleA, about: "A **cool** game" });
    dump("start with rules", s);
    const post = s.actions.find((a: any) => a.type === "send").id;
    for (let n = 1; n <= 12; n++) { const p = person(n); rig.roles.set(p.id, new Set(n % 3 === 0 ? [IDS.roleA, IDS.roleB] : n === 5 ? [IDS.roleA, IDS.roleC] : [IDS.roleA])); const r = await rig.click("giveaways:join:1", { messageId: post, user: p }); if (n <= 3 || n === 5) dump(`join P${n}`, r); }
    dump("Bo join without role", await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    rig.exec("update core_timers set due = ? where kind in ('end')", Date.now() - 1000);
    rig.exec("delete from core_timers where kind = 'refresh'");
    await fire(rig, "end");
    const ws = rig.query("select user_id, status, round from giveaways_winners order by round, drawn_at");
    console.log(JSON.stringify(ws));
    const w = ws.find((x: any) => x.status === "won");
    dump("winner claims", await rig.click("giveaways:claim:1", { messageId: post, user: { id: w.user_id, name: "Winner" } }));
    dump("Ada reroll pick", await rig.command("giveaway reroll"));
    const other = ws.filter((x: any) => x.status === "won")[1];
    dump("Ada reroll member", await rig.command("giveaway reroll", { member: other.user_id }));
    dump("Ada end 1 again", await rig.command("giveaway end", { giveaway: 1 }));
    await fire(rig, "after reroll");
    rig.exec("update core_timers set due = ? where kind = 'claim'", Date.now() - 1000);
    rig.exec("update giveaways_winners set claim_by = ? where status = 'won'", Date.now() - 1000);
    await fire(rig, "claim");
    dump("results by winner", await rig.click("giveaways:results:1", { messageId: post, user: { id: w.user_id, name: "Winner" } }));
    console.log(JSON.stringify(rig.query("select user_id, status, round, reason, replaces, out_round from giveaways_winners order by round, drawn_at")));
  } finally { rig.close(); }
});
