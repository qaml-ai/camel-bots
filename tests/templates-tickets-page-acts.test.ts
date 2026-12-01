// Tickets page actions vs Discord cards (part 1: press controls, announcements, moves, pings).
import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE, TEXT, TICKET_TYPES } from "../templates/lib/tickets/config.ts";
import { fillTemplate, joinList } from "../templates/lib/core/text.ts";
import { components, lastMessage, type Run, type TemplateRig } from "./template-harness.ts";
import {
  ADA, BO, CY, DAY, G, HOUR, REPORT, STAFF, TEAM, act, answer, base, calls, card, data, filesFor, ok, one, options, plain, read, refused, row, said, server, settings, snapshot, words,
  type Args, type Stored,
} from "./templates-tickets-page-rig.ts";
import {
  allTypes, busy, claimOther, closeCard, fixture, hasSend, memberCommand, mutations, note, reason, registerTicketsActsLifecycle, saved, timer,
} from "./templates-tickets-page-acts-helpers.ts";

registerTicketsActsLifecycle();

interface Press {
  name: string;
  args: Args;
  done: string;
  card(rig: TemplateRig, ticket: Stored): Promise<Run>;
  before?: (rig: TemplateRig, ticket: Stored) => Promise<Run>;
  values?: Args;
  verify?: (rig: TemplateRig, ticket: Stored, run: Run) => void;
}
const editsBoth = (run: Run, t: Stored) => {
  const ids = calls(run, "edit").map((c) => c.args[1]);
  for (const id of [t.message_id, t.staff_message_id]) assert.ok(ids.includes(id), "edited card " + id);
};
const presses: Press[] = [
  {
    name: "Join adds the staff member to the thread",
    args: { action: "join" },
    done: PAGE.done.joined,
    card: (r, t) => card(r, t, "join"),
    verify: (r, t, run) => {
      assert.deepEqual(JSON.parse(row(r).joined), [ADA.id]);
      assert.deepEqual(calls(run, "addMember")[0]?.args, [t.channel_id, ADA.id]);
    },
  },
  {
    name: "Claim records the holder and refreshes both cards",
    args: { action: "claim" },
    done: PAGE.done.claimed,
    card: (r, t) => card(r, t, "claim"),
    verify: (r, t, run) => {
      assert.equal(row(r).claimed_by, ADA.id);
      editsBoth(run, t);
    },
  },
  {
    name: "Take it over tells the previous holder in the staff channel",
    args: { action: "take" },
    done: PAGE.done.yours,
    before: claimOther,
    card: (r, t) => card(r, t, "take"),
    verify: (r, t, run) => {
      assert.equal(row(r).claimed_by, ADA.id);
      hasSend(run, STAFF, new RegExp(BO.id));
      editsBoth(run, t);
    },
  },
  {
    name: "Unclaim returns the ticket to the whole team",
    args: { action: "unclaim" },
    done: PAGE.done.unclaimed,
    before: claimOther,
    card: (r, t) => card(r, t, "unclaim"),
    verify: (r, t, run) => {
      assert.equal(row(r).claimed_by, "");
      editsBoth(run, t);
    },
  },
  {
    name: "a staff note stays on the staff side",
    args: { action: "note", note },
    done: PAGE.done.noteSaved,
    card: (r, t) => card(r, t, "note", { modal: "tickets-note", fields: { note } }),
    verify: (r, t, run) => {
      assert.equal(JSON.parse(row(r).notes)[0].text, note);
      assert.ok(!calls(run, "send").some((c) => c.args[0] === t.channel_id && words(c.args[1]).includes(note)));
    },
  },
  {
    name: "urgent priority moves the reminder to a quarter of the usual interval",
    args: { action: "priority", priority: 3 },
    done: PAGE.done.priority("Urgent"),
    card: (r, t) => card(r, t, "prio", { values: ["3"] }),
    verify: (r, t, run) => {
      assert.equal(row(r).priority, 3);
      assert.equal(timer(r, "check"), Math.max(t.last_at, t.asked_at) + HOUR / 4);
      editsBoth(run, t);
    },
  },
  {
    name: "Move renames a private channel, changes team access and pings the Report team",
    args: { action: "move", to: "report" },
    values: { where: "channel" },
    done: PAGE.done.moved("Report a member"),
    card: (r, t) => card(r, t, "move", { values: ["report"] }),
    verify: (r, t, run) => {
      assert.equal(row(r).type, "report");
      assert.deepEqual(calls(run, "editChannel")[0]?.args.slice(0, 2), [t.channel_id, { name: "report-1" }]);
      assert.deepEqual(
        calls(run, "setPermissions").map((c) => [c.args[1], c.args[2]]),
        [
          [{ role: REPORT }, { allow: ["view", "send", "history"] }],
          [{ role: TEAM }, null],
        ],
      );
      hasSend(run, STAFF, new RegExp(BO.id));
    },
  },
  {
    name: "Close now locks the thread, posts the closed card, queues a transcript and emits the close",
    args: { action: "close", how: "now", reason },
    done: PAGE.done.closed,
    card: closeCard,
    verify: (r, t, run) => {
      const closed = row(r);
      assert.deepEqual([closed.status, closed.close_reason, closed.closed_by], ["closed", reason, ADA.id]);
      assert.ok(closed.closed_message_id);
      assert.equal(timer(r, "check"), undefined);
      assert.equal(timer(r, "after"), closed.closed_at + DAY);
      assert.deepEqual(calls(run, "editThread")[0]?.args, [t.channel_id, { locked: true }]);
      hasSend(run, t.channel_id, /badge has been replaced/);
      assert.deepEqual(r.query("select kind,data from core_queue where module='tickets'"), [{ kind: "transcript", data: '{"n":1}' }]);
      assert.ok(run.logs.some((line) => line.includes("Concierge closed 1 " + reason)));
    },
  },
  {
    name: "Ask them first sends the request and schedules its deadline",
    args: { action: "close", how: "ask", reason },
    done: PAGE.done.asked("a day"),
    card: (r, t) => closeCard(r, t, "ask"),
    verify: (r, t, run) => {
      assert.equal(row(r).status, "open");
      assert.ok(row(r).close_asked_at);
      assert.equal(timer(r, "check"), row(r).close_asked_at + DAY);
      hasSend(run, t.channel_id, /close/i);
    },
  },
  {
    name: "Reopen from the staff card unlocks the thread and puts it back on the queue",
    args: { action: "reopen" },
    done: PAGE.done.reopened,
    before: closeCard,
    card: (r, t) => card(r, t, "reopen"),
    verify: (r, t, run) => {
      assert.equal(row(r).reopens, 1);
      assert.deepEqual(calls(run, "editThread")[0]?.args, [t.channel_id, { archived: false, locked: false }]);
      editsBoth(run, t);
    },
  },
  {
    name: "Add someone lets the member into the thread and names them in the ticket",
    args: { action: "add", tickets_member: BO.id },
    done: PAGE.done.added,
    card: (r, t) => memberCommand(r, t, true),
    verify: (r) => assert.ok(JSON.parse(row(r).members).includes(BO.id)),
  },
  {
    name: "Remove from ticket takes the member out and names them without pinging them",
    args: { action: "remove", member: BO.id },
    done: PAGE.done.removed,
    before: (r, t) => memberCommand(r, t, true),
    card: (r, t) => memberCommand(r, t, false),
    verify: (r) => assert.ok(!JSON.parse(row(r).members).includes(BO.id)),
  },
];

/** Compare every stored column and outward write. The two Discord hosts mint different ids and use real clocks. */
function effect(rig: TemplateRig, run: Run, before: Stored, action: unknown, page: boolean) {
  const t = row(rig);
  const ids: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    room: t.channel_id,
    welcome: t.message_id,
    staff: t.staff_message_id,
    closed: t.closed_message_id || before.closed_message_id,
  })) {
    if (value) ids[value] = "$" + key;
  }
  const panels = rig.query<any>("select * from tickets_panels order by channel_id");
  for (const p of panels) ids[p.message_id] = "$panel" + p.channel_id;
  const canon = (v: unknown) =>
    JSON.parse(
      JSON.stringify(v)
        .replace(/\d{15,}/g, (id) => ids[id] ?? id)
        .replace(/<t:\d+(:[a-zA-Z])?>/g, "<time$1>"),
    );
  const record = { ...t, notes: JSON.parse(t.notes).map((n: Args) => ({ ...n, at: !!n.at })) } as Record<string, unknown>;
  for (const [k, v] of Object.entries(record)) if (k.endsWith("_at")) record[k] = !!v;
  let writes = mutations(run);
  if (action === "add" || action === "remove") {
    if (page) writes = writes.filter((c) => c.method !== "send");
  }
  return canon({
    row: record,
    writes,
    pings: rig.query("select * from tickets_pings order by user_id,type"),
    panels: panels.map((p) => ({ ...p, posted_at: !!p.posted_at })),
    timers: rig.query("select module,guild,kind,key,data from core_timers order by module,kind,key"),
    jobs: rig.query("select kind,lane,data,tries from core_queue order by id"),
  });
}
for (const press of presses)
  test(press.name, options, async (t) => {
    server(t);
    const files = await filesFor({ probe: true });
    const twins = [];
    let commandLine = "";
    for (const page of [false, true]) {
      const rig = await fixture(t, files);
      rig.roles.set(BO.id, new Set([TEAM, REPORT]));
      const { ticket } = await one(rig, press.values);
      // Bo subscribes to the destination team, so a Move must actually reach that team.
      ok(await rig.click("tickets:pingme", { user: BO, channel: STAFF }));
      if (press.before) ok(await press.before(rig, ticket));
      const before = row(rig);
      const run = page ? await act(rig, { ...press.args, number: 1 }) : await press.card(rig, before);
      ok(run);
      if (page) {
        assert.deepEqual(answer(run), { done: press.done });
        plain(press.done);
      }
      if (["add", "remove"].includes(String(press.args.action))) {
        if (page)
          assert.deepEqual(
            calls(run, "send").map((c) => [c.args[0], words(c.args[1])]),
            [[before.channel_id, commandLine]],
          );
        else {
          commandLine = said(run);
          assert.ok(commandLine.includes(ADA.id));
        }
      }
      press.verify?.(rig, before, run);
      twins.push(effect(rig, run, before, press.args.action, page));
    }
    assert.deepEqual(twins[1], twins[0]);
  });

test("Claim on another holder offers Take it over on the card and refuses the page without a write", options, async (t) => {
  for (const page of [false, true]) {
    const rig = await fixture(t),
      { ticket } = await one(rig);
    rig.roles.set(BO.id, new Set([TEAM]));
    ok(await claimOther(rig, ticket));
    const before = snapshot(rig);
    if (page) refused(await act(rig, { action: "claim", number: 1 }), PAGE.refusal.hasIt);
    else {
      const run = await card(rig, ticket, "claim");
      ok(run);
      assert.deepEqual(
        components(lastMessage(run)).map((c) => [c.label, c.customId]),
        [[TEXT.takeOver, "tickets:take:1"]],
      );
    }
    assert.deepEqual(snapshot(rig), before);
  }
});

const postedLines = (run: Run, channel: string) =>
  run.actions.flatMap((a) => a.type === "send" && a.channel === channel ? [words(a.message)] : []);
const againTimer = (rig: TemplateRig, key: string) => rig.query<{ due: number; data: string }>(
  "select due,data from core_timers where guild=? and module='tickets' and kind='again' and key=?", G, key,
)[0];
function checkAgain(rig: TemplateRig, key: string, since: number, data: Args) {
  const timer = againTimer(rig, key);
  assert.ok(timer, key);
  assert.deepEqual(JSON.parse(timer.data), data);
  assert.ok(timer.due >= since + 60_000 && timer.due <= Date.now() + 60_000, key + " is due in one minute");
}
async function fireAgain(rig: TemplateRig, key: string) {
  const timer = againTimer(rig, key);
  assert.ok(timer, key);
  rig.alarms.set("core:timer", timer.due);
  const run = (await rig.alarm())!;
  ok(run);
  assert.equal(againTimer(rig, key), undefined);
  return run;
}

test("a busy helping announcement keeps the page and card claim and posts once a minute later", options, async (t) => {
  const twins = [];
  for (const page of [false, true]) {
    const rig = await fixture(t),
      { ticket } = await one(rig);
    assert.equal(ticket.kind, "thread");
    const claim = () => page ? act(rig, { number: 1, action: "claim" }) : card(rig, ticket, "claim");
    const send = "send:" + ticket.channel_id;
    rig.refusals.set(send, busy);
    const since = Date.now(), run = await claim();
    ok(run);
    if (page) assert.deepEqual(answer(run), { done: PAGE.done.claimed });
    assert.equal(row(rig).claimed_by, ADA.id);
    editsBoth(run, ticket);
    const helping = fillTemplate(TEXT.helpingNow, { opener: `<@${CY.id}>`, staff: `<@${ADA.id}>` });
    assert.deepEqual(calls(run, "send").filter((c) => c.args[0] === ticket.channel_id).map((c) => words(c.args[1])), [helping]);
    assert.deepEqual(postedLines(run, ticket.channel_id), []);
    checkAgain(rig, "1:helping", since, { do: "helping", user: ADA.id });
    twins.push(effect(rig, run, ticket, "claim", page));

    rig.refusals.delete(send);
    const retry = await fireAgain(rig, "1:helping");
    const lines = postedLines(retry, ticket.channel_id);
    assert.deepEqual(lines, [helping]);
    // Discord's line mentions the opener and the helper. Read that same message in the page's fold.
    rig.addHistory(ticket.channel_id, lines[0]!, { user: { id: "510000000000000099", name: "Tickets", bot: true } });
    const [message] = (await read(rig, "ticket", { number: 1, part: "messages" })).messages;
    assert.equal(message.text, fillTemplate(TEXT.helpingNow, { opener: "@Cy", staff: "@someone" }));
    plain(message.text);
    const before = snapshot(rig), again = await claim();
    if (page) assert.deepEqual(answer(again), { done: PAGE.done.yours });
    else {
      ok(again);
      assert.equal(said(again), TEXT.yours);
      plain(said(again));
    }
    assert.deepEqual(mutations(again), []);
    assert.deepEqual(snapshot(rig), before);
  }
  assert.deepEqual(twins[1], twins[0]);
});

test("a delayed helping announcement stays quiet after someone else claims the ticket or it closes", options, async (t) => {
  for (const change of ["reclaimed", "closed"]) {
    const rig = await fixture(t), { ticket } = await one(rig, { transcripts: false });
    const send = "send:" + ticket.channel_id;
    rig.refusals.set(send, busy);
    assert.deepEqual(answer(await act(rig, { number: 1, action: "claim" })), { done: PAGE.done.claimed });
    rig.refusals.delete(send);
    if (change === "closed") {
      assert.deepEqual(answer(await act(rig, { number: 1, action: "close", how: "now" })), { done: PAGE.done.closed });
      assert.deepEqual([row(rig).status, row(rig).claimed_by], ["closed", ADA.id]);
    } else {
      rig.roles.set(BO.id, new Set([TEAM]));
      assert.deepEqual(answer(await act(rig, { number: 1, action: "unclaim" })), { done: PAGE.done.unclaimed });
      assert.deepEqual(answer(await act(rig, { number: 1, action: "claim" }, "manager")), { done: PAGE.done.claimed });
      assert.deepEqual([row(rig).status, row(rig).claimed_by], ["open", BO.id]);
    }
    const retry = await fireAgain(rig, "1:helping");
    assert.deepEqual(calls(retry, "send"), []);
  }
});

test("a busy moved announcement keeps the page and card move and posts once after the rename", options, async (t) => {
  server(t);
  const twins = [];
  for (const page of [false, true]) {
    const rig = await fixture(t), { ticket } = await one(rig, { where: "channel" });
    const send = "send:" + ticket.channel_id;
    rig.refusals.set(send, busy);
    const since = Date.now();
    const run = page ? await act(rig, { action: "move", number: 1, to: "report" }) : await card(rig, ticket, "move", { values: ["report"] });
    ok(run);
    if (page) assert.deepEqual(answer(run), { done: PAGE.done.moved("Report a member") });
    assert.equal(row(rig).type, "report");
    const moved = fillTemplate(TEXT.moved, { type: "Report a member" });
    const inTicket = run.calls.filter((c) => c.args[0] === ticket.channel_id && ["setPermissions", "editChannel", "send"].includes(c.method));
    assert.deepEqual(inTicket.map((c) => c.method), ["setPermissions", "setPermissions", "editChannel", "send"]);
    assert.deepEqual(inTicket.slice(0, 2).map((c) => c.args.slice(1, 3)), [
      [{ role: REPORT }, { allow: ["view", "send", "history"] }], [{ role: TEAM }, null],
    ]);
    assert.deepEqual(inTicket[2]!.args[1], { name: "report-1" });
    assert.equal(words(inTicket[3]!.args[1]), moved);
    assert.deepEqual(postedLines(run, ticket.channel_id), []);
    checkAgain(rig, "1:movedLine", since, { do: "movedLine", type: "report" });
    twins.push(effect(rig, run, ticket, "move", page));

    rig.refusals.delete(send);
    const retry = await fireAgain(rig, "1:movedLine"), lines = postedLines(retry, ticket.channel_id);
    assert.deepEqual(lines, [moved]);
    plain(lines[0]!);
    assert.deepEqual(calls(retry, "editChannel"), []);
    if (page) {
      const before = snapshot(rig), again = await act(rig, { action: "move", number: 1, to: "report" });
      assert.deepEqual(answer(again), { done: PAGE.done.movedAlready("Report a member") });
      assert.deepEqual(mutations(again), []);
      assert.deepEqual(snapshot(rig), before);
    }
  }
  assert.deepEqual(twins[1], twins[0]);
});

test("a delayed moved line stays quiet after another move or a close", options, async (t) => {
  server(t);
  for (const change of ["moved", "closed"]) {
    const rig = await fixture(t), { ticket } = await one(rig, { where: "channel", transcripts: false });
    const send = "send:" + ticket.channel_id;
    rig.refusals.set(send, busy);
    assert.deepEqual(answer(await act(rig, { number: 1, action: "move", to: "report" })), { done: PAGE.done.moved("Report a member") });
    rig.refusals.delete(send);
    if (change === "closed") {
      assert.deepEqual(answer(await act(rig, { number: 1, action: "close", how: "now" })), { done: PAGE.done.closed });
      assert.deepEqual([row(rig).status, row(rig).type], ["closed", "report"]);
    } else {
      assert.deepEqual(answer(await act(rig, { number: 1, action: "move", to: "appeal" })), { done: PAGE.done.movedKeepsName });
      assert.deepEqual([row(rig).status, row(rig).type], ["open", "appeal"]);
    }
    const retry = await fireAgain(rig, "1:movedLine");
    assert.deepEqual(calls(retry, "send"), []);
  }
});

test("busy channel permissions refuse a move before renaming and a second press renames once", options, async (t) => {
  server(t);
  const twins = [];
  for (const page of [false, true]) {
    const rig = await fixture(t), { ticket } = await one(rig, { where: "channel" });
    const before = snapshot(rig);
    const move = () => page ? act(rig, { action: "move", number: 1, to: "report" }) : card(rig, ticket, "move", { values: ["report"] });
    const permissions = "setPermissions:" + ticket.channel_id;
    rig.refusals.set(permissions, busy);
    const no = await move();
    if (page) refused(no, PAGE.refusal.busy);
    else assert.equal(no.outcome.ok, false);
    assert.deepEqual(calls(no, "setPermissions").map((c) => c.args.slice(0, 3)), [
      [ticket.channel_id, { role: REPORT }, { allow: ["view", "send", "history"] }],
    ]);
    for (const method of ["editChannel", "editThread", "send"]) assert.deepEqual(calls(no, method), []);
    assert.deepEqual(snapshot(rig), before);
    rig.refusals.delete(permissions);
    const yes = await move();
    ok(yes);
    if (page) assert.deepEqual(answer(yes), { done: PAGE.done.moved("Report a member") });
    assert.deepEqual(calls(yes, "editChannel").map((c) => c.args.slice(0, 2)), [[ticket.channel_id, { name: "report-1" }]]);
    assert.equal(row(rig).type, "report");
    const lines = postedLines(yes, ticket.channel_id);
    assert.deepEqual(lines, [fillTemplate(TEXT.moved, { type: "Report a member" })]);
    plain(lines[0]!);
    twins.push(effect(rig, yes, ticket, "move", page));
  }
  assert.deepEqual(twins[1], twins[0]);
});

test("moving to the current type is done and leaves the ticket and Discord alone", options, async (t) => {
  const rig = await fixture(t);
  await one(rig);
  const before = snapshot(rig), run = await act(rig, { action: "move", number: 1, to: "support" });
  assert.deepEqual(answer(run), { done: PAGE.done.movedAlready("Support") });
  assert.deepEqual(mutations(run), []);
  assert.deepEqual(snapshot(rig), before);
});

test("the Ping me switch sets its submitted state and the card toggles on each press", options, async (t) => {
  const twins = [];
  for (const page of [false, true]) {
    const rig = await fixture(t);
    await one(rig);
    rig.roles.set(BO.id, new Set([TEAM, REPORT]));
    const states = [];
    for (const on of [true, false]) {
      if (page) {
        for (let i = 0; i < 2; i++) {
          const r = await act(rig, { action: "pings", on }, "manager");
          assert.deepEqual(answer(r), { done: on ? PAGE.done.pingOn(allTypes) : PAGE.done.pingOff });
        }
      } else ok(await rig.click("tickets:pingme", { user: BO, channel: STAFF }));
      const rows = rig.query('select type,"on" from tickets_pings where guild_id=? and user_id=? order by type', G, BO.id);
      assert.deepEqual(
        rows.map((r) => r.on),
        [+on, +on, +on],
      );
      states.push(rows);
    }
    twins.push(states);
  }
  assert.deepEqual(twins[1], twins[0]);
});

for (const ownerFallback of [undefined, "no-staff-channel"] as const)
  test("turning pings off names only types that will reach the owner with " + (ownerFallback ?? "always") + " fallback", options, async (t) => {
    const rig = await fixture(t, await filesFor({ pingUsers: [CY.id], ownerFallback }));
    settings(rig, base);
    rig.roles.set(BO.id, new Set([TEAM, REPORT]));
    assert.deepEqual(answer(await act(rig, { action: "pings", on: true }, "manager")), { done: PAGE.done.pingOn(allTypes) });
    const subscriptions = () => rig.query('select type, "on" from tickets_pings where guild_id=? and user_id=? order by type', G, BO.id);
    const before = subscriptions();
    // Bo stays subscribed as their roles change. Cy is configured in PING_USERS and starts with no staff role.
    const cases: [string[], string[], string | null][] = ownerFallback
      ? [[[], [], STAFF], [[], [], null]]
      : [[[], [], STAFF], [[REPORT], [], STAFF], [[TEAM, REPORT], [], STAFF], [[], [TEAM, REPORT], STAFF]];
    for (const [boRoles, cyRoles, logChannel] of cases) {
      settings(rig, { ...base, logChannel });
      rig.roles.set(BO.id, new Set(boRoles));
      rig.roles.set(CY.id, new Set(cyRoles));
      const reached = new Set([...boRoles, ...cyRoles]);
      const alone = ownerFallback && logChannel ? [] : TICKET_TYPES.filter((type) => !reached.has(type.id === "report" ? REPORT : TEAM));
      const names = joinList(alone.map((type) => type.name));
      assert.deepEqual(answer(await act(rig, { action: "pings", on: true })), { done: PAGE.done.pingOn(allTypes) });
      assert.deepEqual(answer(await act(rig, { action: "pings", on: false })), {
        done: alone.length ? PAGE.done.pingOffOwner(names) : PAGE.done.pingOff,
      });
      assert.deepEqual(subscriptions(), before);

      const press = () => rig.click("tickets:pingme", { user: ADA, channel: STAFF });
      const on = await press();
      ok(on);
      assert.equal(said(on), fillTemplate(TEXT.pingOn, { types: allTypes }));
      const off = await press();
      ok(off);
      assert.equal(said(off), alone.length ? fillTemplate(TEXT.pingOffOwner, { types: names }) : TEXT.pingOff);
      assert.deepEqual(subscriptions(), before);
    }
  });

