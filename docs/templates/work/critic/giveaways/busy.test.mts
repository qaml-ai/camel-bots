import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" };
function setSettings(rig: any, values: Record<string, unknown>) {
  rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, "giveaways", JSON.stringify(values));
}
test("a rate-capped member read at the draw", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    setSettings(rig, { logChannel: IDS.levels });
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d", role: IDS.roleA });
    const post = s.actions.find((a: any) => a.type === "send").id;
    console.log("join:", textOf((await rig.click("giveaways:join:1", { messageId: post, user: bo })).actions[0].message));
    rig.roles.set(IDS.bo, new Set());              // Bo lost the role
    rig.refusals.set("fetchMember", "slow down: camel allows 200 Discord actions per 10 seconds");
    rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1000);
    const r = await rig.alarm();
    for (const a of r.actions) console.log(a.type, "|", textOf(a.message));
    console.log(JSON.stringify(rig.query("select user_id, status, reason from giveaways_winners")));
  } finally { rig.close(); }
});
