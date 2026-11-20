// Economy's largest server: the last page of each list has the right rows and total, and even its busiest member's
// history, wallet and staff window fit the page's answer and time limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { A, DAY, answer, economyRig, ok, patchHost, pool, skip, type Args } from "./templates-economy-page-seed.ts";

test.after(patchHost());
test.after(() => pool.close());
const base = 510000000000000000n;
const heavy = { id: String(base), name: "Harbor 0" };

/** Keep each seed statement inside the live one-statement deadline and the size of an event's change record. */
function insert(rig: TemplateRig, count: number, statement: string, ...params: (number | string)[]) {
  for (let first = 0; first < count; first += 5000) {
    rig.exec(`with recursive series(n) as (values(cast(? as integer)) union all select n+1 from series where n+1 < ?) ${statement}`,
      first, Math.min(first + 5000, count), ...params);
  }
}

async function fill(rig: TemplateRig) {
  ok(await rig.command("coins richest"));
  const now = Date.now(), today = Math.floor(now / DAY);
  insert(rig, 20_000, `insert into economy_members(guild_id,user_id,name,balance,earned,spent,frozen)
    select ?,cast(${base}+n as text),(case when n%4=0 then 'Harbor ' else 'Member ' end)||n,
      180+(case when n<4 then 225000 else 0 end)+(case when n<2000 then 35*147 else 0 end),
      case when n<2000 then 35*151 else 0 end,20+(case when n<4 then 25000 else 0 end), n%17=16 from series`, A);
  insert(rig, 200, `insert into economy_items(guild_id,id,name,price,description,role_id,role_name)
    select ?,n+1,'Shop item '||n,5,'A souvenir from the harbor.',
      case when n%5=0 then ? end,case when n%5=0 then 'VIP' else '' end from series`, A, IDS.roleA);
  // Eight transactions per member, then 10,000 more apiece for the four busiest. Sales and staff credits alternate.
  insert(rig, 200_000, `insert into economy_log(guild_id,id,user_id,at,kind,delta,staff_id,item_id,note)
    select ?,n+1,cast(${base}+member as text),?-((200000-n)*12000),
      case when bought then 'bought' else 'staff_give' end,case when bought then -5 else 50 end,
      case when not bought then ? end,case when bought then n%200+1 end,
      case when not bought then 'Helped run the community night' end
    from (select n,case when n<160000 then n%20000 else n%4 end member,
      case when n<160000 then (n/20000)%2 else (n/4)%2 end bought from series)`, A, now, IDS.ada);
  insert(rig, 70_000, `insert into economy_days(guild_id,user_id,day,daily,work,works,chat,chats,wagered,won,games)
    select ?,cast(${base}+n%2000 as text),?-n/2000,100,45,1,6,2,10,6,1 from series`, A, today);
  insert(rig, 601, `insert into economy_requests(guild_id,id,user_id,item_id,channel,message_id,status,at,done_by,done_at)
    select ?,n+1,cast(${base}+n as text),n%200+1,?,cast(810000000000000000+n as text),
      case when n<500 then 'open' else 'done' end,?-n*60000,
      case when n>=500 then ? end,case when n>=500 then ? end from series`, A, IDS.spam, now, IDS.ada, now);
  for (const [table, count] of [["members", 20_000], ["log", 200_000], ["days", 70_000], ["items", 200], ["requests", 601]] as const) {
    assert.equal(rig.query(`select count(*) as n from economy_${table} where guild_id=?`, A)[0]!.n, count);
  }
}

test("full and last pages of the biggest server fit their output and each read takes under a second", { skip, timeout: 600_000 }, async () => {
  const rig = await economyRig();
  const times: { name: string; ms: number }[] = [];
  try {
    await fill(rig);
    async function read(short: string, args: Args, member = false) {
      const name = `${short} ${JSON.stringify(args)}`;
      const start = performance.now();
      const run = await rig.page("data", `economy_${short}`, args, member ? { user: heavy, rights: "member" } : {});
      times.push({ name, ms: performance.now() - start });
      const result = answer(rig, "data", short, run);
      assert.ok(JSON.stringify(result).length < 64_000, name);
      return result;
    }
    async function list(short: string, args: Args, total: number) {
      const limit = short === "lists" ? 25 : 50, last = Math.ceil(total / limit);
      const firstIds = new Set<string>();
      for (const page of [1, last]) {
        const result = await read(short, { ...args, limit, page }, short === "lists");
        assert.deepEqual([result.total, result.rows.length], [total, page === 1 ? limit : total - (last - 1) * limit], JSON.stringify(args));
        const ids = result.rows.map((r: { id: string }) => r.id);
        assert.equal(new Set(ids).size, ids.length);
        for (const id of ids) {
          assert.ok(id);
          if (page === 1) firstIds.add(id);
          else assert.ok(!firstIds.has(id), `${short}: the last page repeated ${id}`);
        }
      }
    }
    for (const show of ["all", "frozen"]) for (const q of ["", "Harbor"]) {
      const total = rig.query<{ n: number }>("select count(*) as n from economy_members where guild_id=? and (?='all' or frozen=1) and name like ?", A, show, q + "%")[0]!.n;
      await list("records", { view: "members", show, q }, total);
    }
    await list("records", { view: "history", member: heavy.id }, 10_008);
    await list("lists", { view: "history" }, 10_008);
    await list("records", { view: "requests", status: "open" }, 500);
    await list("records", { view: "requests", status: "done" }, 101);
    await list("records", { view: "items" }, 200);
    await list("lists", { view: "shop" }, 200);
    await list("lists", { view: "board", board: "rich" }, 20_000 - Math.floor(20_000 / 17));
    await list("lists", { view: "board", board: "week" }, 2000 - Math.floor(2000 / 17));
    assert.equal((await read("overview", { view: "server" })).open_requests, 500);
    assert.equal((await read("overview", { view: "member", member: heavy.id })).name, heavy.name);
    assert.equal((await read("me", {}, true)).days.length, 7);
    const slow = times.filter(read => read.ms >= 1000);
    assert.deepEqual(slow, [], "each economy read takes less than one second");
  } finally {
    rig.close();
    const slowest = times.sort((a, b) => b.ms - a.ms)[0];
    if (slowest) console.log(`Slowest economy read: ${slowest.name}, ${slowest.ms.toFixed(1)} ms`);
  }
});
