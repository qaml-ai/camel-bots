// Database tests are run by the operator with the rest of the PostgreSQL suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TemplateStarts } from "../src/api/template-starts.ts";
import { TEMPLATE_STARTS } from "../src/shared/template-starts.ts";
import { Builder } from "../src/api/builder.ts";
import { templateStarts as report } from "../src/ops/queries.ts";
import { testDatabase } from "./storage-helpers.ts";
import type { Db } from "../src/db.ts";

async function bot(db: Db, id: string, owner = "ana") {
  await db.query("insert into discord_bots (bot, name) values ($1, $1)", [id]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, owner]);
}

test("template starts: ownership, expiry, claims, failure, deletion and the lead block", async () => {
  const { pool } = await testDatabase(), db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  const starts = new TemplateStarts(db, "on");
  const id = await starts.add("ana", "dnd", ["crits"], "template");
  assert.match(id, /^[A-Za-z0-9_-]{32}$/);
  await assert.rejects(starts.get("bo", id), { status: 404 });
  await assert.rejects(starts.start("bo", id, null, async () => { throw new Error("must not make"); }), { status: 404 });
  const control = await starts.add("ana", "dnd", [], "control");
  await assert.rejects(starts.start("ana", control, null, async () => { throw new Error("must not make"); }), { status: 404 });
  await starts.land("ana", "dnd", []);
  assert.equal((await db.query("select count(*)::int as n from template_starts where arm = 'control'")).rows[0].n, 1);
  assert.ok((await db.query("select landed_at from template_starts where id = $1", [control])).rows[0].landed_at);
  const expired = await starts.add("ana", "dnd", [], "template");
  await db.query("update template_starts set created_at = now() - interval '25 hours' where id = $1", [expired]);
  await assert.rejects(starts.get("ana", expired), { status: 404 });
  await assert.rejects(starts.start("ana", expired, null, async () => { throw new Error("must not make"); }), { status: 404 });

  let entered!: () => void, finish!: () => void;
  const begun = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  let made = 0;
  const first = starts.start("ana", id, "Add my house rule.", async () => {
    made++;
    entered();
    await held;
    await bot(db, "clatter");
    return { bot: "clatter", templated: true };
  });
  await begun;
  await assert.rejects(starts.start("ana", id, null, async () => { throw new Error("must not make"); }), { status: 409, code: "start_starting" });
  finish();
  assert.deepEqual(await first, { bot: "clatter", templated: true, created: true });
  assert.deepEqual(await starts.start("ana", id, null, async () => { throw new Error("must not make"); }), { bot: "clatter", templated: true, created: false });
  assert.equal(made, 1);
  const shown = await starts.pending("ana");
  assert.match(shown?.madeAt ?? "", /^\d{4}-\d{2}-\d{2}T/, "it says when its bot was made");
  const pending = { id, bot: "clatter", slug: "dnd", picks: ["crits"], madeAt: shown!.madeAt };
  assert.deepEqual(shown, pending);
  const builder = new Builder({ db, bots: null as never, auth: null as never, credits: null as never,
    camelRun: { url: "https://camelrun.test", apiKey: "test" }, publicUrl: "https://bots.test" });
  assert.deepEqual((await builder.state("ana")).templateStart, pending);
  await db.query("update template_starts set made_at = now() - interval '25 hours' where id = $1", [id]);
  assert.equal(await starts.pending("ana"), null, "old cards expire");
  assert.equal((await builder.state("ana")).templateStart, null);
  await db.query("update template_starts set made_at = now() where id = $1", [id]);
  await db.query("insert into builder_agents (owner, agent, setup, open_bot) values ('ana', 'agent', 'test', 'clatter')");
  assert.equal(await starts.lead("ana", "@another hello", "clatter"), null, "another explicit bot beats the open bot");
  const answer = TEMPLATE_STARTS.dnd.answers[0];
  builder.deletedNews = builder.appNews = builder.unpublished = builder.noServer = builder.sdkNews = async () => null;
  builder.previewNews = async () => "<preview-news>\nA test\n</preview-news>";
  const both = await Promise.all([builder.lead("ana", `@clatter ${answer.message}`), builder.lead("ana", `@clatter ${answer.message}`)]);
  const delivered = both.filter(lead => lead.text?.startsWith("<template-start>"));
  assert.equal(delivered.length, 1, "the block is claimed once");
  assert.match(delivered[0].text!, /^<template-start>\n[\s\S]*<\/template-start>\n\n<preview-news>/);
  assert.equal((await db.query("select answer from template_starts where id = $1", [id])).rows[0].answer, answer.id);
  assert.equal(await starts.pending("ana"), null);
  assert.equal(await starts.lead("ana", "@clatter hello"), null);

  for (const [words, answer] of [["Add my house rule.", "picked"], ["something else", "typed"]]) {
    const next = await starts.add("ana", "dnd", ["crits"], "template");
    await starts.start("ana", next, "Add my house rule.", async () => ({ bot: "clatter", templated: true }));
    assert.ok(await starts.lead("ana", words), "the open bot works without a mention");
    assert.equal((await db.query("select answer from template_starts where id = $1", [next])).rows[0].answer, answer);
  }
  const overlap = await starts.add("ana", "dnd", ["crits"], "template");
  await starts.start("ana", overlap, answer.message, async () => ({ bot: "clatter", templated: true }));
  await starts.lead("ana", `@clatter ${answer.message}`);
  assert.equal((await db.query("select answer from template_starts where id = $1", [overlap])).rows[0].answer, answer.id);
  const failed = await starts.add("ana", "dnd", [], "template");
  await assert.rejects(starts.start("ana", failed, null, async () => { throw new Error("creation failed"); }), /creation failed/);
  assert.equal((await db.query("select claimed_at from template_starts where id = $1", [failed])).rows[0].claimed_at, null);
  await starts.start("ana", failed, null, async () => ({ bot: "clatter", templated: false }));
  assert.equal(await starts.pending("ana"), null, "fallback bots have no ready card");
  await db.query("delete from app_bots where bot = 'clatter'");
  assert.equal((await starts.get("ana", id)).bot, null);
  await assert.rejects(starts.start("ana", id, null, async () => { throw new Error("must not remake"); }), { status: 410, code: "start_used" });
});

test("ops template_starts measures each arm, zeros, UTC activity, visible other uses and the answer", async () => {
  const { pool } = await testDatabase(), db = pool();
  await db.query(`insert into users (id, name, created_at) values ('ana', 'Ana', now() - interval '8 days 12 hours'),
    ('bo', 'Bo', now() - interval '20 days'), ('team', 'Team', now() - interval '8 days')`);
  await bot(db, "template-bot");
  await bot(db, "control-bot", "bo");
  await bot(db, "old-control", "bo");
  await db.query("update app_bots set created_at = now() - interval '8 days' + interval '1 hour' where bot in ('template-bot', 'control-bot')");
  await db.query("update app_bots set created_at = now() - interval '9 days' where bot = 'old-control'");
  const starts = new TemplateStarts(db, "ab");
  const a = await starts.add("ana", "dnd", [], "template"), b = await starts.add("bo", "dnd", [], "control");
  await starts.add("team", "dnd", [], "template");
  await db.query("update template_starts set created_at = now() - interval '8 days'");
  await db.query("update template_starts set bot = 'template-bot', made_at = now(), answer = 'crits', templated = true where id = $1", [a]);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('template-bot', 1, '', '{}'), ('control-bot', 1, '', '{}')");
  await db.query("insert into discord_bindings (bot, guild, channels) values ('template-bot', 'guild', '{channel}')");
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, at) values
    ('template-bot', 1, 'command', true, 1, 'test', 'bo', true, now() - interval '7 days'),
    ('control-bot', 1, 'command', true, 1, 'test', 'bo', true, now() - interval '7 days'),
    ('control-bot', 1, 'message', true, 1, 'test', 'ana', false, now() - interval '7 days'),
    ('control-bot', 1, 'command', true, 1, 'test', 'ana', true, now())`);
  await db.query(`insert into builder_daily (owner, day, source, messages)
    select 'ana', (created_at at time zone 'utc')::date + 1, 'web', 4 from template_starts where id = $1`, [a]);
  await db.query(`insert into user_days (owner, day)
    select 'ana', (created_at at time zone 'utc')::date + n from template_starts cross join generate_series(0,1) n where id = $1`, [a]);
  const rows = await report(db, ["team"]);
  assert.deepEqual(rows.find(row => row.arm === "template"), { arm: "template", starts: 1, people: 1, new_accounts: 1,
    bots_made: 1, published: 1, in_server: 1, used_by_others_7d: 1, builder_messages_7d: 4, active_2_days: 1, answers: { crits: 1 } });
  assert.deepEqual(rows.find(row => row.arm === "control"), { arm: "control", starts: 1, people: 1, new_accounts: 0,
    bots_made: 1, published: 1, in_server: 0, used_by_others_7d: 0, builder_messages_7d: 0, active_2_days: 0, answers: null });
  assert.equal((await report(db, ["team"], 30, true)).find(row => row.arm === "template")!.starts, 2);
  assert.equal((await report(db, [], 1))[0].builder_messages_7d, null);
  await db.query("delete from template_starts where id = $1", [b]);
  assert.equal((await report(db, ["team"])).find(row => row.arm === "control")!.starts, 0);
});
