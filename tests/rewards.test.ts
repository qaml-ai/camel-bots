import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Rewards, rewardPerson, REWARDS_SCAN_SQL, type RewardsOptions } from "../src/app/rewards.ts";
import { DEFAULT_REWARDS, REWARDS } from "../src/shared/rewards.ts";
import { eventPerson } from "../src/app/dispatcher.ts";
import { person } from "../src/discord/api.ts";
import type { MessageEvent } from "../src/types.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { microOfCredits } from "../src/app/credit-skus.ts";
import { rewardsReport } from "../src/ops/rewards-report.ts";
import { rewardSpike, CHECK_CLASS, fixFor } from "../src/ops/watcher.ts";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { READ_TOKEN_EXCLUDED } from "../src/ops/read-tokens.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
const DAY = 86_400_000, START = new Date("2026-11-10T12:00:00Z");
let sequence = 0;
const snowflake = (age = 100) => String((BigInt(START.getTime() - age * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
const balance = (user: string) => camelRun.endUser(user).balance / microOfCredits(1);
const grants = (user: string) => camelRun.endUser(user).ledger.filter(entry => entry.kind === "grant");
const ledger = async () => (await db.query("select * from credit_rewards order by earned_at, key")).rows;
beforeEach(async () => {
  await db.query("truncate credit_rewards_cursor, credit_rewards, bot_events, app_guilds, discord_guilds, app_bots, bot_versions, users, ops_events cascade");
  takeLimitHits();
});
async function owner() {
  const id = snowflake();
  await db.query("insert into users(id,name) values($1,$1)", [id]);
  return id;
}
async function bot(owner: string) {
  const bot = randomUUID();
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [bot, owner]);
  await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [bot]);
  return bot;
}
async function guild(members: number | null = 10) {
  const id = snowflake();
  await db.query("insert into discord_guilds(guild,name,installed,member_count) values($1,'Drawing room',true,$2)", [id, members]);
  return id;
}
async function fixture(overrides: Partial<RewardsOptions> = {}, launch = true) {
  let now = START;
  const user = await owner(), live = await bot(user);
  const service = new Rewards({ db, credits, team: [], ...DEFAULT_REWARDS, now: () => now, ...overrides });
  if (launch) await service.round();
  async function use(changes: { bot?: string; person?: string | null; guild?: string | null; at?: Date; kind?: string; ok?: boolean; acted?: boolean | null; worked?: boolean; human?: boolean | null } = {}) {
    const person = changes.person === undefined ? snowflake() : changes.person;
    await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,user_id,guild,at,acted,worked,user_is_person)
      values($1,1,$2,$3,1,'test',$4,$5,$6,$7,$8,$9)`, [changes.bot ?? live, changes.kind ?? "message", changes.ok ?? true,
      person, changes.guild ?? null, changes.at ?? new Date(now.getTime() - 120_000), changes.acted === undefined ? true : changes.acted,
      changes.worked ?? false, changes.human === undefined ? true : changes.human]);
    return person;
  }
  return { service, user, bot: live, use, time: (value: Date) => { now = value; } };
}

test("first round starts at the newest event, earns nothing, then an installed server qualifies on use", async () => {
  const f = await fixture({}, false), server = await guild();
  await f.use({ guild: server });
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal((await ledger()).length, 0);
  await f.use({ guild: server }); await f.service.round();
  assert.equal(balance(f.user), 60);
});

test("only successful visible use by a known person other than the owner counts, with an old enough account", async () => {
  const f = await fixture();
  for (const changes of [
    { person: f.user }, { person: null }, { ok: false }, { acted: false }, { acted: false, worked: true },
    { acted: null }, { kind: "agent" }, { kind: "tool" }, { human: false }, { human: null }, { person: snowflake(6) },
  ]) await f.use(changes);
  await f.service.round(); assert.equal(balance(f.user), 0);
  // Seven days at the event, not at the later round. Commands count without acted.
  await f.use({ person: snowflake(7), at: new Date(START.getTime() - 1), kind: "command", acted: false });
  f.time(new Date(START.getTime() + 120_000)); await f.service.round(); assert.equal(balance(f.user), 0);
  await f.use({ person: snowflake(7), at: START, kind: "command", acted: false });
  await f.service.round(); assert.equal(balance(f.user), 10);
});

test("dispatcher preserves known bot authors, rejects webhook authors, and leaves unknown authors null", () => {
  const event: MessageEvent = { kind: "message", bot: "b", guild: null, channel: "c", at: 0,
    user: person({ id: snowflake(), username: "Ada" }, null, null), message: { id: "m", content: "hi", mentionsBot: true } };
  assert.equal(eventPerson(event), true);
  assert.equal(eventPerson({ ...event, user: person({ id: snowflake(), username: "Bot", bot: true }, null, null) }), false);
  assert.equal(eventPerson({ ...event, message: { ...event.message, fromBot: { webhook: true, depth: 1 } } }), false);
  assert.equal(eventPerson({ ...event, user: { id: snowflake(), name: "" } }), null);
});

test("one person counts once across bots and months, but separately for another owner; no raw member id is kept", async () => {
  const f = await fixture(), second = await bot(f.user), other = await owner(), otherBot = await bot(other);
  const person = (await f.use())!;
  await f.use({ bot: second, person }); await f.use({ bot: otherBot, person });
  await f.service.round();
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ person }); await f.service.round();
  assert.equal(balance(f.user), 10); assert.equal(balance(other), 10);
  const rows = await ledger(); assert.equal(rows.length, 2);
  assert.notEqual(rows[0].subject, rows[1].subject);
  for (const row of rows) {
    assert.equal(row.subject, rewardPerson(row.user_id, person)); assert.equal(row.subject.length, 32);
    assert.ok(!JSON.stringify(row).includes(person));
    assert.equal(grants(row.user_id)[0].key, `reward:${row.key}`);
  }
});

test("500-person cap records no excess; a later use next month can earn, even if the earlier earnings wait for budget", async () => {
  const f = await fixture({ monthlyCredits: 1 });
  const people = Array.from({ length: REWARDS.person.cap + 1 }, () => snowflake());
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,user_id,at,acted,user_is_person)
    select $1,1,'command',true,1,'test',person,$3,true,true from unnest($2::text[]) person`, [f.bot, people, new Date(START.getTime() - 120_000)]);
  await f.service.round();
  assert.equal((await ledger()).length, 500);
  assert.equal((await f.service.summary(f.user)).people.thisMonth, 500);
  assert.ok(takeLimitHits().some(hit => hit.limit === "reward_people"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ person: people.at(-1) }); await f.service.round();
  assert.equal((await ledger()).length, 501);
  assert.equal((await f.service.summary(f.user)).people.thisMonth, 1);
});

test("a 9-member or unknown server waits for another use at 10, then pays an owner once across bots", async () => {
  const f = await fixture(), server = await guild(9), unknown = await guild(null), person = snowflake();
  await f.use({ guild: server, person }); await f.use({ guild: unknown, person }); await f.service.round();
  assert.equal(balance(f.user), 10);
  await db.query("update discord_guilds set member_count=10 where guild=$1", [server]);
  await f.service.round(); assert.equal(balance(f.user), 10);
  await f.use({ guild: server, person }); await f.use({ guild: server, person, bot: await bot(f.user) }); await f.service.round();
  assert.equal(balance(f.user), 60);
  const other = await owner(); await f.use({ guild: server, person, bot: await bot(other) }); await f.service.round();
  assert.equal(balance(other), 60);
});

test("member count uses the greatest count across the shared app and all own apps", async () => {
  const f = await fixture(), server = await guild(9);
  // app_guilds references a real own app; only the rows the scan uses need values here.
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,public_key,name,token,status) values('app',$1,'app-user','public','Own','sealed','ready')`, [f.user]);
  await db.query("insert into app_guilds(app,guild,name,installed,member_count) values('app',$1,'Own guild',true,10)", [server]);
  await f.use({ guild: server }); await f.service.round();
  assert.equal(balance(f.user), 60);
  assert.equal((await f.service.summary(f.user)).servers.recent[0].name, "Own guild");
});

test("10-server cap is per earning month and leaves the eleventh available next month", async () => {
  const f = await fixture(), person = snowflake();
  const servers = [];
  for (let i = 0; i < 11; i++) { const server = await guild(); servers.push(server); await f.use({ guild: server, person }); }
  await f.service.round(); assert.equal(balance(f.user), 510);
  assert.equal((await ledger()).filter(row => row.kind === "server").length, 10);
  assert.ok(takeLimitHits().some(hit => hit.limit === "reward_servers"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ guild: servers.at(-1), person }); await f.service.round();
  assert.equal(balance(f.user), 560);
});

test("a blocked owner earns nothing new; unpaid rows wait, and unblock resumes payment", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await f.use(); await f.service.round();
  await db.query("update users set rewards_blocked_at=now() where id=$1", [f.user]);
  f.service.options.monthlyCredits = 100;
  await f.use(); await f.service.round(); assert.equal((await ledger()).length, 1); assert.equal(balance(f.user), 0);
  await db.query("update users set rewards_blocked_at=null where id=$1", [f.user]);
  await f.service.round(); assert.equal(balance(f.user), 10);
});

test("budget reservations include every kind; the next month pays oldest first without smaller rewards jumping ahead", async () => {
  const f = await fixture({ monthlyCredits: 50 });
  await f.use({ guild: await guild() }); await f.service.round(); // 10 paid, 50 waits.
  f.time(new Date(START.getTime() + 120_000)); await f.use(); await f.service.round();
  assert.equal(balance(f.user), 10); assert.equal((await ledger()).filter(row => row.month === null).length, 2);
  assert.ok(takeLimitHits().some(hit => hit.limit === "rewards_budget"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.service.round(); assert.equal(balance(f.user), 60);
  assert.equal((await ledger()).find(row => row.kind === "server")?.month.toISOString().slice(0, 10), "2026-12-01");
  f.time(new Date("2027-01-02T12:00:00Z")); await f.service.round(); assert.equal(balance(f.user), 70);
});

test("failed grants retry the reserved key, including a grant whose response was lost, without paying twice", async () => {
  const local = new EndUserCredits(credits.options);
  const grant = local.grant.bind(local);
  let fail = true;
  local.grant = async (...args) => { const paid = await grant(...args); if (fail) { fail = false; throw new Error("response lost"); } return paid; };
  const f = await fixture({ credits: local }); await f.use(); await f.service.round();
  assert.equal((await ledger())[0].granted_at, null); assert.ok((await ledger())[0].month);
  assert.equal(balance(f.user), 10);
  await f.service.round(); assert.ok((await ledger())[0].granted_at); assert.equal(balance(f.user), 10); assert.equal(grants(f.user).length, 1);
});

test("two rounds share the cursor, caps, budget and grant keys", async () => {
  const f = await fixture({ monthlyCredits: 10 }); await f.use(); await f.use();
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal((await ledger()).length, 2); assert.equal(balance(f.user), 10); assert.equal(grants(f.user).length, 1);
});

test("notices send the first paid reward, then a weekly sum, claim before sending, and respect opt-out", async () => {
  const sent: string[] = [];
  const f = await fixture({ notices: { publicUrl: "https://bots.example", dm: async (_user, text) => { sent.push(text); } } });
  await f.use(); await f.service.round(); assert.equal(sent.length, 1); assert.match(sent[0], /10 free credits.*https:\/\/bots.example\/free-credits/);
  await f.use(); await f.service.round(); assert.equal(sent.length, 1);
  f.time(new Date(START.getTime() + 7 * DAY - 1)); await f.service.round(); assert.equal(sent.length, 1);
  f.time(new Date(START.getTime() + 7 * DAY)); await f.use();
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal(sent.length, 2); assert.match(sent[1], /20 more free credits/);
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  await f.use(); await f.service.round(); assert.equal(sent.length, 2); assert.ok((await ledger()).every(row => row.notified_at));
  await db.query("update users set notify_referrals=true where id=$1", [f.user]);
  f.time(new Date(START.getTime() + 15 * DAY)); await f.service.round(); assert.equal(sent.length, 2);
});

test("unpaid earnings send nothing; a failed first DM is never retried", async () => {
  let sent = 0;
  const f = await fixture({ monthlyCredits: 1, notices: { publicUrl: "https://bots.example", dm: async () => { sent++; throw new Error("DM closed"); } } });
  await f.use(); await f.service.round(); assert.equal(sent, 0);
  f.service.options.monthlyCredits = 100; await f.service.round(); await f.service.round(); assert.equal(sent, 1);
});

test("summary has paid totals, waiting credits, earning-month counts, publication, next UTC reset and 20 recent servers", async () => {
  const f = await fixture({ monthlyCredits: 10 }); await f.use({ guild: await guild() }); await f.service.round();
  const summary = await f.service.summary(f.user);
  assert.deepEqual({ ...summary, servers: { ...summary.servers, recent: [] } }, {
    enabled: true, live: true, totalCredits: 10, waitingCredits: 50, resetsOn: "2026-12-01",
    people: { ...REWARDS.person, thisMonth: 1, earnedCredits: 10 }, servers: { ...REWARDS.server, thisMonth: 1, earnedCredits: 0, recent: [] },
  });
  assert.equal(summary.servers.recent[0].name, "Drawing room");
  for (let i = 0; i < 21; i++) await db.query(`insert into credit_rewards(key,user_id,kind,subject,name,bot,credits,earned_at)
    values($1,$2,'server',$1,$1,$3,50,$4)`, [`server${i}`, f.user, f.bot, new Date(START.getTime() + i)]);
  assert.equal((await f.service.summary(f.user)).servers.recent.length, 20);
  assert.equal((await f.service.summary(f.user)).servers.recent[0].name, "server20");
  await db.query("delete from bot_versions where bot=$1", [f.bot]); assert.equal((await f.service.summary(f.user)).live, false);
});

test("off advances the cursor without earnings; team covers only team and pw_ owners", async () => {
  const f = await fixture({ mode: "off" }); await f.use(); await f.service.round(); assert.equal((await ledger()).length, 0);
  f.service.options.mode = "team"; await f.use(); await f.service.round(); assert.equal((await ledger()).length, 0);
  f.service.options.team = [f.user]; await f.use(); await f.service.round(); assert.equal(balance(f.user), 10);
  assert.equal(f.service.covered("pw_operator"), true); assert.equal(f.service.covered("other"), false);
});

test("deleting an owner cascades earnings, while deleting a bot does not", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await f.use(); await f.service.round();
  await db.query("delete from app_bots where bot=$1", [f.bot]); assert.equal((await ledger()).length, 1);
  await db.query("delete from users where id=$1", [f.user]); await f.service.round(); assert.equal((await ledger()).length, 0);
});

test("scan does not cross a recent lower id, and scans through ineligible rows in bounded primary-key batches", async () => {
  const f = await fixture();
  await f.use({ at: START }); await f.use({ at: new Date(START.getTime() - 120_000) });
  await f.service.round(); assert.equal((await ledger()).length, 0);
  f.time(new Date(START.getTime() + 120_000)); await f.service.round(); assert.equal(balance(f.user), 20);
  const at = new Date(START.getTime() - 120_000);
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at)
    select $1,1,'schedule',true,1,'test',$2 from generate_series(1,20000)`, [f.bot, at]);
  await db.query("analyze bot_events");
  const cursor = (await db.query("select event_id from credit_rewards_cursor")).rows[0].event_id;
  const plan = await db.query(`explain (analyze, buffers, format json) ${REWARDS_SCAN_SQL}`, [cursor, 500]);
  const text = JSON.stringify(plan.rows);
  assert.match(text, /bot_events_pkey/); assert.doesNotMatch(text, /"Node Type":"Seq Scan","Parallel Aware":false,"Async Capable":false,"Relation Name":"bot_events"/);
  await f.use(); await f.service.round(); assert.equal(balance(f.user), 30);
});

test("ops report separates team, supports future kinds, counts reservations and waiting, and reports a user", async () => {
  const f = await fixture({ monthlyCredits: 10 }); await f.use({ guild: await guild() }); await f.service.round();
  const team = await owner(); await f.use({ bot: await bot(team) }); await f.service.round();
  await db.query(`insert into credit_rewards(key,user_id,kind,subject,bot,credits,earned_at) values('future',$1,'future','subject',$2,5,$3)`, [f.user, f.bot, START]);
  const report = await rewardsReport(db, [team], 30, f.service.options, f.user, START);
  assert.equal(report.summary.kinds.person.earned, 1); assert.equal(report.summary.kinds.person.paid_credits, 10);
  assert.equal(report.summary.team.person.earned, 1); assert.equal(report.summary.kinds.future.earned_credits, 5);
  assert.equal(report.month.reserved_credits, 10); assert.equal(report.waiting.credits, 55); assert.equal(report.waiting.team.credits, 10);
  assert.equal(report.top_earners[0].people, 1); assert.equal(report.top_earners[0].servers, 1); assert.equal(report.user?.rewards.length, 3);
  assert.ok(READ_TOKEN_EXCLUDED.includes("rewards")); assert.ok(opsTools(db, []).some(tool => tool.name === "rewards"));
});

test("ops block/unblock require the operator token, resolve a user and record the reason", async () => {
  const f = await fixture(); await db.query("update users set name='Ada' where id=$1", [f.user]);
  const handle = opsHandler({ db, token: "test-operator" });
  const request = (action: string, authorized: boolean) => handle(new Request(`https://bots.example/ops/reward/${action}`, {
    method: "POST", headers: authorized ? { authorization: "Bearer test-operator" } : {}, body: JSON.stringify({ user: "Ada", reason: "Review repeated use" }),
  }));
  assert.equal((await request("block", false))?.status, 401);
  assert.equal((await request("block", true))?.status, 200);
  assert.ok((await db.query("select rewards_blocked_at from users where id=$1", [f.user])).rows[0].rewards_blocked_at);
  assert.equal((await request("unblock", true))?.status, 200);
  const events = await db.query("select kind,subject,detail from ops_events where kind like 'reward_%' order by id");
  assert.deepEqual(events.rows.map(row => row.kind), ["reward_blocked", "reward_unblocked"]);
  assert.equal(events.rows[0].detail.reason, "Review repeated use");
  const report = await handle(new Request("https://bots.example/ops/rewards?days=30&user=Ada", { headers: { authorization: "Bearer test-operator" } }));
  assert.equal(report?.status, 200); assert.equal((await report!.json()).user.id, f.user);
});

test("reward_spike is a product signal above 80% or 1,000 credits, never at the boundary and off does no queries", async () => {
  const f = await fixture(); await f.use(); await f.service.round();
  const settings = { mode: "on" as const, monthlyCredits: 1_000 };
  await db.query("update credit_rewards set credits=800");
  assert.deepEqual(await rewardSpike(db, settings, START), []);
  await db.query("update credit_rewards set credits=801");
  assert.equal((await rewardSpike(db, settings, START)).length, 1);
  await db.query("update credit_rewards set month=null, credits=1000"); assert.deepEqual(await rewardSpike(db, settings, START), []);
  await db.query("update credit_rewards set credits=1001"); assert.equal((await rewardSpike(db, settings, START)).length, 1);
  assert.equal(CHECK_CLASS.reward_spike, "product_signal"); assert.equal(fixFor("reward_spike", null), "scripts/ops.ts rewards");
  assert.deepEqual(await rewardSpike({ query() { throw new Error("off queried"); } } as never, { ...settings, mode: "off" }), []);
});
