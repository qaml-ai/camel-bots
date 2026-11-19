// Exercise both layers: camel's guildAdmin page, then Discord's current membership and the ticket's team.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PAGE } from "../templates/lib/tickets/config.ts";
import { dashboardUi } from "../templates/lib/tickets/dashboard.ts";
import { IDS, PAGE_PEOPLE, type Run, type TemplateRig } from "./template-harness.ts";
import {
  ADA,
  BO,
  CY,
  G,
  HOUR,
  REPORT,
  STAFF,
  TEAM,
  act,
  answer,
  base,
  card,
  closePool,
  data,
  filesFor,
  flags,
  fresh,
  ok,
  one,
  open,
  options,
  panel,
  plain,
  read,
  refused,
  row,
  server,
  settings,
  setup,
  type Args,
} from "./templates-tickets-page-rig.ts";

after(closePool);
const R = PAGE.refusal;
const actions: Args[] = [
  { action: "join" },
  { action: "claim" },
  { action: "take" },
  { action: "unclaim" },
  { action: "note", note: "Checking the badge." },
  { action: "priority", priority: 3 },
  { action: "move", to: "appeal" },
  { action: "add", tickets_member: ADA.id },
  { action: "remove", member: ADA.id },
  { action: "close", how: "ask" },
  { action: "close", how: "now" },
  { action: "reopen" },
];
const methods: [string, Args][] = [
  ...actions.map((a) => ["act", { number: 1, ...a }] as [string, Args]),
  ["act", { action: "pings", on: true }],
  ["setup", { action: "settings", form: "ratings", ratings: false }],
  ["setup", { action: "team", type: "support", tickets_team: [] }],
  ["setup", { action: "faq", faq: "Pick up at reception." }],
  ["setup", { action: "panel", panel: "main", tickets_channel: IDS.general }],
];
const reads: [string, Args][] = [
  ...["top", "stats", "setup", "pinged"].map((part) => ["overview", { part }] as [string, Args]),
  ["tickets", { view: "open" }],
  ["tickets", { view: "closed" }],
  ["tickets", { view: "member", member: CY.id }],
  ["ticket", { number: 1 }],
  ["ticket", { number: 1, part: "messages" }],
];
function checkFlags(window: Args, active: string[]) {
  assert.deepEqual(
    Object.fromEntries(flags.map((k) => [k, window[k]])),
    Object.fromEntries(flags.map((k) => [k, active.includes(k.slice(4))])),
  );
}
function stored(rig: TemplateRig, guild: string = G) {
  const tables = [
    "tickets_tickets",
    "tickets_pings",
    "tickets_state",
    "tickets_faq",
    "tickets_panels",
    "core_queue",
    "core_timers",
    "core_settings",
  ];
  return tables.map((table) =>
    rig.queryIn(
      guild,
      "select * from " + table + " where " + (table.startsWith("core_") ? "guild" : "guild_id") + "=? order by rowid",
      guild,
    ),
  );
}
function turnedAway(run: Run) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql, run.actions], [false, "request", [], [], []]);
}
test("every handler requires only Manage Server and takes its guild and caller from camel", options, async (t) => {
  const rig = await fresh(t);
  const ui = rig.version.manifest.ui!;
  for (const [group, entries] of [
    ["data", dashboardUi.data],
    ["methods", dashboardUi.methods],
  ] as const) {
    for (const [name, entry] of Object.entries(entries!)) {
      assert.deepEqual(entry.needs, ["manageServer"]);
      const spec = ui[group]["tickets_" + name]!;
      assert.equal(spec.access, "guildAdmin");
      const input = spec.input as { additionalProperties?: boolean; properties: Args };
      assert.equal(input.additionalProperties, false);
      for (const key of ["guild", "guild_id", "guildId", "user", "user_id", "caller", "actor", "rights", "permissions"]) {
        assert.ok(!Object.hasOwn(input.properties, key));
      }
    }
  }
});

test("the owner reads every part and can use each ticket and setup action", options, async (t) => {
  server(t);
  const rig = await fresh(t),
    { ticket } = await one(rig);
  for (const [name, args] of reads) ok(await data(rig, name, args));
  checkFlags(await read(rig, "ticket", { number: 1 }), ["claim", "note", "priority", "move", "close", "add"]);
  rig.roles.set(BO.id, new Set([TEAM]));
  ok(await card(rig, ticket, "claim", { user: BO }));
  ok(await rig.message("I found the badge.", { channel: ticket.channel_id, user: BO }));
  const claimed = await read(rig, "ticket", { number: 1 });
  checkFlags(claimed, ["join", "take", "unclaim", "note", "priority", "move", "close", "add"]);
  assert.equal(claimed.people.find((p: Args) => p.id === BO.id).role_line, "Staff. Has it, joined and wrote in it.");
  ok(await act(rig, { action: "join", number: 1 }));
  assert.equal((await read(rig, "ticket", { number: 1 })).can_join, false);
  for (const args of [
    { action: "take" },
    { action: "unclaim" },
    { action: "claim" },
    { action: "note", note: "Asked the desk." },
    { action: "priority", priority: 3 },
    { action: "move", to: "report" },
    { action: "add", tickets_member: BO.id },
    { action: "remove", member: BO.id },
    { action: "close", how: "ask" },
    { action: "close", how: "now" },
  ])
    ok(await act(rig, { number: 1, ...args }));
  checkFlags(await read(rig, "ticket", { number: 1 }), ["reopen"]);
  ok(await act(rig, { action: "reopen", number: 1 }));
  ok(await act(rig, { action: "pings", on: false }));
  for (const [name, args] of methods.filter(([name]) => name === "setup")) ok(await rig.pageAs("owner", "method", "tickets_" + name, args));
});

test("a manager reads every type and can change settings while ticket actions require its staff", options, async (t) => {
  const rig = await fresh(t);
  await one(rig);
  for (const [name, args] of reads) {
    const run = await data(rig, name, args, "manager");
    ok(run);
    if (name === "tickets" || (name === "overview" && (args.part === "top" || args.part === "stats"))) assert.deepEqual(run.calls, []);
  }
  const w = await read(rig, "ticket", { number: 1 }, "manager");
  checkFlags(w, []);
  assert.equal(w.missing_line, PAGE.notStaff("Support"));
  const before = stored(rig);
  for (const args of actions) refused(await act(rig, { number: 1, ...args }, "manager"), R.staff("Support"));
  refused(await act(rig, { action: "pings", on: true }, "manager"), R.noTypes);
  assert.deepEqual(stored(rig), before);
  assert.deepEqual(answer(await setup(rig, { action: "settings", form: "ratings", ratings: false }, "manager")), {
    done: PAGE.done.saved("Ask for a rating"),
  });
  rig.roles.set(BO.id, new Set([TEAM]));
  assert.equal((await read(rig, "ticket", { number: 1 }, "manager")).can_claim, true);
  assert.deepEqual(answer(await act(rig, { action: "claim", number: 1 }, "manager")), { done: PAGE.done.claimed });
  assert.equal(row(rig).claimed_by, BO.id);
});

for (const who of ["staff", "member", "editor"] as const)
  test(
    PAGE_PEOPLE[who].user.name +
      (who === "editor"
        ? " can read as an editor but must belong to this server to use a method"
        : " needs Manage Server even when assigned a ticket staff role"),
    options,
    async (t) => {
      const rig = await fresh(t);
      await one(rig);
      if (who === "staff") rig.roles.set(PAGE_PEOPLE[who].user.id, new Set([TEAM]));
      const before = stored(rig);
      for (const [name, args] of reads) {
        const run = await data(rig, name, args, who);
        if (who !== "editor") turnedAway(run);
        else {
          ok(run);
          if (name === "ticket") checkFlags(answer(run), []);
        }
      }
      for (const [name, args] of methods) {
        const run = await rig.pageAs(who, "method", "tickets_" + name, args);
        if (who !== "editor") turnedAway(run);
        else {
          refused(run, "Only people in Guild A can use this.");
          assert.deepEqual(run.sql, []);
          assert.deepEqual(
            run.calls.map((c) => c.method),
            ["memberPermissions"],
          );
        }
      }
      assert.deepEqual(stored(rig), before);
    },
  );

test("a Support team manager can read a Report but its team handles the ticket", options, async (t) => {
  const rig = await fresh(t);
  settings(rig, { ...base, staffRoles: [], team_support: [TEAM], team_report: [REPORT] });
  const p = await panel(rig);
  await open(rig, p.panelId, CY, "report");
  rig.roles.set(BO.id, new Set([TEAM]));
  const w = await read(rig, "ticket", { number: 1 }, "manager");
  checkFlags(w, []);
  assert.equal(w.missing_line, PAGE.notStaff("Report a member"));
  refused(await act(rig, { action: "claim", number: 1 }, "manager"), R.staff("Report a member"));
  const s = await read(rig, "overview", { part: "setup" }, "manager");
  assert.equal(s.ping_line, PAGE.pingLine("Support"));
});

test("a channel ticket shows the opener's claim and a helper's reply without offering either person Join", options, async (t) => {
  const rig = await fresh(t), { ticket } = await one(rig, { where: "channel" }, BO);
  rig.roles.set(BO.id, new Set([TEAM]));
  const number = ticket.number;
  assert.deepEqual(answer(await act(rig, { action: "claim", number }, "manager")), { done: PAGE.done.claimed });
  // A channel claim doesn't add the holder to joined. The helper only wrote in the channel.
  assert.equal((await read(rig, "ticket", { number })).can_join, true);
  ok(await rig.message("I checked the badge.", { channel: ticket.channel_id, user: ADA }));
  assert.deepEqual(JSON.parse(row(rig, number).joined), []);
  for (const who of ["owner", "manager"] as const) {
    const window = await read(rig, "ticket", { number }, who);
    assert.equal(window.can_join, false);
    assert.deepEqual(window.people.map((p: Args) => [p.id, p.role_line]), [
      [BO.id, "Opened it. Staff. Has it."], [ADA.id, "Staff. Wrote in it."],
    ]);
  }
  assert.deepEqual(answer(await act(rig, { action: "close", number, how: "now" })), { done: PAGE.done.closed });
  const closed = await read(rig, "ticket", { number });
  assert.deepEqual(closed.people.map((p: Args) => [p.id, p.role_line]), [
    [BO.id, "Opened it. Staff. Had it."], [ADA.id, "Staff. Wrote in it."],
  ]);
});

test("the timed-out manager can read the reason and is refused before either method reaches ticket code", options, async (t) => {
  const host = server(t),
    rig = await fresh(t);
  await one(rig);
  rig.roles.set(BO.id, new Set([TEAM]));
  host.members.set(BO.id, { timedOutUntil: Date.now() + HOUR });
  rig.inServer.set(G + ":" + BO.id, ["view", "history"]);
  const w = await read(rig, "ticket", { number: 1 }, "manager");
  checkFlags(w, []);
  assert.equal(w.missing_line, PAGE.timedOut);
  for (const [name, args] of methods) {
    const run = await rig.pageAs("manager", "method", "tickets_" + name, args);
    refused(run, R.timedOut);
    assert.deepEqual(
      run.calls.map((c) => c.method),
      ["memberPermissions", "fetchMember"],
    );
    assert.deepEqual(run.sql, []);
  }
});

test("a manager who opened or was added to a ticket cannot read its staff notes or closing summary", options, async (t) => {
  const rig = await fresh(t),
    { panelId, ticket } = await one(rig, {}, BO);
  rig.roles.set(BO.id, new Set([TEAM]));
  const other = await open(rig, panelId, CY);
  const summary = "Staff confirmed the private account details.";
  // Enough notes for another viewer to get the count as well as the newest fifteen.
  const notes = Array.from({ length: 16 }, (_, i) => ({ by: ADA.id, name: ADA.name, at: Date.now() + i, text: "Staff note " + i }));
  const hidden = (w: Record<string, any>, line: string) => {
    assert.deepEqual(w.notes, []);
    assert.equal(w.notes_hidden_line, line);
    plain(w.notes_hidden_line);
    for (const key of ["notes_line", "summary"]) assert.ok(!Object.hasOwn(w, key), key);
    assert.doesNotMatch(JSON.stringify(w), /Staff note \d|private account details/);
  };
  for (const count of [0, 1, 2, 15]) {
    rig.exec("update tickets_tickets set notes=? where guild_id=? and number=?", JSON.stringify(notes.slice(0, count)), G, ticket.number);
    const owner = await read(rig, "ticket", { number: ticket.number });
    assert.equal(owner.notes.length, count);
    assert.equal(owner.notes_line, count > 1 ? PAGE.notesOrder : undefined);
    hidden(await read(rig, "ticket", { number: ticket.number }, "manager"), PAGE.notesHidden.opener);
  }
  for (const [number, line] of [[ticket.number, PAGE.notesHidden.opener], [other.number, PAGE.notesHidden.added]] as const) {
    rig.exec("update tickets_tickets set notes=? where guild_id=? and number=?", JSON.stringify(notes), G, number);
    if (number === other.number) {
      const before = await read(rig, "ticket", { number }, "manager");
      assert.deepEqual(before.notes.map((n: Args) => n.text), notes.slice(1).map((n) => n.text));
      const added = answer(await act(rig, { action: "add", number, tickets_member: BO.id }));
      assert.equal(added.done, PAGE.done.added);
      plain(added.done);
    }
    hidden(await read(rig, "ticket", { number }, "manager"), line);
    const closed = answer(await act(rig, { action: "close", number, how: "now" }));
    assert.equal(closed.done, PAGE.done.closed);
    plain(closed.done);
    rig.exec("update tickets_tickets set summary=? where guild_id=? and number=?", summary, G, number);
    hidden(await read(rig, "ticket", { number }, "manager"), line);
    const owner = await read(rig, "ticket", { number });
    assert.ok(!Object.hasOwn(owner, "notes_hidden_line"));
    assert.deepEqual(owner.notes.map((n: Args) => n.text), notes.slice(1).map((n) => n.text));
    assert.deepEqual([owner.notes_line, owner.summary], [PAGE.notesMore(15, notes.length), summary]);
    for (const text of [owner.notes_line, owner.summary, ...owner.notes.map((n: Args) => n.text)]) plain(text);
  }
});

for (const mayAdd of [false, true])
  test(
    "a manager opening a ticket can close now and reopen it with member additions " + (mayAdd ? "enabled" : "disabled"),
    options,
    async (t) => {
      const rig = await fresh(t, mayAdd ? await filesFor({ flag: "MEMBERS_MAY_ADD" }) : ["tickets"]);
      await one(rig, {}, BO);
      const window = () => read(rig, "ticket", { number: 1 }, "manager");
      const mine = (args: Args) => act(rig, { number: 1, ...args }, "manager");
      const w = await window();
      checkFlags(w, mayAdd ? ["close", "add"] : ["close"]);
      assert.deepEqual(w.close_choices, [{ label: PAGE.closeNow, value: "now" }]);
      assert.equal(w.missing_line, PAGE.own("Support", true));
      refused(await mine({ action: "claim" }), R.staff("Support"));
      refused(await mine({ action: "close", how: "ask" }), R.staff("Support"));
      for (const args of [
        { action: "add", tickets_member: CY.id },
        { action: "remove", member: CY.id },
      ]) {
        const run = await mine(args);
        if (mayAdd) {
          assert.deepEqual(answer(run), { done: args.action === "add" ? PAGE.done.added : PAGE.done.removed });
          assert.equal(JSON.parse(row(rig).members).includes(CY.id), args.action === "add");
        } else refused(run, R.staff("Support"));
      }
      assert.deepEqual(answer(await mine({ action: "close", how: "now" })), { done: PAGE.done.closed });
      const closed = await window();
      checkFlags(closed, ["reopen"]);
      assert.equal(closed.missing_line, PAGE.own("Support", false));
      assert.deepEqual(answer(await mine({ action: "reopen" })), { done: PAGE.done.reopened });
      rig.roles.set(BO.id, new Set([TEAM]));
      const staff = await window();
      checkFlags(staff, ["claim", "note", "priority", "move", "close", "add"]);
      assert.equal(staff.missing_line, undefined);
      assert.deepEqual(
        staff.close_choices.map((c: Args) => c.value),
        ["now", "ask"],
      );
      assert.deepEqual(answer(await mine({ action: "claim" })), { done: PAGE.done.claimed });
    },
  );

for (const storage of ["bot", "server"] as const)
  test("the second server sees only its own tickets, members and panels with " + storage + " storage", options, async (t) => {
    const rig = await fresh(t, await filesFor({ storage }));
    const a = await one(rig);
    ok(await rig.command("help", {}, { guild: IDS.guildB }));
    settings(rig, base, IDS.guildB);
    const b = await panel(rig, IDS.otherGeneral, ADA, IDS.guildB);
    await open(rig, b.panelId, BO, "appeal", undefined, IDS.guildB);
    const aOnly = await open(rig, a.panelId, ADA, "report");
    assert.equal(aOnly.number, 2);
    const before = stored(rig);
    const fromB = (name: string, args: Args) => data(rig, name, args, "otherServer");
    const top = answer(await fromB("overview", { part: "top" }));
    assert.deepEqual([top.open, top.waiting, top.unclaimed, top.closed_today, top.longest_hint], [1, 1, 1, 0, PAGE.longestHint(1)]);
    const stats = answer(await fromB("overview", { part: "stats" }));
    assert.deepEqual(
      stats.periods.map((p: Args) => p.opened),
      [1, 1, 1],
    );
    const config = answer(await fromB("overview", { part: "setup" }));
    assert.deepEqual(
      config.posted.map((p: Args) => p.message_id),
      [b.panelId],
    );
    assert.deepEqual(
      answer(await fromB("tickets", { view: "open" })).rows.map((r: Args) => [r.number, r.opener_id, r.type_name]),
      [[1, BO.id, "Appeal"]],
    );
    for (const args of [{ view: "member", member: CY.id }, { view: "open", q: CY.id }, { view: "closed" }])
      assert.equal(answer(await fromB("tickets", args)).total, 0);
    for (const number of [2, 609]) {
      for (const args of [{ number }, { number, part: "messages" }]) refused(await fromB("ticket", args), R.gone);
      for (const args of actions) refused(await act(rig, { number, ...args }, "otherServer"), R.gone);
    }
    const overlap = answer(await fromB("ticket", { number: 1 }));
    assert.equal(overlap.channel_id, row(rig, 1, IDS.guildB).channel_id);
    refused(await act(rig, { action: "add", number: 1, tickets_member: CY.id }, "otherServer"), R.staff("Appeal"));
    refused(await act(rig, { action: "pings", on: true }, "otherServer"), R.noTypes);
    for (const message of [a.panelId, "800000000000000001"])
      refused(await setup(rig, { action: "panel", message }, "otherServer"), R.panelGone);
    assert.deepEqual(stored(rig), before);
  });

test("invalid arguments keep no changes and camel rejects undeclared fields before running the bot", options, async (t) => {
  const rig = await fresh(t);
  await one(rig);
  const before = stored(rig);
  for (const [name, args] of [
    ["act", { action: "join" }],
    ["act", { action: "add", number: 1, tickets_member: "not-a-member" }],
    ["act", { action: "priority", number: 1 }],
    ["act", { action: "pings" }],
    ["setup", { action: "settings" }],
    ["setup", { action: "panel", panel: "missing", tickets_channel: STAFF }],
  ] as [string, Args][]) {
    refused(await rig.pageAs("owner", "method", "tickets_" + name, args), R.reload);
  }
  for (const [name, args] of [
    ["tickets", { view: "open", type: "unknown" }],
    ["tickets", { view: "member", member: "invalid" }],
  ] as [string, Args][]) {
    refused(await data(rig, name, args), R.reload);
  }
  for (const [name, args] of [...reads, ...methods]) {
    const op = ["act", "setup"].includes(name) ? "method" : "data";
    for (const forged of [{ guild: IDS.guildB }, { user: ADA.id }])
      turnedAway(await rig.pageAs("manager", op, "tickets_" + name, { ...args, ...forged }));
  }
  assert.deepEqual(stored(rig), before);
});
