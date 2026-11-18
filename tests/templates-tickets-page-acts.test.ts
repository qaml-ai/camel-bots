import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test, type TestContext } from "node:test";
import { camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { PAGE, TEXT, TICKET_TYPES } from "../templates/lib/tickets/config.ts";
import { SETTINGS } from "../templates/lib/tickets/settings.ts";
import type { Settings } from "../templates/lib/core/module.ts";
import { checkSetting } from "../templates/lib/core/settings.ts";
import { joinList } from "../templates/lib/core/text.ts";
import { components, IDS, lastMessage, type Run, type TemplateRig } from "./template-harness.ts";
import {
  ADA,
  BO,
  CATEGORY,
  CY,
  DAY,
  FAQ,
  G,
  HOUR,
  LOG,
  REPORT,
  STAFF,
  TEAM,
  act,
  answer,
  base,
  calls,
  card,
  closePool,
  data,
  filesFor,
  fresh,
  minute,
  ok,
  one,
  open,
  options,
  panel,
  plain,
  read,
  refused,
  row,
  said,
  seedBusyServer,
  server,
  settings,
  setup,
  words,
  type Args,
  type Stored,
} from "./templates-tickets-page-rig.ts";

const audited: Run["calls"] = [];
async function fixture(t: TestContext, source?: string[] | Record<string, string>) {
  const rig = await fresh(t, source);
  t.after(() => {
    for (const run of rig.runs) {
      audited.push(...run.calls);
      const result = run.outcome.result;
      if (result && typeof result === "object" && "done" in result) {
        assert.equal(typeof result.done, "string");
        plain(result.done as string);
      }
    }
  });
  return rig;
}
after(async () => {
  try {
    assert.deepEqual(
      audited.filter((c) => /^(dm|kick|ban)$|invite/i.test(c.method)),
      [],
    );
    for (const { method, args } of audited)
      if (["send", "reply", "edit"].includes(method)) {
        assert.doesNotMatch(JSON.stringify(args), /discord(?:\.gg\/|(?:app)?\.com\/invite\/)|dsc\.gg\//i);
      }
  } finally {
    await closePool();
  }
});

const note = "Front desk has a replacement badge.",
  reason = "The badge has been replaced.";
const allTypes = joinList(TICKET_TYPES.map((t) => t.name));
const mutations = (run: Run) =>
  run.calls.filter((c) => ["send", "edit", "editThread", "editChannel", "addMember", "removeMember", "setPermissions"].includes(c.method));
const saved = (rig: TemplateRig) =>
  JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild=? and module='tickets'", G)[0]?.value ?? "{}");
function snapshot(rig: TemplateRig) {
  return [
    "tickets_tickets",
    "tickets_state",
    "tickets_pings",
    "tickets_panels",
    "tickets_faq",
    "core_settings",
    "core_timers",
    "core_queue",
  ].map((table) => rig.query("select * from " + table + " order by rowid"));
}
const timer = (rig: TemplateRig, kind: string) =>
  rig.query<{ due: number }>("select due from core_timers where module='tickets' and kind=? and key='1'", kind)[0]?.due;

interface Press {
  name: string;
  args: Args;
  done: string;
  card(rig: TemplateRig, ticket: Stored): Promise<Run>;
  before?: (rig: TemplateRig, ticket: Stored) => Promise<Run>;
  values?: Args;
  verify?: (rig: TemplateRig, ticket: Stored, run: Run) => void;
}
const claimOther = (rig: TemplateRig, t: Stored) => card(rig, t, "claim", { user: BO });
const closeCard = (rig: TemplateRig, t: Stored, when = "now") =>
  card(rig, t, "sclose", { modal: "tickets-staff-close", fields: { when, reason } });
const memberCommand = (rig: TemplateRig, t: Stored, adding: boolean) =>
  rig.command("ticket " + (adding ? "add-member" : "remove-member"), { member: BO.id }, { channel: t.channel_id });
const hasSend = (run: Run, channel: string, pattern: RegExp) =>
  assert.ok(
    calls(run, "send").some((c) => c.args[0] === channel && pattern.test(words(c.args[1]))),
    String(pattern),
  );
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
          [{ role: TEAM }, null],
          [{ role: REPORT }, { allow: ["view", "send", "history"] }],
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

for (const update of [false, true])
  test(
    update ? "updating a stale panel edits its original message" : "posting a panel subscribes its poster and remembers who set it up",
    options,
    async (t) => {
      const twins = [];
      for (const page of [false, true]) {
        const rig = await fixture(t);
        const posted = update ? await panel(rig, IDS.general, BO) : undefined;
        if (update) rig.exec("update tickets_panels set version='old'");
        const run = page
          ? await setup(
              rig,
              { action: "panel", ...(posted ? { message: posted.panelId } : { panel: "main", tickets_channel: IDS.general }) },
              "manager",
            )
          : await rig.command("ticket panel", {}, { user: BO, permissions: ["manageServer"] });
        ok(run);
        const p = rig.query<any>("select * from tickets_panels")[0]!;
        assert.ok(p && p.version !== "old");
        if (page) assert.deepEqual(answer(run), { done: update ? PAGE.done.updated : PAGE.done.posted });
        if (posted) assert.equal(p.message_id, posted.panelId);
        const writes = mutations(run);
        assert.deepEqual(
          writes.map((c) => c.method),
          [update ? "edit" : "send"],
        );
        twins.push({
          panel: { ...p, message_id: "panel", posted_at: !!p.posted_at },
          body: writes[0]!.args.at(-1),
          setupBy: rig.query("select setup_by from tickets_state"),
          pings: rig.query('select user_id,type,"on" from tickets_pings order by type'),
        });
        assert.deepEqual(twins.at(-1)!.setupBy, [{ setup_by: BO.id }]);
        assert.deepEqual(
          twins.at(-1)!.pings,
          ["appeal", "report", "support"].map((type) => ({ user_id: BO.id, type, on: 1 })),
        );
      }
      assert.deepEqual(twins[1], twins[0]);
    },
  );

test("saving or clearing the FAQ writes the same row as the setup card", options, async (t) => {
  const twins = [];
  for (const page of [false, true]) {
    const rig = await fixture(t),
      { cardId } = await panel(rig);
    const rows = [];
    for (const faq of ["  Bring the receipt.  ", ""]) {
      if (page)
        assert.deepEqual(answer(await setup(rig, { action: "faq", faq })), { done: faq ? PAGE.done.faqSaved("18") : PAGE.done.faqCleared });
      else ok(await rig.click("tickets:setup:faq", { messageId: cardId, modal: "tickets-faq", fields: { faq } }));
      const stored = rig.query("select * from tickets_faq");
      assert.equal(stored[0]!.text, faq.trim());
      rows.push(stored);
    }
    twins.push(rows);
  }
  assert.deepEqual(twins[1], twins[0]);
});

type Bad = {
  name: string;
  args: Args;
  text: string;
  change?: string;
  discord?: [string, string];
  actor?: "manager";
  values?: Args;
  bot?: boolean;
  missing?: boolean;
};
const R = PAGE.refusal;
const bad: Bad[] = [
  { name: "a missing ticket", args: { action: "join", number: 92 }, text: R.gone },
  {
    name: "staff for a different type",
    args: { action: "note", note },
    text: R.staff("Support"),
    actor: "manager",
    values: { team_support: [REPORT] },
  },
  { name: "a closed ticket", args: { action: "join" }, text: R.closed, change: "status='closed'" },
  { name: "closing twice", args: { action: "close" }, text: R.alreadyClosed, change: "status='closed'" },
  { name: "reopening an open ticket", args: { action: "reopen" }, text: R.open },
  { name: "taking one's own claim", args: { action: "take" }, text: R.yoursAlready, change: "claimed_by='" + ADA.id + "'" },
  { name: "unclaiming an unclaimed ticket", args: { action: "unclaim" }, text: R.nobodyHasIt },
  { name: "saving the same priority", args: { action: "priority", priority: 1 }, text: R.samePriority },
  { name: "moving to the same type", args: { action: "move", to: "support" }, text: R.pickType },
  { name: "a second close request", args: { action: "close", how: "ask" }, text: R.askedAlready, change: "close_asked_at=1" },
  { name: "an expired reopen window", args: { action: "reopen" }, text: R.closedForGood, change: "status='closed', closed_at=1" },
  {
    name: "a deleted thread",
    args: { action: "reopen" },
    text: R.noReopenGone,
    change: "status='closed',closed_at=opened_at,extra='{\"gone\":true}'",
  },
  { name: "a fourth reopen", args: { action: "reopen" }, text: R.noMoreReopens, change: "status='closed',closed_at=opened_at,reopens=3" },
  { name: "adding a bot", args: { action: "add", tickets_member: BO.id }, text: R.bot, bot: true },
  { name: "adding a person outside the server", args: { action: "add", tickets_member: BO.id }, text: R.notInServer, missing: true },
  { name: "adding somebody already there", args: { action: "add", tickets_member: CY.id }, text: R.inAlready },
  { name: "removing somebody outside the ticket", args: { action: "remove", member: BO.id }, text: R.notIn },
  { name: "removing the opener", args: { action: "remove", member: CY.id }, text: R.isOpener },
  {
    name: "Discord refusing a thread member",
    args: { action: "add", tickets_member: BO.id },
    text: R.cantAddThread,
    discord: ["addMember", "Missing Permissions"],
  },
  {
    name: "Discord refusing a channel member",
    args: { action: "add", tickets_member: BO.id },
    text: R.cantChange,
    values: { where: "channel" },
    discord: ["addMember", "Missing Permissions"],
  },
  {
    name: "a busy thread",
    args: { action: "claim" },
    text: R.busy,
    discord: ["editThread", "rate limited by Discord (try it again later)"],
  },
  { name: "a blank note", args: { action: "note", note: "   " }, text: R.writeNote },
  { name: "an incomplete page press", args: { action: "pings" }, text: R.reload },
];
for (const b of bad)
  test("the page refuses " + b.name + " and keeps the previous state", options, async (t) => {
    const discord = server(t),
      rig = await fixture(t);
    await one(rig, b.values);
    rig.roles.set(BO.id, new Set([TEAM]));
    if (b.change) rig.exec("update tickets_tickets set " + b.change + " where guild_id=? and number=1", G);
    if (b.discord) rig.refusals.set(...b.discord);
    if (b.missing) rig.inServer.set(G + ":" + BO.id, null);
    if (b.bot) discord.members.set(BO.id, { bot: true });
    const before = snapshot(rig);
    refused(await act(rig, { number: 1, ...b.args }, b.actor), b.text);
    assert.deepEqual(snapshot(rig), before);
  });

for (const [name, args, text] of [
  ["an unknown panel message", { action: "panel", message: "800000000000000001" }, R.panelGone],
  ["a voice channel for private threads", { action: "panel", panel: "main", tickets_channel: IDS.lounge }, R.notText],
  ["a panel channel refusing posts", { action: "panel", panel: "main", tickets_channel: STAFF }, R.cantPost],
  ["the help desk's FAQ", { action: "faq", faq: "New answer." }, R.helpdesk],
  // With the help desk the FAQ form isn't on the page; its channel setting is unused, and the words say why.
  ["the FAQ channel with the help desk in the bot", { action: "faq", tickets_faqChannel: FAQ }, R.helpdesk],
  ["a hidden role ping", { action: "settings", form: "ping", tickets_pingRole: TEAM }, R.hidden],
  ["a team for a removed type", { action: "team", type: "partner", tickets_team: [] }, R.typeGone],
  ["an ambiguous panel press", { action: "panel", panel: "main", message: "800000000000000001" }, R.reload],
] as [string, Args, string][])
  test("setup refuses " + name, options, async (t) => {
    const rig = await fixture(t, args.action === "faq" ? ["tickets", "helpdesk"] : ["tickets"]);
    if (text === R.cantPost) rig.refuse.set(STAFF, "Missing Permissions");
    if (text === R.notText)
      server(t).channels.push({
        id: IDS.lounge,
        guild: G,
        type: "voice",
        name: "Lounge",
        topic: null,
        category: null,
        slowmode: 0,
        nsfw: false,
        position: 0,
        overwrites: [],
      });
    const before = snapshot(rig);
    refused(await setup(rig, args), text);
    assert.deepEqual(snapshot(rig), before);
  });

test("both staff reads translate a busy Discord member lookup", options, async (t) => {
  const rig = await fixture(t);
  await one(rig);
  rig.refusals.set("fetchMember", new Error("rate limited by Discord (try it again later)"));
  refused(await data(rig, "ticket", { number: 1 }), R.busy);
  refused(await data(rig, "overview", { part: "setup" }), R.busy);
});

test("timed-out ticket staff can open their queue but every staff control explains the timeout", options, async (t) => {
  const discord = server(t),
    rig = await fixture(t),
    { ticket } = await one(rig);
  rig.roles.set(BO.id, new Set([TEAM]));
  discord.members.set(BO.id, { timedOutUntil: Date.now() + HOUR });
  const before = snapshot(rig);
  for (const [action, more] of [
    ["join", {}],
    ["claim", {}],
    ["take", {}],
    ["unclaim", {}],
    ["move", {}],
    ["move", { values: ["appeal"] }],
    ["prio", { values: ["3"] }],
    ["note", { modal: "tickets-note", fields: { note } }],
    ["sclose", { modal: "tickets-staff-close", fields: { when: "ask" } }],
    ["sclose", { modal: "tickets-staff-close", fields: { when: "now" } }],
    ["reopen", {}],
    ["close", { modal: "tickets-close", fields: { reason } }],
  ] as [string, NonNullable<Parameters<typeof card>[3]>][]) {
    const run = await card(rig, ticket, action, { ...more, user: BO });
    ok(run);
    assert.equal(said(run), TEXT.timedOutStaff, action);
  }
  for (const command of ["close", "add-member", "remove-member"]) {
    const run = await rig.command("ticket " + command, command === "close" ? { reason } : { member: CY.id }, {
      user: BO,
      channel: ticket.channel_id,
    });
    assert.equal(said(run), TEXT.timedOutStaff, command);
  }
  assert.equal(said(await rig.click("tickets:pingme", { user: BO })), TEXT.timedOutStaff);
  const queue = await rig.command("ticket queue", {}, { user: BO });
  assert.ok(said(queue).includes("#1"));
  // Force the module check itself as well as camel's timeout gate in the permissions suite.
  refused(await act(rig, { action: "unclaim", number: 1 }, "manager"), R.timedOut);
  assert.deepEqual(snapshot(rig), before);
});

test("the panel poster handles tickets only while Discord still grants Manage Server", options, async (t) => {
  const rig = await fixture(t);
  settings(rig, { ...base, staffRoles: [] });
  const { panelId } = await panel(rig, IDS.general, BO);
  rig.inServer.set(G + ":" + BO.id, ["manageServer"]);
  const ticket = await open(rig, panelId);
  rig.inServer.set(G + ":" + BO.id, []);
  assert.equal(said(await card(rig, ticket, "claim", { user: BO })), TEXT.onlyStaffClaim);
  refused(await act(rig, { action: "claim", number: 1 }, "manager"), "You need Manage Server in this server to do that.");
  assert.equal((await read(rig, "ticket", { number: 1 }, "manager")).can_claim, false);
  rig.inServer.set(G + ":" + BO.id, ["manageServer"]);
  assert.equal((await read(rig, "ticket", { number: 1 }, "manager")).can_claim, true);
  assert.deepEqual(answer(await act(rig, { action: "claim", number: 1 }, "manager")), { done: PAGE.done.claimed });
  ok(await card(rig, ticket, "unclaim", { user: BO }));
  assert.equal(row(rig).claimed_by, "");
});

// Each successful comparison changes just one key. Sending its siblings matters for the picker forms.
const descriptors: Settings = SETTINGS;
interface SettingCase {
  key: string;
  form: string;
  field: string;
  good: unknown;
  bad: unknown;
  typed?: string;
  badTyped?: string;
}
const cases: SettingCase[] = [
  { key: "staffRoles", form: "staff", field: "tickets_staffRoles", good: [TEAM], bad: ["bad"] },
  { key: "logChannel", form: "staff", field: "tickets_logChannel", good: STAFF, bad: "bad" },
  { key: "transcriptChannel", form: "staff", field: "tickets_transcriptChannel", good: LOG, bad: "bad" },
  { key: "where", form: "opening", field: "where", good: "channel", bad: "forum" },
  { key: "category", form: "opening", field: "tickets_category", good: CATEGORY, bad: "bad" },
  { key: "deleteAfter", form: "opening", field: "tickets_deleteAfter", good: 2 * DAY, bad: 0, typed: "2d", badTyped: "0s" },
  { key: "maxOpen", form: "opening", field: "maxOpen", good: 4, bad: 6, typed: "4", badTyped: "6" },
  { key: "blockedRole", form: "opening", field: "tickets_blockedRole", good: REPORT, bad: "bad" },
  { key: "pingRole", form: "ping", field: "tickets_pingRole", good: TEAM, bad: "bad" },
  { key: "remindStaff", form: "quiet", field: "tickets_remindStaff", good: 2 * HOUR, bad: 8 * DAY, typed: "2h", badTyped: "8d" },
  { key: "quietClose", form: "quiet", field: "tickets_quietClose", good: 4 * DAY, bad: 31 * DAY, typed: "4d", badTyped: "31d" },
  { key: "ratings", form: "ratings", field: "ratings", good: false, bad: "maybe" },
  { key: "transcripts", form: "transcripts", field: "transcripts", good: false, bad: "maybe" },
  { key: "ai", form: "ai", field: "ai", good: "sort", bad: "on" },
  { key: "faqChannel", form: "faq", field: "tickets_faqChannel", good: FAQ, bad: "bad" },
  ...TICKET_TYPES.map((t) => ({ key: `team_${t.id}` as const, form: "team", field: "tickets_team", good: [REPORT], bad: ["bad"] })),
];
const pageFields = (c: SettingCase, value: unknown): Args => {
  const action =
    c.form === "team"
      ? { action: "team", type: c.key.slice(5) }
      : c.form === "faq"
        ? { action: "faq", faq: "" }
        : { action: "settings", form: c.form };
  return { ...action, [c.field]: value };
};
function slash(rig: TemplateRig, c: SettingCase, bad: boolean) {
  const value = bad ? c.bad : c.good;
  const typed = bad ? c.badTyped : c.typed;
  const action = typed !== undefined ? "ask" : !bad && typeof value === "boolean" ? "flip" : "set";
  return rig.click(
    "core:s:" + action + ":tickets:" + c.key,
    typed !== undefined
      ? { modal: "core-value", fields: { value: typed } }
      : action === "set"
        ? { values: Array.isArray(value) ? value : [String(value)] }
        : {},
  );
}
for (const c of cases)
  test("the page and /settings save the same " + descriptors[c.key]!.label + " and refuse an invalid value", options, async (t) => {
    server(t);
    const source = c.key === "pingRole" ? await filesFor({ flag: "ROLE_PINGS" }) : ["tickets"];
    const results = [];
    for (const page of [false, true]) {
      const rig = await fixture(t, source);
      if (["deleteAfter", "category"].includes(c.key)) settings(rig, { where: "channel" });
      const run = page ? await setup(rig, pageFields(c, c.good)) : await slash(rig, c, false);
      ok(run);
      if (page) {
        const label = descriptors[c.key]!.label;
        const done =
          c.form === "team"
            ? PAGE.done.team(TICKET_TYPES.find((t) => t.id === c.key.slice(5))!.name)
            : c.form === "faq"
              ? PAGE.done.faqCleared
              : PAGE.done.saved(label);
        assert.deepEqual(answer(run), { done });
      } else assert.ok(said(run).includes("Saved: " + descriptors[c.key]!.label + "."), said(run));
      assert.deepEqual(saved(rig)[c.key], c.good);
      results.push({ stored: rig.query("select * from core_settings where module='tickets'"), writes: mutations(run) });
      const before = snapshot(rig);
      const no = page ? await setup(rig, pageFields(c, c.bad)) : await slash(rig, c, true);
      if (page) {
        const kind = descriptors[c.key]!.kind;
        if (kind === "toggle" || kind === "choice") assert.equal(no.outcome.reason, "request");
        else {
          const checked = checkSetting({ id: "tickets", title: "Tickets", settings: SETTINGS }, c.key, c.bad);
          assert.ok(!checked.ok);
          refused(no, checked.words);
        }
      } else {
        ok(no);
        assert.ok(!said(no).includes("Saved: " + descriptors[c.key]!.label + "."));
      }
      assert.deepEqual(snapshot(rig), before, c.key);
    }
    assert.deepEqual(results[1], results[0]);
  });

// core.checkSettingIn (an id must be in this server) is in core-helpers' newer core; until this branch is on it, skip.
const checksIn = readFileSync(new URL("../templates/lib/core/module.ts", import.meta.url), "utf8").includes("checkSettingIn(");
test("channel and role pickers refuse ids outside this server in both settings surfaces",
  { ...options, skip: options.skip || (!checksIn && "core.checkSettingIn isn't in this branch's core yet") }, async (t) => {
  server(t);
  const foreignRole = "100000000000000079";
  for (const c of cases.filter((c) => ["channel", "role", "roles"].includes(descriptors[c.key]!.kind))) {
    const rig = await fixture(t, c.key === "pingRole" ? await filesFor({ flag: "ROLE_PINGS" }) : ["tickets"]);
    settings(rig, { where: "channel" });
    const kind = descriptors[c.key]!.kind;
    const bad = kind === "channel" ? IDS.otherGeneral : kind === "role" ? foreignRole : [foreignRole];
    const before = snapshot(rig);
    const page = await setup(rig, pageFields(c, bad));
    assert.equal(page.outcome.reason, "refused", c.key);
    const discord = await slash(rig, { ...c, bad }, true);
    ok(discord);
    const explanation = page.outcome.error!;
    plain(explanation);
    assert.ok(said(discord).includes(explanation), said(discord));
    assert.deepEqual(snapshot(rig), before);
  }
});

test("forms clear omitted pickers, keep omitted scalar values and leave channel-only settings alone for threads", options, async (t) => {
  server(t);
  const rig = await fixture(t);
  settings(rig, {
    ...base,
    category: CATEGORY,
    where: "channel",
    deleteAfter: 3 * DAY,
    blockedRole: REPORT,
    maxOpen: 4,
    quietClose: 5 * DAY,
    ratings: false,
  });
  assert.deepEqual(answer(await setup(rig, { action: "settings", form: "staff", tickets_staffRoles: [] })), {
    done: PAGE.done.saved(joinList([SETTINGS.staffRoles.label, SETTINGS.logChannel.label, SETTINGS.transcriptChannel.label])),
  });
  assert.deepEqual([saved(rig).staffRoles, saved(rig).logChannel, saved(rig).transcriptChannel], [[], null, null]);
  assert.deepEqual(
    answer(await setup(rig, { action: "settings", form: "opening", where: "thread", tickets_deleteAfter: 0, tickets_category: "bad" })),
    { done: PAGE.done.saved(joinList([SETTINGS.where.label, SETTINGS.blockedRole.label])) },
  );
  assert.deepEqual([saved(rig).category, saved(rig).deleteAfter, saved(rig).blockedRole, saved(rig).maxOpen], [CATEGORY, 3 * DAY, null, 4]);
  const before = snapshot(rig);
  for (const fields of [
    { form: "opening", tickets_deleteAfter: 0, tickets_category: "bad" },
    { form: "ratings" },
    { form: "quiet" },
    { form: "ai" },
    { form: "transcripts" },
  ]) {
    assert.deepEqual(answer(await setup(rig, { action: "settings", ...fields })), { done: PAGE.done.nothing });
  }
  assert.deepEqual(snapshot(rig), before);
  settings(rig, { where: "channel", category: CATEGORY, deleteAfter: 3 * DAY });
  assert.deepEqual(answer(await setup(rig, { action: "settings", form: "opening" })), { done: PAGE.done.saved(SETTINGS.category.label) });
  assert.deepEqual([saved(rig).category, saved(rig).deleteAfter], [null, 3 * DAY]);
});

test("an invalid sibling refuses the entire form before any settings or Discord writes", options, async (t) => {
  server(t);
  const rig = await fixture(t);
  const before = snapshot(rig);
  const args = {
    action: "settings",
    form: "staff",
    tickets_staffRoles: [TEAM],
    tickets_logChannel: STAFF,
    tickets_transcriptChannel: "bad",
  };
  const no = await setup(rig, args);
  const check = checkSetting({ id: "tickets", title: "Tickets", settings: SETTINGS }, "transcriptChannel", "bad");
  assert.ok(!check.ok);
  refused(no, check.words);
  assert.deepEqual(mutations(no), []);
  assert.deepEqual(snapshot(rig), before);
});

test("the made staff channel follows Ticket staff once and a newly selected channel gets its first message once", options, async (t) => {
  server(t);
  const rig = await fixture(t),
    { cardId } = await panel(rig);
  ok(await rig.click("tickets:setup:make", { messageId: cardId }));
  const made = saved(rig).logChannel;
  assert.ok(made);
  const fields = {
    action: "settings",
    form: "staff",
    tickets_staffRoles: [TEAM],
    tickets_logChannel: STAFF,
    tickets_transcriptChannel: LOG,
  };
  const run = await setup(rig, fields);
  assert.deepEqual(answer(run), { done: PAGE.done.saved(joinList(["Ticket staff", "Staff channel", "Transcripts channel"])) });
  assert.deepEqual(
    calls(run, "setPermissions").map((c) => c.args.slice(0, 3)),
    [[made, { role: TEAM }, { allow: ["view", "send", "history"] }]],
  );
  assert.deepEqual(
    calls(run, "send").map((c) => c.args[0]),
    [STAFF],
  );
  assert.ok(words(calls(run, "send")[0]!.args[1]).includes("New tickets show up here"));
  assert.equal(run.sql.filter((s) => /insert into core_settings/i.test(s)).length, 3);
  const again = await setup(rig, fields);
  assert.deepEqual(answer(again), { done: PAGE.done.nothing });
  assert.deepEqual(mutations(again), []);
  assert.ok(!again.sql.some((s) => /insert into core_settings/i.test(s)));
});

test("a type team writes only its own key and an empty team hands it back to Ticket staff", options, async (t) => {
  server(t);
  const source = await filesFor();
  // The team hook has no public Discord side effect. Observe entry while keeping its full implementation.
  const path = "lib/tickets/setup.ts",
    start = '  if (changed.includes("staffRoles"))';
  assert.ok(source[path]!.includes(start));
  source[path] = source[path]!.replace(start, '  console.log("Changed tickets " + JSON.stringify(changed));\n' + start);
  const rig = await fixture(t, source);
  settings(rig, { staffRoles: [TEAM] });
  for (const [roles, changed] of [
    [[REPORT], true],
    [[REPORT], false],
    [[], true],
  ] as [string[], boolean][]) {
    const run = await setup(rig, { action: "team", type: "report", tickets_team: roles });
    assert.deepEqual(answer(run), { done: roles.length ? PAGE.done.team("Report a member") : PAGE.done.teamStaff("Report a member") });
    assert.deepEqual(
      run.logs.filter((l) => l.includes("Changed tickets")).map((l) => l.slice(l.indexOf("Changed tickets"))),
      changed ? ['Changed tickets ["team_report"]'] : [],
    );
    assert.deepEqual(saved(rig), { staffRoles: [TEAM], team_report: roles });
    assert.equal(
      (await read(rig, "overview", { part: "setup" })).types.find((v: Args) => v.id === "report").handled_by,
      roles.length ? "<@&" + REPORT + ">" : "<@&" + TEAM + "> " + PAGE.ticketStaff,
    );
  }
});

function checkWords(value: unknown, key = "") {
  if (Array.isArray(value)) {
    for (const item of value) checkWords(item, key);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) checkWords(v, k);
    return;
  }
  if (typeof value !== "string") return;
  if (key === "handled_by" || key === "pinged") {
    assert.ok(
      [PAGE.noRoles, PAGE.ownerPinged].includes(value as typeof PAGE.noRoles) ||
        /^(?:<@&?\d{15,20}>)(?: <@&?\d{15,20}>)*(?: \(Ticket staff\))?$/.test(value),
      value,
    );
  } else if (
    ![
      "id",
      "user_id",
      "opener_id",
      "claimer_id",
      "closed_by",
      "channel_id",
      "message_id",
      "avatar",
      "transcript_channel",
      "transcript_message",
      "member",
      "staffRoles",
      "logChannel",
      "transcriptChannel",
      "team",
      "faqChannel",
      "category",
      "pingRole",
      "blockedRole",
    ].includes(key)
  )
    plain(value);
}
test("every visible line, row and message on the busy server reads as plain text", options, async (t) => {
  const rig = await fixture(t),
    { people } = await seedBusyServer(rig);
  for (const part of ["top", "stats", "setup"]) checkWords(await read(rig, "overview", { part }));
  for (const view of ["open", "closed"])
    for (const page of [1, 2]) {
      checkWords(await read(rig, "tickets", { view, page, limit: 25 }));
    }
  for (const person of people) checkWords(await read(rig, "tickets", { view: "member", member: person.id }));
  for (const { number } of rig.query<{ number: number }>("select number from tickets_tickets where guild_id=?", G)) {
    checkWords(await read(rig, "ticket", { number }));
    checkWords(await read(rig, "ticket", { number, part: "messages" }));
  }
  for (const value of Object.values(R)) {
    const words = typeof value === "function" ? value("Report a member") : value;
    plain(words);
    assert.ok(words.endsWith(".") && words.length <= 200, words);
  }
});

for (const code of ["camel_app_dm_not_used", "camel_app_dm_count", "camel_app_dm_ceiling"] as const)
  test("the opener's refused transcript DM leaves one staff copy and no retry for " + code, options, async (t) => {
    const rig = await fresh(t, await filesFor({ flag: "TRANSCRIPT_DM" })),
      { ticket } = await one(rig);
    rig.addHistory(ticket.channel_id, "The badge is ready.", { user: CY });
    const error = camelRuleMessage[code];
    rig.refusals.set("dm", new Error(error));
    assert.deepEqual(answer(await act(rig, { action: "close", number: 1, how: "now", reason })), { done: PAGE.done.closed });
    const job = await minute(rig);
    const dm = calls(job, "dm");
    assert.equal(dm.length, 1);
    assert.equal(dm[0]!.args[0], CY.id);
    assert.equal((dm[0]!.args[1] as { files: unknown[] }).files.length, 1);
    const posts = job.actions.filter((a) => a.type === "send" && a.channel === LOG);
    assert.equal(posts.length, 1);
    const post = posts[0]!;
    assert.ok(post.type === "send" && post.message.files?.length === 1);
    assert.deepEqual([row(rig).status, row(rig).transcript_message_id], ["closed", post.id]);
    assert.deepEqual(rig.query("select tries from core_queue where module='tickets' and kind='transcript'"), []);
    const again = await minute(rig);
    assert.deepEqual(calls(again, "dm"), []);
    assert.ok(!calls(again, "send").some((c) => c.args[0] === LOG));
    const window = await read(rig, "ticket", { number: 1 });
    assert.deepEqual([window.transcript_channel, window.transcript_message], [LOG, post.id]);
    assert.ok(!JSON.stringify(window).includes(error));
    assert.doesNotMatch(JSON.stringify(window), /camel_app_dm|Camel's app|move this bot|ask camel-builder|Not sent:/i);
  });
