import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { components, IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
const giveaway = (rig: any, n = 1) => rig.query("select * from giveaways_giveaways where number = ?", n)[0];
test("Q2b a second end alarm after the draw finished", { timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'giveaways', ?)", IDS.guildA, JSON.stringify({ logChannel: IDS.levels, claimTime: 3_600_000 }));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "1d" });
    const post = sends(s)[0].id;
    for (const u of [bo, cy]) await rig.click("giveaways:join:1", { messageId: post, user: u });
    rig.exec("update core_timers set due = ? where kind = 'end'", Date.now() - 1000);
    const first = await rig.alarm();
    console.log("timers after first:", JSON.stringify(rig.query("select kind, key, due from core_timers")));
    console.log("first actions:", first.actions.map((a: any) => a.type + ":" + (a.channel ?? a.messageId ?? "")).join(", "));
    rig.exec("insert into core_timers (guild, module, kind, key, due) values (?, 'giveaways', 'end', '1', ?) on conflict (guild, module, kind, key) do update set due = excluded.due", IDS.guildA, Date.now() - 1000);
    console.log("timers before second:", JSON.stringify(rig.query("select kind, key, due from core_timers")));
    const second = await rig.alarm();
    console.log("second actions:", second.actions.map((a: any) => a.type + ":" + (a.channel ?? a.messageId ?? "") + " " + textOf(a.message).split("\n")[0].slice(0, 70)).join(" || "));
    console.log("second sql:", second.sql.map((q: string) => q.slice(0, 60)).join(" ; ").slice(0, 900));
    console.log("logs:", second.logs.join(" / ").slice(0, 300));
  } finally { rig.close(); }
});
