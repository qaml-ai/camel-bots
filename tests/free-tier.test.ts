import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type pg from "pg";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { creditsOfCostUsd } from "../src/shared/paywall.ts";
import { readOnlyDb } from "../src/app/money-tick.ts";
import { activeOwnerTier, dailyAllowanceSql, hasPurchasesSchema } from "../src/app/creator-sql.ts";
import { EndUserCredits, microUsd } from "../src/app/credits.ts";
import { CamelRunError } from "../src/app/camelrun.ts";
import { FreeTierAllowances, FREE_TIER_ROUND_MS, FREE_TIER_WRITES } from "../src/app/free-tier.ts";
import { Auth } from "../src/api/auth.ts";
import { Builder } from "../src/api/builder.ts";
import type { Ownership } from "../src/storage/index.ts";

// Real PostgreSQL SQL, without a TCP listener. Only the tables used by the allowance rule and writes are needed.
const pgLite = new PGlite();
await pgLite.exec(`
  create table users(id text primary key, name text, avatar_url text, signup_ref text, locale text, updated_at timestamptz,
    created_at timestamptz not null default now(), ai_daily_usd numeric, banned_at timestamptz);
  create table bans(id bigserial primary key, kind text, target text, action text);
  create table creators(user_id text primary key references users(id) on delete cascade, status text, active_until timestamptz,
    limits_on boolean default false, limits_dirty boolean default false);
  create table creator_videos(creator text, approved_at timestamptz, rejected_at timestamptz, added_at timestamptz);
  create table referrals(friend text primary key, qualified_by text check (qualified_by in ('reach','purchase')));
  create table credit_resumed(subject text primary key, at timestamptz);
  create table bot_credit_out(subject text);
`);
await pgLite.exec(readFileSync(new URL("../migrations/202611102040_free_tier_and_referral_messages.sql", import.meta.url), "utf8"));
await pgLite.exec(readFileSync(new URL("../migrations/202611111707_shared_bot_pool.sql", import.meta.url), "utf8"));
await pgLite.exec(readFileSync(new URL("../migrations/202611211800_local_end_user_credits.sql", import.meta.url), "utf8"));
const query = async (sql: string, params?: unknown[]) => {
  const result = await pgLite.query<Record<string, any>>(sql, params);
  return { ...result, rowCount: result.affectedRows || result.rows.length };
};
const db = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
after(() => pgLite.close());
beforeEach(async () => { await pgLite.exec("truncate users, creators, creator_videos, credit_resumed, bot_credit_out, credit_allowances, end_user_settings, end_users cascade"); });
const made = new Date("2026-11-10T23:59:59Z");
const second = new Date("2026-11-11T23:59:59.999Z");
const third = new Date("2026-11-12T00:00:00Z");
async function person(id = "a", created = made) { await query("insert into users(id,created_at) values($1,$2)", [id, created]); return id; }
async function rule(id: string, now: Date) {
  const { rows: [row] } = await query(`select ${dailyAllowanceSql("u", "$2", "builder", "$4")} as builder,
    ${dailyAllowanceSql("u", "$3", "bot", "$4")} as bot from users u where id=$1`,
  [id, FREE_TIER.builderDailyUsd, FREE_TIER.botDailyUsd, now]);
  return { builder: Number((row as any).builder), bot: Number((row as any).bot) };
}
function fixture() {
  let now = made, status = 200;
  let error: Error | undefined;
  const puts: any[] = [];
  const writes: { owner: string; allowances: Record<string, number | null>; sharedAllowances: Record<string, number | null> }[] = [];
  const credits = new EndUserCredits({ db, builderDailyUsd: FREE_TIER.builderDailyUsd, botDailyUsd: FREE_TIER.botDailyUsd,
    triageDailyUsd: 10, camelRun: { url: "https://camelrun.test", apiKey: "fake" } });
  const origSet = credits.local.setSettings.bind(credits.local);
  credits.local.setSettings = async (body, sql) => {
    puts.push(body);
    if (error) throw error;
    if (status !== 200) throw new CamelRunError(status, "fake error", undefined, status === 429 ? 600_000 : undefined);
    return origSet(body, sql);
  };
  const origUpdate = credits.local.update.bind(credits.local);
  credits.local.update = async (owner, body, sql) => {
    writes.push({ owner, allowances: (body.allowances ?? {}) as Record<string, number | null>, sharedAllowances: (body.sharedAllowances ?? {}) as Record<string, number | null> });
    if (error) throw error;
    if (status !== 200) throw new CamelRunError(status, "fake error", undefined, status === 429 ? 600_000 : undefined);
    return origUpdate(owner, body, sql);
  };
  const round = new FreeTierAllowances(credits, undefined, () => now);
  return { credits, round, writes, puts, time: (value: Date) => { now = value; }, status: (value: number) => { status = value; },
    error: (value: Error | undefined) => { error = value; } };
}

test("free tier is raw cost: 60/100 builder, 45 bot, five times for creators; unrelated allowances stay", () => {
  assert.equal(creditsOfCostUsd(FREE_TIER.builderDailyUsd), 60);
  assert.equal(Math.round(creditsOfCostUsd(FREE_TIER.firstDaysDailyUsd)), 100);
  assert.equal(Math.round(creditsOfCostUsd(FREE_TIER.botDailyUsd)), 45);
  assert.deepEqual(fixture().credits.allowances(), { builder: 342857, "decide:*": 250000, triage: 10000000, heal: 20000000, "*": 0 });
});

test("one SQL rule follows UTC days, creators, pending video holds and team budgets", async () => {
  const id = await person();
  // Deliberately use a non-UTC database timezone: the boundary must still be midnight UTC.
  await pgLite.exec("set timezone='America/Chicago'");
  for (const date of [made, new Date("2026-11-11T00:00:00Z"), second]) {
    assert.deepEqual(await rule(id, date), { builder: FREE_TIER.firstDaysDailyUsd, bot: FREE_TIER.botDailyUsd });
  }
  assert.deepEqual(await rule(id, third), { builder: FREE_TIER.builderDailyUsd, bot: FREE_TIER.botDailyUsd });
  await query("insert into creators(user_id,status,active_until) values($1,'approved',$2)", [id, new Date("2026-11-13T00:00:00Z")]);
  assert.equal(microUsd((await rule(id, made)).builder), microUsd(FREE_TIER.firstDaysDailyUsd * 5));
  assert.equal(microUsd((await rule(id, third)).builder), microUsd(FREE_TIER.builderDailyUsd * 5));
  assert.equal(microUsd((await rule(id, third)).bot), microUsd(FREE_TIER.botDailyUsd * 5));
  await query("update users set ai_daily_usd=8 where id=$1", [id]);
  assert.equal((await rule(id, third)).bot, 8);
  await query("update users set ai_daily_usd=0.1 where id=$1", [id]);
  assert.equal(microUsd((await rule(id, third)).bot), microUsd(FREE_TIER.botDailyUsd * 5));
  const ended = new Date("2026-11-14T00:00:00Z");
  assert.equal((await rule(id, ended)).bot, 0.1);
  await query("insert into creator_videos(creator,added_at) values($1,$2)", [id, third]);
  assert.equal(microUsd((await rule(id, ended)).bot), microUsd(FREE_TIER.botDailyUsd * 5));
  await pgLite.exec("set timezone='UTC'");
});

test("round applies missed accounts, makes no repeated writes, clears on day three, and retries lost answers", async () => {
  const f = fixture(); await person(); await person("old", new Date("2026-11-01Z"));
  await f.round.round();
  assert.deepEqual(f.writes, [{ owner: "a", allowances: { builder: 571429, "bot:*": null }, sharedAllowances: { "bot:*": null } }, { owner: "old", allowances: { builder: null, "bot:*": null }, sharedAllowances: { "bot:*": null } }]);
  await f.round.round(); assert.equal(f.writes.length, 2);
  f.time(third); f.status(500); await f.round.round();
  assert.equal((await query("select dirty from credit_allowances where user_id='a'")).rows[0].dirty, true);
  f.status(200); f.time(new Date(third.getTime() + FREE_TIER_ROUND_MS)); await f.round.round();
  assert.deepEqual(f.writes.at(-1)?.allowances, { builder: null, "bot:*": null });
  const row = (await query("select * from credit_allowances where user_id='a'")).rows[0];
  assert.equal(Number(row.builder), 342857); assert.equal(row.dirty, false);
  await f.round.round(); assert.equal(f.writes.length, 4);
});

test("an ambiguous first-days write is cleared even if the person ages out before the first successful answer", async () => {
  const f = fixture(); await person(); f.status(500); await f.round.round();
  assert.equal((await query("select applied_at from credit_allowances")).rows[0].applied_at, null);
  f.time(third); f.status(200); await f.round.round();
  assert.deepEqual(f.writes.at(-1)?.allowances, { builder: null, "bot:*": null });
});

test("round re-applies creator starts and ends, startup re-applies creators and team budgets", async () => {
  const f = fixture(); await person(); await f.round.round();
  await query("insert into creators(user_id,status,active_until) values('a','approved',$1)", [third]);
  await f.round.round();
  assert.deepEqual(f.writes.at(-1)?.allowances, { builder: 2857143, "bot:*": null });
  f.time(third); await f.round.round();
  assert.deepEqual(f.writes.at(-1)?.allowances, { builder: null, "bot:*": null });
  await query("update creators set active_until=now()+interval '7 days', limits_on=true");
  await person("team", new Date("2026-11-01Z")); await query("update users set ai_daily_usd=8 where id='team'");
  await f.credits.configure();
  assert.equal(f.writes.at(-1)?.owner, "team"); assert.equal(f.writes.at(-1)?.sharedAllowances["bot:*"], 8000000);
});

test("round caps writes at 200 and stops on 429/503 with Retry-After honored", async () => {
  const f = fixture();
  await query("insert into users(id,created_at) select n::text,$1 from generate_series(1,$2) n", [made, FREE_TIER_WRITES + 1]);
  await f.round.round(); assert.equal(f.writes.length, 200);
  await f.round.round(); assert.equal(f.writes.length, 201);
  f.time(third); f.status(429); await f.round.round(); assert.equal(f.writes.length, 202);
  f.status(200); f.time(new Date(third.getTime() + 5 * 60000)); await f.round.round(); assert.equal(f.writes.length, 202);
  f.time(new Date(third.getTime() + 10 * 60000)); f.status(503); await f.round.round(); assert.equal(f.writes.length, 203);
  f.status(200); f.time(new Date(third.getTime() + 15 * 60000)); await f.round.round(); assert.equal(f.writes.length, 403);
});

test("only the node holding the free-tier lease runs the round", async () => {
  const f = fixture(); await person();
  const claim = {}, names: string[] = [];
  let held = false;
  const ownership = {
    acquire: async (name: string) => { names.push(name); if (held) return {}; held = true; return { claim }; },
    holds: (value: unknown) => held && value === claim,
  } as unknown as Ownership;
  const first = new FreeTierAllowances(f.credits, ownership, () => made);
  const second = new FreeTierAllowances(f.credits, ownership, () => made);
  await first.run(); await person("missed"); await second.run();
  assert.equal(f.writes.length, 1);
  assert.deepEqual(names, ["credits:free-tier", "credits:free-tier"]);
  await first.run(); assert.equal(f.writes.length, 2);
});

test("stop drains only the in-flight allowance write and starts no more writes", { timeout: 5_000 }, async () => {
  const f = fixture(); await person(); await person("b"); await person("c");
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const original = f.credits.local.update.bind(f.credits.local);
  let calls = 0;
  f.credits.local.update = async (...args) => {
    calls++; began(); await blocked;
    return original(...args);
  };
  const running = f.round.run();
  try {
    await started;
    f.round.stop();
    const settled = f.round.settled();
    finish();
    await settled;
    assert.equal(calls, 1, "draining must not send the rest of the selected accounts");
    assert.equal(f.writes.length, 1);
    await f.round.run(); await f.round.round();
    assert.equal(calls, 1, "a stopped round stays stopped");
    assert.equal((await query("select count(*)::int as n from credit_allowances where not dirty")).rows[0].n, 1);
  } finally { finish(); await running; }
});

for (const failure of [new DOMException("The operation timed out", "TimeoutError"), new TypeError("fetch failed"), 500, 502, 504, 599]) {
  test(`round backs off on ${typeof failure === "number" ? failure : failure.name}`, async () => {
    const f = fixture(); await person(); await person("b");
    if (typeof failure === "number") f.status(failure); else f.error(failure);
    await f.round.round(); assert.equal(f.writes.length, 1);
    assert.equal((await query("select dirty from credit_allowances where user_id='a'")).rows[0].dirty, true);
    f.status(200); f.error(undefined);
    f.time(new Date(made.getTime() + FREE_TIER_ROUND_MS - 1));
    await f.round.round(); assert.equal(f.writes.length, 1);
    f.time(new Date(made.getTime() + FREE_TIER_ROUND_MS));
    await f.round.round(); assert.equal(f.writes.length, 3);
  });
}

test("account creation is best effort and does not wait for camelRun", async () => {
  const f = fixture(); await person("new", new Date());
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const original = f.credits.local.update.bind(f.credits.local);
  f.credits.local.update = async (...args) => { began(); await blocked; return original(...args); };
  assert.equal(f.credits.accountCreated("new"), undefined);
  await started; assert.equal(f.writes.length, 0);
  finish();
  for (let i = 0; i < 100; i++) {
    if ((await query("select dirty from credit_allowances where user_id='new'")).rows[0]?.dirty === false) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(f.writes[0]?.allowances, { builder: 571429, "bot:*": null });
});

test("Discord account creation calls the same override hook, once", async () => {
  const f = fixture(), created: string[] = [];
  f.credits.accountCreated = owner => { created.push(owner); };
  const builder = new Builder({ db, credits: f.credits, camelRun: f.credits.options.camelRun, publicUrl: "https://bots.test", auth: {} as Auth, bots: {} as never });
  assert.equal((await builder.discordUser({ id: "discord", username: "new" })).created, true);
  await builder.discordUser({ id: "discord", username: "new" });
  assert.deepEqual(created, ["discord"]);
});

test("the tenant PUT replaces both maps together and never shares builder or decisions", async () => {
  const f = fixture();
  await f.credits.configure();
  const writes = f.puts;
  assert.deepEqual(writes[0].sharedAllowances, { "bot:*": 257143 });
  assert.equal(Object.hasOwn(writes[0].allowances, "bot:*"), false);
  assert.equal(writes[0].allowances["*"], 0);
  assert.equal(Object.hasOwn(writes[0].sharedAllowances, "*"), false);
});

test("unchanged amounts written before the shared-pool switch are applied once, 200 a round", async () => {
  const f = fixture(); f.time(third);
  for (let i = 0; i < 201; i++) {
    await person(`old-${String(i).padStart(3, "0")}`);
  }
  await query(`insert into credit_allowances(user_id,builder,bot,dirty,applied_at)
    select id,$1,$2,false,$3 from users`, [microUsd(FREE_TIER.builderDailyUsd), microUsd(FREE_TIER.botDailyUsd), made]);
  await f.round.round();
  assert.equal(f.writes.length, 200);
  for (const write of f.writes) assert.deepEqual(write, { owner: write.owner, allowances: { builder: null, "bot:*": null }, sharedAllowances: { "bot:*": null } });
  await f.round.round(); assert.equal(f.writes.length, 201);
  await f.round.round(); assert.equal(f.writes.length, 201);
  assert.equal((await query("select count(*)::int as n from credit_allowances where pool_version=1")).rows[0].n, 201);
});

test("the one-time pool migration includes uncovered creators, then respects their rollout", async () => {
  const f = fixture();
  await person("creator", new Date("2026-11-01Z"));
  await query("insert into creators(user_id,status,active_until) values('creator','approved',$1)", [new Date("2026-12-01Z")]);
  f.credits.options.creatorCovered = () => false;
  await f.round.round();
  assert.deepEqual(f.writes[0], { owner: "creator", allowances: { builder: microUsd(FREE_TIER.builderDailyUsd * 5), "bot:*": null }, sharedAllowances: { "bot:*": microUsd(FREE_TIER.botDailyUsd * 5) } });
  assert.equal((await query("select pool_version from credit_allowances where user_id='creator'")).rows[0].pool_version, 1);
  await query("update creators set active_until='2026-11-01Z'");
  await f.round.round();
  assert.equal(f.writes.length, 1);
});

test("team accounts receive $1,000/day allowances on configure and round without repeated writes", async () => {
  const f = fixture();
  const teamId = "770463394590490624";
  const credits = new EndUserCredits({ ...f.credits.options, team: [teamId] });
  const writes: { owner: string; allowances: Record<string, number | null>; sharedAllowances: Record<string, number | null> }[] = [];
  const origUpdate = credits.local.update.bind(credits.local);
  credits.local.update = async (owner, body, sql) => {
    writes.push({ owner, allowances: (body.allowances ?? {}) as Record<string, number | null>, sharedAllowances: (body.sharedAllowances ?? {}) as Record<string, number | null> });
    return origUpdate(owner, body, sql);
  };
  const round = new FreeTierAllowances(credits, undefined, () => third);
  await person(teamId, new Date("2026-11-01Z"));
  await credits.configure();
  assert.deepEqual(writes.at(-1), {
    owner: teamId,
    allowances: { builder: microUsd(1_000), "bot:*": null, "decide:*": microUsd(1_000) },
    sharedAllowances: { "bot:*": microUsd(1_000) },
  });
  const countAfterConfigure = writes.length;
  await round.round();
  assert.equal(writes.length, countAfterConfigure, "team allowances stay converged across free-tier rounds");
});

test("monthly rollout also previews and applies on a schema without purchases", async () => {
  const credits = new EndUserCredits({ ...fixture().credits.options, monthlyFreeTier: "on" });
  const owner = await person();
  const dry = readOnlyDb(db);
  assert.equal(await hasPurchasesSchema(dry), false);
  assert.equal(await activeOwnerTier(dry, owner, made), "free");
  const round = new FreeTierAllowances(credits, undefined, () => made);
  assert.equal((await round.preview(dry)).wouldApply, 1);
  await round.round();
  assert.equal((await round.preview(dry)).due, 0);
  const { rows: [applied] } = await query("select pool_version, builder, bot from credit_allowances where user_id=$1", [owner]);
  assert.deepEqual([applied.pool_version, Number(applied.builder), Number(applied.bot)], [2, 571429, 571429]);
});
