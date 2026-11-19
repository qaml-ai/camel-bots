import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { escapeMarkdown } from "../src/discord/index.ts";
import { escapeHtml } from "../src/api/http.ts";
import type { DiscordRest } from "../src/discord/rest.ts";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import { OwnerNotices, templateUpdateNotice, type TemplateUpdateNoticeKind } from "../src/ops/owner-notices.ts";
import { readChangelog, type ChangelogEntry } from "../src/templates/changelog.ts";
import { autoUpdatesFromEnv, autoUpdatesBatchFromEnv, templateUpdatesOrOff } from "../src/templates/update.ts";
import { TemplateUpdatesSweep, TEMPLATE_UPDATES_ACTOR } from "../src/templates/update-sweep.ts";
import { Ownership } from "../src/storage/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const publicUrl = "https://bots.example";
const fixes: ChangelogEntry[] = [
  { version: 2, kind: "normal", summary: "Keep conversations tidy.", files: ["lib/core/panel.ts"], data: false },
  { version: 3, kind: "safety", summary: "Check who can change settings.", files: ["lib/core/panel.ts"], data: false },
];
const sum = "Check who can change settings. Keep conversations tidy.";
const words: Record<TemplateUpdateNoticeKind, string> = {
  applied: `We updated your bot @tea_bot with a safety fix. ${sum} We only changed parts of the bot you hadn't edited, checked the new version, and it is live now (version 8). If anything looks wrong, ask camel-builder to “undo the update on @tea_bot” and it goes back to version 7.`,
  blocked: `There is a safety fix for your bot @tea_bot. ${sum} We didn't apply it, because you've changed a.ts, b.ts, c.ts and 2 more. We never overwrite your edits. Ask camel-builder to “update @tea_bot” to see exactly what changes and merge it with your edits.`,
  held: `There is a safety fix for your bot @tea_bot. ${sum} It comes with other updates, so we didn't apply it by ourselves. Ask camel-builder to “update @tea_bot” to see everything that changes and say yes.`,
  "manifest-changed": `There is a safety fix for your bot @tea_bot. ${sum} It changes what the bot is allowed to do, so we didn't apply it by ourselves. Ask camel-builder to “update @tea_bot” to see everything that changes and say yes.`,
  "draft-waiting": `There is a safety fix for your bot @tea_bot. ${sum} Your bot has work in progress (changes you haven't published, or camel-builder has it open), so we haven't touched anything. Once that's done we'll apply it, or ask camel-builder to “update @tea_bot”.`,
  failed: "We tried to update your bot @tea_bot with a safety fix, but the new version didn't pass our checks, so we left your bot exactly as it was. It keeps working as before. We've noted what went wrong and will look into it.",
  "too-big": `There is a safety fix for your bot @tea_bot. ${sum} With it, the bot would be too big to run, so it's waiting. Ask camel-builder to drop a module you don't use, then “update @tea_bot”.`,
};
const subjects: Record<TemplateUpdateNoticeKind, string> = {
  applied: "@tea_bot got a safety fix", blocked: "A safety fix is waiting for @tea_bot", held: "A safety fix is waiting for @tea_bot",
  "manifest-changed": "A safety fix is waiting for @tea_bot",
  "draft-waiting": "A safety fix is ready for @tea_bot", failed: "We couldn't update @tea_bot", "too-big": "A safety fix is waiting for @tea_bot",
};

test("each template notice uses the owner's words, safety summaries first, the bot page and the existing opt-out", () => {
  for (const kind of Object.keys(words) as TemplateUpdateNoticeKind[]) {
    const notice = templateUpdateNotice({ kind, bot: "b1", botName: "tea_bot", fixes,
      files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"], from: 7, to: 8 }, publicUrl);
    assert.equal(notice.subject, subjects[kind]);
    assert.equal(notice.text, `${escapeMarkdown(words[kind])}\n\nOpen bot: ${publicUrl}/bots/b1\n\nTo stop these messages, open ${publicUrl}, click your avatar, and turn off "Tell me when a bot has a problem".`);
    assert.ok(notice.html.includes(escapeHtml(words[kind])), kind);
    assert.match(notice.html, /href="https:\/\/bots.example\/bots\/b1"/);
    assert.match(notice.html, />Open bot</);
  }
});

async function rig(t: TestContext) {
  const { pool } = await testDatabase();
  const db = pool();
  const ownership = new Ownership(db, { node: "template-notices" });
  await ownership.start();
  t.after(() => ownership.stop());
  const dms: Array<{ path: string; body: any }> = [], mail: OutgoingMail[] = [];
  let failDm = false;
  const rest = { post: async (path: string, options: { body: any }) => {
    if (path === "/users/@me/channels") return { id: `dm-${options.body.recipient_id}` };
    dms.push({ path, body: options.body });
    if (failDm) throw new Error("DM unavailable");
    return { id: "message" };
  } } as unknown as DiscordRest;
  const notices = new OwnerNotices({ db, ownership, rest, publicUrl, send: true,
    mail: { from: "camel@example.com", mailer: { send: async message => { mail.push(message); } } } });
  let next = 0;
  async function row(status = "applied", input: { owner?: string; bot?: string; mode?: string; reasonCode?: string; fixes?: number[]; age?: number } = {}) {
    const owner = input.owner ?? `owner-${++next}`, bot = input.bot ?? `bot-${++next}`;
    await db.query("insert into users (id, name, email) values ($1, $1, $2) on conflict do nothing", [owner, `${owner}@example.com`]);
    await db.query("insert into discord_bots (bot, name) values ($1, $1) on conflict do nothing", [bot]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2) on conflict do nothing", [bot, owner]);
    const { rows: [update] } = await db.query(`insert into template_updates
      (bot, owner, mode, status, from_version, to_version, from_templates, to_templates, fixes, files, reason, detail, created_at)
      values ($1,$2,$3,$4,7,8,1,4,$5,'{lib/core/panel.ts}',$6,$7,now() - make_interval(days => $8)) returning *`,
    [bot, owner, input.mode ?? "auto", status, input.fixes ?? [4], `Decision ${++next}`,
      JSON.stringify({ reasonCode: input.reasonCode ?? status, edited: ["lib/core/panel.ts"] }), input.age ?? 0]);
    return update;
  }
  const read = async (id: string) => (await db.query("select * from template_updates where id = $1", [id])).rows[0];
  return { db, notices, dms, mail, row, read, failDm: () => { failDm = true; } };
}

test("the owner-notices round delivers each automatic kind once, using changelog summaries", async t => {
  const w = await rig(t);
  const rows = [await w.row(), await w.row("blocked"), await w.row("failed"),
    await w.row("held", { reasonCode: "normal_fix", fixes: [2, 3] }),
    await w.row("held", { reasonCode: "manifest_changed" }), await w.row("skipped", { reasonCode: "draft_in_progress" })];
  assert.equal((await w.notices.run())?.sent, 12);
  assert.equal(w.dms.length, 6);
  assert.equal(w.mail.length, 6);
  const safety = readChangelog().entries.find(fix => fix.version === 4)!;
  assert.ok(w.mail[0].text.includes(escapeMarkdown(safety.summary)));
  assert.ok(w.mail[3].text.includes("It comes with other updates"));
  assert.ok(w.mail[4].text.includes("It changes what the bot is allowed to do"));
  const firstDates = [];
  for (const row of rows) {
    const stored = await w.read(row.id);
    assert.ok(stored.notified_at);
    firstDates.push(stored.notified_at.getTime());
    assert.equal(stored.notice, "dm: sent, email: sent");
    const { rows: deliveries } = await w.db.query("select kind, incident from permission_notices where bot = $1", [row.bot]);
    assert.deepEqual(deliveries, [{ kind: "template_update", incident: row.id }, { kind: "template_update", incident: row.id }]);
  }
  await w.notices.run();
  assert.equal(w.dms.length, 6);
  assert.deepEqual(await Promise.all(rows.map(async row => (await w.read(row.id)).notified_at.getTime())), firstDates);
});

test("an opted-out owner has a completed skipped attempt, and failures are recorded without a second try", async t => {
  const w = await rig(t);
  const out = await w.row();
  await w.db.query("update users set notify_offline = false where id = $1", [out.owner]);
  assert.equal(await w.notices.deliverTemplateUpdates(), 0);
  assert.equal(w.dms.length, 0);
  assert.equal(w.mail.length, 0);
  assert.ok((await w.read(out.id)).notified_at);
  assert.match((await w.read(out.id)).notice, /skipped \(opted out\)/);
  await w.db.query("update users set notify_offline = true where id = $1", [out.owner]);
  const failed = await w.row();
  w.failDm();
  assert.equal(await w.notices.deliverTemplateUpdates(), 1);
  assert.match((await w.read(failed.id)).notice, /dm: failed \(DM unavailable\), email: sent/);
  await w.notices.deliverTemplateUpdates();
  assert.equal(w.dms.length, 1);
});

test("quiet hours reserve one bot per owner, including other problem ledgers", async t => {
  const w = await rig(t);
  const first = await w.row(), second = await w.row("blocked", { owner: first.owner });
  assert.equal(await w.notices.deliverTemplateUpdates(), 2);
  assert.ok((await w.read(first.id)).notified_at);
  assert.equal((await w.read(second.id)).notified_at, null);
  await w.db.query("update permission_notices set at = now() - interval '7 hours'");
  assert.equal(await w.notices.deliverTemplateUpdates(), 2);
  assert.ok((await w.read(second.id)).notified_at);
  const other = await w.row();
  await w.db.query("insert into placement_notices (bot, user_id, kind, via, result) values ($1,$2,'no_channel','dm','sent')", [other.bot, other.owner]);
  assert.equal(await w.notices.deliverTemplateUpdates(), 0);
  assert.equal((await w.read(other.id)).notified_at, null);
});

for (const result of ["sent", "skipped"] as const) for (const sameBot of [true, false]) {
  test(`a ${result} template notice at 10:00 allows missing permissions at 11:00 for ${sameBot ? "the same bot" : "another bot of that owner"}`, async t => {
    const w = await rig(t);
    const update = await w.row();
    if (result === "skipped") await w.db.query("update users set notify_offline = false where id = $1", [update.owner]);
    assert.equal(await w.notices.deliverTemplateUpdates(), result === "sent" ? 2 : 0);
    assert.deepEqual((await w.db.query("select result from permission_notices where bot = $1", [update.bot])).rows,
      [{ result }, { result }]);
    // The template notice was at 10:00; the problem notice is due one hour later, within the quiet window.
    await w.db.query("update permission_notices set at = now() - interval '1 hour'");
    await w.db.query("update users set notify_offline = true where id = $1", [update.owner]);
    const bot = sameBot ? update.bot : `${update.bot}-problem`, channel = "200000000000000077";
    if (!sameBot) {
      await w.db.query("insert into discord_bots (bot, name) values ($1, $1)", [bot]);
      await w.db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, update.owner]);
    }
    for (const minutes of [15, 9, 3]) {
      await w.db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, channel, at)
        values ($1, 1, 'message', false, 'code', $2, 5, 'n', $3, now() - make_interval(mins => $4))`,
      [bot, `Error: Discord POST /channels/${channel}/messages failed: 403 (50013) Missing Permissions`, channel, minutes]);
    }
    assert.equal(await w.notices.deliverPermissions(), 2);
    assert.match(w.dms.at(-1)!.body.content, /Missing Permissions/);
    assert.equal(await w.notices.deliverPermissions(), 0, "problem notices still respect quiet hours");
    const waiting = await w.row("applied", { owner: update.owner });
    assert.equal(await w.notices.deliverTemplateUpdates(), 0, "template notices wait on a problem notice");
    assert.equal((await w.read(waiting.id)).notified_at, null);
  });
}

test("held data fixes are marked notified without a DM, email or delivery claim, even with safety fixes", async t => {
  const w = await rig(t);
  const rows = [await w.row("held", { reasonCode: "manual_data" }),
    await w.row("held", { reasonCode: "manual_data", fixes: [2, 3] })];
  assert.equal(await w.notices.deliverTemplateUpdates(), 0);
  for (const row of rows) {
    assert.ok((await w.read(row.id)).notified_at);
    assert.equal((await w.read(row.id)).notice, null);
  }
  assert.equal(w.dms.length, 0);
  assert.equal(w.mail.length, 0);
  assert.equal((await w.db.query("select count(*)::int as n from permission_notices")).rows[0].n, 0);
});

test("a block with only normal fixes is silent; a block including a safety fix tells the owner", async t => {
  const w = await rig(t);
  const normal = await w.row("blocked", { fixes: [3] });
  const safety = await w.row("blocked", { fixes: [2, 3] });
  assert.equal(await w.notices.deliverTemplateUpdates(), 2);
  assert.ok((await w.read(normal.id)).notified_at);
  assert.equal((await w.read(normal.id)).notice, null);
  assert.equal((await w.db.query("select count(*)::int as n from permission_notices where bot = $1", [normal.bot])).rows[0].n, 0);
  assert.equal((await w.read(safety.id)).notice, "dm: sent, email: sent");
  assert.equal(w.dms.length, 1);
  assert.equal(w.mail.length, 1);
  assert.match(w.mail[0].text!, /We never overwrite your edits/);
});

test("an update held as too big tells the owner only with a safety fix, in its own words, never that checks failed", async t => {
  const w = await rig(t);
  const normal = await w.row("held", { reasonCode: "too_big", fixes: [3] });
  const safety = await w.row("held", { reasonCode: "too_big", fixes: [2, 3] });
  assert.equal(await w.notices.deliverTemplateUpdates(), 2);
  assert.ok((await w.read(normal.id)).notified_at);
  assert.equal((await w.read(normal.id)).notice, null);
  assert.equal((await w.read(safety.id)).notice, "dm: sent, email: sent");
  assert.equal(w.mail.length, 1);
  assert.match(w.mail[0].text!, /With it, the bot would be too big to run, so it's waiting\. Ask camel-builder to drop a module you don't use, then “update /);
  assert.doesNotMatch(w.mail[0].text!, /didn't pass our checks|look into it/);
  // A row held for forms says so (its detail's limit, update.ts).
  const forms = templateUpdateNotice({ kind: "too-big", bot: "b1", botName: "tea_bot", fixes, files: [], from: 7, to: 8, limit: "forms" }, publicUrl);
  assert.match(forms.text, /With it, the bot would have more forms than a bot can have, so it's waiting\./);
});

test("one round tries at most ten template notices and leaves the rest pending", async t => {
  const w = await rig(t);
  const rows = await Promise.all(Array.from({ length: 12 }, () => w.row()));
  assert.equal((await w.notices.run())?.sent, 20);
  assert.equal((await w.db.query("select count(*)::int as n from template_updates where notified_at is not null")).rows[0].n, 10);
  assert.equal((await w.notices.run())?.sent, 4);
  for (const row of rows) assert.ok((await w.read(row.id)).notified_at);
});

test("on-request decisions, stale rows and other kinds are marked silently; only the first draft wait is told", async t => {
  const w = await rig(t);
  const silent = [await w.row("applied", { mode: "request" }), await w.row("blocked", { mode: "request" }),
    await w.row("held", { reasonCode: "normal_fix", fixes: [3] }),
    await w.row("skipped", { reasonCode: "changed_meanwhile" }), await w.row("undone"), await w.row("applied", { age: 4 })];
  const first = await w.row("skipped", { reasonCode: "draft_in_progress" });
  assert.equal(await w.notices.deliverTemplateUpdates(), 2);
  for (const row of silent) {
    assert.ok((await w.read(row.id)).notified_at);
    assert.equal((await w.read(row.id)).notice, null);
  }
  // Repeated skips now update the one row for this target, keeping its first notice result.
  await w.db.query("update template_updates set reason = 'Still waiting', detail = detail || '{\"reasonCode\":\"draft_in_progress\"}'::jsonb where id = $1", [first.id]);
  assert.equal(await w.notices.deliverTemplateUpdates(), 0);
  assert.ok((await w.read(first.id)).notified_at);
  assert.equal(w.dms.length, 1);
  assert.equal(w.mail.length, 1);
});

test("only on enables automatic updates; the batch is a positive integer or twenty", () => {
  for (const value of [undefined, "", "off", "ON", "true", "yes"]) assert.equal(autoUpdatesFromEnv({ TEMPLATE_AUTO_UPDATES: value }), false);
  assert.equal(autoUpdatesFromEnv({ TEMPLATE_AUTO_UPDATES: "on" }), true);
  for (const value of [undefined, "", "0", "-1", "1.5", "abc"]) assert.equal(autoUpdatesBatchFromEnv({ TEMPLATE_AUTO_UPDATES_BATCH: value }), 20);
  assert.equal(autoUpdatesBatchFromEnv({ TEMPLATE_AUTO_UPDATES_BATCH: "3" }), 3);
});

test("the sweep takes the owner-notices style lease, rereads settings and survives an error", async t => {
  let enabled = false, held = false, otherOwner = false, fail = false, batch = 20, acquired = 0;
  const limits: number[] = [];
  const errors = t.mock.method(console, "error", () => {});
  const sweep = new TemplateUpdatesSweep({
    updates: { get enabled() { return enabled; }, sweep: async ({ limit = 20 } = {}) => {
      limits.push(limit); if (fail) throw new Error("Sweep failed"); return [];
    } },
    ownership: { holds: () => held, acquire: async actor => {
      assert.equal(actor, TEMPLATE_UPDATES_ACTOR); acquired++;
      if (otherOwner) return { owner: "other-node" };
      held = true; return { claim: { bot: actor, session: "session", epoch: 1 } };
    } }, batch: () => batch,
  });
  await sweep.run();
  assert.equal(acquired, 0);
  enabled = true; otherOwner = true;
  await sweep.run();
  assert.deepEqual(limits, []);
  otherOwner = false;
  await Promise.all([sweep.run(), sweep.run()]);
  assert.deepEqual(limits, [20]);
  batch = 3; fail = true;
  await sweep.run();
  assert.match(String(errors.mock.calls[0].arguments[0]), /template_updates_failed.*Sweep failed/);
  fail = false;
  await sweep.run();
  enabled = false;
  await sweep.run();
  assert.deepEqual(limits, [20, 3, 3]);
  held = false; enabled = true;
  await sweep.run();
  assert.equal(acquired, 3);
});

test("the sweep defaults to thirty minutes, supports a test interval and stops", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0;
  const options = { updates: { enabled: true, sweep: async () => { calls++; return []; } },
    ownership: { holds: () => true, acquire: async (bot: string) => ({ claim: { bot, session: "s", epoch: 1 } }) } };
  const sweep = new TemplateUpdatesSweep(options);
  sweep.start();
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await sweep.run();
  assert.equal(calls, 1);
  sweep.stop();
  t.mock.timers.tick(30 * 60_000);
  assert.equal(calls, 1);
  const short = new TemplateUpdatesSweep({ ...options, intervalMs: 100 });
  short.start();
  t.mock.timers.tick(100);
  await short.run();
  assert.equal(calls, 2);
  short.stop();
});

test("a constructor mismatch logs template_updates_off and leaves the node feature absent", t => {
  const errors = t.mock.method(console, "error", () => {});
  const updates = templateUpdatesOrOff({ db: null as never, bots: null as never, drafts: null as never, versions: null as never,
    released: { versions: { 1: {} } } });
  assert.equal(updates, undefined);
  assert.match(String(errors.mock.calls[0].arguments[0]), /template_updates_off.*does not match/);
});
