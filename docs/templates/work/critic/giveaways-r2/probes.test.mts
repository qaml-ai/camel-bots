// Critic round 2, fresh pass probes: claim notice on a busy send, cancel buttons for non-staff, a name carrying a role
// mention, the 50-skip cap with real eligible members left, a busy edit of the ended post, the staff-can't-win
// recipe's log line, the day-one walk with the right post ids (small server, then composed with other modules).
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { components, IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const BUSY = "slow down: camel allows 200 Discord actions per 10 seconds";
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" }, ada = { id: IDS.ada, name: "Ada" };
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const said = (run: any) => run.actions.filter((a: any) => a.type === "reply" || a.type === "edit").map((a: any) => textOf(a.message)).join(" | ");
const giveaway = (rig: any, n = 1) => rig.query("select * from giveaways_giveaways where number = ?", n)[0];
const winners = (rig: any, n = 1) => rig.query("select user_id, status, round, reason, replaces, out_round, claim_by from giveaways_winners where number = ? order by round, drawn_at, user_id", n);
function setSettings(rig: any, values: Record<string, unknown>, module = "giveaways") {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, module, JSON.stringify(values));
}
async function fire(rig: any, times = 12) {
  const runs: any[] = [];
  for (let i = 0; i < times; i++) {
    rig.exec("update core_timers set due = ? where module = 'giveaways' and kind = 'end'", Date.now() - 1);
    const r = await rig.alarm();
    if (!r) break;
    runs.push(r);
    if (giveaway(rig).step === "") break;
  }
  return runs;
}
function dump(label: string, run: any) {
  console.log(`\n=== ${label} (ok=${run?.outcome?.ok}${run?.outcome?.error ? " " + run.outcome.error : ""})`);
  for (const a of run?.actions ?? []) {
    const where = a.type === "send" ? `send #${a.channel}` : a.type === "edit" ? `edit ${a.messageId}` : a.type;
    const btns = components(a.message ?? {}).filter((c: any) => c.type === "button").map((c: any) => `[${c.emoji ?? ""}${c.label}|${c.customId}]`).join(" ");
    console.log(`--- ${where}${a.message?.ephemeral ? " (private)" : ""}\n${textOf(a.message)}${btns ? "\n" + btns : ""}`);
  }
}
async function entrants(rig: any, count: number, tag = "30000000000000") {
  for (let n = 0; n < count; n++) rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 1, ?, ?, 1, ?)", IDS.guildA, `${tag}${String(1000 + n)}`, `M${n}`, Date.now() - 3_600_000);
  rig.exec("update giveaways_giveaways set entries = ?, tickets = ?", count, count);
}

test("P1 a claim whose host notice Discord slowed down: is the host ever told?", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setSettings(rig, { claimTime: 3_600_000, logChannel: IDS.levels });
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig.click("giveaways:join:1", { messageId: post, user: bo });
    await rig.command("giveaway end");
    rig.refusals.set(`send:${IDS.levels}`, BUSY);
    const claim = await rig.click("giveaways:claim:1", { messageId: post, user: bo });
    dump("Bo claims while the log channel is rate-capped", claim);
    console.log("winner status:", JSON.stringify(winners(rig)));
    rig.refusals.delete(`send:${IDS.levels}`);
    const more = await rig.alarm();
    console.log("any later run that tells the host?", more ? sends(more).length : "no alarm", "| queue:", JSON.stringify(rig.query("select kind, lane from core_queue")));
  } finally { rig.close(); }
});

test("P2 cancel buttons: a non-staff member sending the customId", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    const ask = await rig.click("giveaways:ask-cancel:1", { user: bo });
    dump("Bo (not staff) presses ask-cancel", ask);
    const cancel = await rig.click("giveaways:cancel:1", { user: bo });
    dump("Bo (not staff) presses cancel", cancel);
    console.log("status:", giveaway(rig).status);
  } finally { rig.close(); }
});

test("P3 a display name that carries a role mention: where does it reach plain content?", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setSettings(rig, { logChannel: IDS.levels });
    const sneaky = { id: IDS.bo, name: `<@&${IDS.roleC}> hi` };
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig.click("giveaways:join:1", { messageId: post, user: sneaky });
    const end = await rig.command("giveaway end");
    const log1 = sends(end).filter((x: any) => x.channel === IDS.levels).map((x: any) => textOf(x.message)).join(" || ");
    console.log("end log:", log1);
    await rig.click("giveaways:join:1", { messageId: post, user: cy }).catch(() => {});
    // Reroll Bo away; a second entrant is needed in the pool.
  } finally { rig.close(); }
  // Two entrants: the sneaky one wins first (forced by the seed), then is rerolled; the redraw announcement names them.
  const rig2 = await TemplateRig.start(["giveaways"], pool);
  try {
    setSettings(rig2, { logChannel: IDS.levels });
    const s = await rig2.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig2.click("giveaways:join:1", { messageId: post, user: { id: IDS.bo, name: `<@&${IDS.roleC}> hi` } });
    await rig2.click("giveaways:join:1", { messageId: post, user: cy });
    await rig2.command("giveaway end");
    const first = winners(rig2)[0].user_id;
    const re = await rig2.command("giveaway reroll", { member: first });
    const out = [...sends(re)].map((x: any) => `${x.channel === IDS.levels ? "log" : "channel"}: ${textOf(x.message).split("\n")[0]}`);
    console.log("first winner:", first === IDS.bo ? "sneaky" : "Cy", "\nreroll sends:", out.join("\n   "));
  } finally { rig2.close(); }
});

test("P4 the 50-skip cap with real eligible members left (1000 entrants, 40 keep the role, 3 winners), 4 trials", { timeout: 240_000 }, async () => {
  for (let trial = 0; trial < 4; trial++) {
    const rig = await TemplateRig.start(["giveaways"], pool);
    try {
      setSettings(rig, { logChannel: IDS.levels });
      await rig.command("giveaway start", { prize: "Nitro", duration: "3d", winners: 3, role: IDS.roleA });
      const tag = "30000000000000";
      rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) select ?, 1, ? || (1000 + value), 'M' || value, 1, ? from (with recursive c(value) as (select 0 union all select value + 1 from c where value < 999) select value from c)", IDS.guildA, tag, Date.now() - 3_600_000);
      rig.exec("update giveaways_giveaways set entries = 1000, tickets = 1000");
      for (let n = 0; n < 40; n++) rig.roles.set(`${tag}${1000 + n * 25}`, new Set([IDS.roleA]));
      const end = await rig.command("giveaway end");
      const runs = [end, ...(await fire(rig))];
      const w = winners(rig);
      console.log(`trial ${trial}: drawn ${w.length}, won ${w.filter((x: any) => x.status === "won").length}, skipped ${w.filter((x: any) => x.status === "skipped").length}`);
      if (trial === 0) {
        const all = runs.flatMap((r: any) => sends(r));
        console.log("announcement:", textOf(all.find((x: any) => x.channel === IDS.general)?.message).split("\n")[0]);
        console.log("log:", textOf(all.find((x: any) => x.channel === IDS.levels)?.message).split("\n").slice(0, 4).join(" / "));
      }
    } finally { rig.close(); }
  }
});

test("P5 the staff-can't-win recipe: a reason log.ts doesn't know gets its plain line; the reroll note", { timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways"]);
  const p = "lib/giveaways/rules.ts";
  const from = `  if (!member) return { status: "skipped", reason: "left", joined_at: null };`;
  assert.ok(files[p].includes(from));
  files[p] = files[p].replace(from, `${from}\n  if (user === "${IDS.ada}") return { status: "skipped", reason: "staff", joined_at: member.joinedAt };`);
  const rig = await TemplateRig.start(files, pool);
  try {
    setSettings(rig, { logChannel: IDS.levels });
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig.click("giveaways:join:1", { messageId: post, user: ada });
    await rig.click("giveaways:join:1", { messageId: post, user: cy });
    const end = await rig.command("giveaway end");
    console.log("log:", sends(end).filter((x: any) => x.channel === IDS.levels).map((x: any) => textOf(x.message)).join(" || "));
    console.log(JSON.stringify(winners(rig)));
  } finally { rig.close(); }
});

test("P6 small server day one with the right post ids", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    dump("Bo join", await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    dump("Bo join again", await rig.click("giveaways:join:1", { messageId: post, user: bo }));
    dump("Bo leave (from the private reply)", await rig.click("giveaways:leave:1", { messageId: "900000000000009999", user: bo }));
    dump("Bo join (from the private reply)", await rig.click("giveaways:join:1", { messageId: "900000000000009999", user: bo }));
    dump("Cy join", await rig.click("giveaways:join:1", { messageId: post, user: cy }));
    dump("Bo /list", await rig.command("giveaway list", {}, { user: bo }));
    dump("Ada end", await rig.command("giveaway end"));
    dump("Bo results", await rig.click("giveaways:results:1", { messageId: post, user: bo }));
    dump("Ada reroll", await rig.command("giveaway reroll"));
    dump("Ada reroll again (everyone drawn)", await rig.command("giveaway reroll"));
  } finally { rig.close(); }
});

test("P7 composed bot (with tickets): copy names commands as typed", { timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["giveaways", "tickets"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    dump("Bo /list", await rig.command("giveaway list", {}, { user: bo }));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    dump("Ada reroll while running", await rig.command("giveaway reroll"));
    dump("Ada cancel an ended one", await (async () => { await rig.command("giveaway end"); return rig.command("giveaway cancel", { giveaway: 1 }); })());
  } finally { rig.close(); }
});

test("P8 reroll restore: a CLAIMED winner whose reroll found nobody; then rerolled again once someone can win", { timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setSettings(rig, { logChannel: IDS.levels, claimTime: 3_600_000 });
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    await rig.click("giveaways:join:1", { messageId: post, user: bo });
    await rig.click("giveaways:join:1", { messageId: post, user: cy });
    await rig.command("giveaway end");
    const first = winners(rig)[0].user_id;
    const firstUser = first === IDS.bo ? bo : cy;
    const other = first === IDS.bo ? cy : bo;
    await rig.click("giveaways:claim:1", { messageId: post, user: firstUser });
    // The other entrant now can't win (blocked role added after joining).
    rig.roles.set(other.id, new Set([IDS.roleC]));
    setSettings(rig, { logChannel: IDS.levels, claimTime: 3_600_000, blockedRoles: [IDS.roleC] });
    const re = await rig.command("giveaway reroll", { member: first });
    dump("reroll of the claimed winner, nobody else can win", re);
    console.log("rows:", JSON.stringify(winners(rig)), "round/step:", giveaway(rig).round, giveaway(rig).step);
    // Allow the other again, reroll again.
    rig.roles.set(other.id, new Set());
    // `other` was drawn and skipped already: never drawn again.
    const again = await rig.command("giveaway reroll", { member: first });
    dump("second reroll", again);
    console.log("rows:", JSON.stringify(winners(rig)));
    // The claim timer for round 1 after all this:
    console.log("timers:", JSON.stringify(rig.query("select kind, key, due from core_timers where module='giveaways'")));
    console.log("results (winner view):");
    dump("Results", await rig.click("giveaways:results:1", { messageId: post, user: firstUser }));
  } finally { rig.close(); }
});
