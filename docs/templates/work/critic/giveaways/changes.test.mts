import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf, checkBot } = await import(W + "/tests/template-harness.ts");
const { assembleTemplate } = await import(W + "/src/templates/assemble.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
function setSettings(rig: any, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, "giveaways", JSON.stringify(values));
}
async function changed(edits: Array<[string, string, string]>) {
  const { files } = await assembleTemplate(["giveaways"]);
  for (const [file, from, to] of edits) { const p = `lib/giveaways/${file}`; assert.ok(files[p].includes(from), `${p}: ${from.slice(0, 60)}`); files[p] = files[p].replace(from, to); }
  const checked = await checkBot(files, { pool });
  console.log("check:", JSON.stringify(checked.problems), JSON.stringify(checked.warnings));
  return files;
}
const say = (run: any) => run.actions.map((a: any) => textOf(a.message)).join(" | ");

test("A: only Manage Server can start (requires, isStaff dropped)", { timeout: 90_000 }, async () => {
  const files = await changed([
    ["index.ts", `description: "Staff: Start a giveaway", ephemeral: true,`, `description: "Staff: Start a giveaway", ephemeral: true, requires: ["manageServer"],`],
    ["index.ts", `    if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));\n`, ``],
  ]);
  const rig = await TemplateRig.start(files, pool);
  try {
    console.log("Bo start:", (await rig.command("giveaway start", { prize: "x", duration: "1d" }, { user: bo })).outcome.reason);
    console.log("Ada start:", say(await rig.command("giveaway start", { prize: "x", duration: "1d" })).slice(0, 60));
    console.log("Bo end (no requires added):", say(await rig.command("giveaway end", {}, { user: bo })).slice(0, 80));
  } finally { rig.close(); }
});

test("B: different extra entries per role", { timeout: 90_000 }, async () => {
  const files = await changed([
    ["config.ts", `export const PRIZE_TYPE = "prize";`, `export const PRIZE_TYPE = "prize";\nexport const EXTRA_BY_ROLE: Readonly<Record<string, number>> = { "${IDS.roleB}": 4, "${IDS.roleC}": 1 };`],
    ["rules.ts", `import { TEXT } from "./config.ts";`, `import { EXTRA_BY_ROLE, TEXT } from "./config.ts";`],
    ["rules.ts", `  return 1 + (hasAnyRole(roles, s.bonusRoles) ? s.bonusEntries : 0);`, `  return 1 + Math.max(hasAnyRole(roles, s.bonusRoles) ? s.bonusEntries : 0, ...roles.map(role => EXTRA_BY_ROLE[role] ?? 0));`],
    ["rules.ts", `const needsMember = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || g.level > 0 || s.memberAge > 0 || s.blockedRoles.length || s.bonusRoles.length);`, `const needsMember = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || g.level > 0 || s.memberAge > 0 || s.blockedRoles.length || s.bonusRoles.length || Object.keys(EXTRA_BY_ROLE).length);`],
  ]);
  const rig = await TemplateRig.start(files, pool);
  try {
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    const s = await rig.command("giveaway start", { prize: "x", duration: "1d" });
    const post = s.actions.find((a: any) => a.type === "send").id;
    console.log("post:", textOf(s.actions[0].message).replace(/\n/g, " / "));
    console.log("Bo join:", say(await rig.click("giveaways:join:1", { messageId: post, user: bo })).replace(/\n/g, " / ").slice(0, 300));
  } finally { rig.close(); }
});

test("C: staff can't win, and no one who won in the last 7 days", { timeout: 90_000 }, async () => {
  const files = await changed([
    ["rules.ts", `  if (!member) return { status: "skipped", reason: "left", joined_at: null };`, `  if (!member) return { status: "skipped", reason: "left", joined_at: null };\n  if (await core.isStaff(g.guild_id, user, member.roles)) return { status: "skipped", reason: "staff", joined_at: member.joinedAt };`],
  ]);
  const rig = await TemplateRig.start(files, pool);
  try {
    setSettings(rig, { logChannel: IDS.levels });
    const s = await rig.command("giveaway start", { prize: "x", duration: "1d" });
    const post = s.actions.find((a: any) => a.type === "send").id;
    await rig.click("giveaways:join:1", { messageId: post, user: { id: IDS.ada, name: "Ada" } });
    await rig.click("giveaways:join:1", { messageId: post, user: cy });
    const e = await rig.command("giveaway end", { giveaway: 1 });
    console.log("end:", say(e).replace(/\n/g, " / "));
    console.log(JSON.stringify(rig.query("select user_id, status, reason from giveaways_winners")));
  } finally { rig.close(); }
});
