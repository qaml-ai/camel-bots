// 50,000 entries, 20 winners, a staff log (entries file of 10,000 rows): how long does the end event take?
import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { V8Exec } = await import(W + "/src/runtime/index.ts");
const { IDS, TemplateRig, textOf } = await import(W + "/tests/template-harness.ts");
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const sends = (run: any) => run.actions.filter((a: any) => a.type === "send");
test("big end", { timeout: 200_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    rig.exec("create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'giveaways', ?)", IDS.guildA, JSON.stringify({ logChannel: IDS.levels, claimTime: 3_600_000 }));
    const s = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", winners: 20 });
    const N = 50_000;
    rig.exec(`insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) select ?, 1, 30000000000 || (100000 + value), 'Member number ' || value, 1 + (value % 3), ? from (with recursive c(value) as (select 0 union all select value + 1 from c where value < ${N - 1}) select value from c)`, IDS.guildA, Date.now() - 3_600_000);
    rig.exec("update giveaways_giveaways set entries = ?, tickets = (select sum(tickets) from giveaways_entries)", N);
    const t = Date.now();
    const end = await rig.command("giveaway end");
    console.log("end event wall ms:", Date.now() - t, "| ok:", end.outcome.ok, "| sql statements:", end.sql.length, "| discord calls:", end.calls.length);
    console.log("run keys:", Object.keys(end).join(","), "| outcome:", JSON.stringify(end.outcome).slice(0, 200));
    const log = sends(end).find((x: any) => x.channel === IDS.levels);
    console.log("log message length:", textOf(log?.message).length, "| file bytes:", log?.message.files?.[0]?.data?.length);
    console.log("winners:", rig.query("select count(*) n from giveaways_winners where status = 'won'")[0].n, "| step:", rig.query("select step from giveaways_giveaways")[0].step);
    console.log("announcement length:", textOf(sends(end).find((x: any) => x.channel === IDS.general)?.message).length);
  } finally { rig.close(); }
});
