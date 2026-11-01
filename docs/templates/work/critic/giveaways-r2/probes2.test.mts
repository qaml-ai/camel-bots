// Critic round 2: probes 2 — a busy first send at start, double-fired timers, the ended post after a busy edit, the
// manifest in a composed bot, a whitespace prize.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { components, IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const BUSY = "slow down: camel allows 200 Discord actions per 10 seconds";
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const said = (run: any) => run.actions.filter((a: any) => a.type === "reply" || a.type === "edit").map((a: any) => textOf(a.message)).join(" | ");
const giveaway = (rig: any, n = 1) => rig.query("select * from giveaways_giveaways where number = ?", n)[0];

test("Q1 start while Discord is slowed down", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    rig.refusals.set(`send:${IDS.general}`, BUSY);
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    console.log("busy start reply:", said(s));
    rig.refusals.delete(`send:${IDS.general}`);
    const blank = await rig.command("giveaway start", { prize: "   ", duration: "1d" });
    console.log("blank prize reply:", said(blank).slice(0, 120), "| post:", textOf(sends(blank)[0]?.message).split("\n")[0]);
  } finally { rig.close(); }
});

test("Q2 timers fired twice: the end timer after a finished draw, and a claim timer after its redraw", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'giveaways', ?)", IDS.guildA, JSON.stringify({ logChannel: IDS.levels, claimTime: 3_600_000 }));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    for (const u of [bo, cy]) await rig.click("giveaways:join:1", { messageId: post, user: u });
    rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1000);
    const first = await rig.alarm();
    console.log("first end alarm sends:", sends(first).length, "| state:", giveaway(rig).status, JSON.stringify(giveaway(rig).step));
    // Fire the end timer again: re-add its row.
    rig.exec("insert into core_timers (guild, module, kind, key, due) values (?, 'giveaways', 'end', '1', ?) on conflict (guild, module, kind, key) do update set due = excluded.due", IDS.guildA, Date.now() - 1000);
    const second = await rig.alarm();
    console.log("second end alarm:", second ? `actions ${second.actions.length}, sql ${second.sql.length}` : "no alarm", "| winners:", rig.query("select count(*) n from giveaways_winners")[0].n);
    // Claim timer: expire, fire, fire again.
    rig.exec("update giveaways_winners set claim_by = ?", Date.now() - 1000);
    rig.exec("update core_timers set due = ? where kind = 'claim'", Date.now() - 1000);
    const c1 = await rig.alarm();
    console.log("claim alarm 1 sends:", c1 ? sends(c1).length : "none", "| round:", giveaway(rig).round, "| redraws:", giveaway(rig).redraws);
    for (let i = 0; i < 3; i++) { rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1); const r = await rig.alarm(); if (!r) break; }
    rig.exec("insert into core_timers (guild, module, kind, key, due) values (?, 'giveaways', 'claim', '1:1', ?) on conflict (guild, module, kind, key) do update set due = excluded.due", IDS.guildA, Date.now() - 1000);
    const c2 = await rig.alarm();
    console.log("claim alarm 2 (same round again): sends", c2 ? sends(c2).length : "none", "| round:", giveaway(rig).round, "| redraws:", giveaway(rig).redraws, "| winners:", JSON.stringify(rig.query("select status, round from giveaways_winners")));
  } finally { rig.close(); }
});

test("Q3 the ended post after a busy edit: what stays on it", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig.click("giveaways:join:1", { messageId: post, user: bo });
    rig.refusals.set(`edit:${post}`, BUSY);
    const end = await rig.command("giveaway end");
    rig.refusals.delete(`edit:${post}`);
    // Anyone later: another alarm? the timer is gone.
    console.log("timers left:", JSON.stringify(rig.query("select kind, key from core_timers where module = 'giveaways'")), "| ended post edits:", end.actions.filter((a: any) => a.type === "edit" && a.messageId === post).length, "| calls:", end.calls.map((c: any) => c.method).join(","));
    const results = await rig.click("giveaways:results:1", { messageId: post, user: bo });
    console.log("Results still works if someone has the button; the post itself still reads like it's running (Join button, 'Ends …').");
  } finally { rig.close(); }
});

test("Q4 manifests: giveaways alone, and with moderation", { timeout: 120_000 }, async () => {
  for (const ids of [["giveaways"], ["giveaways", "moderation"], ["moderation"]]) {
    const { files } = await assembleTemplate(ids);
    const rig = await TemplateRig.start(files, pool);
    try { console.log(ids.join("+"), "mentionRoles:", rig.version.manifest.mentionRoles, "messages:", rig.version.manifest.messages, "roles:", rig.version.manifest.roles); } finally { rig.close(); }
  }
});
