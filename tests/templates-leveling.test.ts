// Leveling critic round 1: the fourteen acceptance points, plus the existing XP, roles, reset, board and math tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { GuildRole } from "../src/types.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { levelFor, progress, xpForLevel } from "../templates/lib/leveling/xp.ts";
import { REFUSED_MS, ROLES_FRESH_MS, TEXT, WALK_ROLES_A_RUN } from "../templates/lib/leveling/config.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const A = IDS.guildA, B = IDS.guildB;
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const role = (id: string, name: string, position: number, extra: Partial<GuildRole> = {}): GuildRole =>
  ({ id, name, position, color: 0, managed: false, permissions: [], mentionable: false, hoist: false, ...extra });
let roles: GuildRole[] = [];
const absent = new Set<string>();
test.beforeEach(() => {
  roles = [role(IDS.roleA, "Bronze", 1), role(IDS.roleB, "Silver", 2), role(IDS.roleC, "Gold", 3)];
  absent.clear();
});
const host = RecordingDiscordHost.prototype;
const originalRoles = host.listRoles, originalMember = host.fetchMember;
host.listRoles = async function (guild) { return [...await originalRoles.call(this, guild), ...roles]; };
host.fetchMember = async function (guild, user) { return absent.has(user) ? null as never : originalMember.call(this, guild, user); };
test.after(() => { host.listRoles = originalRoles; host.fetchMember = originalMember; });

const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);
const reply = (run: Run) => textOf(lastMessage(run));
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const sent = (run: Run) => called(run, "send");
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole");
const memberXp = (rig: TemplateRig, guild: string, user: string) => rig.query<{ xp: number; level: number; left_at: number }>("select xp, level, left_at from leveling_members where guild_id = ? and user_id = ?", guild, user)[0];
const setLeveling = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);
const fast = { xpMin: 1000, xpMax: 1000, cooldown: 0, announce: false };
const count = (rig: TemplateRig, table: string, where = "") => Number(rig.query(`select count(*) as n from ${table} ${where}`)[0]!.n);
const reward = (rig: TemplateRig, level: number, id: string, name = "Reward", guild: string = A) =>
  rig.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, ?, ?, ?)", guild, level, id, name);
function seed(rig: TemplateRig, n: number, level = 5, xp = 2000, base = 500000000000000000n, guild: string = A) {
  for (let done = 0; done < n; done += 20_000) {
    const size = Math.min(20_000, n - done);
    rig.exec(`with recursive c(i) as (select 0 union all select i + 1 from c where i + 1 < ?)
      insert into leveling_members (guild_id, user_id, name, xp, level)
      select ?, cast(${base + BigInt(done)} + i as text), 'Member ' || (i + ${done}), ?, ? from c`, size, guild, xp, level);
  }
}
async function finishWalk(rig: TemplateRig, max = 1000) {
  for (let n = 0; n < max && count(rig, "core_timers", "where module = 'leveling' and kind = 'walk'"); n++) {
    ok(await rig.alarm());
  }
  assert.equal(count(rig, "core_timers", "where module = 'leveling' and kind = 'walk'"), 0, "walk finished");
}
async function probeFiles(probe: string, ids = ["leveling"]) {
  const { files, modules } = await assembleTemplate(ids);
  return { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) };
}

// Verification is a declared registry seam, not a catalog module in this checkout yet.
async function withVerification() {
  const { files, modules } = await assembleTemplate(["leveling"]);
  return { ...files, "bot.ts": botTs([...modules, "verification"]), "lib/verification/index.ts": `
    import { defineModule } from "../core/index.ts";
    export default defineModule({id:"verification",title:"Verification", staff:true, settings:{role:{kind:"role",label:"Verified role"}},
      api: (ctx,core) => ({verifiedRole: async guild => (await core.settings(guild)).role})});` };
}

// Existing cooldown test, moved from templates.test.ts.
test("XP once per cooldown in three queries; bots earn none; another camel bot's messages still count", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    ok(await rig.message("hello"));
    const xp = memberXp(rig, A, IDS.ada)!.xp;
    assert.ok(xp >= 15 && xp <= 25);
    const second = await rig.message("again");
    assert.equal(memberXp(rig, A, IDS.ada)!.xp, xp);
    assert.equal(second.sql.length, 4);
    assert.deepEqual(second.calls, []);
    const bot = await rig.message("beep", { user: bo, fromBot: true });
    assert.equal(bot.sql.length, 2);
    assert.equal(memberXp(rig, A, bo.id), undefined);
    await rig.message("other bot", { user: bo, forOtherBot: true });
    assert.ok(memberXp(rig, A, bo.id)!.xp >= 15);
    setLeveling(rig, A, { bonusRoles: [IDS.roleA] });
    const cooling = await rig.message("more", { user: bo });
    assert.equal(cooling.sql.length, 4);
    assert.deepEqual(cooling.calls, []);
  } finally { rig.close(); }
});

// Existing math test and the new pure role rule.
test("MEE6 curve and one role rule for missing, lower, hand-given and explicitly removed rewards", async () => {
  const { roleChanges } = await lib("leveling/rewards.ts");
  assert.deepEqual([xpForLevel(1), xpForLevel(5), xpForLevel(10)], [100, 1150, 4675]);
  assert.deepEqual(progress(1300), { level: 5, into: 150, needed: 475 });
  assert.equal(levelFor(99), 0);
  const rewards = [1, 5, 10].map((level, i) => ({ level, role_id: "abc"[i]!, role_name: "abc"[i]! }));
  assert.deepEqual(roleChanges(rewards, 10, "replace", ["a"]), { give: ["c"], take: ["a"] });
  assert.deepEqual(roleChanges(rewards, 0, "stack", ["a", "b", "c"], ["a", "b", "c"]), { give: [], take: ["a", "b", "c"] });
  assert.deepEqual(roleChanges(rewards, 5, "stack", ["a", "c", "x"]), { give: ["b"], take: [] });
  assert.deepEqual(roleChanges(rewards, 5, "replace", ["a", "b", "c"]), { give: [], take: ["a"] });
});

// Existing roles test, now using the walk instead of a shared queue.
test("level-up, staff XP changes and a new reward synchronize real roles", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    assert.match(reply(await rig.command("level-reward", { level: 1, role: IDS.roleA })), /level 1 get/);
    await rig.command("level-reward", { level: 3, role: IDS.roleB });
    setLeveling(rig, A, { ...fast, announce: true });
    const up = await rig.message("hello");
    assert.equal(memberXp(rig, A, IDS.ada)!.level, 4);
    assert.equal(roleCalls(up).length, 2);
    assert.deepEqual(sent(up).map(call => call.args.slice(0, 2)), [[IDS.general, `🎉 <@${IDS.ada}> reached **level 4**!`]]);
    setLeveling(rig, A, { ...fast, rewardMode: "replace" });
    await rig.command("xp", { action: "set", member: IDS.bo, amount: 150 });
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
    const boUp = await rig.message("hi", { user: bo });
    assert.deepEqual(roleCalls(boUp).map(call => call.method), ["addRole", "removeRole"]);
    assert.deepEqual(sent(boUp), []);
    assert.match(reply(await rig.command("xp", { action: "take", member: bo.id, amount: 1100 })), /50 XP\. That's level 0/);
    assert.deepEqual([...rig.roles.get(bo.id)!], []);
    setLeveling(rig, A, { rewardMode: "stack" });
    assert.match(reply(await rig.command("level-reward", { level: 2, role: IDS.roleC })), /about 20 roles a minute/);
    await finishWalk(rig);
    assert.ok(rig.roles.get(IDS.ada)?.has(IDS.roleC));
    assert.equal(count(rig, "core_queue", "where lane = 'moderation'"), 0);
  } finally { rig.close(); }
});

// 1. B1: every busy wording, on the direct path and on the replacement for role jobs.
test("busy grants heal later without a problem or lost XP, including busy heal reads", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  const wording = ["fetch failed", "Discord PUT /guilds/1/members/2/roles/3 failed: 503", "The operation timed out", "a handler can make at most 200 Discord actions per event", "slow down", "rate limited (try it again later)", "ECONNRESET"];
  try {
    await rig.command("help");
    reward(rig, 1, IDS.roleA);
    setLeveling(rig, A, fast);
    for (const said of wording) {
      rig.exec("delete from leveling_members");
      rig.roles.delete(bo.id);
      rig.refuseRoles.set(IDS.roleA, said);
      ok(await rig.message("hi", { user: bo }));
      assert.equal(memberXp(rig, A, bo.id)!.level, 4);
      assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 1);
      assert.equal(count(rig, "core_problems"), 0);
      ok(await rig.alarm());
      assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 1);
      rig.refuseRoles.clear();
      rig.refusals.set("fetchMember", "fetch failed");
      ok(await rig.alarm());
      rig.refusals.clear();
      ok(await rig.alarm());
      assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA), said);
      assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 0);
    }
    rig.refusals.set("fetchMember", "fetch failed");
    ok(await rig.message("read busy", { user: cy }));
    assert.equal(memberXp(rig, A, cy.id), undefined, "busy level-up read rolls back XP too");
    assert.equal(count(rig, "core_failures"), 0);
  } finally { rig.close(); }
});

// 2, 11. B2, S8, S9.
test("a refused give preserves the old reward; Recheck heals it once the role's 10 minutes are up, and clears the warning without retry storms", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    reward(rig, 1, IDS.roleA); reward(rig, 3, IDS.roleB);
    setLeveling(rig, A, { ...fast, rewardMode: "replace" });
    await rig.command("xp", { action: "set", member: bo.id, amount: 150 });
    rig.refuseRoles.set(IDS.roleB, "Missing Permissions");
    ok(await rig.message("up", { user: bo }));
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
    assert.equal(count(rig, "core_timers"), 0);
    assert.match(String(rig.query("select detail from core_problems")[0]!.detail), /I couldn't give/);
    const panel = await rig.command("settings");
    rig.refuseRoles.clear(); marksExpire(rig);
    ok(await rig.click("core:s:recheck:leveling:Reward roles", { messageId: rig.lastMessageId(panel) }));
    await finishWalk(rig);
    assert.deepEqual([...rig.roles.get(bo.id)!], [IDS.roleB]);
    assert.equal(count(rig, "core_problems"), 0);
  } finally { rig.close(); }
});

test("both rewardMode changes walk existing members; higher hand-given roles stay with and without bonus settings", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    reward(rig, 1, IDS.roleA); reward(rig, 2, IDS.roleB); reward(rig, 50, IDS.roleC);
    await rig.command("xp", { action: "set", member: bo.id, amount: 300 });
    rig.roles.get(bo.id)!.add(IDS.roleC);
    const panel = await rig.command("settings");
    for (const mode of ["replace", "stack"]) {
      ok(await rig.click("core:s:set:leveling:rewardMode", { values: [mode], messageId: rig.lastMessageId(panel) }));
      await finishWalk(rig);
      assert.equal(rig.roles.get(bo.id)!.has(IDS.roleA), mode === "stack");
      assert.ok(rig.roles.get(bo.id)!.has(IDS.roleC));
    }
    for (const bonusRoles of [[], [IDS.roleA]]) {
      setLeveling(rig, A, { ...fast, bonusRoles });
      await rig.message("next", { user: bo });
      assert.ok(rig.roles.get(bo.id)!.has(IDS.roleC));
    }
  } finally { rig.close(); }
});

// 3, 7. Existing reset test, the >5,000 regression, and current-level decisions during reset.
test("reset checks the button's permission, confirms honestly, keeps re-earned rewards, and refuses a second empty reset", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    for (const id of [IDS.ada, IDS.bo, IDS.cy]) await rig.command("xp", { action: "set", member: id, amount: 500 });
    const asked = await rig.command("xp", { action: "reset" });
    assert.match(reply(asked), /Reset everyone's XP\?/);
    assert.equal(count(rig, "leveling_members", "where xp > 0"), 3);
    assert.equal(reply(await rig.click("leveling:reset-all", { user: cy })), TEXT.onlyManageServer);
    assert.equal(count(rig, "leveling_members", "where xp > 0"), 3);
    const done = await rig.click("leveling:reset-all", { messageId: rig.lastMessageId(asked) });
    assert.match(reply(done), /3 members back to level 0\. Reward roles come off about 20 a minute/);
    assert.equal(count(rig, "leveling_members", "where xp > 0"), 0);
    assert.equal(reply(await rig.click("leveling:reset-all")), TEXT.nobodyToReset);
    setLeveling(rig, A, { xpMin: 150, xpMax: 150, cooldown: 0, announce: false });
    await rig.message("earned again", { user: bo });
    await finishWalk(rig);
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
    assert.equal(memberXp(rig, A, bo.id)!.xp, 150);
    assert.equal(count(rig, "leveling_members"), 1);
    assert.ok(!rig.roles.get(IDS.ada)?.has(IDS.roleA));
    assert.ok(!rig.roles.get(cy.id)?.has(IDS.roleA));
  } finally { rig.close(); }
});

test("reset removes every role from 6,001 members, without filling the shared queue", { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA);
    seed(rig, 6001);
    for (let n = 0; n < 6001; n++) rig.roles.set(String(500000000000000000n + BigInt(n)), new Set([IDS.roleA]));
    ok(await rig.click("leveling:reset-all"));
    await finishWalk(rig);
    assert.equal([...rig.roles.values()].filter(held => held.has(IDS.roleA)).length, 0);
    assert.equal(count(rig, "leveling_members"), 0);
    assert.equal(count(rig, "core_queue"), 0);
    assert.ok(rig.runs.every(run => roleCalls(run).length <= WALK_ROLES_A_RUN));
  } finally { rig.close(); }
});

test("a new high reward starts at the changed level; removing the last reward still walks", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA);
    seed(rig, 5000, 2, 400, 400000000000000000n); seed(rig, 10, 50, 300000, 700000000000000000n);
    await rig.command("level-reward", { level: 50, role: IDS.roleB });
    const run = (await rig.alarm())!; ok(run);
    assert.equal(called(run, "fetchMember").length, 10);
    assert.equal(roleCalls(run).length, 20);
    await finishWalk(rig);
    assert.equal([...rig.roles.values()].filter(held => held.has(IDS.roleB)).length, 10);
    rig.exec("delete from leveling_rewards where level = 1");
    await rig.command("level-reward", { level: 50 });
    await finishWalk(rig);
    assert.equal([...rig.roles.values()].filter(held => held.has(IDS.roleB)).length, 0);
  } finally { rig.close(); }
});

// 4. Shared-lane isolation, raid hold, cursor retries and bounds.
test("walks hold in raids and never put roles ahead of another module or server's moderation job", { skip }, async () => {
  const files = await probeFiles(`import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", async command(e,c,k) {},
      async message(e,c,k) { if(e.message.content === "raid") { await k.raid.start(${JSON.stringify(A)}, {by:"probe",reason:"test",force:true}); await k.queue.add(e.guild,"timeout",[{}],"moderation"); } },
      async job(j,c,k) { k.log("MODERATION RAN"); } });`);
  const rig = await TemplateRig.start({ ...files, "bot.ts": botTs(["leveling", "probe"], false, "bot") }, pool);
  try {
    await rig.command("help"); seed(rig, 5000);
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    await rig.message("raid", { guild: B, channel: IDS.otherGeneral });
    rig.exec("update core_timers set due = 0");
    const run = (await rig.alarm())!; ok(run);
    assert.ok(run.logs.some(line => /MODERATION RAN/.test(line)));
    assert.equal(roleCalls(run).length, 0);
    assert.equal(count(rig, "core_queue"), 0);
    rig.exec("delete from core_settings where module = 'core.raid'");
    ok(await rig.alarm());
    assert.equal(roleCalls(rig.runs.at(-1)!).length, 20);
  } finally { rig.close(); }
});

test("walk busy keeps its cursor, refusal stops it, deleted rewards are dropped, restarting is safe", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); seed(rig, 3);
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    rig.refusals.set("fetchMember", "fetch failed");
    ok(await rig.alarm());
    rig.refusals.clear();
    rig.refuseRoles.set(IDS.roleA, "fetch failed");
    ok(await rig.alarm());
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    const refused = (await rig.alarm())!; ok(refused);
    assert.equal(roleCalls(refused).length, 1);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 0);
    rig.refuseRoles.clear(); marksExpire(rig);
    await rig.click("core:s:recheck:leveling:Reward roles");
    await finishWalk(rig);
    assert.equal([...rig.roles.values()].filter(held => held.has(IDS.roleA)).length, 3);
    await rig.click("core:s:recheck:leveling:Reward roles");
    const again = (await rig.alarm())!; ok(again);
    assert.equal(roleCalls(again).length, 0);
    await rig.command("level-reward", { level: 2, role: IDS.roleB });
    rig.refuseRoles.set(IDS.roleB, "that role isn't in this server");
    await finishWalk(rig);
    assert.equal(count(rig, "leveling_rewards", "where level = 2"), 0);
    assert.match(String(rig.query("select detail from core_problems where purpose = 'Reward roles'")[0]?.detail), /role for level 2 was deleted/);
  } finally { rig.close(); }
});

test("walk yields below call/time budgets, reads at most 150, and direct overflow heals five roles at a time", { skip }, async () => {
  const { files } = await assembleTemplate(["leveling"]);
  // Exercise the actual handler with its remaining budget constrained, without changing shared core.
  files["lib/leveling/index.ts"] = files["lib/leveling/index.ts"]!.replace('await walk(ctx, core, timer.guild)', 'await walk(ctx, { ...core, callsLeft: () => 99 }, timer.guild)');
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help"); seed(rig, 350);
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    const stopped = (await rig.alarm())!;
    assert.equal(called(stopped, "fetchMember").length, 0);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 1);
    const original = (await assembleTemplate(["leveling"])).files;
    const shortTime = { ...original, "lib/leveling/index.ts": original["lib/leveling/index.ts"]!.replace('await walk(ctx, core, timer.guild)', 'await walk(ctx, { ...core, timeLeft: () => 15_999 }, timer.guild)') };
    await rig.update(shortTime);
    assert.equal(called((await rig.alarm())!, "fetchMember").length, 0);
    await rig.update(original);
    for (let n = 0; n < 350; n++) rig.roles.set(String(500000000000000000n + BigInt(n)), new Set([IDS.roleA]));
    assert.equal(called((await rig.alarm())!, "fetchMember").length, 150);
    await finishWalk(rig);
    for (let n = 2; n <= 12; n++) reward(rig, n, String(400000000000000100n + BigInt(n)));
    const up = await rig.command("xp", { action: "set", member: bo.id, amount: 100000 });
    assert.equal(roleCalls(up).length, 5);
    ok(await rig.alarm()); ok(await rig.alarm());
    assert.equal(rig.roles.get(bo.id)!.size, 12);
    await rig.command("xp", { action: "reset", member: bo.id });
    ok(await rig.alarm()); ok(await rig.alarm());
    assert.equal(rig.roles.get(bo.id)!.size, 0, "explicit removals survive the heal timer");
  } finally { rig.close(); }
});

// 5. B5/S6: bounded role reads and measured per-message queries.
test("role flags cache for fifteen minutes; no-XP fresh messages do no writes or Discord reads", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    setLeveling(rig, A, { ignoredRoles: [IDS.roleA], bonusRoles: [IDS.roleB], xpMin: 10, xpMax: 10 });
    rig.roles.set(bo.id, new Set([IDS.roleA]));
    const first = await rig.message("no XP", { user: bo });
    assert.equal(called(first, "fetchMember").length, 1);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 0);
    const cool = await rig.message("cooldown", { user: bo });
    assert.equal(cool.sql.length, 4);
    rig.exec("update leveling_members set last_at = 0");
    for (let n = 0; n < 5; n++) {
      const cached = await rig.message("cached", { user: bo });
      assert.equal(cached.sql.length, 4);
      assert.equal(cached.calls.length, 0);
      assert.ok(cached.sql.every(sql => /^select/.test(sql)));
    }
    rig.roles.set(bo.id, new Set([IDS.roleB]));
    rig.exec("update leveling_members set roles_at = ?", Date.now() - ROLES_FRESH_MS - 1);
    const refresh = await rig.message("bonus now", { user: bo });
    assert.equal(called(refresh, "fetchMember").length, 1);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 20);
    rig.exec("update leveling_members set last_at = 0");
    const bonus = await rig.message("cached bonus", { user: bo });
    assert.equal(bonus.sql.length, 5);
    assert.equal(bonus.calls.length, 0);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 40);
  } finally { rig.close(); }
});

test("query counts per message are pinned", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  const costs: Record<string, { sql: number; discord: string[] }> = {};
  const cost = (name: string, run: Run) => { ok(run); costs[name] = { sql: run.sql.length, discord: run.calls.map(call => call.method) }; };
  try {
    await rig.command("help");
    cost("past cooldown", await rig.message("a"));
    cost("on cooldown", await rig.message("b"));
    cost("bot", await rig.message("bot", { user: bo, fromBot: true }));
    setLeveling(rig, A, { xpMin: 100, xpMax: 100, cooldown: 0 });
    cost("level up, no rewards", await rig.message("up", { user: bo }));
    reward(rig, 1, IDS.roleA);
    cost("level up, reward", await rig.message("up", { user: cy }));
    rig.refuseRoles.set(IDS.roleA, "slow down");
    cost("level up, busy reward", await rig.message("up", { user: { id: "300000000000000004", name: "Dee" } }));
    setLeveling(rig, A, { bonusRoles: [IDS.roleB], xpMin: 10, xpMax: 10 });
    rig.exec("update leveling_members set last_at = 0");
    cost("bonus stale", await rig.message("stale", { user: bo }));
    cost("bonus cooldown", await rig.message("cool", { user: bo }));
    rig.exec("update leveling_members set last_at = 0");
    cost("bonus fresh", await rig.message("fresh", { user: bo }));
    setLeveling(rig, A, { ignoredRoles: [IDS.roleA] });
    rig.exec("update leveling_members set roles_at = 0, last_at = 0");
    cost("no XP stale", await rig.message("none", { user: cy }));
    rig.exec("update leveling_members set last_at = 0");
    cost("no XP fresh", await rig.message("none", { user: cy }));
    console.log("message costs", JSON.stringify(costs));
    // A level-up with rewards reads the roles Discord refused lately (rewards.ts's marks): one kv read, and the kv table's
    // create the first kv use of an event makes (a busy give made none before).
    assert.deepEqual(Object.fromEntries(Object.entries(costs).map(([name, value]) => [name, value.sql])), {
      "past cooldown": 4, "on cooldown": 4, bot: 2, "level up, no rewards": 7,
      "level up, reward": 10, "level up, busy reward": 12,
      "bonus stale": 6, "bonus cooldown": 4, "bonus fresh": 5, "no XP stale": 5, "no XP fresh": 4,
    });
    assert.deepEqual(costs["level up, reward"]!.discord, ["fetchMember", "addRole", "send"]);
  } finally { rig.close(); }
});

// 6. B6/S3/S8: gate checks and MAX_REWARDS.
test("reward picks check hierarchy, owner, managed, powers, staff, Verified, busy, missing and duplicate roles", { skip }, async () => {
  const rig = await TemplateRig.start(await withVerification(), pool);
  try {
    await rig.command("help");
    rig.roles.set(bo.id, new Set([IDS.roleB]));
    const pick = (id: string, owner = false) => rig.command("level-reward", { level: 1, role: id }, owner ? {} : { user: bo, permissions: ["manageRoles"] });
    assert.equal(reply(await pick(IDS.roleC)), TEXT.belowYours);
    assert.equal(reply(await pick(IDS.roleB)), TEXT.belowYours);
    const owner = await pick(IDS.roleC, true);
    assert.match(reply(owner), /level 1 get/);
    assert.equal(called(owner, "listRoles").length, 1);
    assert.equal(rig.query("select role_name from leveling_rewards")[0]!.role_name, "Gold");
    roles.push(role("400000000000000004", "Staff", 4));
    rig.roles.set(bo.id, new Set(["400000000000000004"]));
    roles[0]!.managed = true;
    assert.match(reply(await pick(IDS.roleA)), /belongs to Discord or a bot/);
    roles[0]!.managed = false;
    roles[0]!.permissions = ["administrator"];
    assert.match(reply(await pick(IDS.roleA)), /has staff powers/);
    roles[0]!.permissions = [];
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", A, JSON.stringify({ staffRoles: [IDS.roleA] }));
    assert.match(reply(await pick(IDS.roleA)), /is a staff role/);
    rig.exec("delete from core_settings where module = 'core'");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'verification', ?)", A, JSON.stringify({ role: IDS.roleA, verifiedRole: IDS.roleA }));
    assert.match(reply(await pick(IDS.roleA)), /is the Verified role/);
    rig.exec("delete from core_settings where module = 'verification'");
    for (const method of ["listRoles", "getServer", "fetchMember"]) {
      rig.refusals.set(method, "fetch failed");
      assert.equal(reply(await pick(IDS.roleA)), TEXT.busy);
      rig.refusals.clear();
    }
    assert.equal(reply(await pick("400000000000009999", true)), TEXT.roleMissing);
    assert.equal(reply(await pick(A, true)), TEXT.everyoneRole);
    // A role at or above the bot's own (the test server's is at 10) is one Discord would refuse to give.
    roles.push(role("400000000000000098", "Level", 10), role("400000000000000099", "Top", 12));
    for (const id of ["400000000000000098", "400000000000000099"]) {
      assert.equal(reply(await pick(id, true)), TEXT.aboveBot.replace("{role}", `<@&${id}>`));
    }
    assert.match(reply(await rig.command("level-reward", { level: 2, role: IDS.roleC })), /already the reward for level 1/);
    assert.equal(count(rig, "leveling_rewards"), 1);
  } finally { rig.close(); }
});

test("fifty rewards is the cap; replacement and removal still work; a deleted role is reported accurately", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    for (let n = 1; n <= 50; n++) reward(rig, n, String(400000000000000100n + BigInt(n)));
    assert.match(reply(await rig.command("level-reward", { level: 51, role: IDS.roleA })), /50 role rewards/);
    ok(await rig.command("level-reward", { level: 1, role: IDS.roleA }));
    assert.equal(count(rig, "leveling_rewards"), 50);
    await rig.command("level-reward", { level: 50 });
    assert.equal(count(rig, "leveling_rewards"), 49);
    rig.exec("delete from core_timers");
    rig.refuseRoles.set(IDS.roleA, "that role isn't in this server");
    await rig.command("xp", { action: "set", member: bo.id, amount: 150 });
    assert.equal(count(rig, "leveling_rewards", "where level = 1"), 0);
    assert.match(String(rig.query("select detail from core_problems")[0]?.detail), /role for level 1 was deleted/);
  } finally { rig.close(); }
});

// 8. S1: post busy versus refusal, including the say job's busy retry.
test("a busy level-up post waits on send, retries busy, and sends exactly once; refusals stop after three", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); setLeveling(rig, A, { ...fast, announce: true });
    rig.refuse.set(IDS.general, "fetch failed");
    ok(await rig.message("up"));
    assert.deepEqual(rig.query("select kind, lane from core_queue"), [{ kind: "say", lane: "send" }]);
    ok(await rig.alarm());
    assert.equal(count(rig, "core_queue"), 1);
    assert.equal(count(rig, "core_problems"), 0);
    rig.refuse.clear(); rig.exec("update core_queue set not_before = 0");
    const delivered = (await rig.alarm())!; ok(delivered);
    assert.equal(sent(delivered).length, 1);
    assert.equal(count(rig, "core_queue"), 0);
    rig.refuse.set(IDS.general, "Missing Permissions");
    const tries: number[] = [];
    for (let n = 0; n < 5; n++) tries.push(sent(await rig.message("up", { user: { id: String(300000000000001000n + BigInt(n)), name: "New" } })).length);
    assert.deepEqual(tries, [1, 1, 1, 0, 0]);
    assert.equal(count(rig, "core_queue"), 0);
  } finally { rig.close(); }
});

// 9 and 14. The real storage guard enforces the 16 MB event limit, including batched cleanup.
for (const size of [100_000, 250_000]) test(`day one at ${size} rows: rank, deep board and bounded reset`, { skip, timeout: 180_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); seed(rig, size, 3, 500);
    const board = await rig.command("leaderboard"); ok(board);
    assert.match(reply(board), /Member 0/);
    const deep = await rig.click("leveling:top:999999", { messageId: rig.lastMessageId(board) }); ok(deep);
    assert.match(reply(deep), new RegExp(`Member ${size - 1}`));
    const rank = await rig.command("rank", { member: "500000000000000000" }); ok(rank);
    assert.match(reply(rank), /Rank #1/);
    const asked = await rig.command("xp", { action: "reset" });
    const reset = await rig.click("leveling:reset-all", { messageId: rig.lastMessageId(asked) }); ok(reset);
    assert.match(reply(reset), /are going back to level 0 over the next few minutes/);
    assert.equal(count(rig, "leveling_members", "where xp > 0"), size - 20_000);
    const start = rig.runs.length;
    await finishWalk(rig, 30);
    assert.equal(count(rig, "leveling_members"), 0);
    for (const run of rig.runs.slice(start)) {
      assert.equal(called(run, "edit").length, 0, "no promised ephemeral edit from a timer");
      assert.equal(called(run, "fetchMember").length, 0, "no reward walk without rewards");
      assert.ok(run.sql.filter(sql => /set was_level = max/.test(sql)).length <= 3);
    }
    console.log(`day one ${size}`, [reply(board), reply(deep), reply(rank), reply(asked), reply(reset)].join("\n"));
  } finally { rig.close(); }
});

// 10. S5: both gateway events and read-based absence.
test("leave hides board/rank but keeps XP; join heals unless verification is present; messages restore presence", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA);
    await rig.command("xp", { action: "set", member: bo.id, amount: 500 });
    await rig.command("xp", { action: "set", member: cy.id, amount: 150 });
    await rig.member("leave", { user: bo }); rig.roles.delete(bo.id);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 500);
    assert.doesNotMatch(reply(await rig.command("leaderboard")), /Bo/);
    assert.match(reply(await rig.command("rank", { member: bo.id })), /No XP yet/);
    assert.match(reply(await rig.command("rank", { member: cy.id })), /Rank #1/);
    await rig.member("join", { user: bo });
    ok(await rig.alarm()); assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
    assert.match(reply(await rig.command("leaderboard")), /Bo/);
    await rig.member("leave", { user: bo });
    rig.exec("update leveling_members set last_at = 0");
    await rig.message("back without join event", { user: bo });
    assert.equal(memberXp(rig, A, bo.id)!.left_at, 0);
    absent.add(cy.id);
    await rig.command("xp", { action: "set", member: cy.id, amount: 500 });
    assert.ok(memberXp(rig, A, cy.id)!.left_at > 0);
    await rig.update(await withVerification());
    await rig.member("leave", { user: bo }); rig.roles.delete(bo.id);
    await rig.member("join", { user: bo });
    assert.equal(count(rig, "core_timers", "where module = 'leveling' and kind = 'heal'"), 0);
  } finally { rig.close(); }
});

// 12 and 13. S2/S11/S14, N6: public text uses names, panel fits, board recomputes levels.
test("rank and paged leaderboard show computed levels, separate servers and safe names", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    for (let n = 1; n <= 23; n++) rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, ?, 0)", A, String(500000000000000000n + BigInt(n)), `Member ${n}`, 10000 - n * 100);
    await rig.command("help", {}, { guild: B });
    rig.execIn(B, "insert into leveling_members (guild_id, user_id, name, xp) values (?, ?, 'Elsewhere', 99999)", B, IDS.ada);
    const board = await rig.command("leaderboard");
    assert.match(reply(board), new RegExp(`Member 1 · Level ${levelFor(9900)} · 9,900 XP`));
    assert.doesNotMatch(reply(board), /Member 11|Elsewhere|<@/);
    assert.match(reply(board), /23 members with XP/);
    assert.deepEqual(components(lastMessage(board)).map(c => [c.customId, c.disabled ?? false]), [["leveling:top:0", true], ["leveling:top:at", true], ["leveling:top:1:next", false]]);
    const second = await rig.click("leveling:top:1:next", { messageId: rig.lastMessageId(board) });
    assert.match(reply(second), /\*\*11\.\*\* Member 11[\s\S]*\*\*20\.\*\* Member 20/);
    const last = await rig.click("leveling:top:9", { messageId: rig.lastMessageId(board) });
    assert.match(reply(last), /\*\*23\.\*\* Member 23/);
    assert.deepEqual(components(lastMessage(last)).map(c => c.disabled ?? false), [false, true, true]);
    assert.match(reply(await rig.command("leaderboard", {}, { guild: B, channel: IDS.otherGeneral })), /Elsewhere/);
    setLeveling(rig, A, { ...fast, announce: true, message: "{name} reached level {level}" });
    const named = { id: IDS.bo, name: "@everyone @here <@&400000000000000001>" };
    const up = await rig.message("hello", { user: named });
    reward(rig, 50, IDS.roleC, "@everyone Gold");
    const rank = await rig.command("rank", {}, { user: named });
    assert.match(reply(rank), /Next reward: \*\*@\u200beveryone Gold\*\* at level 50/);
    rig.exec("update leveling_members set xp = 500000 where user_id = ?", bo.id);
    for (const text of [String(sent(up)[0]!.args[1]), reply(rank), reply(await rig.command("leaderboard"))]) assert.doesNotMatch(text, /@everyone|@here|<@/);
  } finally { rig.close(); }
});

test("settings names the actual command, fits twenty rewards and explains channel coverage", { skip }, async () => {
  for (const ids of [["leveling"], ["leveling", "giveaways"]]) {
    const rig = await TemplateRig.start(ids, pool);
    try {
      await rig.command("help");
      for (let n = 1; n <= 20; n++) reward(rig, n * 5, String(400000000000000100n + BigInt(n)), `Reward ${n}`);
      const panel = await rig.command("settings");
      const page = await rig.click("core:s:go:leveling:0", { messageId: rig.lastMessageId(panel) }); ok(page);
      const text = reply(page);
      assert.ok(text.includes(ids.length === 1 ? "`/level-reward`" : "`/level level-reward`"));
      assert.match(text, /and \d+ more/);
      assert.ok(text.includes(TEXT.panelChannels));
      assert.doesNotMatch(reply(await rig.command("rank")), /<@&/);
      console.log("settings copy", text.slice(0, 720));
    } finally { rig.close(); }
  }
});

// N1: posting can be quieter without changing the bus event shape or staff command behavior.
test("announceLevels filters posts, including jumps, while every level-up still emits its event", { skip }, async () => {
  const rig = await TemplateRig.start(await probeFiles(`import { defineModule } from "../core/index.ts";
    export default defineModule({id:"probe",title:"Probe",on:{"leveling:level-up": (d,c,k) => k.log(JSON.stringify(d))}});`), pool);
  try {
    await rig.command("help");
    setLeveling(rig, A, { ...fast, announce: true, announceLevels: "five" });
    const four = await rig.message("four", { user: bo });
    assert.equal(sent(four).length, 0);
    assert.ok(four.logs.some(line => line.includes('"level":4,"from":0')));
    const six = await rig.message("jump over five", { user: bo });
    assert.equal(sent(six).length, 1);
    reward(rig, 3, IDS.roleA);
    setLeveling(rig, A, { ...fast, announce: true, announceLevels: "rewards" });
    const rewarded = await rig.message("jump over reward", { user: cy });
    assert.equal(sent(rewarded).length, 1);
    const next = await rig.message("no reward", { user: cy });
    assert.equal(sent(next).length, 0);
    assert.ok(next.logs.some(line => line.includes('"from":4')));
    const staff = await rig.command("xp", { action: "set", member: bo.id, amount: 10000 });
    assert.ok(!staff.logs.some(line => line.includes('"from":')));
  } finally { rig.close(); }
});

test("day-one small server copy, exact error text, bundle and template checks", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["leveling"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []); assert.deepEqual(checked.warnings, []);
  const all = async (ids: string[]) => {
    const { files } = await assembleTemplate(ids);
    return (await bundleSize({ ...files, "bot.ts": `${files["bot.ts"]}\nimport * as core from './lib/core/index.ts'; export const all = core;` }, pool)).bytes;
  };
  const ownBytes = await all(["leveling"]) - await all([]);
  assert.ok(ownBytes < BUNDLE_BUDGET.target("leveling"));
  console.log("leveling size", { ownBytes, wholeBytes: checked.bundleBytes });
  const rig = await TemplateRig.start(files, pool);
  try {
    const runs = [await rig.command("help"), await rig.command("settings"), await rig.command("rank"), await rig.command("leaderboard")];
    assert.ok(reply(runs[2]!).includes(TEXT.noXpYet));
    assert.ok(reply(runs[3]!).includes(TEXT.noXpYet));
    assert.equal(reply(await rig.command("xp", { action: "give" })), TEXT.pickMember);
    assert.equal(reply(await rig.command("xp", { action: "give", member: bo.id })), "Type a whole number from 0 to 10,000,000.");
    assert.equal(reply(await rig.command("level-reward", { level: 0 })), TEXT.badLevel);
    runs.push(await rig.command("level-reward", { level: 1, role: IDS.roleA }));
    setLeveling(rig, A, { xpMin: 20, xpMax: 20, cooldown: 0 });
    for (let n = 0; n < 5; n++) ok(await rig.message("chat", { user: bo }));
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
    runs.push(await rig.command("rank", { member: bo.id }), await rig.command("leaderboard"));
    assert.ok(runs.every(run => run.outcome.ok));
    console.log("day one small", runs.map(reply).join("\n"));
    assert.equal(files["lib/leveling/store.ts"]!.match(/create table/g)!.length, 2);
    assert.ok(!files["lib/leveling/store.ts"]!.includes("alter table"));
    const { SETTINGS } = await lib("leveling/settings.ts");
    assert.deepEqual(SETTINGS.ignoredChannels.channelTypes, ["text", "announcement"]);
  } finally { rig.close(); }
});

test("direct roles and heal timers wait through a raid, and repeat level-ups keep only one heal per member", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); setLeveling(rig, A, fast);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", A,
      JSON.stringify({ on: { since: Date.now(), until: Date.now() + 3_600_000, by: "test", reason: "test" } }));
    const up = await rig.message("up", { user: bo });
    assert.equal(roleCalls(up).length, 0);
    assert.equal(called(up, "fetchMember").length, 0);
    const due = Number(rig.query("select due from core_timers where kind = 'heal'")[0]!.due);
    assert.ok(due >= Date.now() + 59_000 && due <= Date.now() + 120_000);
    await rig.message("up again", { user: bo });
    assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 1);
    rig.exec("update core_timers set due = 0 where kind = 'heal'");
    assert.equal(roleCalls((await rig.alarm())!).length, 0);
    assert.ok(Number(rig.query("select due from core_timers where kind = 'heal'")[0]!.due) >= Date.now() + 299_000);
    rig.exec("delete from core_settings where module = 'core.raid'");
    ok(await rig.alarm()); assert.ok(rig.roles.get(bo.id)?.has(IDS.roleA));
  } finally { rig.close(); }
});

test("walk merges lower changed levels and removed roles, and empty or failed walks finish safely", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  const state = () => JSON.parse(String(rig.query("select value from kv where key = ?", `leveling:walk:${A}`)[0]?.value ?? "null"));
  try {
    await rig.command("help"); reward(rig, 10, IDS.roleA);
    await rig.command("level-reward", { level: 10, role: IDS.roleB });
    await rig.command("level-reward", { level: 5, role: IDS.roleC });
    assert.deepEqual(state(), { phase: "walk", reset: false, from: 5, take: [IDS.roleA], after: "" });
    await finishWalk(rig); assert.equal(state(), null, "empty walk clears state too");
    seed(rig, 2, 20, 10000);
    await rig.click("core:s:recheck:leveling:Reward roles");
    // A failure after Discord changed roles rolls back the cursor, then repeats safely with real roles.
    const { files } = await assembleTemplate(["leveling"]);
    const failing = { ...files, "lib/leveling/index.ts": files["lib/leveling/index.ts"]!.replace(
      'if (timer.kind === "walk") await walk(ctx, core, timer.guild);',
      'if (timer.kind === "walk") { await walk(ctx, core, timer.guild); throw new Error("test interrupted timer"); }') };
    await rig.update(failing); ok(await rig.alarm());
    assert.equal(state().after, "");
    await rig.update(files);
    const restarted = (await rig.alarm())!; ok(restarted);
    assert.equal(roleCalls(restarted).length, 0, "roles already applied are not repeated");
    assert.equal(state(), null);
    // A reset stays a reset when another reward changes mid-walk.
    await rig.click("leveling:reset-all");
    await rig.command("level-reward", { level: 10 });
    assert.equal(state().reset, true);
    assert.deepEqual(new Set(state().take), new Set([IDS.roleB, IDS.roleC]));
    await finishWalk(rig); assert.equal(state(), null);
  } finally { rig.close(); }
});

test("leaderboard queries use the partial XP index and exclude departed rows", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    const index = rig.query("select sql from sqlite_master where name = 'leveling_members_xp'")[0]!.sql;
    assert.match(String(index), /\(guild_id, xp desc, user_id\) where left_at = 0/);
    for (const query of [
      "select count(*) from leveling_members where guild_id = ? and left_at = 0 and xp > 0",
      "select count(*) + 1 from leveling_members where guild_id = ? and left_at = 0 and xp > 500",
      "select user_id, xp from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id limit 10",
    ]) {
      const plan = JSON.stringify(rig.query(`explain query plan ${query}`, A));
      assert.match(plan, /leveling_members_xp/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
    }
  } finally { rig.close(); }
});

test("XP earned after zeroing survives", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); seed(rig, 120001, 5, 2000);
    ok(await rig.click("leveling:reset-all"));
    while (count(rig, "leveling_members", "where xp > 0")) ok(await rig.alarm());
    setLeveling(rig, A, { xpMin: 150, xpMax: 150, cooldown: 0, announce: false, bonusRoles: [IDS.roleB], ignoredRoles: [IDS.roleA] });
    const early = { id: "500000000000000000", name: "Early" };
    const late = { id: "500000000000100000", name: "Late" };
    const bonus = { id: "500000000000100001", name: "Bonus" };
    const ignored = { id: "500000000000100002", name: "Ignored" };
    const staffChanged = "500000000000100003";
    rig.roles.set(bonus.id, new Set([IDS.roleB]));
    rig.roles.set(ignored.id, new Set([IDS.roleA]));
    ok(await rig.message("earned after zeroing", { user: early }));
    ok(await rig.message("earned after zeroing too", { user: late }));
    ok(await rig.message("bonus", { user: bonus }));
    ok(await rig.message("no XP", { user: ignored }));
    ok(await rig.message("new row", { user: bo }));
    ok(await rig.command("xp", { action: "give", member: staffChanged, amount: 50 }));
    await finishWalk(rig);
    assert.equal(memberXp(rig, A, early.id)!.xp, 150);
    assert.equal(memberXp(rig, A, late.id)!.xp, 150);
    assert.equal(memberXp(rig, A, bonus.id)!.xp, 300);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 150);
    assert.equal(memberXp(rig, A, ignored.id), undefined);
    assert.equal(memberXp(rig, A, staffChanged)!.xp, 50);
    assert.equal(count(rig, "leveling_members"), 5);
    assert.equal(count(rig, "sqlite_master", "where name = 'leveling_resets'"), 0);
    assert.equal(count(rig, "leveling_members", "where was_level != 0"), 0);
  } finally { rig.close(); }
});

test("reset merges a pending removal even after the last reward was removed from settings", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    await rig.command("xp", { action: "set", member: bo.id, amount: 500 });
    await rig.command("level-reward", { level: 1 });
    assert.equal(count(rig, "leveling_rewards"), 0);
    assert.match(reply(await rig.click("leveling:reset-all")), /Reward roles come off about 20 a minute/);
    assert.equal(count(rig, "leveling_members"), 1, "row survives until the pending role is removed");
    await finishWalk(rig);
    assert.ok(!rig.roles.get(bo.id)?.has(IDS.roleA));
    assert.equal(count(rig, "leveling_members"), 0);
    assert.equal(count(rig, "sqlite_master", "where name = 'leveling_resets'"), 0);
  } finally { rig.close(); }
});

const walkState = (rig: TemplateRig, guild: string = A) => JSON.parse(String(rig.query("select value from kv where key = ?", `leveling:walk:${guild}`)[0]?.value ?? "null"));
/** The roles Discord refused lately, as rewards.ts marks them: `{ role: time }`. */
const refusedMarks = (rig: TemplateRig, guild: string = A): Record<string, number> =>
  JSON.parse(String(rig.query("select value from kv where key = ?", `leveling:refused:${guild}`)[0]?.value ?? "{}"));
/** Ten minutes pass for the refused roles' marks (REFUSED_MS): the next change asks Discord for them again. */
function marksExpire(rig: TemplateRig, guild: string = A) {
  const marks = refusedMarks(rig, guild);
  for (const role of Object.keys(marks)) marks[role] = marks[role]! - 11 * 60_000;
  rig.exec("update kv set value = ? where key = ?", JSON.stringify(marks), `leveling:refused:${guild}`);
}
const holdRewards = (rig: TemplateRig, n: number, role: string, base = 500000000000000000n) => {
  for (let i = 0; i < n; i++) rig.roles.set(String(base + BigInt(i)), new Set([role]));
};

test("Recheck over 350 members who need no changes finishes under the Discord action cap", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); seed(rig, 350); holdRewards(rig, 350, IDS.roleA);
    assert.match(reply(await rig.click("core:s:recheck:leveling:Reward roles")), /Checking members now, about 20 role changes a minute\./);
    const start = rig.runs.length;
    await finishWalk(rig, 4);
    assert.equal(rig.runs.length - start, 3);
    assert.equal(walkState(rig), null);
    assert.equal(count(rig, "core_failures"), 0);
    assert.equal(rig.runs.slice(start).flatMap(run => roleCalls(run)).length, 0);
  } finally { rig.close(); }
});

test("two walks in one alarm both progress under the shared action cap without failures", { skip }, async () => {
  const rig = await TemplateRig.start({ ...(await assembleTemplate(["leveling"])).files, "bot.ts": botTs(["leveling"], false, "bot") }, pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); reward(rig, 1, IDS.roleB, "Silver", B);
    seed(rig, 350); seed(rig, 350, 5, 2000, 600000000000000000n, B);
    holdRewards(rig, 350, IDS.roleA); holdRewards(rig, 350, IDS.roleB, 600000000000000000n);
    await rig.click("core:s:recheck:leveling:Reward roles");
    await rig.click("core:s:recheck:leveling:Reward roles", { guild: B, channel: IDS.otherGeneral });
    rig.exec("update core_timers set due = 0");
    ok(await rig.alarm());
    assert.ok(walkState(rig).after); assert.ok(walkState(rig, B).after);
    assert.equal(count(rig, "core_failures"), 0);
    await finishWalk(rig, 10);
    assert.equal(walkState(rig), null); assert.equal(walkState(rig, B), null);
    assert.equal(count(rig, "core_failures"), 0);
  } finally { rig.close(); }
});

test("a refused walk resumes when that role succeeds once its 10 minutes are up; another role's success leaves its warning", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); seed(rig, 3);
    await rig.command("level-reward", { level: 2, role: IDS.roleB });
    rig.refuseRoles.set(IDS.roleB, "Missing Permissions");
    await finishWalk(rig);
    assert.equal(count(rig, "core_problems"), 1);
    assert.equal(JSON.parse(String(rig.query("select value from kv where key = ?", `leveling:role-problem:${A}`)[0]!.value)), IDS.roleB);
    setLeveling(rig, A, { ...fast, xpMin: 100, xpMax: 100 });
    ok(await rig.message("level one", { user: cy }));
    assert.ok(rig.roles.get(cy.id)?.has(IDS.roleA));
    assert.equal(count(rig, "core_problems"), 1);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 0);
    // The role works again, but it isn't asked for until its mark's 10 minutes are up.
    rig.refuseRoles.clear(); setLeveling(rig, A, fast);
    const early = await rig.message("too soon", { user: bo }); ok(early);
    assert.deepEqual(roleCalls(early).map(call => call.args[2]), [IDS.roleA], "Silver isn't asked for");
    assert.equal(count(rig, "core_problems"), 1);
    marksExpire(rig);
    ok(await rig.message("fixed role", { user: bo }));
    assert.equal(count(rig, "core_problems"), 0);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 1);
    await finishWalk(rig);
    assert.equal(walkState(rig), null);
    for (let i = 0; i < 3; i++) assert.ok(rig.roles.get(String(500000000000000000n + BigInt(i)))?.has(IDS.roleB));
  } finally { rig.close(); }
});

test("a reset stopped by a refused removal resumes when that role next succeeds, once its 10 minutes are up", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); seed(rig, 3); holdRewards(rig, 3, IDS.roleA);
    await rig.click("leveling:reset-all");
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions"); await finishWalk(rig);
    assert.equal(walkState(rig).reset, true);
    assert.equal(count(rig, "core_problems"), 1);
    rig.refuseRoles.clear(); setLeveling(rig, A, fast); marksExpire(rig);
    ok(await rig.message("role works again", { user: bo }));
    await finishWalk(rig);
    assert.equal(walkState(rig), null);
    for (let i = 0; i < 3; i++) assert.ok(!rig.roles.get(String(500000000000000000n + BigInt(i)))?.has(IDS.roleA));
  } finally { rig.close(); }
});

test("a deleted reward's warning survives another grant; an empty Recheck does not read members", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); reward(rig, 2, IDS.roleB);
    rig.refuseRoles.set(IDS.roleA, "that role isn't in this server");
    ok(await rig.command("xp", { action: "set", member: bo.id, amount: 1000 }));
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleB));
    assert.equal(count(rig, "core_problems"), 1);
    assert.match(String(rig.query("select detail from core_problems")[0]!.detail), /role for level 1 was deleted/);
    rig.exec("delete from leveling_rewards");
    rig.refuseRoles.clear();
    const recheck = await rig.click("core:s:recheck:leveling:Reward roles"); ok(recheck);
    assert.ok(reply(recheck).includes(TEXT.recheckPost));
    assert.equal(called(recheck, "fetchMember").length, 0);
    assert.equal(walkState(rig), null);
    assert.equal(count(rig, "core_timers"), 0);
    assert.equal(count(rig, "core_problems"), 0);
  } finally { rig.close(); }
});

test("Recheck restarts a dropped walk timer, including a stopped removal with no rewards", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); seed(rig, 3); holdRewards(rig, 3, IDS.roleA);
    await rig.command("level-reward", { level: 1 });
    rig.refusals.set("fetchMember", "unexpected read failure");
    await finishWalk(rig, 6);
    assert.equal(count(rig, "core_problems", "where purpose = 'timer:walk'"), 1);
    assert.ok(walkState(rig));
    rig.refusals.clear();
    const recheck = await rig.click("core:s:recheck:leveling:timer:walk"); ok(recheck);
    assert.ok(reply(recheck).includes(TEXT.recheckWalk.replace("{rate}", "20")));
    await finishWalk(rig);
    assert.equal(walkState(rig), null);
    for (const held of rig.roles.values()) assert.ok(!held.has(IDS.roleA));
  } finally { rig.close(); }
});

test("a reward at or above the asker's top role cannot be cleared or swapped; owners can change it", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 50, IDS.roleC, "Gold"); reward(rig, 5, IDS.roleB, "Silver");
    rig.roles.set(bo.id, new Set([IDS.roleB]));
    const at = { user: bo, permissions: ["manageRoles" as const] };
    const changes: Array<Record<string, string | number>> = [{ level: 50 }, { level: 50, role: IDS.roleA }, { level: 5 }];
    for (const options of changes) {
      assert.equal(reply(await rig.command("level-reward", options, at)), TEXT.belowYoursOld);
    }
    assert.equal(count(rig, "leveling_rewards"), 2);
    for (const method of ["listRoles", "getServer", "fetchMember"]) {
      rig.refusals.set(method, "fetch failed");
      assert.equal(reply(await rig.command("level-reward", { level: 50 }, at)), TEXT.busy);
      rig.refusals.clear();
      assert.equal(count(rig, "leveling_rewards"), 2);
    }
    ok(await rig.command("level-reward", { level: 50, role: IDS.roleA }));
    assert.equal(rig.query("select role_id from leveling_rewards where level = 50")[0]!.role_id, IDS.roleA);
    ok(await rig.command("level-reward", { level: 50 }));
    assert.equal(count(rig, "leveling_rewards", "where level = 50"), 0);
  } finally { rig.close(); }
});

test("walks skip rejoined unverified members, give verified members rewards, and resets still take them back", { skip }, async () => {
  const rig = await TemplateRig.start(await withVerification(), pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'verification', ?)", A, JSON.stringify({ role: IDS.roleB }));
    seed(rig, 2);
    const verified = "500000000000000000", waiting = "500000000000000001";
    rig.roles.set(verified, new Set([IDS.roleB]));
    await rig.member("leave", { user: { id: waiting, name: "Waiting" } });
    await rig.member("join", { user: { id: waiting, name: "Waiting" } });
    await rig.click("core:s:recheck:leveling:Reward roles"); await finishWalk(rig);
    assert.ok(rig.roles.get(verified)?.has(IDS.roleA));
    assert.ok(!rig.roles.get(waiting)?.has(IDS.roleA));
    assert.equal(walkState(rig), null);
    rig.roles.set(waiting, new Set([IDS.roleA]));
    ok(await rig.click("leveling:reset-all")); await finishWalk(rig);
    assert.ok(!rig.roles.get(waiting)?.has(IDS.roleA));
  } finally { rig.close(); }
});

test("a steeper curve corrects stored levels on the next XP, then resumes level-up posts and rewards", { skip }, async () => {
  const { files } = await assembleTemplate(["leveling"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help"); reward(rig, 2, IDS.roleA); reward(rig, 5, IDS.roleC);
    await rig.command("xp", { action: "set", member: bo.id, amount: 2000 });
    assert.ok(memberXp(rig, A, bo.id)!.level >= 5);
    await rig.update({ ...files, "lib/leveling/xp.ts": files["lib/leveling/xp.ts"]!.replace('5 * level * level + 50 * level + 100', '1000') });
    setLeveling(rig, A, { xpMin: 500, xpMax: 500, cooldown: 0, announce: true });
    const corrected = await rig.message("new curve", { user: bo }); ok(corrected);
    assert.equal(memberXp(rig, A, bo.id)!.level, 2);
    assert.equal(sent(corrected).length, 0);
    const up = await rig.message("next level", { user: bo }); ok(up);
    assert.equal(memberXp(rig, A, bo.id)!.level, 3);
    assert.equal(sent(up).length, 1);
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleC), "existing higher rewards stay");
  } finally { rig.close(); }
});

test("reset zeroing and cleanup fit long names and continue during raids in batches of at most three", { skip, timeout: 60_000 }, async () => {
  const files = await probeFiles(`import { defineModule } from "../core/index.ts";
    export default defineModule({ id:"probe", title:"Probe", async message(e,c,k) { await k.raid.start(e.guild, {by:"probe",reason:"test",force:true}); } });`);
  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help"); seed(rig, 100001);
    for (let i = 0; i < 100001; i += 20_000) rig.exec("update leveling_members set name = ? where user_id >= ? and user_id < ?", "🙂".repeat(32), String(500000000000000000n + BigInt(i)), String(500000000000000000n + BigInt(i + 20_000)));
    await rig.message("raid");
    ok(await rig.click("leveling:reset-all"));
    const start = rig.runs.length;
    await finishWalk(rig, 8);
    assert.equal(count(rig, "leveling_members"), 0);
    assert.equal(count(rig, "core_failures"), 0);
    for (const run of rig.runs.slice(start)) {
      assert.ok(run.sql.filter(sql => /set was_level = max/.test(sql)).length <= 3);
      assert.ok(run.sql.filter(sql => /delete from leveling_members where rowid/.test(sql)).length <= 3);
      assert.equal(called(run, "fetchMember").length, 0);
    }
  } finally { rig.close(); }
});

test("a refused give ends the change and skips all takes; the next change gives the other rewards without asking for the refused one", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); reward(rig, 2, IDS.roleB); reward(rig, 3, IDS.roleC);
    await rig.command("xp", { action: "set", member: bo.id, amount: 2000 });
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    const changed = await rig.command("xp", { action: "set", member: bo.id, amount: 300 }); ok(changed);
    assert.deepEqual(roleCalls(changed).map(call => call.args[2]), [IDS.roleA]);
    assert.deepEqual(new Set(rig.roles.get(bo.id)), new Set([IDS.roleC]));
    assert.equal(count(rig, "core_problems"), 1);
    assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 0);
    assert.deepEqual(Object.keys(refusedMarks(rig)), [IDS.roleA]);
    const next = await rig.command("xp", { action: "set", member: bo.id, amount: 310 }); ok(next);
    assert.deepEqual(roleCalls(next).map(call => call.args[2]), [IDS.roleB]);
    assert.deepEqual(new Set(rig.roles.get(bo.id)), new Set([IDS.roleB, IDS.roleC]));
    assert.equal(count(rig, "core_problems"), 1);
  } finally { rig.close(); }
});

test("a reward role Discord refuses is asked for once: six refused stacked rewards, a level-up and the heal timer firing again ask addRole once; each later level-up asks for a role nobody was refused yet, then none", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    const refused = Array.from({ length: 6 }, (_, i) => String(400000000000000200n + BigInt(i)));
    refused.forEach((id, i) => { reward(rig, i + 1, id); rig.refuseRoles.set(id, "Missing Permissions"); });
    // Each of them has 1,000 XP (level 4, none of the roles yet), and one message brings 1,000 more: level 6, past all six.
    setLeveling(rig, A, fast);
    const atLevel4 = (id: string, name: string) =>
      rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, 1000, 4)", A, id, name);
    atLevel4(bo.id, bo.name);
    const up = await rig.message("level up", { user: bo }); ok(up);
    let asked = called(up, "addRole").length;
    // Before, a refused give counted toward the five a level-up makes, so "more" armed a heal timer that asked again
    // every 60 to 120 seconds, forever. Fire every leveling timer several times: nothing asks Discord again.
    for (let i = 0; i < 4; i++) {
      rig.exec("update core_timers set due = 0 where module = 'leveling'");
      const run = await rig.alarm();
      if (run) { ok(run); asked += called(run, "addRole").length; }
    }
    assert.equal(asked, 1);
    assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 0);
    assert.deepEqual(Object.keys(refusedMarks(rig)), [refused[0]]);
    // Other members' level-ups skip the marked roles: each asks for one role nobody was refused yet, so six roles cost
    // six refused gives in all, and then a level-up asks Discord for none of them.
    const people = Array.from({ length: 6 }, (_, i) => ({ id: String(300000000000000100n + BigInt(i)), name: `Player ${i}` }));
    for (const [i, person] of people.entries()) {
      atLevel4(person.id, person.name);
      const run = await rig.message("level up", { user: person }); ok(run);
      assert.deepEqual(called(run, "addRole").map(call => call.args[2]), i < 5 ? [refused[i + 1]] : [], person.name);
    }
    assert.deepEqual(Object.keys(refusedMarks(rig)).sort(), [...refused].sort());
    assert.equal(count(rig, "core_timers", "where kind = 'heal'"), 0);
    // Check reward roles keeps the marks: its walk asks Discord nothing and waits for them to run out. Then it asks
    // once, is refused, and holds, with no timer.
    const marks = refusedMarks(rig);
    assert.ok(reply((await rig.click("core:s:recheck:leveling:Reward roles"))!).includes(TEXT.recheckMarked));
    assert.deepEqual(refusedMarks(rig), marks);
    const waited = (await rig.alarm())!; ok(waited);
    assert.equal(called(waited, "addRole").length, 0);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 1, "the walk waits for the marks");
    marksExpire(rig); rig.exec("update core_timers set due = 0 where module = 'leveling'");
    const walked = (await rig.alarm())!; ok(walked);
    assert.equal(called(walked, "addRole").length, 1);
    assert.equal(count(rig, "core_timers", "where kind = 'walk'"), 0);
  } finally { rig.close(); }
});

test("a walk that meets refused roles ends: 21 refused stacked rewards cost one addRole, no timer is left, and later alarms ask nothing; Check reward roles walks everyone once they work, the refused one once its 10 minutes are up", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); seed(rig, 3, 30, xpForLevel(30));
    const ids = Array.from({ length: 21 }, (_, i) => String(400000000000000300n + BigInt(i)));
    ids.forEach((id, i) => { reward(rig, i + 1, id); rig.refuseRoles.set(id, "Missing Permissions"); });
    await rig.click("core:s:recheck:leveling:Reward roles");
    // Before, the member's 20 refused gives returned "more", and the walk saved and asked again every minute.
    let asked = 0;
    for (let i = 0; i < 6; i++) {
      rig.exec("update core_timers set due = 0 where module = 'leveling'");
      const run = await rig.alarm();
      if (run) { ok(run); asked += called(run, "addRole").length; }
    }
    assert.equal(asked, 1);
    assert.equal(count(rig, "core_timers", "where module = 'leveling'"), 0);
    assert.equal(walkState(rig).phase, "walk", "held for Check reward roles");
    // The roles work again. Check reward roles gives the first member the 20 that weren't refused, and waits for the
    // refused one's mark to run out before asking for it.
    rig.refuseRoles.clear();
    const marked = refusedMarks(rig)[ids[0]!]!;
    await rig.click("core:s:recheck:leveling:Reward roles");
    const first = (await rig.alarm())!; ok(first);
    assert.equal(called(first, "addRole").length, 20);
    assert.ok(!called(first, "addRole").some(call => call.args[2] === ids[0]), "the refused role isn't asked for");
    assert.ok(Number(rig.query("select due from core_timers where module = 'leveling' and kind = 'walk'")[0]!.due) >= marked + REFUSED_MS);
    marksExpire(rig);
    await finishWalk(rig);
    assert.equal(walkState(rig), null);
    for (let i = 0; i < 3; i++) assert.equal(rig.roles.get(String(500000000000000000n + BigInt(i)))?.size, 21);
  } finally { rig.close(); }
});

test("a refused role's mark only runs out: /settings' Recheck and /level-reward changes, again and again, ask Discord for it nothing at all, and the walk asks once its 10 minutes are up", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA, "Bronze"); seed(rig, 3);
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    const first = await rig.command("xp", { action: "set", member: bo.id, amount: 500 }); ok(first);
    assert.deepEqual(roleCalls(first).map(call => call.args[2]), [IDS.roleA], "refused once, and marked");
    const marked = refusedMarks(rig)[IDS.roleA]!;
    assert.ok(marked);
    const start = rig.runs.length;
    for (let i = 0; i < 3; i++) {
      const recheck = await rig.click("core:s:recheck:leveling:Reward roles"); ok(recheck);
      assert.ok(reply(recheck).includes(TEXT.recheckMarked), "the words say when it's tried again");
      ok(await rig.alarm());
    }
    // Bronze moved to level 2 and back, then swapped for Silver and back: each change restarts the walk.
    const changes: Array<Record<string, string | number>> = [{ level: 1 }, { level: 2, role: IDS.roleA }, { level: 2 }, { level: 1, role: IDS.roleA }, { level: 1, role: IDS.roleB }, { level: 1, role: IDS.roleA }];
    for (const options of changes) {
      ok(await rig.command("level-reward", options));
      ok(await rig.alarm());
    }
    const asked = rig.runs.slice(start).flatMap(run => roleCalls(run)).filter(call => call.args[2] === IDS.roleA);
    assert.deepEqual(asked, [], "nothing asks Discord for Bronze");
    assert.deepEqual(refusedMarks(rig), { [IDS.roleA]: marked }, "the first refusal's mark, kept");
    // The walk waits for the mark to run out. Then it asks Discord once (it still refuses) and stops, with no timer.
    assert.ok(Number(rig.query("select due from core_timers where module = 'leveling' and kind = 'walk'")[0]!.due) >= marked + REFUSED_MS);
    marksExpire(rig); rig.exec("update core_timers set due = 0 where module = 'leveling'");
    const after = (await rig.alarm())!; ok(after);
    assert.deepEqual(roleCalls(after).map(call => call.args[2]), [IDS.roleA]);
    assert.equal(count(rig, "core_timers", "where module = 'leveling' and kind = 'walk'"), 0);
  } finally { rig.close(); }
});

test("setting XP upward keeps a hand-given higher reward; reducing XP takes it back", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); reward(rig, 10, IDS.roleC);
    await rig.command("xp", { action: "set", member: bo.id, amount: 100 });
    rig.roles.set(bo.id, new Set([IDS.roleA, IDS.roleC]));
    ok(await rig.command("xp", { action: "set", member: bo.id, amount: 300 }));
    assert.ok(rig.roles.get(bo.id)?.has(IDS.roleC));
    ok(await rig.command("xp", { action: "set", member: bo.id, amount: 100 }));
    assert.ok(!rig.roles.get(bo.id)?.has(IDS.roleC));
  } finally { rig.close(); }
});

test("walk and heal state is removed after the bot leaves a server, and departed members lose pending heal data", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); seed(rig, 3);
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    rig.refusals.set("fetchMember", "a bot moderates and manages roles only in servers it is added to");
    await finishWalk(rig);
    assert.equal(walkState(rig), null);
    rig.refusals.clear();
    await rig.command("xp", { action: "set", member: bo.id, amount: 500 });
    rig.refuseRoles.set(IDS.roleA, "slow down");
    await rig.command("xp", { action: "reset", member: bo.id });
    assert.equal(count(rig, "kv", `where key = 'leveling:heal:${A}:${bo.id}'`), 1);
    rig.refuseRoles.clear();
    rig.refusals.set("fetchMember", "a bot moderates and manages roles only in servers it is added to");
    ok(await rig.alarm());
    assert.equal(count(rig, "kv", `where key = 'leveling:heal:${A}:${bo.id}'`), 0);
    assert.equal(count(rig, "core_failures"), 0);
    rig.refusals.clear();
    rig.roles.set(bo.id, new Set([IDS.roleA]));
    rig.refuseRoles.set(IDS.roleA, "slow down");
    await rig.command("xp", { action: "reset", member: bo.id });
    await rig.member("leave", { user: bo });
    ok(await rig.alarm());
    assert.equal(count(rig, "kv", `where key = 'leveling:heal:${A}:${bo.id}'`), 0);
  } finally { rig.close(); }
});

test("busy reset permission and XP member reads use the short busy reply and change no XP", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA);
    await rig.command("xp", { action: "set", member: bo.id, amount: 500 });
    rig.refusals.set("memberPermissions", "fetch failed");
    assert.equal(reply(await rig.click("leveling:reset-all")), TEXT.busy);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 500);
    rig.refusals.clear(); rig.refusals.set("fetchMember", "fetch failed");
    assert.equal(reply(await rig.command("xp", { action: "set", member: bo.id, amount: 100 })), TEXT.busy);
    assert.equal(memberXp(rig, A, bo.id)!.xp, 500);
    assert.equal(count(rig, "core_failures"), 0);
  } finally { rig.close(); }
});

test("ship copy and settings keep announcements together", async () => {
  const { SETTINGS } = await lib("leveling/settings.ts");
  assert.deepEqual(Object.keys(SETTINGS).slice(0, 2), ["announce", "announceLevels"]);
  assert.equal(TEXT.recheckPost, "Cleared. The bot tries again next time.");
  assert.equal(TEXT.recheckWalk, "Checking members now, about {rate} role changes a minute.");
  assert.equal(TEXT.belowYoursOld, "That reward is a role above your own highest role, so you can't change it.");
  assert.equal(TEXT.commands.who, "Who. With Reset, leave empty for everyone.");
  assert.equal(TEXT.commands.reward, "Give a role at a level. Leave the role empty to remove it.");
  assert.equal(TEXT.rewardWalk, "Members already past that level are updated at about {rate} roles a minute.");
});

test("the shared harness caps Discord reads and writes together at 200 per event and resets the count", { skip }, async () => {
  const files = await probeFiles(`import { defineModule } from "../core/index.ts";
    export default defineModule({ id:"probe", title:"Probe", async message(e,c,k) {
      for(let i=0;i<50;i++) {
        await c.discord.fetchMember(e.guild,e.user.id);
        await c.discord.addRole(e.guild,e.user.id,${JSON.stringify(IDS.roleA)});
        await c.discord.removeRole(e.guild,e.user.id,${JSON.stringify(IDS.roleA)});
        await c.discord.send(e.channel,"hello");
      }
      try { await c.discord.listRoles(e.guild); } catch(error) { k.log(error.message); }
    } });`);
  const rig = await TemplateRig.start(files, pool);
  try {
    for (let event = 0; event < 2; event++) {
      const run = await rig.message("cap"); ok(run);
      assert.equal(called(run, "send").length, 50);
      assert.ok(run.logs.some(line => line.includes("a handler can make at most 200 Discord actions per event")));
      assert.equal(count(rig, "core_failures"), 0);
    }
  } finally { rig.close(); }
});

test("heal timers hitting the shared Discord action cap rearm without failures", { skip }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help"); reward(rig, 1, IDS.roleA); reward(rig, 2, IDS.roleB); reward(rig, 3, IDS.roleC);
    reward(rig, 4, "400000000000000004"); reward(rig, 5, "400000000000000005");
    seed(rig, 100);
    rig.exec(`insert into core_timers (module, guild, kind, key, due, tries)
      select 'leveling', guild_id, 'heal', user_id, 0, 0 from leveling_members`);
    // Arm core's alarm through a real heal, then make the seeded timers due together.
    rig.refuseRoles.set(IDS.roleA, "slow down");
    await rig.command("xp", { action: "set", member: bo.id, amount: 100 });
    rig.refuseRoles.clear();
    rig.exec("update core_timers set due = 0");
    const first = (await rig.alarm())!; ok(first);
    assert.ok(first.calls.length >= 200, "the alarm reaches the cap");
    assert.equal(count(rig, "core_failures"), 0);
    assert.equal(count(rig, "core_timers", "where tries != 0"), 0);
    for (let i = 0; i < 10 && count(rig, "core_timers"); i++) {
      rig.exec("update core_timers set due = 0");
      ok(await rig.alarm());
    }
    assert.equal(count(rig, "core_timers"), 0);
    assert.equal(count(rig, "core_failures"), 0);
  } finally { rig.close(); }
});
