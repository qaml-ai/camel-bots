// Self-healing bots, phase 0 (src/ops/heal.ts; docs/operations/self-heal.md): the fixable-error classifier on the
// failures production had (the real texts, ids changed), what a captured payload keeps and leaves out, and the
// candidates `scripts/ops.ts heal --dry` lists, with why each would not be attempted, on Postgres.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { forgetEventMembers, pruneBotLogs } from "../src/ops/events.ts";
import { daily } from "../src/ops/queries.ts";
import { attempted, capturePayload, classifyFailure, healCandidates, kindKey, prunePayloads, HEAL_RULES } from "../src/ops/heal.ts";
import { healReport } from "../src/ops/heal-report.ts";
import { opsHandler } from "../src/ops/api.ts";
import type { CommandEvent, InteractionEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

/** Production's failures, by the class:kind each must get. */
const SHAPES: Array<[reason: string, error: string, expected: string]> = [
  ["wall", "Time limit exceeded: the event took over 30000 ms while ai was still running", "ai_timeout:ai_wall"],
  ["wall", "Time limit exceeded: the event took over 30000 ms while fetch, ai were still running", "ai_timeout:ai_wall"],
  ["wall", "Time limit exceeded: the event took over 30000 ms while fetch was still running", "state:wall"],
  ["wall", "Time limit exceeded: the event took over 30000 ms", "state:wall"],
  ["code", "Error: invalid message: ephemeral is only for replies to commands and interactions\n    at reply (bot.js:12:9)", "validation:ephemeral"],
  ["code", "Error: invalid message: layout[0].components[2].components[0].emoji must be a unicode emoji or <:name:id>", "validation:emoji"],
  ["code", "Error: invalid message: embeds[0].fields[3].value must be 1 to 1024 characters", "validation:invalid_message"],
  ["code", "Error: a bot makes threads in its own channels (or ones it made), not in a thread", "placement:thread_in_thread"],
  ["code", "Error: ctx.discord.fetchMessages reads the bot's own channels (and the ones it made, and threads in them)", "placement:fetch_messages"],
  ["code", "Error: this bot isn't added to channel 1546228005557370991: it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own", "placement:not_added"],
  ["code", "Error: The AI run failed: The model ended its turn without calling final_output, so the run has no output in its schema", "state:ai_output"],
  ["code", "Error: Discord POST POST /channels/1138552250978021447/messages failed: 403 (50013) Missing Permissions", "not_fixable:discord_permissions"],
  ["code", "Error: the bot's Discord app lacks the Manage Roles permission here (in this server, or this channel's permissions deny it).", "not_fixable:discord_permissions"],
  ["code", "Error: This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.", "not_fixable:ai_budget"],
  ["code", "Error: This bot has used today's AI budget ($1); it resets at midnight UTC", "not_fixable:ai_budget"],
  ["code", "Error: The AI run failed: Response incomplete: content_filter", "not_fixable:content_filter"],
  ["code", "Error: Discord POST /webhooks/1559279737451315220/:token timed out after 10000 ms", "not_fixable:discord_timeout"],
  ["code", "Error: a bot moderates and manages roles only in servers it is added to", "not_fixable:not_in_server"],
  ["code", "Error: Discord PATCH /channels/1/messages/2 failed: 502", "not_fixable:discord_5xx"],
  ["code", "Error: Discord refused it: 400 (50035) Invalid Form Body", "not_fixable:discord_4xx"],
  ["host", "v8-exec exited with signal SIGKILL", "not_fixable:host"],
  ["code", "TypeError: Cannot read properties of undefined (reading 'name')\n    at command (bot.js:40:17)", "state:exception"],
  ["code", "Error: SQLITE_ERROR: no such table: scores", "state:sql_schema"],
  ["code", "Error: no such table: feeds", "state:sql_schema"],
  ["code", "Error: no such table: welcome_pending", "state:sql_schema"],
  ["code", "Error: no such column: last_seen", "state:sql_schema"],
  ["code", "Error: table feeds has no column named last_seen", "state:sql_schema"],
  ["code", "Error: UNIQUE constraint failed: feeds.url", "state:sql"],
  ["code", "Error: near SELECT: syntax error", "state:sql"],
  ["code", "Error: SQLITE_BUSY: database is locked", "state:sql"],
  ["cpu", "CPU limit exceeded: the handler used over 1000 ms of CPU", "state:cpu"],
  ["memory", "Memory limit exceeded: the handler used over 128 MB of heap", "state:memory"],
  [null as unknown as string, null as unknown as string, "not_fixable:unknown"],
];

test("classifyFailure: production's failure shapes, each to its class and kind", () => {
  for (const [reason, error, expected] of SHAPES) assert.equal(kindKey(classifyFailure(reason, error)), expected, `${reason}: ${error}`);
});

test("attempted: only missing-schema SQL errors, not SQL failures generally", () => {
  for (const [reason, error, expected] of SHAPES.filter(([, , kind]) => kind.startsWith("state:sql"))) {
    assert.equal(attempted(classifyFailure(reason, error)), expected === "state:sql_schema", error);
  }
  assert.equal(attempted(classifyFailure("host", "Error: no such table: feeds")), false, "host failures still take priority");
  assert.equal(attempted(classifyFailure("code", 'Error: near "no such table: feeds": syntax error')), false);
});

const GUILD = "100000000000000002", CHANNEL = "200000000000000003", USER = { id: "300000000000000004", name: "ana" };

test("capturePayload keeps what the handler got, without the interaction's token, the delivery, a claim, attachment URLs or secrets", () => {
  const command: CommandEvent = {
    kind: "command", bot: "b1", guild: GUILD, channel: CHANNEL, user: USER, at: 1, name: "roll", delivery: "inbox:9",
    options: {
      sides: 20, note: "mail me at ana@example.com, key sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      file: { id: "400000000000000005", name: "map.png", url: "https://cdn.discordapp.com/attachments/1/2/map.png?ex=abc&hm=signed", contentType: "image/png", size: 2048 },
    },
    interaction: { id: "500000000000000006", token: "aW50ZXJhY3Rpb24tdG9rZW4tc2VjcmV0", ephemeral: true },
  };
  const kept = capturePayload(command) as any;
  assert.equal(kept.interaction.token, undefined);
  assert.deepEqual(kept.interaction, { id: "500000000000000006", ephemeral: true });
  assert.equal(kept.delivery, undefined);
  assert.deepEqual(kept.options.file, { id: "400000000000000005", name: "map.png", contentType: "image/png", size: 2048 });
  assert.equal(kept.options.sides, 20);
  assert.equal(kept.options.note, "mail me at [email removed], key [key removed]");
  assert.ok(!JSON.stringify(kept).includes("aW50ZXJhY3Rpb24tdG9rZW4tc2VjcmV0"));

  const message: MessageEvent = {
    kind: "message", bot: "b1", guild: GUILD, channel: CHANNEL, user: USER, at: 2,
    message: { id: "600000000000000007", content: "x".repeat(5_000), mentionsBot: true, attachments: [{ id: "7", name: "a.ogg", url: "https://cdn.discordapp.com/x.ogg?sig=1", contentType: "audio/ogg", size: 9, voice: { seconds: 3 } }] },
  };
  const keptMessage = capturePayload(message) as any;
  assert.equal(keptMessage.message.content.length, 2_001);
  assert.deepEqual(keptMessage.message.attachments, [{ id: "7", name: "a.ogg", contentType: "audio/ogg", size: 9, voice: { seconds: 3 } }]);

  const button: InteractionEvent = {
    kind: "interaction", bot: "b1", guild: GUILD, channel: CHANNEL, user: USER, at: 3, customId: "vote:yes", values: ["a", "b"], fields: { why: "because" },
    interaction: { id: "8", token: "tok" }, message: { id: "9" },
  };
  assert.deepEqual(capturePayload(button), {
    kind: "interaction", bot: "b1", guild: GUILD, channel: CHANNEL, user: USER, at: 3, customId: "vote:yes", values: ["a", "b"], fields: { why: "because" },
    interaction: { id: "8" }, message: { id: "9" },
  });

  const alarm: ScheduleEvent = { kind: "schedule", bot: "b1", name: "daily", guild: null, channel: null, user: null, at: 4, scheduledAt: 4, firedAt: 5, claim: "claim-1", data: { n: 1 } };
  assert.deepEqual(capturePayload(alarm), { kind: "schedule", bot: "b1", name: "daily", guild: null, channel: null, user: null, at: 4, scheduledAt: 4, firedAt: 5, data: { n: 1 } });

  // Too big as JSON: only what says what it was.
  const huge: CommandEvent = { ...command, options: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`o${i}`, "y".repeat(1_500)])) };
  assert.deepEqual(Object.keys(capturePayload(huge) as object), ["kind", "bot", "at", "truncated"]);
});

const { pool } = await testDatabase();
const db = pool();
after(async () => { await db.end().catch(() => {}); });

const TEAM = "300000000000000099";
/** A bot of `owner`'s, released at `live`, with failures at `version` (each [reason, error, captured?]). */
async function bot(id: string, owner: string, live: number | null, failures: Array<[string, string, boolean?]>, version = live ?? 1, options: { paused?: boolean; deleted?: boolean; touchedMinAgo?: number } = {}) {
  await db.query("insert into users (id, name) values ($1, $1) on conflict do nothing", [owner]);
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, $2, '{}')", [id, `${id}-name`]);
  if (!options.deleted) await db.query("insert into app_bots (bot, owner, paused, updated_at) values ($1, $2, $3, now() - make_interval(mins => $4))", [id, owner, options.paused ?? false, options.touchedMinAgo ?? 600]);
  for (let v = 1; v <= Math.max(version, live ?? 0); v++) await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, $2, '', '{}', now() - interval '1 day')", [id, v]);
  if (live) await db.query("insert into bot_releases (bot, version) values ($1, $2)", [id, live]);
  for (const [reason, error, captured] of failures) {
    const { rows: [event] } = await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name, at)
      values ($1, $2, 'command', false, $3, $4, 10, 'n', 'roll', now() - interval '1 hour') returning id`, [id, version, reason, error]);
    if (captured) await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload) values ($1, $2, 'command', 'roll', false, '{}')", [event.id, id]);
  }
}
const EPHEMERAL = "Error: invalid message: ephemeral is only for replies to commands and interactions";
const AI_WALL = "Time limit exceeded: the event took over 30000 ms while ai was still running";
const PERMS = (channel: string) => `Error: Discord POST POST /channels/${channel}/messages failed: 403 (50013) Missing Permissions`;

test("healCandidates: failures grouped by bot, version and kind, with payloads captured, owner idle time and why each isn't eligible", async () => {
  await bot("b-dice", "u-ana", 3, [["code", EPHEMERAL, true], ["code", EPHEMERAL, true], ["code", EPHEMERAL]]);
  await bot("b-chat", "u-bo", 2, [["wall", AI_WALL, true], ["wall", AI_WALL, true], ["wall", AI_WALL, true], ["wall", AI_WALL]]);
  // Its owner is in camel-builder now; another's failures are on a version since replaced.
  await bot("b-busy", "u-cy", 1, [["code", EPHEMERAL, true], ["code", EPHEMERAL, true]], 1, { touchedMinAgo: 5 });
  await bot("b-old", "u-di", 4, [["code", EPHEMERAL], ["code", EPHEMERAL]], 3);
  // Code can't fix these, and these aren't attempted yet.
  await bot("b-perm", "u-ed", 1, [["code", PERMS("1138552250978021447")], ["code", PERMS("1138552250978021448")], ["code", PERMS("1138552250978021447")]]);
  await bot("b-thread", "u-fa", 1, [["code", "Error: a bot makes threads in its own channels (or ones it made), not in a thread"], ["code", "Error: a bot makes threads in its own channels (or ones it made), not in a thread"]]);
  // Ruled out by who or what it is: the team's, paused, deleted, flagged, a breaker, an owner refused by the provider.
  await bot("b-team", TEAM, 1, [["code", EPHEMERAL], ["code", EPHEMERAL]]);
  await bot("b-paused", "u-gi", 1, [["code", EPHEMERAL], ["code", EPHEMERAL]], 1, { paused: true });
  await bot("b-gone", "u-ha", null, [["code", EPHEMERAL], ["code", EPHEMERAL]], 1, { deleted: true });
  await bot("b-risky", "u-io", 1, [["code", EPHEMERAL], ["code", EPHEMERAL]]);
  await db.query("insert into bot_insights (bot, status, risk, risk_reasons) values ('b-risky', 'done', 'review', '{spam}')");
  await bot("b-nuke", "u-jo", 1, [["code", EPHEMERAL], ["code", EPHEMERAL]]);
  await db.query("insert into moderation_breakers (bot, kind, count, max, guild, tripped_at, until) values ('b-nuke', 'members', 21, 20, $1, now() - interval '2 days', now() - interval '1 day')", [GUILD]);
  await bot("b-refused", "u-ki", 1, [["code", EPHEMERAL], ["code", EPHEMERAL]]);
  await db.query("insert into ops_events (kind, subject, detail) values ('builder_turn_error', 'u-ki', '{\"refusal\": true}')");
  await bot("b-once", "u-lu", 1, [["code", EPHEMERAL]]);
  // Older than the window: not listed.
  await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at) values ('b-dice', 3, 'command', false, 'code', $1, 1, 'n', now() - interval '4 days')`, [EPHEMERAL]);

  const { candidates, payloads } = await healCandidates(db, 3 * 86_400, [TEAM]);
  const by = Object.fromEntries(candidates.map(candidate => [`${candidate.bot} ${candidate.kind}`, candidate]));
  assert.deepEqual(candidates.filter(candidate => candidate.eligible).map(candidate => [candidate.bot, candidate.kind, candidate.count, candidate.captured]), [
    ["b-chat", "ai_timeout:ai_wall", 4, 3],
    ["b-dice", "validation:ephemeral", 3, 2],
  ]);
  const why = (key: string) => by[key].reasons;
  assert.deepEqual(why("b-busy validation:ephemeral"), [`owner active 5 min ago (< ${HEAL_RULES.idleMin})`]);
  assert.deepEqual(why("b-old validation:ephemeral"), ["failed on v3, live is v4"]);
  assert.deepEqual(why("b-perm not_fixable:discord_permissions"), ["not fixable by code"]);
  assert.equal(by["b-perm not_fixable:discord_permissions"].count, 3, "two channels' texts, one kind");
  assert.deepEqual(why("b-thread placement:thread_in_thread"), ["placement: not attempted yet"]);
  assert.deepEqual(why("b-team validation:ephemeral"), ["team bot"]);
  assert.deepEqual(why("b-paused validation:ephemeral"), ["paused"]);
  assert.deepEqual(why("b-gone validation:ephemeral"), ["bot deleted", "not released"]);
  assert.deepEqual(why("b-risky validation:ephemeral"), ["abuse flag (bot_insights)"]);
  assert.deepEqual(why("b-nuke validation:ephemeral"), [`moderation breaker in ${HEAL_RULES.breakerDays} d`]);
  assert.deepEqual(why("b-refused validation:ephemeral"), ["owner had builder refusals"]);
  assert.deepEqual(why("b-once validation:ephemeral"), ["1 failure (< 2)"]);
  assert.equal(by["b-dice validation:ephemeral"].ownerIdleMin, 600);
  assert.equal(by["b-dice validation:ephemeral"].eventIds.length, 3);
  assert.deepEqual(payloads, { failed: 7, sampled: 0 });

  // The operator API answers the same, with the team from its config; the CLI's text from it (shown in the PR).
  const handler = opsHandler({ db, token: "t".repeat(40), operator: tokenOperator("t".repeat(40)), team: [TEAM] });
  const response = await handler(new Request("http://x/ops/heal?since=3d", { headers: { authorization: `Bearer ${"t".repeat(40)}` } }));
  const body = await response!.json() as any;
  assert.deepEqual(body.candidates.map((candidate: any) => candidate.bot), candidates.map(candidate => candidate.bot));
  const report = healReport(body);
  if (process.env.HEAL_REPORT) console.log(report);
  assert.match(report, /^Self-healing candidates since .* \(dry run: nothing is attempted\)\. 2 eligible of 13\./);
  assert.match(report, /@b-chat-name +2 +ai_timeout:ai_wall +4 +3\/4 +10h +YES/);
  assert.match(report, /Failures by class: ai_timeout 4, validation 20, not_fixable 3, placement 2/);
});

test("healCandidates: dashboard review alone is allowed; abuse reasons still exclude", async () => {
  const reasons = ["mass_damage", "fake_accounts", "steals_logins", "spam", "harassment", "scam", "adult", "hidden_instructions", "model_refused", "none"];
  for (const reason of reasons) {
    const id = `b-review-${reason}`;
    await bot(id, `u-review-${reason}`, 1, [["code", EPHEMERAL], ["code", EPHEMERAL]]);
    await db.query("insert into bot_insights (bot, status, risk, risk_reasons) values ($1, $2, 'review', $3)",
      [id, reason === "model_refused" ? "refused" : "done", reason === "none" ? [] : [reason]]);
  }
  const { candidates } = await healCandidates(db, 86_400);
  for (const reason of reasons) {
    const found = candidates.find(candidate => candidate.bot === `b-review-${reason}`)!;
    assert.deepEqual(found.reasons, reasons.indexOf(reason) < 6 ? ["abuse flag (bot_insights)"] : [], reason);
  }
});

test("healCandidates: missing-schema and other SQL failures on one bot stay separate", async () => {
  await bot("b-schema", "u-schema", 1, [
    ["code", "Error: no such table: feeds", true], ["code", "Error: no such table: feeds", true],
    ["code", "Error: UNIQUE constraint failed: feeds.url"], ["code", "Error: UNIQUE constraint failed: feeds.url"],
  ]);
  const { candidates } = await healCandidates(db, 86_400);
  const sql = candidates.filter(candidate => candidate.bot === "b-schema");
  assert.deepEqual(sql.map(candidate => [candidate.kind, candidate.eligible, candidate.count]), [["state:sql_schema", true, 2], ["state:sql", false, 2]]);
});

test("prunePayloads drops payloads past 3 days, and a successful message's (or custom status's) past a day", async () => {
  await db.query(`insert into bot_event_payloads (event_id, bot, kind, ok, payload, at) values
    (-1, 'b-x', 'message', false, '{}', now() - interval '4 days'), (-2, 'b-x', 'message', false, '{}', now() - interval '2 days'),
    (-3, 'b-x', 'message', true, '{}', now() - interval '25 hours'), (-4, 'b-x', 'messageEdited', true, '{}', now() - interval '25 hours'),
    (-5, 'b-x', 'message', true, '{}', now() - interval '1 hour'), (-6, 'b-x', 'command', true, '{}', now() - interval '2 days'),
    (-7, 'b-x', 'presence', true, '{}', now() - interval '25 hours')`);
  await prunePayloads(db);
  assert.deepEqual((await db.query("select event_id from bot_event_payloads where bot = 'b-x' order by event_id desc")).rows.map(row => Number(row.event_id)), [-2, -5, -6]);
});

test("pruneBotLogs drops bot logs past 7 days", async () => {
  await db.query("insert into bot_logs (bot, event_id, level, message, at) values ('b-logs', 0, 'log', 'old', now() - interval '8 days'), ('b-logs', 0, 'log', 'new', now() - interval '6 days')");
  await pruneBotLogs(db);
  assert.deepEqual((await db.query("select message from bot_logs where bot = 'b-logs'")).rows.map(row => row.message), ["new"]);
});

test("forgetEventMembers clears who bot events were for past 30 days, in batches, once", async () => {
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, name, user_id, user_name, channel, at) values
    ('b-members', 1, 'command', true, 1, 'n', 'old-1', 'u1', 'ann', 'c1', now() - interval '31 days'),
    ('b-members', 1, 'message', true, 1, 'n', 'old-2', 'u2', 'bob', 'c1', now() - interval '33 days'),
    ('b-members', 1, 'button', false, 1, 'n', 'old-3', 'u3', null, 'c1', now() - interval '36 days'),
    ('b-members', 1, 'schedule', true, 1, 'n', 'old-none', null, null, null, now() - interval '34 days'),
    ('b-members', 1, 'command', true, 1, 'n', 'past-window', 'u4', 'dee', 'c1', now() - interval '60 days'),
    ('b-members', 1, 'command', true, 1, 'n', 'new', 'u1', 'ann', 'c1', now() - interval '29 days')`);
  const members = async () => (await db.query("select name, user_id, user_name, channel from bot_events where bot = 'b-members' and name is not null order by name")).rows;
  // Two a statement: three rows take two statements. A run looks a week past the 30 days, not further.
  assert.equal(await forgetEventMembers(db, { batch: 2 }), 3);
  assert.deepEqual((await members()).map(row => [row.name, row.user_id, row.user_name]), [
    ["new", "u1", "ann"], ["old-1", null, null], ["old-2", null, null], ["old-3", null, null], ["old-none", null, null], ["past-window", "u4", "dee"],
  ]);
  // The rest of each row stays, for the usage figures.
  assert.deepEqual((await members()).map(row => row.channel), ["c1", "c1", "c1", "c1", null, "c1"]);
  assert.equal(await forgetEventMembers(db), 0);
  // After a long outage: a run with a longer look back.
  assert.equal(await forgetEventMembers(db, { lookbackDays: 40 }), 1);
  assert.equal((await members()).find(row => row.name === "past-window")!.user_id, null);
  // Many at one time, two a statement: each statement goes on from the last one's time, and none is missed.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, user_name, at)
    select 'b-members', 1, 'command', true, 1, 'n', 'u' || i, 'p' || i, date_trunc('second', now() - interval '35 days') + (i / 3) * interval '1 second'
    from generate_series(1, 7) i`);
  // Stops at maxBatches; the next run takes the rest.
  assert.equal(await forgetEventMembers(db, { batch: 2, maxBatches: 1 }), 2);
  assert.equal(await forgetEventMembers(db, { batch: 2 }), 5);
  assert.equal((await db.query("select count(*)::int as n from bot_events where bot = 'b-members' and user_id is not null")).rows[0].n, 1);
});

test("daily: people reached counts only the days members are kept, and events without a member count no one", async () => {
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, user_id, user_name, acted, at) values
    ('b-reach', 1, 'command', true, 1, 'n', 'u1', 'ann', true, now()), ('b-reach', 1, 'command', true, 1, 'n', null, null, true, now()),
    ('b-reach', 1, 'command', true, 1, 'n', null, null, true, now() - interval '100 days')`);
  const days = await daily(db, [], 120);
  assert.equal(days.at(-1)!.people_reached, 1);
  assert.equal(days.at(-1)!.events >= 2, true);
  assert.equal(days[0].people_reached, null);
  assert.equal(days.filter(day => day.people_reached === null).length, 120 - 30);
});
