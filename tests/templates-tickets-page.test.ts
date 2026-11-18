import assert from "node:assert/strict";
import { after, test } from "node:test";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { PAGE, FORMS, PANELS, PING_MAX, PRIORITIES, ROLE_PINGS, TEXT, TICKET_TYPES, CLOSED_WINDOW } from "../templates/lib/tickets/config.ts";
import { span } from "../templates/lib/tickets/cards.ts";
import { SETTINGS } from "../templates/lib/tickets/settings.ts";
import { fitText, joinList } from "../templates/lib/core/text.ts";
import { ALL_IN_ONE, IDS, PAGE_PEOPLE, TemplateRig, checkBotClean, pageBudgetProblems } from "./template-harness.ts";
import {
  ADA,
  BO,
  CY,
  DAY,
  G,
  LOG,
  REPORT,
  STAFF,
  TEAM,
  ZONE,
  act,
  answer,
  base,
  calls,
  checkStatsCards,
  closePool,
  data,
  filesFor,
  flags,
  fresh,
  numbers as n,
  ok,
  one,
  open,
  options,
  panel,
  plain,
  pool,
  read,
  row,
  said,
  seedBusyServer,
  server,
  settings,
  snapshot,
  words,
  type Args,
  type Stored,
} from "./templates-tickets-page-rig.ts";

async function compile() {
  const { files } = await assembleTemplate(["tickets"]);
  const checked = await checkBotClean(files, { pool: pool() });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const page = checked.pages!.find((p) => p.id === "tickets")!;
  assert.ok(page);
  return { checked, page };
}
let compilation: ReturnType<typeof compile>;
const compiled = () => (compilation ??= compile());
const lit = (p?: PageProp) => (p && "lit" in p ? p.lit : undefined);
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const datesInServer = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const date = (ms: number) => datesInServer.format(ms);
async function seed() {
  const rig = await TemplateRig.start(["tickets"], pool());
  seededRig = rig;
  const busy = await seedBusyServer(rig);
  return { rig, ...busy, tickets: rig.query<Stored>("select * from tickets_tickets where guild_id=? order by number", G) };
}
let seededRig: TemplateRig | undefined;
after(async () => {
  seededRig?.close();
  await closePool();
});
let seeded: ReturnType<typeof seed>;
const board = () => (seeded ??= seed());

test("Tickets checks clean alone and in the all-in-one and uses three data handlers and two methods", options, async () => {
  const { checked } = await compiled();
  const all = await checkBotClean((await assembleTemplate([...ALL_IN_ONE])).files, { pool: pool() });
  assert.deepEqual([all.problems, all.warnings], [[], []]);
  for (const bot of [checked, all]) {
    assert.ok(bot.pages?.some((p) => p.id === "tickets"));
    const ui = bot.manifest!.ui!;
    const byModule = Object.fromEntries(
      ALL_IN_ONE.map((id) => [
        id,
        {
          data: Object.keys(ui.data).filter((k) => k.startsWith(id + "_")),
          methods: Object.keys(ui.methods).filter((k) => k.startsWith(id + "_")),
        },
      ]),
    );
    assert.deepEqual(byModule.tickets!.data.sort(), ["tickets_overview", "tickets_ticket", "tickets_tickets"]);
    assert.deepEqual(byModule.tickets!.methods.sort(), ["tickets_act", "tickets_setup"]);
    assert.deepEqual(pageBudgetProblems(byModule), []);
  }
});

test("the compiled tabs fetch in display order and both ticket tables open the ticket window", options, async () => {
  const { checked, page } = await compiled();
  assert.deepEqual([page.access, lit(page.title)], ["guildAdmin", "Tickets"]);
  const counts: Record<string, number> = {};
  for (const { t } of nodes(page.root)) counts[t] = (counts[t] ?? 0) + 1;
  assert.deepEqual(counts, {
    Page: 1,
    Section: 45,
    Text: 66,
    Stat: 4,
    Tabs: 1,
    Tab: 4,
    Table: 6,
    Chart: 1,
    List: 9,
    Switch: 3,
    Form: 6,
    Field: 22,
    Button: 14,
    Tag: 3,
    DiscordLink: 3,
    Window: 1,
    Person: 3,
  });
  const args = page.data.map((fetch) => [
    fetch.name,
    Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, "lit" in v ? v.lit : "row" in v ? "row." + v.row.join(".") : v])),
  ]);
  assert.deepEqual(args, [
    ["tickets_overview", { part: "top" }],
    ["tickets_tickets", { view: "open", show: "all", page: 1, limit: 10 }],
    ["tickets_tickets", { view: "closed", when: "all", rating: "all", page: 1, limit: 10 }],
    ["tickets_overview", { part: "stats" }],
    ["tickets_overview", { part: "setup" }],
    ["tickets_ticket", { number: "row.number" }],
    ["tickets_ticket", { number: "row.number", part: "messages" }],
    ["tickets_tickets", { view: "member", member: "row.opener_id", except: "row.number", page: 1, limit: 5 }],
  ]);
  const ui = checked.manifest!.ui!;
  const access = {
    data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])),
  };
  assert.equal(prunePage(page, "member", access), null);
  for (const who of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, who, access)!;
    assert.deepEqual(tree.data, page.data);
    assert.deepEqual([...tree.methods].sort(), ["tickets_act", "tickets_setup"]);
    const parts = [...nodes(tree.root)];
    const ids = parts.filter((p) => p.t === "Window" && p.row).map((p) => lit(p.p?.id));
    assert.deepEqual(ids, ["ticket"]);
    assert.deepEqual(
      parts.filter((p) => p.p?.opens).map((p) => lit(p.p?.opens)),
      ["ticket", "ticket"],
    );
    const tab = parts.find((p) => p.t === "Tab" && lit(p.p?.title) === "Settings")!;
    assert.equal(lit(tab.c!.filter(isPageNode)[0]!.p?.title), "Needs fixing");
  }
});

test("the notes list is hidden while the ticket window explains why its notes are private", options, async () => {
  const { page } = await compiled();
  const ticket = page.data.findIndex((fetch) => fetch.name === "tickets_ticket" && !fetch.args.part);
  assert.notEqual(ticket, -1);
  const section = [...nodes(page.root)].find((n) => n.t === "Section" && lit(n.p?.title) === "Notes for staff")!;
  const parts = [...nodes(section)];
  const hidden = { data: ticket, path: ["notes_hidden_line"] };
  const list = parts.find((n) => n.t === "List")!;
  assert.deepEqual(list.p?.of, { data: ticket, path: ["notes"] });
  assert.deepEqual(list.p?.unless, hidden);
  const explanation = parts.find((n) => n.t === "Text" && n.c?.some((c) => "path" in c && c.path[0] === "notes_hidden_line"))!;
  assert.deepEqual(explanation.p?.when, hidden);
  assert.deepEqual(explanation.c, [hidden]);
});

test("ticket controls use the same labels, choices and limits as the cards and settings panel", options, async () => {
  const { page } = await compiled();
  const parts = [...nodes(page.root)];
  const field = (name: string) => {
    const node = parts.find((p) => ["Field", "Switch"].includes(p.t) && lit(p.p?.name) === name);
    assert.ok(node, name);
    return node.p!;
  };
  for (const [key, setting] of Object.entries(SETTINGS)) {
    if (key.startsWith("team_")) continue;
    const name = ["channel", "role", "roles", "duration"].includes(setting.kind) ? "tickets_" + key : key;
    const props = field(name);
    // The AI choice sits under its own "AI" heading on the page, so its field says what it picks.
    assert.equal(lit(props.label), key === "ai" ? "What the AI does" : setting.label);
    if (setting.kind === "duration") assert.deepEqual([lit(props.min), lit(props.max)], [setting.min, setting.max]);
    if (setting.kind === "choice")
      assert.deepEqual(
        lit(props.choices),
        Object.entries(setting.choices).map(([value, label]) => ({ label, value })),
      );
  }
  for (const label of [TEXT.takeOver, TEXT.pingMeLong]) assert.ok(parts.some((p) => lit(p.p?.label) === label));
  assert.deepEqual(
    lit(field("priority").choices),
    PRIORITIES.map((p, value) => ({ label: p.split(" ")[1], value })),
  );
  assert.equal(lit(field("faq").max), FORMS["tickets-faq"].fields[0]!.max);
  const { rig } = await board();
  assert.equal(
    (await read(rig, "ticket", { number: 1 })).close_choices[0].label,
    FORMS["tickets-staff-close"].fields[1]!.options![0]!.label,
  );
});

test("each read on a new bot gives its declared empty shape without calling Discord", options, async (t) => {
  const rig = await TemplateRig.start(await filesFor({ pingUsers: [CY.id], ownerFallback: "no-staff-channel" }), pool());
  t.after(() => rig.close());
  const HOUR = 3_600_000;
  // A new server's page shows what the code does: every setting at its default, the types, the panel to post, and the
  // next step on the Open, Closed and Stats tabs.
  const settingsAtDefault = { where: "thread", maxOpen: 1, ai: "answer", remindStaff: HOUR, quietClose: 2 * DAY, deleteAfter: DAY, ratings: true, transcripts: true };
  assert.deepEqual(
    settingsAtDefault,
    Object.fromEntries(Object.entries(SETTINGS).flatMap(([key, s]) => ("default" in s ? [[key, s.default]] : []))),
  );
  const empty = {
    waiting: 0,
    unclaimed: 0,
    closed_today: 0,
    first_answer: PAGE.noAnswers,
    start_line: PAGE.startLine,
    periods: [
      { id: "7d", label: PAGE.periods.week, opened: 0, closed: 0, rating: PAGE.noRating },
      { id: "30d", label: PAGE.periods.month, opened: 0, closed: 0, rating: PAGE.noRating },
      { id: "all", label: PAGE.periods.all, opened: 0, closed: 0, rating: PAGE.noRating },
    ],
    days: [],
    by_type: TICKET_TYPES.map((type) => ({ id: type.id, type: type.name, open: 0, waiting: 0, unclaimed: 0 })),
    staff: [],
    stats_line: PAGE.statsStart,
    problems: [],
    staffRoles: [],
    ...settingsAtDefault,
    role_pings: ROLE_PINGS,
    faq_here: true,
    can_ping: false,
    pinged: false,
    types: TICKET_TYPES.map((type) => ({
      id: type.id,
      type: type.emoji + " " + type.name,
      form_line: PAGE.formLine(type.questions?.length ?? 0),
      handled_by: PAGE.noRoles,
      pinged: PAGE.ownerPinged,
      team: [],
    })),
    panels: PANELS.map((p) => ({ id: p.id, title: p.title, offers_line: PAGE.offers(joinList(p.types.map((id) => TICKET_TYPES.find((type) => type.id === id)!.name))) })),
    posted: [],
  };
  const typeChoices = [{ label: PAGE.everyType, value: "all" }, ...TICKET_TYPES.map((type) => ({ label: type.name, value: type.id }))];
  const noFlags = Object.fromEntries(flags.map((k) => [k, false]));
  for (const [name, args, expected] of [
    ...["top", "stats", "setup"].map((part) => ["overview", { part }, empty]),
    ...["open", "closed", "member"].map((view) => ["tickets", { view, member: IDS.cy }, { rows: [], total: 0, type_choices: typeChoices }]),
    ["ticket", { number: 1 }, noFlags],
    ["ticket", { number: 1, part: "messages" }, noFlags],
  ] as [string, Args, unknown][]) {
    const run = await data(rig, name, args);
    ok(run);
    assert.deepEqual(run.outcome.result, expected);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data["tickets_" + name]!.output!, expected), null);
    assert.deepEqual(run.calls, []);
  }
  // Once the module's tables are there, the handlers answer a new server as the empty answer does: only the viewer's
  // own pings, the calendar's dates, the FAQ box and problem rows aren't known before.
  ok(await rig.command("help"));
  const viewerOnly = ["can_ping", "pinged", "ping_line", "no_ping_line", "days", "ai_line", "faq_text", "problems"];
  for (const part of ["top", "stats", "setup"]) {
    const got = answer(await data(rig, "overview", { part }));
    for (const [key, value] of Object.entries(got))
      if (!viewerOnly.includes(key)) assert.deepEqual(value, (empty as Record<string, unknown>)[key], part + " " + key);
  }
});

test("the preview fetches the real server as owner and manager and turns away a member", options, async () => {
  const { rig, people } = await board();
  const { page } = await compiled();
  for (const fetch of page.data) {
    const args = Object.fromEntries(
      Object.entries(fetch.args).map(([k, v]) => [k, "lit" in v ? v.lit : "row" in v && v.row[0] === "opener_id" ? people[0]!.id : 1]),
    );
    for (const who of ["owner", "manager", "member"] as const) {
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      if (who === "member") assert.deepEqual([run.outcome.reason, run.calls, run.sql], ["request", [], []]);
      else {
        ok(run);
        const live = await rig.pageAs(who, "data", fetch.name, args);
        ok(live);
        assert.deepEqual(run.outcome.result, live.outcome.result);
      }
    }
  }
});

function standing(t: Stored) {
  if (t.status === "closed") return "closed";
  if (t.close_asked_at) return "closing";
  if (!t.asked_at && ["waiting", "answering"].includes(t.ai_state)) return "ai";
  return t.last_side === "member" ? "staff" : "member";
}
const avatar = (id: string) => "https://cdn.discordapp.com/embed/avatars/" + String((BigInt(id) >> 22n) % 6n) + ".png";
const waitSince = (t: Stored) => (standing(t) === "staff" ? Math.max(t.last_at, t.asked_at) : t.last_at);
const order = (a: Stored, b: Stored) =>
  Number(standing(b) === "staff") - Number(standing(a) === "staff") ||
  Number(!!a.claimed_by) - Number(!!b.claimed_by) ||
  b.priority - a.priority ||
  waitSince(a) - waitSince(b) ||
  a.number - b.number;

test("the tiles count the matching open lists and the lists order, filter and identify their tickets", options, async () => {
  const { rig, tickets, people } = await board();
  const top = await read(rig, "overview", { part: "top" });
  const opened = tickets.filter((t) => t.status === "open").sort(order);
  const closed = tickets.filter((t) => t.status === "closed").sort((a, b) => b.closed_at - a.closed_at || b.number - a.number);
  const checkList = async (args: Args, expected: Stored[]) => {
    const got = await read(rig, "tickets", { ...args, limit: 25 });
    assert.equal(got.total, expected.length);
    assert.deepEqual(got.type_choices, [
      { label: PAGE.everyType, value: "all" },
      ...TICKET_TYPES.map((t) => ({ value: t.id, label: t.name })),
    ]);
    assert.equal(got.rows.length, Math.min(25, expected.length));
    for (const [i, t] of expected.slice(0, 25).entries()) {
      const r = got.rows[i],
        type = TICKET_TYPES.find((k) => k.id === t.type);
      assert.deepEqual(
        [r.id, r.number, r.ref, r.title, r.type_name, r.name, r.opener_id, r.opened_at, r.removed, r.avatar],
        [
          t.number,
          t.number,
          "#" + t.number,
          (type?.emoji ?? "🎫") + " " + t.type_name + " #" + t.number,
          type?.name ?? PAGE.typeRemoved(t.type_name),
          t.opener_name.replace(/[\u202e\u0007]/g, ""),
          t.opener_id,
          t.opened_at,
          !type,
          avatar(t.opener_id),
        ],
      );
      if (args.view === "open") {
        assert.deepEqual(
          [r.priority, r.priority_tone, r.claimer_id],
          [PAGE.priority[t.priority], ["muted", "default", "warning", "danger"][t.priority], t.claimed_by || undefined],
        );
        const state = standing(t);
        const wait = span(Date.now() - waitSince(t));
        const line =
          state === "staff"
            ? PAGE.stands.staff(wait)
            : state === "ai"
              ? PAGE.stands.ai
              : state === "member"
                ? PAGE.stands.member(wait)
                : PAGE.stands.closing(span(t.close_asked_at + DAY - Date.now()));
        assert.deepEqual([r.stands, r.stands_tone], [line, state === "staff" ? "warning" : state === "member" ? "default" : "muted"]);
      } else if (args.view === "closed")
        assert.deepEqual(
          [r.closed_at, r.closed_by, r.took, r.stars],
          [t.closed_at, t.closed_by || undefined, t.closed_at - t.opened_at, t.rating > 0 ? PAGE.stars(t.rating) : undefined],
        );
      else assert.equal(r.stands, t.status === "closed" ? PAGE.stands.closed(span(Date.now() - t.closed_at)) : PAGE.state[standing(t)]);
    }
    return got.total;
  };
  for (const show of ["all", "staff", "unclaimed", "mine", "member", "closing"]) {
    const expected = opened.filter(
      (t) => show === "all" || (show === "unclaimed" ? !t.claimed_by : show === "mine" ? t.claimed_by === ADA.id : show === standing(t)),
    );
    const total = await checkList({ view: "open", show }, expected);
    const tiles: Record<string, string> = { staff: "waiting", unclaimed: "unclaimed" };
    const tile = tiles[show];
    if (tile) assert.equal(top[tile], total);
  }
  for (const type of TICKET_TYPES)
    for (const view of ["closed", "open"]) {
      await checkList(
        { view, type: type.id },
        (view === "open" ? opened : closed).filter((t) => t.type === type.id),
      );
    }
  for (const when of ["all", "today", "7d", "30d"])
    for (const rating of ["all", "rated", "low"]) {
      await checkList(
        { view: "closed", when, rating },
        closed.filter(
          (t) =>
            (when === "all" ||
              (when === "today" ? date(t.closed_at) === date(Date.now()) : t.closed_at >= Date.now() - parseInt(when) * DAY)) &&
            (rating === "all" || (t.rating > 0 && (rating === "rated" || t.rating <= 2))),
        ),
      );
    }
  assert.equal(top.closed_today, closed.filter((t) => date(t.closed_at) === date(Date.now())).length);
  // The tile says the median first answer in words, as the queue's own span() rounds it; a busy server needs no start line.
  assert.deepEqual([top.first_answer, top.start_line, "mine" in top], ["3 minutes", undefined, false]);
  const member = people[0]!.id;
  await checkList(
    { view: "member", member, except: 1 },
    tickets.filter((t) => t.opener_id === member && t.number !== 1).sort((a, b) => b.opened_at - a.opened_at),
  );
});

test("the ticket window shows the state, people, form, staff notes and closing history for each ticket", options, async () => {
  const { rig, tickets } = await board();
  for (const t of tickets) {
    const w = await read(rig, "ticket", { number: t.number }),
      state = standing(t),
      open = t.status === "open";
    const extra = JSON.parse(t.extra);
    const gone = extra.gone || (t.kind === "channel" && !open && t.closed_at + DAY < Date.now());
    const canReopen = !open && !gone && t.closed_at + CLOSED_WINDOW > Date.now();
    const joined: string[] = JSON.parse(t.joined),
      helpers: string[] = JSON.parse(t.helpers),
      members: string[] = JSON.parse(t.members);
    assert.deepEqual(
      flags.filter((k) => w[k]),
      flags.filter(
        (k) =>
          (
            ({
              can_join: open && !joined.includes(ADA.id) && !helpers.includes(ADA.id),
              can_claim: open && !t.claimed_by,
              can_take: open && !!t.claimed_by && t.claimed_by !== ADA.id,
              can_unclaim: open && !!t.claimed_by,
              can_close: open,
              can_reopen: canReopen,
              can_note: open,
              can_add: open,
              can_priority: open,
              can_move: open,
            }) as Record<string, boolean>
          )[k],
      ),
      "#" + t.number,
    );
    const wait = span(Date.now() - waitSince(t));
    // A closed ticket's state is How it ended, so the window says it once.
    const stands =
      state === "closed"
        ? undefined
        : state === "closing"
          ? PAGE.standsLine.closing(span(t.close_asked_at + DAY - Date.now()))
          : state === "ai"
            ? PAGE.standsLine.ai
            : state === "staff"
              ? PAGE.standsLine.staff(wait)
              : PAGE.standsLine.member(t.opener_name.replace(/[\u202e\u0007]/g, ""), wait);
    assert.deepEqual(
      [w.state, w.stands_line, w.first_line, w.channel_id, w.gone_line, w.missing_line],
      [
        undefined,
        stands,
        t.first_reply_at ? PAGE.firstAfter("3 minutes") : open ? PAGE.noFirstYet : PAGE.noFirst,
        gone ? undefined : t.channel_id,
        extra.gone ? PAGE.gone : gone ? PAGE.channelDeleted : undefined,
        !open && !extra.gone && !canReopen ? PAGE.closedForGood : undefined,
      ],
    );
    assert.deepEqual(
      w.answers,
      JSON.parse(t.answers).map((a: Args, i: number) => ({ id: String(i), ...a })),
    );
    assert.deepEqual(
      w.notes,
      JSON.parse(t.notes).map((note: Args, i: number) => ({
        id: String(i),
        name: note.name,
        text: note.text,
        at: note.at,
        avatar: avatar(String(note.by)),
      })),
    );
    assert.deepEqual(
      w.lines,
      (extra.lines ?? []).map((text: string, i: number) => ({ id: String(i), text })),
    );
    assert.equal(w.state_tone, undefined);
    assert.deepEqual(
      [w.priority, w.priority_tag, w.priority_tone, w.claimer_id, w.has_line],
      [
        open ? t.priority : undefined,
        open ? PAGE.priority[t.priority] : undefined,
        open ? ["muted", "default", "warning", "danger"][t.priority] : undefined,
        (open && t.claimed_by) || undefined,
        open && !t.claimed_by ? PAGE.nobodyYet : undefined,
      ],
    );
    const files = [extra.files?.length && PAGE.files(extra.files.length), extra.tooBig?.length && PAGE.tooBig(extra.tooBig.length)]
      .filter(Boolean)
      .join(" ");
    assert.equal(w.files_line, files || undefined);
    assert.equal(w.wrote, !!(w.answers.length || w.lines.length || extra.heading || files));
    assert.deepEqual(
      [w.took_line, w.outcome, w.summary],
      [open ? undefined : span(t.closed_at - t.opened_at).replace(/^a/, "A"), (!open && t.outcome) || undefined, (!open && t.summary) || undefined],
    );
    assert.equal(w.heading, extra.heading);
    assert.deepEqual(
      w.move_choices,
      TICKET_TYPES.filter((k) => k.id !== t.type).map((k) => ({ label: k.emoji + " " + k.name, value: k.id })),
    );
    assert.deepEqual(w.close_choices, [
      { label: PAGE.closeNow, value: "now" },
      { label: PAGE.closeAsk("a day"), value: "ask" },
    ]);
    assert.equal(w.reopen_line, PAGE.reopenLine(2 - t.reopens));
    assert.equal(w.close_line, PAGE.closeLine("a day", t.rating >= 0));
    assert.equal(w.take_line, PAGE.takeLine);
    const roles = new Map<string, string[]>();
    for (const [who, role] of [
      [t.opener_id, PAGE.role.opener],
      ...members.filter((id) => id !== t.opener_id).map((id) => [id, PAGE.role.added]),
      [t.claimed_by, PAGE.role.claimer],
      ...joined.map((id) => [id, PAGE.role.joined]),
      ...helpers.map((id) => [id, PAGE.role.helper]),
    ]) {
      if (who) roles.set(who, [...(roles.get(who) ?? []), role!]);
    }
    assert.deepEqual(
      w.people,
      [...roles].map(([id, roles]) => ({
        id,
        number: t.number,
        ref: "#" + t.number,
        user_id: id,
        member: id,
        role_line: roles.join(" · "),
        can_remove: open && id !== t.opener_id && members.includes(id),
      })),
    );
    assert.deepEqual(
      [w.closed_at, w.closed_by, w.reason, w.rating_line, w.rating_note, w.transcript_channel, w.transcript_message],
      [
        open ? undefined : t.closed_at,
        (!open && t.closed_by) || undefined,
        (!open && t.close_reason) || undefined,
        open ? undefined : t.rating > 0 ? PAGE.rating(t.rating) : t.rating === -1 ? PAGE.notAsked : undefined,
        (!open && t.rating_note) || undefined,
        t.transcript_message_id ? LOG : undefined,
        t.transcript_message_id || undefined,
      ],
    );
    assert.equal(w.transcript_line, !open && !t.transcript_message_id ? PAGE.noTranscriptYet : undefined);
  }
  for (const [number, priority] of [
    [n.urgent, 3],
    [n.high, 2],
    [n.normal, 1],
    [n.low, 0],
  ]) {
    const t = row(rig, number);
    assert.deepEqual([standing(t), t.priority, t.claimed_by], ["staff", priority, ""]);
  }
  assert.equal(row(rig, n.mine).claimed_by, ADA.id);
  assert.equal(standing(row(rig, n.answered)), "member");
  assert.equal(standing(row(rig, n.asked)), "closing");
  assert.equal(standing(row(rig, n.ai)), "ai");
  assert.equal(row(rig, n.five).rating, 5);
  assert.equal(row(rig, n.lowRating).rating, 1);
  assert.equal(row(rig, n.left).rating, -1);
  assert.equal(row(rig, n.memberClosed).closed_by, row(rig, n.memberClosed).opener_id);
  assert.equal(row(rig, n.quiet).closed_by, "");
  assert.equal(row(rig, n.reopened).reopens, 1);
  assert.equal(row(rig, n.moved).type, "report");
  assert.equal(JSON.parse(row(rig, n.urgent).answers)[0].value.length, 1000);
  assert.equal(JSON.parse(row(rig, n.urgent).notes)[0].text.length, 1000);
});

test("ticket answers, notes, closing words and module text show Discord notation as plain words", options, async (t) => {
  const rig = await fresh(t),
    { ticket } = await one(rig);
  ok(await rig.command("ticket close", { reason: "Resolved." }, { channel: ticket.channel_id }));
  const hidden = "\u0007\u001b\u007f\u0085\u061c\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060\u2061\u2062\u2063\u2064\u2066\u2067\u2068\u2069\ufeff";
  const raw = `A${hidden}B <@${CY.id}> <@!${BO.id}> <@&${TEAM}> <#${STAFF}> <t:1700000000:F> </ticket close:${STAFF}> <:wave:${TEAM}> <a:spin:${REPORT}> 123456789012345`;
  const clean = "AB @someone @someone @role #channel 2023-11-14 22:13 UTC /ticket close :wave: :spin: someone";
  const name = `M${hidden}ika <@!${BO.id}>`;
  rig.exec(
    `update tickets_tickets set answers=?,notes=?,close_reason=?,outcome=?,rating_note=?,summary=?,extra=?,
      opener_name=?,type='retired',type_name=? where guild_id=? and number=?`,
    JSON.stringify([{ label: "Ask " + raw, value: "Answer " + raw }]),
    JSON.stringify([{ name: "By " + raw, by: ADA.id, at: ticket.opened_at, text: "Note " + raw }]),
    "Reason " + raw, "Outcome " + raw, "Rating " + raw, "Summary " + raw,
    JSON.stringify({ heading: "Heading " + raw, lines: ["Line " + raw] }), name, `Team ${name}`, G, ticket.number,
  );
  const w = await read(rig, "ticket", { number: ticket.number });
  for (const [label, text] of Object.entries({
    Ask: w.answers[0].label, Answer: w.answers[0].value, By: w.notes[0].name, Note: w.notes[0].text,
    Reason: w.reason, Outcome: w.outcome, Rating: w.rating_note, Summary: w.summary, Heading: w.heading, Line: w.lines[0].text,
  })) {
    assert.equal(text, label + " " + clean);
    plain(text);
  }
  const [listed] = (await read(rig, "tickets", { view: "closed" })).rows;
  assert.deepEqual(
    [listed.name, listed.type_name, listed.title],
    ["Mika @someone", PAGE.typeRemoved("Team Mika @someone"), "🎫 Team Mika @someone #1"],
  );
  for (const text of [listed.name, listed.type_name, listed.title]) plain(text);
});

test("a closed ticket without a transcript distinguishes disabled transcripts from a missing destination", options, async (t) => {
  const rig = await fresh(t);
  const config = { ...base, logChannel: null, transcriptChannel: null };
  settings(rig, { ...config, transcripts: false });
  const posted = await panel(rig);
  const ticket = await open(rig, posted.panelId);
  ok(await rig.command("ticket close", { reason: "Picked up at reception." }, { channel: ticket.channel_id }));
  for (const transcripts of [false, true]) {
    settings(rig, { ...config, transcripts });
    const window = await read(rig, "ticket", { number: ticket.number });
    assert.deepEqual(
      [window.transcript_line, window.transcript_channel, window.transcript_message, window.take_line],
      [transcripts ? PAGE.noTranscriptPlace : PAGE.noTranscriptOff, undefined, undefined, PAGE.takeLineQuiet],
    );
  }
});

test("message previews resolve Discord notation, describe files and cards, and skip deleted channels", options, async () => {
  const { rig } = await board();
  const run = await data(rig, "ticket", { number: 1, part: "messages" }),
    w = answer(run);
  assert.deepEqual(
    run.calls.map((c) => c.method),
    ["fetchMessages"],
  );
  assert.equal(w.messages_line, PAGE.messages(3));
  const [first, card, file] = w.messages;
  plain(file.text);
  assert.equal(first.text, "Thanks @Mika. See #channel 2024-11-03 00:30 America/Chicago /queue :parcel:");
  assert.deepEqual(
    [first.detail, card.text, card.detail, file.detail, file.files_line, file.text],
    [PAGE.staffWord, PAGE.card, PAGE.botWord, PAGE.role.opener, PAGE.attached(1),
      fitText("Pickup in #channel 2023-11-14 16:13 America/Chicago for someone. " + "Delivery receipt ".repeat(40).trim(), 400)],
  );
  for (const number of [n.gone, n.deleted]) {
    const gone = await data(rig, "ticket", { number, part: "messages" });
    assert.deepEqual([answer(gone).messages_line, gone.calls], [PAGE.messagesGone, []]);
  }
});

test("the calendar counts local days and the three periods agree with the Stats cards", options, async () => {
  const { rig, tickets } = await board(),
    stats = await read(rig, "overview", { part: "stats" });
  const today = date(Date.now());
  const dates = Array.from({ length: 30 }, (_, i) =>
    new Date(Date.parse(today + "T12:00:00Z") - (29 - i) * DAY).toISOString().slice(0, 10),
  );
  assert.deepEqual(
    stats.days,
    dates.map((day) => ({
      day,
      id: day,
      opened: tickets.filter((t) => date(t.opened_at) === day).length,
      closed: tickets.filter((t) => t.closed_at && date(t.closed_at) === day).length,
    })),
  );
  assert.deepEqual(
    stats.periods.map((p: Args) => [p.id, p.label]),
    [
      ["7d", PAGE.periods.week],
      ["30d", PAGE.periods.month],
      ["all", PAGE.periods.all],
    ],
  );
  const opened = tickets.filter((t) => t.status === "open");
  // Every type of the bot in its own order, then a removed type that still has open tickets, with the queue's counts.
  assert.deepEqual(
    stats.by_type,
    [...TICKET_TYPES.map((t) => t.id), ...[...new Set(opened.map((t) => t.type))].filter((id) => !TICKET_TYPES.some((t) => t.id === id))].map((id) => {
      const ofType = opened.filter((t) => t.type === id);
      return {
        id,
        type: TICKET_TYPES.find((t) => t.id === id)?.name ?? PAGE.typeRemoved("Partnership"),
        open: ofType.length,
        waiting: ofType.filter((t) => standing(t) === "staff").length,
        unclaimed: ofType.filter((t) => !t.claimed_by).length,
      };
    }),
  );
  assert.equal(stats.stats_line, undefined);
  assert.equal(stats.ai_line, PAGE.aiSolved("0", String(stats.periods[1].opened)));
  assert.equal(stats.cap_line, undefined);
  // /ticket queue's Stats count the types the viewer handles, so a ticket of a type taken out of the code counts on the
  // page only. Given a current type, the cards and the page agree line for line.
  assert.equal(stats.periods[2].opened, tickets.length);
  rig.exec("update tickets_tickets set type='support' where guild_id=? and number=?", G, n.removed);
  try {
    await checkStatsCards(rig, await read(rig, "overview", { part: "stats" }), opened.length);
  } finally {
    rig.exec("update tickets_tickets set type='partner' where guild_id=? and number=?", G, n.removed);
  }
});

test("the Discord queue pages through the same open tickets as Open, urgent first as the queue has always been", options, async () => {
  const { rig } = await board();
  const first = await rig.command("ticket queue");
  ok(first);
  const open = rig.query<Stored>("select * from tickets_tickets where guild_id=? and status='open'", G);
  // The queue card lists the viewer's types: urgent first, then the longest waiting on staff (queueOf).
  const since = (t: Stored) => (t.last_side === "member" ? Math.max(t.last_at, t.asked_at) : Infinity);
  const queued = open.filter((t) => TICKET_TYPES.some((type) => type.id === t.type))
    .sort((a, b) => b.priority - a.priority || since(a) - since(b) || a.number - b.number).map((t) => t.number);
  const actual: number[] = [];
  for (let i = 0; i < Math.ceil(queued.length / 10); i++) {
    const run = i ? await rig.click("tickets:q:" + i, { messageId: rig.lastMessageId(first) }) : first;
    ok(run);
    actual.push(...Array.from(said(run).matchAll(/\*\*#(\d+) /g), (m) => Number(m[1])));
  }
  assert.deepEqual(actual, queued);
  // The page's Open tab has the same tickets and a removed type's too, in its own order (the lists' test checks it).
  const list = await read(rig, "tickets", { view: "open", limit: 25 });
  const listed = [...list.rows, ...(await read(rig, "tickets", { view: "open", page: 2, limit: 25 })).rows].map((r) => r.number);
  assert.deepEqual([...listed].sort((a, b) => a - b), open.map((t) => t.number).sort((a, b) => a - b));
});

test("setup shows the saved settings, type teams, ping lists, FAQ and panel versions", options, async () => {
  const { rig } = await board();
  const s = await read(rig, "overview", { part: "setup" });
  assert.deepEqual(s.problems, []);
  assert.deepEqual(
    [
      s.staffRoles,
      s.logChannel,
      s.transcriptChannel,
      s.where,
      s.category,
      s.maxOpen,
      s.blockedRole,
      s.pingRole,
      s.ai,
      s.faqChannel,
      s.remindStaff,
      s.quietClose,
      s.deleteAfter,
      s.ratings,
      s.transcripts,
      s.role_pings,
      s.can_ping,
      s.pinged,
      s.faq_here,
      s.faq_text,
    ],
    [
      [TEAM],
      STAFF,
      LOG,
      "thread",
      undefined,
      5,
      undefined,
      undefined,
      "answer",
      undefined,
      3600000,
      2 * DAY,
      DAY,
      true,
      true,
      false,
      true,
      true,
      true,
      "Collect deliveries at the front desk.",
    ],
  );
  assert.equal(s.ping_line, PAGE.pingLine(joinList(TICKET_TYPES.map((t) => t.name))));
  assert.deepEqual(
    s.types,
    TICKET_TYPES.map((t) => ({
      id: t.id,
      type: t.emoji + " " + t.name,
      form_line: PAGE.formLine(t.questions!.length),
      handled_by: t.id === "report" ? "<@&" + REPORT + ">" : PAGE.sameAsStaff,
      // Ada owns the server. Bo holds Report's team role and Ticket staff for Support and Appeal.
      pinged: "<@" + ADA.id + "> <@" + BO.id + ">",
      team: t.id === "report" ? [REPORT] : [],
    })),
  );
  assert.deepEqual(s.panels, [
    { id: "main", title: PANELS[0]!.title, offers_line: PAGE.offers(joinList(TICKET_TYPES.map((t) => t.name))) },
  ]);
  assert.deepEqual(
    s.posted,
    rig.query<any>("select * from tickets_panels where guild_id=? order by posted_at desc", G).map((p) => ({
      id: p.message_id,
      message_id: p.message_id,
      channel_id: p.channel_id,
      panel_title: PANELS[0]!.title,
      posted_at: p.posted_at,
      stale: p.version === "old",
    })),
  );
  assert.deepEqual(
    s.posted.map((p: Args) => p.stale),
    [true, false],
  );
});

test("Pinged shows current staff for each type without changing subscriptions and agrees with the next staff ping", options, async (t) => {
  const dee = PAGE_PEOPLE.staff.user, eve = PAGE_PEOPLE.editor.user;
  // Only one subscription fits after the configured ids. Eve is Report staff too, just beyond the cutoff.
  const pingUsers = [CY.id, dee.id, ...Array.from({ length: PING_MAX - 3 }, (_, i) => String(510000000000000000n + BigInt(i)))];
  for (const ownerFallback of [undefined, "no-staff-channel"] as const) {
    const rig = await fresh(t, await filesFor({ pingUsers, ownerFallback }));
    settings(rig, base);
    const { panelId } = await panel(rig);
    ok(await rig.click("tickets:pingme", { user: ADA, channel: STAFF })); // The panel subscribed its poster.
    rig.roles.set(dee.id, new Set([REPORT]));
    rig.roles.set(BO.id, new Set([TEAM, REPORT]));
    ok(await rig.click("tickets:pingme", { user: BO, channel: STAFF }));
    rig.roles.set(eve.id, new Set([REPORT]));
    ok(await rig.click("tickets:pingme", { user: eve, channel: STAFF }));
    rig.roles.get(BO.id)!.delete(TEAM);
    const subscriptions = () => rig.query('select type,"on" from tickets_pings where guild_id=? and user_id=? order by type', G, BO.id);
    const stale = ["appeal", "report", "support"].map((type) => ({ type, on: 1 }));
    assert.deepEqual(subscriptions(), stale);
    assert.deepEqual(rig.query('select type,"on" from tickets_pings where user_id=?', eve.id), [{ type: "report", on: 1 }]);
    const before = snapshot(rig);
    const setup = await data(rig, "overview", { part: "setup" });
    const { types } = answer(setup);
    assert.deepEqual(setup.sql.filter((sql) => /^\s*(insert|replace|update|delete)\b/i.test(sql)), []);
    const column = Object.fromEntries(types.map((r: Args) => [r.id, r.pinged]));
    const fallback = ownerFallback ? PAGE.nobodyPinged : PAGE.ownerPinged;
    assert.deepEqual(column, { support: fallback, report: `<@${dee.id}> <@${BO.id}>`, appeal: fallback });
    plain(column.support);
    plain(column.appeal);
    assert.deepEqual(subscriptions(), stale);
    assert.deepEqual(snapshot(rig), before);
    for (const [type, opener] of [["report", CY], ["support", BO]] as const) {
      const ticket = await open(rig, panelId, opener, type);
      const post = rig.runs.at(-1)!.actions.find((a) => a.type === "send" && a.channel === STAFF && a.id === ticket.staff_message_id);
      assert.ok(post && post.type === "send");
      const ping = words(post.message).split("\n").find((line) => line.startsWith("🔔"));
      assert.ok(ping);
      const expected: string = column[type] === PAGE.ownerPinged ? `<@${ADA.id}>` : column[type] === PAGE.nobodyPinged ? "" : column[type];
      assert.equal(ping.slice("🔔".length).trim(), expected);
    }
  }
});

test("a bot with the help desk uses its notes for the FAQ and AI totals appear only in answer mode", options, async (t) => {
  const rig = await fresh(t, ["tickets", "helpdesk"]);
  settings(rig, base);
  const s = await read(rig, "overview", { part: "setup" });
  assert.deepEqual([s.faq_here, s.faq_text, s.helpdesk_line], [false, undefined, PAGE.helpdesk(0)]);
  for (const ai of ["off", "sort", "answer"]) {
    settings(rig, { ...base, ai });
    assert.equal((await read(rig, "overview", { part: "stats" })).ai_line, ai === "answer" ? PAGE.aiSolved("0", "0") : undefined);
  }
});

test("three refused staff posts show one plain problem with its channel under Needs fixing", options, async (t) => {
  const rig = await fresh(t);
  const p = await rig.command("ticket panel");
  ok(p);
  rig.refuse.set(STAFF, "Missing Permissions (50013)");
  for (let i = 0; i < 3; i++) {
    const run = await rig.click("tickets:setup:anyway:" + STAFF, { messageId: rig.lastMessageId(p) });
    ok(run);
    assert.equal(calls(run, "send").filter((c) => c.args[0] === STAFF).length, 1);
  }
  const stored = rig.query<{ at: number; failures: number }>(
    "select at,failures from core_problems where guild=? and module='tickets' and purpose='staff'",
    G,
  )[0]!;
  assert.equal(stored.failures, 3);
  const { problems } = await read(rig, "overview", { part: "setup" });
  assert.deepEqual(problems, [
    {
      id: "staff",
      channel: STAFF,
      at: stored.at,
      text: "The bot can't post in the channel: its role needs Send Messages (and Embed Links) there.",
    },
  ]);
  plain(problems[0].text);
});

for (const storage of ["bot", "server"] as const)
  test("Needs fixing uses the ticket purpose or core's own post explanation with " + storage + " storage", options, async (t) => {
    const rig = await fresh(t, await filesFor({ storage }));
    const detail = "Discord refused it: Missing Permissions (50013). This server hasn't allowed this bot to manage roles.";
    const cases: [string, string, string, string][] = [
      ...["staff", "remind", "panel", "transcript", "faq", "threads", "overflow", "burst", "open", "delete", "access", "move"]
        .map((purpose): [string, string, string, string] => [purpose, "other", detail, PAGE.problem[purpose]!]),
      ["unrecognized", "other", detail, PAGE.problemOther],
      ["constructor", "other", detail, PAGE.problemOther],
      ["panel", "invalid", detail, PAGE.problemInvalid],
      ["remind", "not_added", `The bot isn't added to <#${STAFF}>. Add it there, or pick another channel.`,
        "The bot isn't added to the channel. Add it there, or pick another channel."],
      ["staff", "no_permission", `The bot can't post in <#${STAFF}>: its role needs Send Messages (and Embed Links) there.`,
        "The bot can't post in the channel: its role needs Send Messages (and Embed Links) there."],
      ["faq", "no_access", `The bot can't see <#${STAFF}>: its role needs View Chan\u061cnel there.`,
        "The bot can't see the channel: its role needs View Channel there."],
      ["transcript", "gone", `<#${STAFF}> was deleted. Pick another channel.`, "The channel was deleted. Pick another channel."],
    ];
    // core.problems returns the newest ten. Give each batch distinct times and check every row it returns.
    for (let start = 0; start < cases.length; start += 10) {
      const batch = cases.slice(start, start + 10);
      rig.execIn(G, "delete from core_problems where guild=? and module='tickets'", G);
      for (const [i, [purpose, kind, detail]] of batch.entries()) {
        rig.execIn(G, `insert into core_problems (guild,module,purpose,channel_id,failures,kind,detail,at)
          values (?,'tickets',?,?,3,?,?,?)`, G, purpose, STAFF, kind, detail, i + 1);
      }
      const { problems } = await read(rig, "overview", { part: "setup" });
      assert.deepEqual(problems, batch.map(([id, , , text], i) => ({ id, channel: STAFF, at: i + 1, text })).reverse());
      for (const { text } of problems) {
        plain(text);
        assert.doesNotMatch(text, /Missing|50013|Discord refused it|This server hasn't allowed/);
      }
    }
  });

test("a refused team permission change during a move shows the ticket's move explanation", options, async (t) => {
  server(t);
  const rig = await fresh(t),
    { ticket } = await one(rig, { where: "channel" });
  rig.refusals.set("setPermissions:" + ticket.channel_id, "Missing Permissions (50013)");
  const moved = answer(await act(rig, { action: "move", number: ticket.number, to: "report" }));
  assert.deepEqual(moved, { done: PAGE.done.moved("Report a member") });
  plain(moved.done);
  const [stored] = rig.query<{ detail: string }>("select detail from core_problems where guild=? and module='tickets' and purpose='move'", G);
  assert.match(stored!.detail, /Missing Permissions/);
  const { problems } = await read(rig, "overview", { part: "setup" });
  assert.deepEqual(problems.map((p: Args) => [p.id, p.channel, p.text]), [["move", ticket.channel_id, PAGE.problem.move]]);
  plain(problems[0].text);
});
