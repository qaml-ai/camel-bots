// The same callers, permissions and overlapping local IDs in bot and server storage. Staff cards check
// current membership and timeouts. Page calls take their server and actor exclusively from camel.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COPY, PAGE } from "../templates/lib/helpdesk/config.ts";
import { IDS, PAGE_PEOPLE, components, textOf, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import {
  BO, CY, DAY, DEE, STAFF, TIMED_OUT, act, cardPress, doneOf, liveQuestion, ok, people, read, refusalOf, savedSettings, seedBusy,
  setSettings, setStaff, skip, snapshot, start, writeRows, type Args,
} from "./templates-helpdesk-page-rig.ts";

const options = { skip, timeout: 240_000 };
const A = IDS.guildA, B = IDS.guildB;
const staffSave = { action: "save", part: "staff", helpdesk_staffRoles: [IDS.roleB], timezone: "Asia/Tokyo" };
const reads: Array<[string, Args]> = [["overview", {}], ["questions", { view: "all" }], ["notes", {}]];
const methods = (note: number, who: string): Array<[string, Args, string]> => [
  ["question", { action: "ping", on: true }, PAGE.done.pingOn],
  ["note", { action: "edit", note, title: who + " hours", body: "We open at ten." }, PAGE.done.noteSaved(who + " hours")],
  ["add", { helpdesk_new: [{ title: who + " events", body: "See the schedule." }] }, PAGE.done.added(1, who + " events")],
  ["settings", { action: "save", part: "how", topic: who + " server", confidence: "eager", dailyAnswers: 113, perPerson: 13 }, PAGE.done.saved],
];
function atDoor(run: Run, why: RegExp) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.sql, run.calls, run.actions], [false, "request", [], [], []], run.outcome.error);
  assert.match(run.outcome.error!, why);
}
async function twoServers(rig: TemplateRig) {
  const seed = await seedBusy(rig, A);
  ok(await rig.command("help", {}, { guild: B }));
  const b = writeRows(rig, B, { notes: [{ title: "Bravo calendar", body: "Meet at noon." }], questions: [
    { text: "Who has the Bravo calendar?", mode: "general", answer: "The host." },
    { text: "Which Bravo room?", status: "unknown" },
    { text: "Bravo booking", status: "handed", handed_at: Date.now() },
  ] });
  assert.ok(seed.noteIds.includes(b.notes[0]!));
  assert.equal(b.questions[0], 1);
  assert.ok(rig.queryIn(A, "select id from helpdesk_questions where guild_id = ? and id = 1", A).length);
  return seed;
}

for (const storage of ["bot", "server"] as const) {
  test(`camel and the module check all seven handlers for every caller in ${storage} storage`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const seed = await twoServers(rig);
    setStaff(rig, DEE);
    for (const who of Object.keys(PAGE_PEOPLE) as PagePerson[]) {
      const outside = who === "otherServer", canRead = !["staff", "member"].includes(who);
      const calls = methods(1, who);
      const before = snapshot(rig, A);
      for (const [name, args] of reads) {
        const run = await rig.pageAs(who, "data", "helpdesk_" + name, args);
        if (!canRead) { atDoor(run, /server managers only/); continue; }
        ok(run);
        assert.deepEqual(run.calls, []);
        const guild = outside ? B : A;
        const expected = await read(rig, name, args, "owner", { guild });
        if (name === "overview") {
          expected.ping_on = rig.queryIn(guild, "select user_id from helpdesk_pings where guild_id = ? and user_id = ?", guild, PAGE_PEOPLE[who].user.id).length > 0;
        }
        assert.deepEqual(run.outcome.result, expected);
        if (outside) {
          const data = run.outcome.result as { notes: number; waiting: number; unanswered: number; rows: Array<{ id: number; text?: string; title?: string }>; total: number };
          if (name === "overview") assert.deepEqual([data.notes, data.waiting, data.unanswered], [1, 1, 1]);
          if (name === "questions") assert.deepEqual(data.rows.map(r => r.text).sort(), ["Bravo booking", "Which Bravo room?", "Who has the Bravo calendar?"]);
          if (name === "notes") assert.deepEqual(data.rows.map(r => r.title), ["Bravo calendar"]);
        }
      }
      assert.equal(snapshot(rig, A), before);
      for (const [name, args, words] of calls) {
        const run = await act(rig, name, args, who);
        if (!canRead) atDoor(run, /server managers only/);
        else if (who === "editor") {
          assert.equal(refusalOf(run), "Only people in Guild A can use this.");
          assert.deepEqual([run.sql, run.actions], [[], []]);
        } else assert.equal(doneOf(run), words);
      }
      if (!canRead) atDoor(await act(rig, "settings", staffSave, who), /server managers only/);
      if (who === "owner" || who === "manager" || outside) {
        const guild = outside ? B : A;
        assert.equal(savedSettings(rig, "helpdesk", guild).topic, who + " server");
        assert.ok(rig.queryIn(guild, "select user_id from helpdesk_pings where guild_id = ? and user_id = ?", guild, PAGE_PEOPLE[who].user.id).length);
      }
      if (!canRead || who === "editor" || outside) assert.equal(snapshot(rig, A), before);
    }
    // Flo's colliding #1 was her own. An ID that only exists in A is gone in B.
    const beforeA = snapshot(rig, A);
    assert.equal(doneOf(await act(rig, "question", { action: "done", question: 3 }, "otherServer")), PAGE.done.done);
    assert.equal(rig.queryIn(B, "select card_done from helpdesk_questions where guild_id = ? and id = 3", B)[0]!.card_done, 1);
    assert.equal(snapshot(rig, A), beforeA);
    const beforeB = snapshot(rig, B);
    assert.equal(refusalOf(await act(rig, "question", { action: "done", question: seed.live.row.id }, "otherServer")), PAGE.refusal.gone);
    assert.equal(refusalOf(await act(rig, "note", { action: "remove", note: seed.noteIds.at(-1) }, "otherServer")), PAGE.refusal.noteGone);
    assert.deepEqual([snapshot(rig, A), snapshot(rig, B)], [beforeA, beforeB]);
  });

  test(`a timed-out manager cannot use any method and timed-out staff cannot use any card button in ${storage} storage`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const seed = await twoServers(rig);
    setStaff(rig, CY);
    const open = await liveQuestion(rig, "unanswered", { user: people[1]! });
    setSettings(rig, { unknownToStaff: "weekly" });
    rig.exec("update core_timers set due = ? where guild = ? and module = 'helpdesk' and kind = 'weekly'", Date.now() - 1_000, A);
    rig.alarms.set("core:timer", Date.now() - 1_000);
    const weekly = await rig.alarm();
    assert.ok(weekly); ok(weekly);
    const summary = weekly.actions.find(a => a.type === "send" && a.channel === STAFF);
    assert.ok(summary?.type === "send");
    // Keep Manage Server in Discord's permission answer so the module's own timeout check is exercised.
    rig.inServer.set(`${A}:${BO.id}`, ["manageServer"]);
    TIMED_OUT.set(BO.id, Date.now() + DAY);
    TIMED_OUT.set(CY.id, Date.now() + DAY);
    const before = snapshot(rig);
    for (const [name, args] of [...methods(1, "manager"), ["settings", staffSave] as const]) {
      const run = await act(rig, name, args, "manager");
      assert.equal(refusalOf(run), PAGE.refusal.timedOut);
      assert.ok(run.calls.some(c => c.method === "fetchMember" && c.args[1] === BO.id));
      assert.deepEqual(run.actions, []);
      assert.equal(snapshot(rig), before);
    }
    for (const name of ["take", "answer", "done", "dismiss", "teach", "ping", "list"]) {
      const form = name === "answer" || name === "teach" ? { modal: name === "answer" ? "helpdesk-reply" : "helpdesk-teach", fields: { answer: "Meet at noon." } } : undefined;
      const target = ["teach", "dismiss"].includes(name) ? open : seed.live;
      const button = "helpdesk:card:" + name + (name === "ping" || name === "list" ? "" : ":" + target.row.id);
      const [messageId, message] = name === "list" ? [summary.id, summary.message] as const : [target.card, target.message] as const;
      assert.ok(components(message).some(b => b.customId === button), button);
      const run = await cardPress(rig, button, messageId, CY, form);
      ok(run);
      assert.deepEqual(run.actions.map(a => a.type === "reply" ? textOf(a.message) : a.type), [COPY.timedOut], name);
      assert.equal(snapshot(rig), before, name);
    }
  });

  test(`removing the staff role leaves Manage Server effective on the page and stops a former volunteer's card press in ${storage} storage`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const { live } = await twoServers(rig);
    setStaff(rig, CY); setStaff(rig, BO);
    const waiting = await read(rig, "questions", { view: "waiting" }, "manager");
    assert.ok(waiting.rows.some((r: { id: number; can_take: boolean }) => r.id === live.row.id && r.can_take));
    rig.roles.delete(BO.id); rig.roles.delete(CY.id);
    const before = snapshot(rig);
    const run = await rig.click(`helpdesk:card:take:${live.row.id}`, { user: CY, channel: STAFF, messageId: live.card });
    assert.deepEqual(run.actions.map(a => a.type === "reply" ? textOf(a.message) : a.type), [COPY.onlyStaffCan]);
    assert.equal(snapshot(rig), before);
    assert.equal(doneOf(await act(rig, "question", { action: "take", question: live.row.id }, "manager")), PAGE.done.take);
    assert.equal(rig.query("select claimed_by from helpdesk_questions where guild_id = ? and id = ?", A, live.row.id)[0]!.claimed_by, BO.name);
  });

  test(`the page cannot supply a server or caller, even as owner in ${storage} storage`, options, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const groups = { data: reads, method: methods(1, "owner") };
    for (const op of ["data", "method"] as const) for (const [name, args] of groups[op]) {
      for (const extra of [{ guild: B }, { user: BO.id }, { guild_id: B }, { user_id: BO.id }]) {
        atDoor(await rig.pageAs("owner", op, "helpdesk_" + name, { ...args, ...extra }), /no such field/);
      }
    }
    atDoor(await act(rig, "add", { helpdesk_new: [{ title: "Calendar", body: "Noon", user: BO.id }] }), /no such field/);
  });
}
