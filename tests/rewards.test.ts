import { forgetEventMembers } from "../src/ops/events.ts";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { AppDmsStopped } from "../src/discord/dm-stops.ts";
import { randomUUID } from "node:crypto";
import { Rewards, rewardPerson, rewardTouch, REWARDS_SCAN_SQL, type RewardsOptions } from "../src/app/rewards.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { ApiError } from "../src/api/http.ts";
import { Referrals } from "../src/app/referrals.ts";
import { DEFAULT_REWARDS, FREE_CREDIT_DAYS, REWARD_COPY, REWARDS } from "../src/shared/rewards.ts";
import { eventChosen } from "../src/app/dispatcher.ts";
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
import { tokenOperator } from "./ops-operator-fixture.ts";

const { pool } = await testDatabase();
const db = pool();
const camelRun = await fakeCamelRun();
after(() => camelRun.close());
// The fake validates grant expiry against Date.now(); these fixtures use a fixed program clock.
beforeEach(() => { mock.method(Date, "now", () => START.getTime()); });
afterEach(() => mock.restoreAll());
const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 1, botDailyUsd: 1, triageDailyUsd: 1 });
const DAY = 86_400_000, START = new Date("2026-11-10T12:00:00Z");
let sequence = 0;
const snowflake = (age = 100) => String((BigInt(START.getTime() - age * DAY) - 1420070400000n) << 22n | BigInt(++sequence));
const balance = async (user: string) => (await credits.get(user)).balance / microOfCredits(1);
const grants = async (user: string) => (await credits.ledger(user, { limit: 100 })).entries.filter(entry => entry.kind === "grant");
const lots = async (user: string) => (await credits.local.get(user, [])).lots.filter(lot => lot.key !== null);
const ledger = async () => (await db.query("select * from credit_rewards order by earned_at, key")).rows;
beforeEach(async () => {
  await db.query("truncate reward_codes, reward_touches, credit_rewards_cursor, credit_rewards, bot_events, app_guilds, discord_guilds, app_bots, bot_versions, users, ops_events, end_users, end_user_lots, end_user_ledger, end_user_days cascade");
  takeLimitHits();
});
// Signed up as long before START as the id says, not at the real clock: once that passed START, owners looked like they
// signed up after their use, which makes a touch.
async function owner() {
  const id = snowflake();
  await db.query("insert into users(id,name,created_at) values($1,$1,$2)", [id, new Date(START.getTime() - 100 * DAY)]);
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
    await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,user_id,guild,at,acted,worked,user_chose)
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
  assert.equal((await balance(f.user)), 3);
});

test("every reward kind grants a lot ending after the shared free-credit duration, leaving old credit alone", async () => {
  const f = await fixture();
  await credits.grant(f.user, { amount: microOfCredits(100), key: `reward:old:${f.user}` });
  const maker = (await f.use({ guild: await guild() }))!;
  await f.service.round();
  await signup(maker); await bot(maker); await referral(maker, f.user);
  await code(); await f.service.redeem(f.user, "CAMEL50");
  await f.service.round();
  const rows = await ledger();
  assert.deepEqual([...new Set(rows.map(row => row.kind))].sort(), ["code", "friend_bot", "maker", "person", "server"]);
  for (const row of rows) {
    const lot = (await lots(row.user_id)).find(lot => lot.key === `reward:${row.key}`)!;
    assert.equal(lot.amount, microOfCredits(row.credits));
    assert.equal(lot.expiresAt, START.getTime() + FREE_CREDIT_DAYS * DAY);
  }
  assert.ok(!(await lots(f.user)).some(lot => lot.key === `reward:old:${f.user}`));
});

test("reward copy says how long the credits last, right after it names them", () => {
  const link = "https://bots.example/free-credits";
  const lasts = `They last ${FREE_CREDIT_DAYS} days.`;
  assert.equal(REWARD_COPY.first(10, link), `**Your bots just earned you 10 free credits.** ${lasts} See every way to earn: ${link}`);
  assert.equal(REWARD_COPY.weekly(20, link), `**Your bots earned you 20 more free credits this week.** ${lasts} See every way to earn: ${link}`);
  assert.equal(REWARD_COPY.maker(50, link), `**Someone who used your bot just published their own.** You earned 50 free credits. ${lasts} See every way to earn: ${link}`);
  assert.equal(REWARD_COPY.friend_bot(50, link, true), `**You published your first bot!** You and the friend who invited you each get 50 more free credits. ${lasts} See every way to earn: ${link}`);
  assert.equal(REWARD_COPY.friend_bot(50, link, false), `**Your friend published their first bot.** You each get 50 more free credits. ${lasts} See every way to earn: ${link}`);
});

test("only successful visible use by a known person other than the owner counts, with an old enough account", async () => {
  const f = await fixture();
  for (const changes of [
    { person: f.user }, { person: null }, { ok: false }, { acted: false }, { acted: false, worked: true },
    { acted: null }, { kind: "agent" }, { kind: "tool" }, { human: false }, { human: null }, { person: snowflake(6) },
  ]) await f.use(changes);
  await f.service.round(); assert.equal((await balance(f.user)), 0);
  // Seven days at the event, not at the later round. Commands count without acted.
  await f.use({ person: snowflake(7), at: new Date(START.getTime() - 1), kind: "command", acted: false });
  f.time(new Date(START.getTime() + 120_000)); await f.service.round(); assert.equal((await balance(f.user)), 0);
  await f.use({ person: snowflake(7), at: START, kind: "command", acted: false });
  await f.service.round(); assert.equal((await balance(f.user)), 1);
});

test("only a known person choosing to use a bot counts: a command, a button or form, or a message addressed to it", () => {
  const who = person({ id: snowflake(), username: "Ada" }, null, null);
  const event: MessageEvent = { kind: "message", bot: "b", guild: null, channel: "c", at: 0, user: who, message: { id: "m", content: "hi", mentionsBot: true } };
  assert.equal(eventChosen(event), true);
  assert.equal(eventChosen({ ...event, message: { ...event.message, mentionsBot: false } }), false, "a bot reading the channel");
  assert.equal(eventChosen({ ...event, kind: "command", name: "x" } as never), true);
  assert.equal(eventChosen({ ...event, kind: "interaction" } as never), true);
  assert.equal(eventChosen({ ...event, kind: "member" } as never), false, "a greeting on joining");
  assert.equal(eventChosen({ ...event, kind: "reaction" } as never), false);
  assert.equal(eventChosen({ ...event, user: person({ id: snowflake(), username: "Bot", bot: true }, null, null) }), false);
  assert.equal(eventChosen({ ...event, message: { ...event.message, fromBot: { webhook: true, depth: 1 } } }), false);
  assert.equal(eventChosen({ ...event, user: { id: snowflake(), name: "" } }), null);
});

test("one person counts once across bots and months, but separately for another owner; no raw member id is kept", async () => {
  const f = await fixture(), second = await bot(f.user), other = await owner(), otherBot = await bot(other);
  const person = (await f.use())!;
  await f.use({ bot: second, person }); await f.use({ bot: otherBot, person });
  await f.service.round();
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ person }); await f.service.round();
  assert.equal((await balance(f.user)), 1); assert.equal((await balance(other)), 1);
  const rows = await ledger(); assert.equal(rows.length, 2);
  assert.notEqual(rows[0].subject, rows[1].subject);
  for (const row of rows) {
    assert.equal(row.subject, rewardPerson(row.user_id, person)); assert.equal(row.subject.length, 32);
    assert.ok(!JSON.stringify(row).includes(person));
    assert.equal((await grants(row.user_id))[0].key, `reward:${row.key}`);
  }
});

test("15-person cap records no excess; a later use next month can earn, even if the earlier earnings wait for budget", async () => {
  const f = await fixture({ monthlyCredits: 0 });
  const people = Array.from({ length: REWARDS.person.cap + 1 }, () => snowflake());
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,user_id,at,acted,user_chose)
    select $1,1,'command',true,1,'test',person,$3,true,true from unnest($2::text[]) person`, [f.bot, people, new Date(START.getTime() - 120_000)]);
  await f.service.round();
  assert.equal((await ledger()).length, REWARDS.person.cap);
  assert.equal((await f.service.summary(f.user)).people.thisMonth, REWARDS.person.cap);
  assert.ok(takeLimitHits().some(hit => hit.limit === "reward_people"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ person: people.at(-1) }); await f.service.round();
  assert.equal((await ledger()).length, REWARDS.person.cap + 1);
  assert.equal((await f.service.summary(f.user)).people.thisMonth, 1);
});

test("a 9-member or unknown server waits for another use at 10, then pays an owner once across bots", async () => {
  const f = await fixture(), server = await guild(9), unknown = await guild(null), person = snowflake();
  await f.use({ guild: server, person }); await f.use({ guild: unknown, person }); await f.service.round();
  assert.equal((await balance(f.user)), 1);
  await db.query("update discord_guilds set member_count=10 where guild=$1", [server]);
  await f.service.round(); assert.equal((await balance(f.user)), 1);
  await f.use({ guild: server, person }); await f.use({ guild: server, person, bot: await bot(f.user) }); await f.service.round();
  assert.equal((await balance(f.user)), 3);
  const other = await owner(); await f.use({ guild: server, person, bot: await bot(other) }); await f.service.round();
  assert.equal((await balance(other)), 3);
});

test("member count uses the greatest count across the shared app and all own apps", async () => {
  const f = await fixture(), server = await guild(9);
  // app_guilds references a real own app; only the rows the scan uses need values here.
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,public_key,name,token,status) values('app',$1,'app-user','public','Own','sealed','ready')`, [f.user]);
  await db.query("insert into app_guilds(app,guild,name,installed,member_count) values('app',$1,'Own guild',true,10)", [server]);
  await f.use({ guild: server }); await f.service.round();
  assert.equal((await balance(f.user)), 3);
  assert.equal((await f.service.summary(f.user)).servers.recent[0].name, "Own guild");
});

test("5-server cap is per earning month and leaves the sixth available next month", async () => {
  const f = await fixture(), person = snowflake();
  const servers = [];
  for (let i = 0; i < 6; i++) { const server = await guild(); servers.push(server); await f.use({ guild: server, person }); }
  await f.service.round(); assert.equal((await balance(f.user)), 11);
  assert.equal((await ledger()).filter(row => row.kind === "server").length, 5);
  assert.ok(takeLimitHits().some(hit => hit.limit === "reward_servers"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.use({ guild: servers.at(-1), person }); await f.service.round();
  assert.equal((await balance(f.user)), 13);
});

test("a blocked owner earns nothing new; unpaid rows wait, and unblock resumes payment", async () => {
  const f = await fixture({ monthlyCredits: 0 }); await f.use(); await f.service.round();
  await db.query("update users set rewards_blocked_at=now() where id=$1", [f.user]);
  f.service.options.monthlyCredits = 100;
  await f.use(); await f.service.round(); assert.equal((await ledger()).length, 1); assert.equal((await balance(f.user)), 0);
  await db.query("update users set rewards_blocked_at=null where id=$1", [f.user]);
  await f.service.round(); assert.equal((await balance(f.user)), 1);
});

test("budget reservations include every kind; the next month pays oldest first without smaller rewards jumping ahead", async () => {
  const f = await fixture({ monthlyCredits: 2 });
  await f.use({ guild: await guild() }); await f.service.round(); // 1 paid, 2 wait.
  f.time(new Date(START.getTime() + 120_000)); await f.use(); await f.service.round();
  assert.equal((await balance(f.user)), 1); assert.equal((await ledger()).filter(row => row.month === null).length, 2);
  assert.ok(takeLimitHits().some(hit => hit.limit === "rewards_budget"));
  f.time(new Date("2026-12-02T12:00:00Z")); await f.service.round(); assert.equal((await balance(f.user)), 3);
  assert.equal((await ledger()).find(row => row.kind === "server")?.month.toISOString().slice(0, 10), "2026-12-01");
  assert.equal((await lots(f.user)).find(lot => lot.key?.startsWith("reward:server:"))?.expiresAt, Date.parse("2026-12-02T12:00:00Z") + FREE_CREDIT_DAYS * DAY);
  f.time(new Date("2027-01-02T12:00:00Z")); await f.service.round(); assert.equal((await balance(f.user)), 4);
});

test("failed grants retry the reserved key, including a grant whose response was lost, without paying twice", async () => {
  const local = new EndUserCredits(credits.options);
  const grant = local.grant.bind(local);
  let fail = true;
  local.grant = async (...args) => { const paid = await grant(...args); if (fail) { fail = false; throw new Error("response lost"); } return paid; };
  const f = await fixture({ credits: local }); await f.use(); await f.service.round();
  assert.equal((await ledger())[0].granted_at, null); assert.ok((await ledger())[0].month);
  assert.equal((await balance(f.user)), 1);
  await f.service.round(); assert.ok((await ledger())[0].granted_at); assert.equal((await balance(f.user)), 1); assert.equal((await grants(f.user)).length, 1);
});

test("two rounds share the cursor, caps, budget and grant keys", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await f.use(); await f.use();
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal((await ledger()).length, 2); assert.equal((await balance(f.user)), 1); assert.equal((await grants(f.user)).length, 1);
});

test("notices send the first paid reward, then a weekly sum, claim before sending, and respect opt-out", async () => {
  const sent: string[] = [];
  const f = await fixture({ notices: { publicUrl: "https://bots.example", dm: async (_user, text) => { sent.push(text); } } });
  await f.use(); await f.service.round(); assert.equal(sent.length, 1); assert.match(sent[0], /1 free credit.*https:\/\/bots.example\/free-credits/);
  await f.use(); await f.service.round(); assert.equal(sent.length, 1);
  f.time(new Date(START.getTime() + 7 * DAY - 1)); await f.service.round(); assert.equal(sent.length, 1);
  f.time(new Date(START.getTime() + 7 * DAY)); await f.use();
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  // Two rounds at once: the DM may go before the other round has paid its reward, so its sum can be either. Only ever one DM.
  assert.equal(sent.length, 2); assert.match(sent[1], /(1 more free credit|2 more free credits)/);
  assert.ok(sent.every(text => text.includes(`.** They last ${FREE_CREDIT_DAYS} days. See every way to earn:`)));
  await db.query("update users set notify_referrals=false where id=$1", [f.user]);
  await f.use(); await f.service.round(); assert.equal(sent.length, 2); assert.ok((await ledger()).every(row => row.notified_at));
  await db.query("update users set notify_referrals=true where id=$1", [f.user]);
  f.time(new Date(START.getTime() + 15 * DAY)); await f.service.round(); assert.equal(sent.length, 2);
});

test("unpaid earnings send nothing; a stopped first DM is never retried", async () => {
  let sent = 0;
  const f = await fixture({ monthlyCredits: 0, notices: { publicUrl: "https://bots.example", dm: async () => { sent++; throw new AppDmsStopped("camel", 40004, null); } } });
  await f.use(); await f.service.round(); assert.equal(sent, 0);
  f.service.options.monthlyCredits = 100; await f.service.round(); await f.service.round(); assert.equal(sent, 1);
});

test("summary has paid totals, waiting credits, earning-month counts, publication, next UTC reset and 20 recent servers", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await f.use({ guild: await guild() }); await f.service.round();
  const summary = await f.service.summary(f.user);
  assert.deepEqual({ ...summary, servers: { ...summary.servers, recent: [] } }, {
    enabled: true, live: true, totalCredits: 1, waitingCredits: 2, resetsOn: "2026-12-01",
    makers: { ...REWARDS.maker, thisMonth: 0, earnedCredits: 0 }, friendBots: { ...REWARDS.friend_bot, earnedCredits: 0, recent: [] }, codes: { earnedCredits: 0 },
    people: { ...REWARDS.person, thisMonth: 1, earnedCredits: 1 }, servers: { ...REWARDS.server, thisMonth: 1, earnedCredits: 0, recent: [] },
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
  f.service.options.team = [f.user]; await f.use(); await f.service.round(); assert.equal((await balance(f.user)), 1);
  assert.equal(f.service.covered("pw_operator"), true); assert.equal(f.service.covered("other"), false);
});

test("deleting an owner cascades earnings, while deleting a bot does not", async () => {
  const f = await fixture({ monthlyCredits: 0 }); await f.use(); await f.service.round();
  await db.query("delete from app_bots where bot=$1", [f.bot]); assert.equal((await ledger()).length, 1);
  await db.query("delete from users where id=$1", [f.user]); await f.service.round(); assert.equal((await ledger()).length, 0);
});

test("scan does not cross a recent lower id, and scans through ineligible rows in bounded primary-key batches", async () => {
  const f = await fixture();
  await f.use({ at: START }); await f.use({ at: new Date(START.getTime() - 120_000) });
  await f.service.round(); assert.equal((await ledger()).length, 0);
  f.time(new Date(START.getTime() + 120_000)); await f.service.round(); assert.equal((await balance(f.user)), 2);
  const at = new Date(START.getTime() - 120_000);
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at)
    select $1,1,'schedule',true,1,'test',$2 from generate_series(1,20000)`, [f.bot, at]);
  await db.query("analyze bot_events");
  const cursor = (await db.query("select event_id from credit_rewards_cursor")).rows[0].event_id;
  const plan = await db.query(`explain (analyze, buffers, format json) ${REWARDS_SCAN_SQL}`, [cursor, 500]);
  const text = JSON.stringify(plan.rows);
  assert.match(text, /bot_events_pkey/); assert.doesNotMatch(text, /"Node Type":"Seq Scan","Parallel Aware":false,"Async Capable":false,"Relation Name":"bot_events"/);
  await f.use(); await f.service.round(); assert.equal((await balance(f.user)), 3);
});

test("ops report separates team, supports future kinds, counts reservations and waiting, and reports a user", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await f.use({ guild: await guild() }); await f.service.round();
  const team = await owner(); await f.use({ bot: await bot(team) }); await f.service.round();
  await db.query(`insert into credit_rewards(key,user_id,kind,subject,bot,credits,earned_at) values('future',$1,'future','subject',$2,5,$3)`, [f.user, f.bot, START]);
  const report = await rewardsReport(db, [team], 30, f.service.options, f.user, START);
  assert.equal(report.summary.kinds.person.earned, 1); assert.equal(report.summary.kinds.person.paid_credits, 1);
  assert.equal(report.summary.team.person.earned, 1); assert.equal(report.summary.kinds.future.earned_credits, 5);
  assert.equal(report.month.reserved_credits, 1); assert.equal(report.waiting.credits, 7); assert.equal(report.waiting.team.credits, 1);
  assert.equal(report.top_earners[0].people, 1); assert.equal(report.top_earners[0].servers, 1); assert.equal(report.user?.rewards.length, 3);
  assert.ok(READ_TOKEN_EXCLUDED.includes("rewards")); assert.ok(opsTools(db, []).some(tool => tool.name === "rewards"));
});

test("ops block/unblock require the operator token, resolve a user and record the reason", async () => {
  const f = await fixture(); await db.query("update users set name='Ada' where id=$1", [f.user]);
  const handle = opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator") });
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

async function signup(id: string, at = START) {
  await db.query("insert into users(id,name,created_at) values($1,$1,$2)", [id, at]);
}
const touches = async () => (await db.query("select * from reward_touches order by at")).rows;
const ofKind = async (kind: string) => (await ledger()).filter(row => row.kind === kind);
async function code(name = "CAMEL50", uses = 1000) {
  await db.query("insert into reward_codes(code,credits,max_uses,expires_at) values($1,50,$2,$3)", [name, uses, new Date(START.getTime() + DAY)]);
}
const refuses = (action: Promise<unknown>, status: number, code: string) => assert.rejects(action,
  error => error instanceof ApiError && error.status === status && error.code === code);

async function referral(friend: string, referrer: string, state = "granted") {
  await db.query(`insert into referral_codes(user_id,code) values($1,$1) on conflict do nothing`, [referrer]);
  await db.query(`insert into referrals(friend,referrer,code,state,claimed_at,friend_deferred) values($1,$2,$2,$3,$4,false)`,
    [friend, referrer, state, new Date("2026-10-01T00:00:00Z")]);
}

test("a touch then signup then publication pays the owner once, with a full hash and no maker name", async () => {
  const f = await fixture(), person = (await f.use())!;
  await f.service.round();
  const touch = (await touches())[0];
  assert.equal(touch.person, rewardTouch(person)); assert.equal(touch.person.length, 64);
  assert.ok(!JSON.stringify(touch).includes(person));
  await signup(person); await f.service.round(); assert.equal((await ofKind("maker")).length, 0);
  await bot(person);
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  await bot(person); await f.service.round();
  const rows = await ofKind("maker");
  assert.equal(rows.length, 1); assert.equal((await balance(f.user)), REWARDS.person.credits + REWARDS.maker.credits);
  assert.equal(rows[0].key, `maker:${rewardTouch(person)}`); assert.equal(rows[0].name, null);
  assert.equal(rows[0].bot, f.bot); assert.equal(rows[0].credits, REWARDS.maker.credits);
  assert.deepEqual((await f.service.summary(f.user)).makers, { ...REWARDS.maker, thisMonth: 1, earnedCredits: REWARDS.maker.credits });
  const report = await rewardsReport(db, [], 30, f.service.options, undefined, START);
  assert.equal(report.touches, 1); assert.equal(report.summary.touched_makers, 1);
  assert.ok(report.summary.new_makers >= 1);
  assert.equal(report.rows.at(-1)!.touched_makers, 1);
});

test("a use followed by a sign-up before the next round still counts, and a use after it doesn't", async () => {
  const f = await fixture(), person = (await f.use())!;
  await signup(person);
  await db.query("update users set created_at = (select max(at) from bot_events) + interval '1 second' where id = $1", [person]);
  await f.service.round();
  assert.equal((await touches()).length, 1);
  await bot(person); await f.service.round();
  assert.equal((await ofKind("maker")).length, 1);
  const late = (await f.use())!;
  await signup(late);
  await db.query("update users set created_at = (select max(at) from bot_events) - interval '1 second' where id = $1", [late]);
  await f.service.round();
  assert.equal((await touches()).length, 1);
});

test("accounts make no touch, post-signup touches do not qualify, and publishing alone earns no maker reward", async () => {
  const f = await fixture(), existing = await owner();
  await f.use({ person: existing }); await f.service.round(); assert.equal((await touches()).length, 0);
  await bot(existing);
  const late = snowflake(); await signup(late); await bot(late);
  await db.query("insert into reward_touches(person,owner,bot,at) values($1,$2,$3,$4)", [rewardTouch(late), f.user, f.bot, new Date(START.getTime() + 1)]);
  await f.service.round(); assert.equal((await ofKind("maker")).length, 0);
});

test("the newest pre-signup touch wins across owners; older events and post-signup use cannot change it", async () => {
  const f = await fixture(), other = await owner(), otherBot = await bot(other), person = snowflake();
  await f.use({ person, at: new Date(START.getTime() - 300_000) });
  await f.use({ person, bot: otherBot, at: new Date(START.getTime() - 120_000) });
  await f.use({ person, at: new Date(START.getTime() - 240_000) });
  await f.service.round(); assert.equal((await touches())[0].owner, other);
  await signup(person); await bot(person);
  f.time(new Date(START.getTime() + 300_000)); await f.use({ person }); await f.service.round();
  assert.equal((await touches())[0].owner, other);
  assert.equal((await ofKind("maker")).length, 1); assert.equal((await ofKind("maker"))[0].user_id, other);
  assert.equal((await balance(f.user)), 1); assert.equal((await balance(other)), 11);
});

test("touches expire after 30 days, including while off; stale scanned events cannot recreate them", async () => {
  const f = await fixture(), person = (await f.use())!;
  await f.service.round(); assert.equal((await touches()).length, 1);
  f.time(new Date(START.getTime() + 31 * DAY));
  await f.use({ person, at: new Date(START.getTime() - 120_000) }); await f.service.round();
  assert.equal((await touches()).length, 0);
  await db.query("insert into reward_touches(person,owner,bot,at) values('old',$1,$2,$3)", [f.user, f.bot, START]);
  f.service.options.mode = "off"; await f.service.round(); assert.equal((await touches()).length, 0);
});

test("maker cap is 10 per owner by earning month, including unpaid; a later round can earn after reset", async () => {
  const f = await fixture({ monthlyCredits: 1 });
  for (let i = 0; i < REWARDS.maker.cap + 1; i++) {
    const person = snowflake(); await signup(person); await bot(person);
    await db.query("insert into reward_touches(person,owner,bot,at) values($1,$2,$3,$4)", [rewardTouch(person), f.user, f.bot, START]);
  }
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal((await ofKind("maker")).length, REWARDS.maker.cap); assert.equal((await balance(f.user)), 0);
  assert.ok(takeLimitHits().some(hit => hit.limit === "reward_makers"));
  f.time(new Date("2026-12-01T00:00:00Z")); await f.service.round();
  assert.equal((await ofKind("maker")).length, REWARDS.maker.cap + 1);
  assert.equal((await f.service.summary(f.user)).makers.thisMonth, 1);
});

test("friend publication pays both sides once, includes old and capped referrals, excludes pending and void, and keeps bonuses after void", async () => {
  const f = await fixture(), friend = await owner(), firstBot = await bot(friend);
  await referral(friend, f.user, "capped");
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  await bot(friend); await f.service.round();
  assert.equal((await balance(friend)), REWARDS.friend_bot.credits); assert.equal((await balance(f.user)), REWARDS.friend_bot.credits);
  const rows = await ofKind("friend_bot"); assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.bot === firstBot));
  assert.equal(rows.find(row => row.user_id === friend)?.name, f.user);
  assert.equal(rows.find(row => row.user_id === f.user)?.name, friend);
  const summary = await f.service.summary(f.user);
  assert.equal(summary.friendBots.earnedCredits, REWARDS.friend_bot.credits); assert.equal(summary.friendBots.recent[0].name, friend);
  assert.equal((await f.service.summary(friend)).friendBots.recent.length, 0);
  const referrals = new Referrals({ db, credits, mode: "on", team: [], monthlyUsd: 100 });
  await referrals.void(friend, "operator requested"); await f.service.round();
  assert.equal((await balance(friend)), REWARDS.friend_bot.credits); assert.equal((await balance(f.user)), REWARDS.friend_bot.credits);
  const voided = await owner(); await bot(voided); await referral(voided, f.user, "void");
  await f.service.round(); assert.equal((await balance(voided)), 0);
  const pending = await owner(); await bot(pending); await referral(pending, f.user, "pending");
  await f.service.round(); assert.equal((await balance(pending)), 0);
  assert.equal((await ofKind("friend_bot")).length, 2);
});

test("friend bonus coverage and blocking apply to each recipient, and both sides share the program budget", async () => {
  const f = await fixture({ mode: "team", monthlyCredits: REWARDS.friend_bot.credits }), friend = await owner();
  f.service.options.team = [f.user]; await bot(friend); await referral(friend, f.user);
  await db.query("update users set rewards_blocked_at=now() where id=$1", [f.user]);
  await f.service.round(); assert.equal((await ledger()).length, 0);
  await db.query("update users set rewards_blocked_at=null where id=$1", [f.user]);
  await f.service.round(); assert.equal((await balance(f.user)), REWARDS.friend_bot.credits); assert.equal((await balance(friend)), 0);
  f.service.options.mode = "on"; await f.service.round();
  assert.equal((await ofKind("friend_bot")).length, 2); assert.equal((await balance(friend)), 0);
  f.time(new Date("2026-12-01T00:00:00Z")); await f.service.round(); assert.equal((await balance(friend)), REWARDS.friend_bot.credits);
});

test("codes normalize, pay before answering, mark notified without a bot, and refuse repeat or unknown codes", async () => {
  const f = await fixture(); await code();
  assert.deepEqual(await f.service.redeem(f.user, "  camel50 "), { credits: 50, waiting: false });
  assert.equal((await balance(f.user)), 50);
  const row = (await ledger())[0]; assert.equal(row.bot, null); assert.ok(row.notified_at);
  assert.equal(row.key, `code:CAMEL50:${f.user}`);
  assert.deepEqual((await f.service.summary(f.user)).codes, { earnedCredits: 50 });
  await refuses(f.service.redeem(f.user, "CAMEL50"), 409, "already_redeemed");
  await refuses(f.service.redeem(f.user, "wrong"), 404, "unknown_code");
});

test("expired and disabled codes refuse; blocked accounts and off or uncovered accounts cannot redeem", async () => {
  const f = await fixture(); await code("EXPIRED"); await code("DISABLED"); await code();
  await db.query("update reward_codes set expires_at=$1 where code='EXPIRED'", [START]);
  await db.query("update reward_codes set disabled_at=now() where code='DISABLED'");
  await refuses(f.service.redeem(f.user, "EXPIRED"), 410, "expired_code");
  await refuses(f.service.redeem(f.user, "DISABLED"), 410, "expired_code");
  await db.query("update users set rewards_blocked_at=now() where id=$1", [f.user]);
  await refuses(f.service.redeem(f.user, "CAMEL50"), 403, "rewards_blocked");
  for (const mode of ["off", "team"] as const) {
    f.service.options.mode = mode; await refuses(f.service.redeem(f.user, "CAMEL50"), 404, "not_found");
  }
  assert.equal((await ledger()).length, 0);
});

test("two people racing for a code's final use get one grant and one code_used_up", async () => {
  const f = await fixture(), other = await owner(); await code("LAST", 1);
  const results = await Promise.allSettled([f.service.redeem(f.user, "LAST"), new Rewards(f.service.options).redeem(other, "LAST")]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  const failure = results.find(row => row.status === "rejected") as PromiseRejectedResult;
  assert.equal(failure.reason.status, 409); assert.equal(failure.reason.code, "code_used_up");
  assert.equal((await ofKind("code")).length, 1); assert.equal((await balance(f.user)) + (await balance(other)), 50);
});

test("budget-full codes succeed waiting, consume a use, and cannot pass an older reward", async () => {
  const f = await fixture({ monthlyCredits: 1 }); await code("LAST", 1);
  await f.use({ guild: await guild() }); await f.service.round();
  f.service.options.monthlyCredits = 50;
  assert.deepEqual(await f.service.redeem(f.user, "LAST"), { credits: 50, waiting: true });
  await refuses(f.service.redeem(await owner(), "LAST"), 409, "code_used_up");
  f.time(new Date("2026-12-01T00:00:00Z")); await f.service.round(); assert.equal((await balance(f.user)), 3);
  f.time(new Date("2027-01-01T00:00:00Z")); await f.service.round(); assert.equal((await balance(f.user)), 53);
  assert.ok((await ofKind("code"))[0].notified_at);
});

test("a code grant with a lost response succeeds waiting and the round retries its reserved key once", async () => {
  const local = new EndUserCredits(credits.options), grant = local.grant.bind(local);
  let fail = true;
  local.grant = async (...args) => { const result = await grant(...args); if (fail) { fail = false; throw new Error("lost response"); } return result; };
  const f = await fixture({ credits: local }); await code();
  assert.deepEqual(await f.service.redeem(f.user, "CAMEL50"), { credits: 50, waiting: true });
  assert.equal((await balance(f.user)), 50);
  await f.service.round(); await f.service.round();
  assert.equal((await balance(f.user)), 50); assert.equal((await grants(f.user)).length, 1); assert.ok((await ledger())[0].notified_at);
});

function rewardsApi(service?: Rewards) {
  let user: string | null = null;
  const handle = createApi({ auth: { session: async () => user ? { user: { id: user, name: user } } : null },
    bots: {}, ideas: {}, directory: {}, rewards: service, publicUrl: "https://bots.example", discord: { clientId: "1", clientSecret: "test" },
  } as unknown as ApiConfig);
  return { signIn: (id: string | null) => { user = id; }, call: async (path: string, code?: unknown) => (await handle(new Request(`https://bots.example${path}`, {
    method: code === undefined ? "GET" : "POST", ...(code === undefined ? {} : { body: JSON.stringify({ code }), headers: { "x-requested-with": "fetch" } }),
  })))! };
}

test("redeem API needs sign-in; every attempt counts toward ten per user per minute, with the usual 429 shape", async () => {
  const f = await fixture(), api = rewardsApi(f.service);
  assert.equal((await api.call("/api/rewards/redeem", "wrong")).status, 401);
  api.signIn(f.user);
  const originalNow = Date.now; Date.now = () => START.getTime();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await api.call("/api/rewards/redeem", "wrong")).status, 404);
    const limited = await api.call("/api/rewards/redeem", "wrong");
    assert.equal(limited.status, 429);
    const { error } = await limited.json(); assert.equal(error.code, "rate_limited");
    assert.equal(limited.headers.get("retry-after"), String(error.retryAfter)); assert.ok(error.retryAfter > 0);
    api.signIn(await owner()); assert.equal((await api.call("/api/rewards/redeem", "wrong")).status, 404);
  } finally { Date.now = originalNow; }
});

test("rewards API includes new fields even without a service; redeem returns credits and waiting", async () => {
  const f = await fixture(); await code();
  for (const service of [f.service, undefined]) {
    const api = rewardsApi(service); api.signIn(f.user);
    const response = await api.call("/api/rewards"); assert.equal(response.status, 200);
    const summary = await response.json();
    assert.deepEqual(summary.makers, { ...REWARDS.maker, thisMonth: 0, earnedCredits: 0 });
    assert.deepEqual(summary.friendBots, { ...REWARDS.friend_bot, earnedCredits: 0, recent: [] });
    assert.deepEqual(summary.codes, { earnedCredits: 0 });
    const redeemed = await api.call("/api/rewards/redeem", "CAMEL50");
    assert.equal(redeemed.status, service ? 200 : 404);
    if (service) assert.deepEqual(await redeemed.json(), { credits: 50, waiting: false });
  }
});

test("maker and friend bonuses notify once at once without changing the weekly clock; codes never enter weekly totals", async () => {
  const sent: { user: string; text: string }[] = [];
  const f = await fixture({ notices: { publicUrl: "https://bots.example", dm: async (user, text) => { sent.push({ user, text }); } } });
  const maker = (await f.use())!; await f.service.round(); assert.equal(sent.length, 1);
  await f.use(); await f.service.round(); // weekly one credit waits
  await signup(maker); await bot(maker); await referral(maker, f.user); await code();
  await f.service.redeem(f.user, "CAMEL50");
  f.time(new Date(START.getTime() + DAY));
  await Promise.all([f.service.round(), new Rewards(f.service.options).round()]);
  assert.equal(sent.length, 4); // initial person, maker, and one bonus per side
  assert.ok(sent.every(({ text }) => text.includes(` They last ${FREE_CREDIT_DAYS} days. See every way to earn:`)));
  assert.equal((await db.query("select rewards_notified_at from users where id=$1", [f.user])).rows[0].rewards_notified_at.toISOString(), START.toISOString());
  assert.equal((await db.query("select rewards_notified_at from users where id=$1", [maker])).rows[0].rewards_notified_at, null);
  await f.service.round(); assert.equal(sent.length, 4);
  f.time(new Date(START.getTime() + 7 * DAY)); await f.service.round();
  assert.equal(sent.length, 5); assert.match(sent.at(-1)!.text, /1 more free credit/);
});

test("immediate notices claim before a failed DM and mark opted-out recipients without a backlog", async () => {
  let sent = 0;
  const f = await fixture({ notices: { publicUrl: "https://bots.example", dm: async () => { sent++; throw new Error("DM closed"); } } });
  const friend = await owner(); await bot(friend); await referral(friend, f.user);
  await db.query("update users set notify_referrals=false where id=$1", [friend]);
  await f.service.round(); await f.service.round(); assert.equal(sent, 1);
  assert.ok((await ledger()).every(row => row.notified_at));
  await db.query("update users set notify_referrals=true where id=$1", [friend]);
  await f.service.round(); assert.equal(sent, 1);
});

test("ops codes require the operator token, use defaults, list uses, disable, and record writes", async () => {
  const f = await fixture(), handle = opsHandler({ db, token: "test-operator", operator: tokenOperator("test-operator") });
  const call = async (action: string, data?: object, authorized = true) => (await handle(new Request(`https://bots.example/ops/reward/code/${action}`, {
    method: data ? "POST" : "GET", headers: authorized ? { authorization: "Bearer test-operator" } : {}, ...(data ? { body: JSON.stringify(data) } : {}),
  })))!;
  assert.equal((await call("new", { code: " camel50 " }, false)).status, 401);
  const created = await call("new", { code: " camel50 ", note: "November" }); assert.equal(created.status, 200);
  const value = await created.json(); assert.equal(value.code, "CAMEL50"); assert.equal(value.credits, REWARDS.code.credits);
  assert.equal(value.max_uses, REWARDS.code.uses);
  assert.ok(Math.abs(new Date(value.expires_at).getTime() - Date.now() - REWARDS.code.days * DAY) < 5000);
  // Keep the code live under this service's fixed test clock.
  await db.query("update reward_codes set expires_at=$1", [new Date(START.getTime() + DAY)]);
  await f.service.redeem(f.user, "CAMEL50");
  assert.equal((await (await call("list")).json()).codes[0].uses, 1);
  assert.equal((await call("new", { code: "CAMEL50" })).status, 409);
  assert.equal((await call("disable", { code: "camel50" })).status, 200);
  await refuses(f.service.redeem(await owner(), "CAMEL50"), 410, "expired_code");
  const events = (await db.query("select kind from ops_events where kind like 'reward_code_%' order by id")).rows;
  assert.deepEqual(events.map(row => row.kind), ["reward_code_created", "reward_code_disabled"]);
});


test("reward amounts and program budgets", () => {
  assert.deepEqual(REWARDS.person, { credits: 1, cap: 15 });
  assert.deepEqual(REWARDS.server, { credits: 2, cap: 5, minMembers: 10 });
  assert.deepEqual(REWARDS.maker, { credits: 10, cap: 10 });
  assert.equal(REWARDS.friend_bot.credits, 25); assert.equal(REWARDS.code.credits, 25);
  assert.equal(DEFAULT_REWARDS.monthlyCredits, 1_000_000);
});

test("different codes share one UTC monthly limit, including unpaid and concurrent redemptions", async () => {
  const f = await fixture({ monthlyCredits: 0 });
  await code("ONE"); await code("TWO"); await code("THREE");
  await db.query("update reward_codes set expires_at='2027-01-01'");
  f.time(new Date("2026-11-30T23:59:59Z"));
  const results = await Promise.allSettled([f.service.redeem(f.user, "ONE"), f.service.redeem(f.user, "TWO")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code, "code_monthly");
  await refuses(f.service.redeem(f.user, "THREE"), 409, "code_monthly");
  assert.ok(takeLimitHits().some(hit => hit.limit === "code_monthly"));
  f.time(new Date("2026-12-01T00:00:00Z"));
  assert.deepEqual(await f.service.redeem(f.user, "THREE"), { credits: 50, waiting: true });
});

test("delayed use earns for its owner at the time, and transferred bots only earn for new people and servers", async () => {
  const f = await fixture(), server = await guild(), person = (await f.use({ guild: server }))!;
  const receiver = await owner();
  await db.query("insert into bot_transfers(id,bot,from_owner,to_person,ended_at,outcome) values($1,$2,$3,$4,$5,'accepted')",
    [randomUUID(), f.bot, f.user, receiver, START]);
  await db.query("update app_bots set owner=$2 where bot=$1", [f.bot, receiver]);
  await f.service.round();
  assert.deepEqual((await ledger()).map(r => r.user_id), [f.user, f.user]);
  assert.equal((await f.service.summary(receiver)).live, false);
  await referral(receiver, f.user);
  f.time(new Date(START.getTime() + DAY));
  await f.use({ guild: server, person });
  const next = (await f.use({ guild: await guild() }))!;
  await f.service.round();
  assert.deepEqual((await ledger()).filter(r => r.user_id === receiver).map(r => r.kind).sort(), ["person", "server"]);
  assert.deepEqual(await ofKind("friend_bot"), []);
  await signup(next, new Date(START.getTime() + DAY));
  await bot(next);
  await f.service.round();
  assert.deepEqual(await ofKind("maker"), []);
  await bot(receiver);
  await f.service.round();
  assert.equal((await ofKind("friend_bot")).length, 2);
});

test("successive owners earn only for first-time people and servers, including unpaid and anonymized use", async () => {
  const f = await fixture({}, false);
  const server = await guild(), oldServer = await guild();
  const { rows: [clock] } = await db.query("select now() - interval '31 days' as past");
  const firstTransfer = new Date(Math.max(START.getTime(), clock.past.getTime() + 32 * DAY));
  const person = await f.use({ guild: server, at: firstTransfer });
  await db.query("update bot_events set at = at + interval '1 microsecond' where user_id=$1", [person]);
  const forgotten = await f.use({ guild: oldServer, at: clock.past });
  await f.service.round(); // These events predate the reward cursor and never earned.
  assert.deepEqual(await ledger(), []);
  await forgetEventMembers(db);
  assert.equal((await db.query("select user_id from bot_events where guild=$1", [oldServer])).rows[0].user_id, null);

  const second = await owner(), third = await owner();
  const transfer = async (from: string, to: string, at: Date) => {
    await db.query("insert into bot_transfers(id,bot,from_owner,to_person,ended_at,outcome) values($1,$2,$3,$4,$5,'accepted')",
      [randomUUID(), f.bot, from, to, at]);
    await db.query("update app_bots set owner=$2 where bot=$1", [f.bot, to]);
  };
  await transfer(f.user, second, firstTransfer);
  // The prior use and the swap can fall in the same JavaScript millisecond.
  await db.query("update bot_transfers set ended_at = ended_at + interval '2 microseconds' where bot=$1", [f.bot]);
  f.time(new Date(firstTransfer.getTime() + DAY));
  await f.use({ person, guild: oldServer });
  await f.use({ person: forgotten, guild: server });
  await f.service.round();
  assert.deepEqual(await ledger(), []);
  const middleServer = await guild();
  const middlePerson = await f.use({ guild: middleServer });
  await db.query("update users set rewards_blocked_at=now() where id=$1", [second]);
  await f.service.round();
  await transfer(second, third, new Date(firstTransfer.getTime() + 8 * DAY));
  f.time(new Date(firstTransfer.getTime() + 9 * DAY));
  await f.use({ person: middlePerson, guild: middleServer });
  await f.use({ person: forgotten, guild: server });
  const newServer = await guild(), newPerson = (await f.use({ guild: newServer }))!;
  await f.service.round();
  assert.deepEqual((await ledger()).map(r => [r.user_id, r.subject]).sort(),
    [[third, rewardPerson(third, newPerson)], [third, newServer]].sort());
});

test("one bot shares the UTC month's person and server caps across successive owners", async () => {
  const f = await fixture({ monthlyCredits: 0 });
  const receiver = await owner();
  for (const kind of ["person", "server"] as const) {
    await db.query(`insert into credit_rewards(key,user_id,kind,subject,bot,credits,earned_at)
      select $1 || i, $2, $1, 'past' || i, $3, $4, $5 from generate_series(1,$6::int) i`,
      [kind, f.user, f.bot, REWARDS[kind].credits, START, REWARDS[kind].cap - 1]);
  }
  await db.query("insert into bot_transfers(id,bot,from_owner,to_person,ended_at,outcome) values($1,$2,$3,$4,$5,'accepted')",
    [randomUUID(), f.bot, f.user, receiver, START]);
  await db.query("update app_bots set owner=$2 where bot=$1", [f.bot, receiver]);
  f.time(new Date(START.getTime() + DAY));
  await f.use({ guild: await guild() });
  await f.use({ guild: await guild() });
  await f.service.round();
  assert.deepEqual((await ledger()).filter(row => row.user_id === receiver).map(row => row.kind).sort(), ["person", "server"]);
  f.time(new Date("2026-12-01T12:00:00Z"));
  await f.use({ guild: await guild() });
  await f.service.round();
  assert.deepEqual((await ledger()).filter(row => row.user_id === receiver).map(row => row.kind).sort(), ["person", "person", "server", "server"]);
});

test("maker rewards wait while the scan is behind, so a newer pre-signup touch still goes to the right owner", async () => {
  const f = await fixture(), other = await owner(), otherBot = await bot(other);
  const maker = snowflake(), earlier = snowflake();
  const t0 = new Date(START.getTime() - 2 * 3_600_000);
  const t1 = new Date(START.getTime() - 3_600_000);
  const t2 = new Date(START.getTime() - 20 * 60_000);
  const t3 = new Date(START.getTime() - 10 * 60_000);

  // Both people first touch owner A (f.user) and get scanned into reward_touches.
  await f.use({ person: maker, at: t0 });
  await f.use({ person: earlier, at: t0 });
  await f.service.round();
  assert.equal((await touches()).length, 2);

  // `earlier` signed up well before the backlog; `maker` uses owner B later in the backlog before signing up.
  await signup(earlier, new Date(t0.getTime() + 5 * 60_000));
  await bot(earlier);
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at)
    select $1,1,'schedule',true,1,'test',$2 from generate_series(1,500)`, [f.bot, t1]);
  await f.use({ person: maker, bot: otherBot, at: t2 });
  await signup(maker, t3);
  await bot(maker);

  // One capped scan batch only crosses the 500 filler rows; `maker`'s newer touch at t2 is still unscanned.
  await f.service.round({ scans: 1 });
  const afterFirst = await ofKind("maker");
  assert.deepEqual(afterFirst.map(row => [row.subject, row.user_id]), [[rewardTouch(earlier), f.user]]);

  // The next batch scans `t2`, updates reward_touches to owner B, and awards `maker` to owner B.
  await f.service.round({ scans: 1 });
  const afterSecond = await ofKind("maker");
  const makerRow = afterSecond.find(row => row.subject === rewardTouch(maker));
  assert.ok(makerRow);
  assert.equal(makerRow.user_id, other);
  assert.equal(makerRow.bot, otherBot);
});

test("maker rewards wait for an immature pre-signup touch in the settling window before awarding", async () => {
  const f = await fixture(), other = await owner(), otherBot = await bot(other), maker = snowflake();
  await f.use({ person: maker, at: new Date(START.getTime() - 10 * 60_000) });
  await f.service.round();

  // Newer touch inside the 60 s settling window, followed by signup and publication.
  await f.use({ person: maker, bot: otherBot, at: new Date(START.getTime() - 30_000) });
  await signup(maker, new Date(START.getTime() - 10_000));
  await bot(maker);

  // At START the newer touch is immature so the scan stops before it; owner A must not get the maker reward.
  await f.service.round();
  assert.deepEqual(await ofKind("maker"), []);

  // Once the touch matures and is scanned, owner B gets the maker reward.
  f.time(new Date(START.getTime() + 2 * 60_000));
  await f.service.round();
  const rows = await ofKind("maker");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, other);
  assert.equal(rows[0].bot, otherBot);
});
