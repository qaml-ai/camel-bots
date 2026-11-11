import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db.ts";
import { backfillPages, BACKFILL_ROUNDS, PAGES_BACKFILL_KEY, PAGES_BACKFILL_DONE_KEY } from "../src/ops/pages-backfill.ts";
import { testDatabase } from "./storage-helpers.ts";

const saved = "2026-11-09T12:00:00.000Z";
const markedDone = async (db: Db) =>
  !!(await db.query("select 1 from ops_state where key = $1", [PAGES_BACKFILL_DONE_KEY])).rowCount;

test("saved pages: sequential, dated to saved_at, resumable, and errors retried before done", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  for (const bot of ["a-page", "b-plain", "c-fails", "d-known", "e-old", "f-unsaved"]) {
    await db.query("insert into app_bots (bot, owner, saved_at) values ($1, 'pages', $2)", [bot, saved]);
  }
  await db.query("update app_bots set page_made_at = '2026-11-08' where bot = 'd-known'");
  await db.query("update app_bots set saved_at = '2026-11-07' where bot = 'e-old'");
  await db.query("update app_bots set saved_at = null where bot = 'f-unsaved'");
  const calls: string[] = [];
  let active = 0;
  let fail = true;
  const bots = { async files(bot: string) {
    assert.equal(active++, 0, "one saved snapshot at a time");
    calls.push(bot);
    await Promise.resolve();
    active--;
    if (bot === "c-fails" && fail) throw new Error("camelRun unavailable");
    return [{ path: bot === "b-plain" ? "bot.ts" : "ui/index.tsx", size: 12 }];
  } };
  const logs = t.mock.method(console, "error", () => {});
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "pending" });
  assert.deepEqual(calls, ["a-page", "b-plain", "c-fails"]);
  assert.match(logs.mock.calls[0].arguments[0], /bot_pages_backfill_bot_failed/);
  const progress = async () => JSON.parse((await db.query("select value from ops_state where key = $1", [PAGES_BACKFILL_KEY])).rows[0].value);
  assert.deepEqual((await progress()).retry, ["c-fails"]);
  assert.equal((await progress()).done, undefined);
  assert.equal((await progress()).claim, undefined);
  assert.equal(await markedDone(db), false);
  fail = false;
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "done" });
  assert.deepEqual(calls, ["a-page", "b-plain", "c-fails", "c-fails"]);
  assert.ok((await progress()).done);
  assert.equal(await markedDone(db), true);
  const rows = (await db.query("select bot, page_made_at from app_bots order by bot")).rows;
  assert.deepEqual(rows.map(row => [row.bot, row.page_made_at?.toISOString() ?? null]), [
    ["a-page", saved], ["b-plain", null], ["c-fails", saved], ["d-known", "2026-11-08T00:00:00.000Z"], ["e-old", null], ["f-unsaved", null],
  ]);
  assert.deepEqual(await backfillPages(db, bots), { state: "done" });
  assert.equal(calls.length, 4, "once ever");
});

test("saved pages: a claim excludes another node, a drain resumes, and a stale claim can be taken", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  for (const bot of ["a", "b"]) await db.query("insert into app_bots (bot, owner, saved_at) values ($1, 'pages', $2)", [bot, saved]);
  const stop = new AbortController();
  const calls: string[] = [];
  const bots = { async files(bot: string) {
    calls.push(bot);
    assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "busy" });
    stop.abort();
    return [{ path: "ui/page.tsx", size: 1 }];
  } };
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0, signal: stop.signal }), { state: "stopped" });
  assert.deepEqual(calls, ["a"]);
  await db.query("update ops_state set value = jsonb_set(value::jsonb, '{claim}', '\"dead-node\"')::text, updated_at = now() - interval '2 hours' where key = $1", [PAGES_BACKFILL_KEY]);
  assert.deepEqual(await backfillPages(db, { async files(bot) { calls.push(bot); return []; } }, { delayMs: 0 }), { state: "done" });
  assert.deepEqual(calls, ["a", "a", "b"]);
});

test("a bot unreadable in three rounds with successful reads around it is given up on", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  for (const bot of ["gone", "ok1", "ok2", "ok3"]) await db.query("insert into app_bots (bot, owner, saved_at) values ($1, 'pages', $2)", [bot, saved]);
  const errors = t.mock.method(console, "error", () => {});
  let round = 1;
  const bots = { async files(bot: string) {
    if (bot !== `ok${round}`) throw new Error("project unavailable");
    return [{ path: "ui/index.tsx", size: 1 }];
  } };
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "pending" });
  round++;
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "pending" });
  round++;
  assert.deepEqual(await backfillPages(db, bots, { delayMs: 0 }), { state: "done" });
  const progress = JSON.parse((await db.query("select value from ops_state where key = $1", [PAGES_BACKFILL_KEY])).rows[0].value);
  assert.deepEqual(progress.gaveUp, ["gone"]);
  assert.deepEqual(progress.retry, []);
  assert.ok(progress.done);
  assert.equal(await markedDone(db), true);
  assert.ok(errors.mock.calls.some(call => /bot_pages_backfill_gave_up/.test(String(call.arguments[0]))));
  const rows = (await db.query("select bot, page_made_at from app_bots order by bot")).rows;
  assert.deepEqual(rows.map(row => [row.bot, row.page_made_at?.toISOString() ?? null]), [["gone", null], ["ok1", saved], ["ok2", saved], ["ok3", saved]]);
});

test("a camelRun outage does not use up rounds or finish the backfill, including on retry passes", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  for (const bot of ["a", "b"]) await db.query("insert into app_bots (bot, owner, saved_at) values ($1, 'pages', $2)", [bot, saved]);
  const errors = t.mock.method(console, "error", () => {});
  const progress = async () => JSON.parse((await db.query("select value from ops_state where key = $1", [PAGES_BACKFILL_KEY])).rows[0].value);
  const outage = { async files(): Promise<never> { throw new Error("camelRun unavailable"); } };
  for (let round = 0; round <= BACKFILL_ROUNDS; round++) {
    assert.deepEqual(await backfillPages(db, outage, { delayMs: 0 }), { state: "pending" });
    assert.equal((await progress()).rounds ?? 0, 0);
    assert.deepEqual((await progress()).retry, ["a", "b"]);
    assert.equal(await markedDone(db), false);
  }
  assert.deepEqual(await backfillPages(db, { async files(bot) {
    if (bot === "b") throw new Error("project still unavailable");
    return [{ path: "ui/index.tsx", size: 1 }];
  } }, { delayMs: 0 }), { state: "pending" });
  assert.equal((await progress()).rounds, 1);
  for (let round = 0; round <= BACKFILL_ROUNDS; round++) {
    assert.deepEqual(await backfillPages(db, outage, { delayMs: 0 }), { state: "pending" });
    assert.equal((await progress()).rounds, 1);
    assert.equal((await progress()).done, undefined);
    assert.equal(await markedDone(db), false);
  }
  assert.deepEqual(await backfillPages(db, { async files() { return [{ path: "ui/index.tsx", size: 1 }]; } }, { delayMs: 0 }), { state: "done" });
  assert.equal((await progress()).gaveUp, undefined);
  assert.equal(await markedDone(db), true);
  assert.equal(errors.mock.calls.some(call => /bot_pages_backfill_gave_up/.test(String(call.arguments[0]))), false);
});

test("successful reads before a drain still count toward that round", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  for (const bot of ["a", "b"]) await db.query("insert into app_bots (bot, owner, saved_at) values ($1, 'pages', $2)", [bot, saved]);
  t.mock.method(console, "error", () => {});
  const stop = new AbortController();
  assert.deepEqual(await backfillPages(db, { async files(bot) {
    if (bot === "b") stop.abort();
    return [];
  } }, { delayMs: 0, signal: stop.signal }), { state: "stopped" });
  assert.deepEqual(await backfillPages(db, { async files() { throw new Error("no such project"); } }, { delayMs: 0 }), { state: "pending" });
  const progress = JSON.parse((await db.query("select value from ops_state where key = $1", [PAGES_BACKFILL_KEY])).rows[0].value);
  assert.equal(progress.read, 1);
  assert.equal(progress.rounds, 1);
  assert.equal(progress.roundRead, 0);
});

test("a backfill finished by an older node gets the separate marker without reading bots again", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into ops_state (key, value) values ($1, $2)", [PAGES_BACKFILL_KEY, JSON.stringify({ done: saved, read: 1, pages: 1, retry: [] })]);
  assert.equal(await markedDone(db), false);
  assert.deepEqual(await backfillPages(db, { async files() { throw new Error("must not read again"); } }), { state: "done" });
  assert.equal(await markedDone(db), true);
});

test("completion and its marker commit together", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query(`create function reject_pages_done() returns trigger language plpgsql as $$
    begin
      if new.key = '${PAGES_BACKFILL_DONE_KEY}' then raise exception 'marker unavailable'; end if;
      return new;
    end $$;
    create trigger reject_pages_done before insert on ops_state for each row execute function reject_pages_done()`);
  await assert.rejects(backfillPages(db, { async files() { return []; } }), /marker unavailable/);
  const progress = JSON.parse((await db.query("select value from ops_state where key = $1", [PAGES_BACKFILL_KEY])).rows[0].value);
  assert.equal(progress.done, undefined);
  assert.equal(await markedDone(db), false);
});

test("a concurrent save is retried, not assigned the earlier snapshot's date", async t => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('pages', 'Pages')");
  await db.query("insert into app_bots (bot, owner, saved_at) values ('race', 'pages', $1)", [saved]);
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await backfillPages(db, { async files() {
    await db.query("update app_bots set saved_at = saved_at + interval '1 day' where bot = 'race'");
    return [{ path: "ui/index.tsx", size: 1 }];
  } }, { delayMs: 0 }), { state: "pending" });
  assert.equal((await db.query("select page_made_at from app_bots")).rows[0].page_made_at, null);
  assert.deepEqual(await backfillPages(db, { async files() { return []; } }, { delayMs: 0 }), { state: "done" });
});
