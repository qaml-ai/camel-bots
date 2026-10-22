// Email noise rules use persisted timestamps, independent of how often the watcher ticks.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import { digest, notify, reconcile, type Finding } from "../src/ops/watcher.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const sent: OutgoingMail[] = [];
const mail = { mailer: { async send(message: OutgoingMail) { sent.push(message); } }, from: "ops@example.com", to: ["team@example.com"] };
const fault: Finding = { key: "http_5xx:test", check: "http_5xx", severity: "warn", summary: "API failing" };
beforeEach(async () => { await db.query("delete from ops_findings"); sent.length = 0; });

test("a resolved incident whose opening was emailed sends recovery mail whatever its length", async () => {
  for (const minutes of [5, 30, 60, 61]) {
    await db.query(`insert into ops_findings (key, "check", severity, class, summary, opened_at, resolved_at, emailed_at, state)
      values ($1, 'http_5xx', 'warn', 'platform_fault', $1, now() - make_interval(mins => $2), now(), now() - interval '2 minutes', 'resolved')`,
    [`duration:${minutes}`, minutes]);
  }
  await db.query(`insert into ops_findings (key, "check", severity, class, summary, opened_at, resolved_at, state)
    values ('unsent', 'http_5xx', 'warn', 'platform_fault', 'Unsent opening', now() - interval '5 minutes', now(), 'resolved')`);
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 4 });
  assert.doesNotMatch(sent[0].text, /Unsent opening/);
  for (const minutes of [5, 30, 60, 61]) assert.ok(sent[0].text.includes(`duration:${minutes}`));
  // Recoveries are sent only once, including on later ticks.
  await db.query("update ops_findings set opened_at = opened_at - interval '3 hours', resolved_at = resolved_at - interval '3 hours'");
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 });
  assert.equal(sent.length, 1);
});

test("a recent email suppresses only its own key, permanently, with findings and digest preserved", async () => {
  await reconcile(db, [fault]);
  assert.equal((await notify(db, mail)).opened, 1);
  await reconcile(db, [], 0);
  const other = { ...fault, key: "http_5xx:other", summary: "Another API failing" };
  await reconcile(db, [fault, other]);
  assert.deepEqual(await notify(db, mail), { opened: 1, resolved: 1 });
  assert.match(sent[1].text, /Another API failing/);
  assert.doesNotMatch(sent[1].text, /\] API failing/);
  const { rows: [open] } = await db.query("select state, emailed_at is not null as consumed, notify_resolved from ops_findings where key = $1 and resolved_at is null", [fault.key]);
  assert.deepEqual(open, { state: "open", consumed: true, notify_resolved: false });
  assert.match((await digest(db)).text, /API failing/);
  await db.query("update ops_findings set emailed_at = emailed_at - interval '7 hours', opened_at = opened_at - interval '7 hours', resolved_at = resolved_at - interval '7 hours'");
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 }, "not delayed until the cooldown expires");
  await reconcile(db, [], 0);
  assert.equal((await notify(db, mail)).resolved, 1, "only the other key's emailed opening gets a recovery");
  assert.doesNotMatch(sent[3].text, /- API failing/);
});

test("a new opening after six hours may email again", async () => {
  await reconcile(db, [fault]);
  await notify(db, mail);
  await reconcile(db, [], 0);
  await db.query("update ops_findings set emailed_at = now() - interval '6 hours 1 minute'");
  await reconcile(db, [fault]);
  assert.equal((await notify(db, mail)).opened, 1);
  assert.equal(sent.length, 3);
});

test("failed sends retry; an unsent previous opening does not suppress a new one", async () => {
  const failed = { ...mail, mailer: { async send() { throw new Error("mail unavailable"); } } };
  await reconcile(db, [fault]);
  await assert.rejects(notify(db, failed), /mail unavailable/);
  assert.equal((await notify(db, mail)).opened, 1);
  await reconcile(db, [], 0);
  await db.query("update ops_findings set emailed_at = null");
  await reconcile(db, [fault]);
  assert.equal((await notify(db, mail)).opened, 1);
  await db.query("update ops_findings set opened_at = now() - interval '61 minutes' where resolved_at is null");
  await reconcile(db, [], 0);
  await assert.rejects(notify(db, failed), /mail unavailable/);
  assert.equal((await notify(db, mail)).resolved, 1);
  assert.equal((await notify(db, mail)).resolved, 0);
});
