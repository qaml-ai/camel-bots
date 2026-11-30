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

test("control landings prefer matching picks, survive reloads without add-ons and expire after a day", async () => {
  const { pool } = await testDatabase(), db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana')");
  const starts = new TemplateStarts(db, "ab");
  const first = await starts.add("ana", "dnd", ["crits"], "control");
  await db.query("update template_starts set created_at = now() - interval '1 hour' where id = $1", [first]);
  const next = await starts.add("ana", "dnd", ["luck"], "control");
  const landed = async (id: string) => (await db.query("select landed_at is not null as landed from template_starts where id = $1", [id])).rows[0].landed;
  await starts.land("ana", "dnd", ["crits"]);
  assert.equal(await landed(first), true, "an exact match precedes a newer row");
  assert.equal(await landed(next), false);
  await starts.land("ana", "dnd", []);
  assert.equal(await landed(next), true, "a later step can omit the link's picks");
  await starts.land("ana", "dnd", ["crits"]);
  await starts.land("ana", "dnd", []);
  const count = async () => (await db.query("select count(*)::int as n from template_starts")).rows[0].n;
  assert.equal(await count(), 2);
  await db.query("update template_starts set created_at = now() - interval '25 hours'");
  await starts.land("ana", "dnd", ["crits"]);
  await starts.land("ana", "dnd", []);
  assert.equal(await count(), 3, "a fresh direct visit counts once");
});

test("reusable picks the latest made, unpublished bot for this owner and page within 24 hours", async () => {
  const { pool } = await testDatabase(), db = pool();
  const starts = new TemplateStarts(db, "on");
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  const first = await starts.add("ana", "dnd", [], "template");
  assert.equal(await starts.reusable("ana", "dnd"), null, "an assignment alone has no bot to reopen");
  await bot(db, "clatter");
  await starts.start("ana", first, null, async () => ({ bot: "clatter", templated: true }));
  assert.equal(await starts.reusable("ana", "dnd"), first);
  assert.equal(await starts.reusable("bo", "dnd"), null);
  assert.equal(await starts.reusable("ana", "voice"), null);
  await db.query("update template_starts set made_at = now() - interval '1 minute' where id = $1", [first]);
  const second = await starts.add("ana", "dnd", [], "template");
  await bot(db, "dice");
  await starts.start("ana", second, null, async () => ({ bot: "dice", templated: false }));
  assert.equal(await starts.reusable("ana", "dnd"), second, "a fallback still has an unpublished bot");
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('dice', 1, '', '{}')");
  assert.equal(await starts.reusable("ana", "dnd"), first, "skip a published bot");
  await db.query("update template_starts set created_at = now() - interval '25 hours' where id = $1", [first]);
  assert.equal(await starts.reusable("ana", "dnd"), null, "expiry uses the link's age");
  const fresh = await starts.add("ana", "dnd", [], "template");
  await starts.start("ana", fresh, null, async () => ({ bot: "clatter", templated: true }));
  await db.query("delete from app_bots where bot = 'clatter'");
  assert.equal(await starts.reusable("ana", "dnd"), null, "a deleted bot cannot be reopened");
});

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
  await db.query("update users set preferred_locale = 'pt-BR' where id = 'ana'");
  assert.equal(await starts.lead("ana", "@another hello", "clatter"), null, "another explicit bot beats the open bot");
  const answer = TEMPLATE_STARTS.dnd.answers[0];
  builder.deletedNews = builder.appNews = builder.unpublished = builder.noServer = builder.sdkNews = async () => null;
  builder.previewNews = async () => "<preview-news>\nA test\n</preview-news>";
  const both = await Promise.all([builder.lead("ana", `@clatter ${answer.message}`), builder.lead("ana", `@clatter ${answer.message}`)]);
  const delivered = both.filter(lead => lead.text?.startsWith("<template-start>"));
  assert.equal(delivered.length, 1, "the block is claimed once");
  assert.match(delivered[0].text!, /^<template-start>\n[\s\S]*<\/template-start>\n\n<preview-news>/);
  assert.match(delivered[0].text!, /Bot: clatter\nLocale: pt-BR\n/);
  assert.match(delivered[0].text!, /Reply to the user in pt-BR and translate all user-facing Discord strings .* into pt-BR/);
  assert.equal((await db.query("select answer from template_starts where id = $1", [id])).rows[0].answer, answer.id);
  assert.equal(await starts.pending("ana"), null);
  assert.equal(await starts.lead("ana", "@clatter hello"), null);

  // Subsequent non-template turns include <user-locale> for non-English users so camel-builder replies in their language.
  const followUp = await builder.lead("ana", "@clatter hello");
  assert.match(followUp.text!, /^<user-locale>\nLanguage: pt-BR\n/);

  await db.query("update users set preferred_locale = 'pt-BR' where id = 'ana'");
  const voiceNext = await starts.add("ana", "voice", [], "template");
  await starts.start("ana", voiceNext, null, async () => ({ bot: "clatter", templated: true }));
  const voiceLead = await starts.lead("ana", "hello");
  assert.ok(voiceLead);
  assert.match(voiceLead, /Locale: pt-BR/);
  assert.doesNotMatch(voiceLead, /translate all user-facing/i);

  await db.query("update users set preferred_locale = 'en' where id = 'ana'");
  const enNext = await starts.add("ana", "dnd", [], "template");
  await starts.start("ana", enNext, null, async () => ({ bot: "clatter", templated: true }));
  const enLead = await starts.lead("ana", "hello");
  assert.ok(enLead);
  assert.doesNotMatch(enLead, /Locale:|translate all/i);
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
  const at = (await db.query("select date_trunc('day', now(), 'UTC') - interval '8 days' + interval '12 hours' as at")).rows[0].at;
  await db.query(`insert into users (id, name, created_at) values ('ana', 'Ana', $1::timestamptz - interval '12 hours'),
    ('bo', 'Bo', $1::timestamptz - interval '12 days'), ('team', 'Team', $1)`, [at]);
  await bot(db, "template-bot");
  await bot(db, "control-bot", "bo");
  await bot(db, "old-control", "bo");
  await bot(db, "later-control", "bo");
  await db.query("update app_bots set created_at = $1::timestamptz - interval '1 day' where bot in ('template-bot', 'old-control')", [at]);
  await db.query("update app_bots set created_at = $1::timestamptz + interval '1 hour' where bot = 'control-bot'", [at]);
  await db.query("update app_bots set created_at = $1::timestamptz + interval '2 days' where bot = 'later-control'", [at]);
  const starts = new TemplateStarts(db, "ab");
  const a = await starts.add("ana", "dnd", [], "template"), b = await starts.add("bo", "dnd", [], "control");
  await starts.add("team", "dnd", [], "template");
  await db.query("update template_starts set created_at = $1", [at]);
  await db.query("update template_starts set bot = 'template-bot', made_at = now(), answer = 'crits', templated = true where id = $1", [a]);
  await db.query(`insert into bot_versions (bot, version, script, manifest)
    select bot, 1, '', '{}' from app_bots where bot <> 'control-bot'`);
  await db.query(`insert into discord_bindings (bot, guild, channels)
    select bot, 'guild', '{channel}' from app_bots where bot <> 'control-bot'`);
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, acted, at) values
    ('control-bot', 1, 'command', true, 1, 'test', 'ana', true, $1::timestamptz - interval '1 second'),
    ('template-bot', 1, 'command', true, 1, 'test', 'bo', true, $1),
    ('old-control', 1, 'command', true, 1, 'test', 'ana', true, $1::timestamptz + interval '1 hour'),
    ('control-bot', 1, 'schedule', true, 1, 'test', null, true, $1::timestamptz + interval '1 day'),
    ('control-bot', 1, 'message', true, 1, 'test', 'ana', false, $1::timestamptz + interval '2 days'),
    ('later-control', 1, 'command', true, 1, 'test', 'ana', true, $1::timestamptz + interval '3 days'),
    ('control-bot', 1, 'command', true, 1, 'test', 'ana', true, $1::timestamptz + interval '7 days')`, [at]);
  await db.query(`insert into voice_sessions_ended (session, bot, guild, reason, utterances, speech_seconds, ended_at) values
    ('speech', 'template-bot', 'guild', 'error', 0, 5, $1::timestamptz + interval '1 day'),
    ('same-day', 'later-control', 'guild', 'left', 0, 0, $1::timestamptz + interval '3 days 1 hour'),
    ('error', 'control-bot', 'guild', 'error', 0, 0, $1::timestamptz + interval '4 days'),
    ('credentials', 'control-bot', 'guild', 'credentials', 0, 0, $1::timestamptz + interval '5 days'),
    ('late', 'control-bot', 'guild', 'left', 1, 5, $1::timestamptz + interval '7 days')`, [at]);
  await db.query(`insert into builder_daily (owner, day, source, messages)
    select 'ana', (created_at at time zone 'utc')::date + 1, 'web', 4 from template_starts where id = $1`, [a]);
  await db.query(`insert into user_days (owner, day)
    select 'ana', (created_at at time zone 'utc')::date + n from template_starts cross join generate_series(0,1) n where id = $1`, [a]);
  const rows = await report(db, ["team"]);
  assert.deepEqual(rows.find(row => row.arm === "template"), { arm: "template", starts: 1, people: 1, new_accounts: 1,
    bots_made: 1, published: 1, in_server: 1, used_by_others_7d: 1, builder_messages_7d: 4, active_2_days: 1, answers: { crits: 1 },
    any_published: 1, any_in_server: 1, any_other_user_7d: 1, discord_active_7d: 1, discord_active_2_days: 1 });
  assert.deepEqual(rows.find(row => row.arm === "control"), { arm: "control", starts: 1, people: 1, new_accounts: 0,
    bots_made: 1, published: 0, in_server: 0, used_by_others_7d: 0, builder_messages_7d: 0, active_2_days: 0, answers: null,
    any_published: 1, any_in_server: 1, any_other_user_7d: 1, discord_active_7d: 1, discord_active_2_days: 0 });
  // Only the later bot supplied Bo's outcomes. The older bot, schedule, quiet message and failed silent calls don't count.
  await db.query("delete from app_bots where bot = 'later-control'");
  const control = async () => (await report(db, ["team"])).find(row => row.arm === "control")!;
  const remaining = await control();
  assert.deepEqual([remaining.any_published, remaining.any_in_server, remaining.any_other_user_7d, remaining.discord_active_7d, remaining.discord_active_2_days], [0, 0, 0, 0, 0]);
  // A call with utterances counts even on error. A completed call counts even without speech.
  await db.query("update voice_sessions_ended set utterances = 1 where session = 'error'");
  await db.query("update voice_sessions_ended set reason = 'left' where session = 'credentials'");
  const voice = await control();
  assert.deepEqual([voice.discord_active_7d, voice.discord_active_2_days, voice.any_other_user_7d], [1, 1, 0]);
  assert.equal((await report(db, ["team"], 30, true)).find(row => row.arm === "template")!.starts, 2);
  assert.equal((await report(db, [], 1))[0].builder_messages_7d, null);
  await db.query("delete from template_starts where id = $1", [b]);
  assert.equal((await report(db, ["team"])).find(row => row.arm === "control")!.starts, 0);
  const repeat = await starts.add("ana", "dnd", [], "template");
  await db.query("update template_starts set bot = 'template-bot', created_at = $2, made_at = $2 where id = $1", [repeat, at]);
  const repeated = (await report(db, ["team"])).find(row => row.arm === "template")!;
  assert.equal(repeated.starts, 2);
  assert.deepEqual([repeated.any_published, repeated.any_in_server, repeated.any_other_user_7d, repeated.discord_active_7d, repeated.discord_active_2_days], [1, 1, 1, 1, 1]);
});
