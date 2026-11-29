import assert from "node:assert/strict";
import { after, test } from "node:test";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { PAGE, FORMS, PANELS, PING_MAX, PRIORITIES, ROLE_PINGS, TEXT, TICKET_TYPES, CLOSED_WINDOW } from "../templates/lib/tickets/config.ts";
import { span } from "../templates/lib/tickets/cards.ts";
import { SETTINGS } from "../templates/lib/tickets/settings.ts";
import { fitText, joinList } from "../templates/lib/core/text.ts";
import { ALL_IN_ONE, IDS, PAGE_PEOPLE, TemplateRig, checkBotClean, pageBudgetProblems, unacknowledged } from "./template-harness.ts";
import {
  ADA,
  BO,
  CY,
  DAY,
  FAQ,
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
// The seed ages every row from an anchor taken when it ran, in whole minutes, so a row sits 30 seconds from the edge of
// its "N minutes" label. A shard that reaches a test a minute after the seed read "55 minutes" where the test said 56.
// Each read of the board first moves every row's times forward by the time passed, so the labels are the seed's again.
async function board() {
  const b = await (seeded ??= seed());
  const drift = Date.now() - b.anchor;
  if (drift <= 0) return b;
  b.rig.exec(
    `update tickets_tickets set opened_at=opened_at+?1, asked_at=case when asked_at>0 then asked_at+?1 else 0 end,
    first_reply_at=case when first_reply_at>0 then first_reply_at+?1 else 0 end, last_at=last_at+?1,
    close_asked_at=case when close_asked_at>0 then close_asked_at+?1 else 0 end,
    closed_at=case when closed_at>0 then closed_at+?1 else 0 end where guild_id=?2`,
    drift,
    G,
  );
  b.anchor += drift;
  b.tickets = b.rig.query<Stored>("select * from tickets_tickets where guild_id=? order by number", G);
  return b;
}

test("Tickets checks clean alone and in the all-in-one and uses three data handlers and two methods", options, async () => {
  const { checked } = await compiled();
  const all = await checkBotClean((await assembleTemplate([...ALL_IN_ONE])).files, { pool: pool() });
  // Other modules' member methods warn in the all-in-one (giveaways_entry, …); the ones MEMBER_METHODS acknowledges are reviewed.
  assert.deepEqual([all.problems, unacknowledged(all.warnings)], [[], []]);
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
    Section: 48,
    Text: 71,
    Stat: 4,
    Tabs: 1,
    Tab: 4,
    Table: 7,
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
    ["tickets_overview", { part: "pinged" }],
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

test("the tiles, list order and Who's pinged fold use their own overview fields", options, async () => {
  const { page } = await compiled();
  const parts = [...nodes(page.root)];
  const titled = (title: string) => parts.find((n) => lit(n.p?.title) === title)!;
  const field = (part: string, key: string) => ({
    data: page.data.findIndex((f) => f.name === "tickets_overview" && lit(f.args.part) === part), path: [key],
  });
  assert.deepEqual(parts.filter((n) => n.t === "Stat").map((n) => [lit(n.p?.label), n.p?.value, n.p?.hint]), [
    ["Waiting on staff", field("top", "waiting"), undefined],
    ["Unclaimed", field("top", "unclaimed"), undefined],
    ["Closed today", field("top", "closed_today"), undefined],
    ["Waiting longest", field("top", "longest"), field("top", "longest_hint")],
  ]);
  assert.deepEqual(titled("Open").p?.count, field("top", "open"));
  for (const [tab, order] of [
    ["Open", "Waiting on staff first, then unclaimed. Then by priority, and the longest wait first."],
    ["Closed", "Newest closed first."],
  ] as const) {
    const [, line, table] = titled(tab).c!.filter(isPageNode);
    assert.deepEqual([line!.t, lit(line!.p?.tone), line!.p?.unless, line!.c, table!.t],
      ["Text", "muted", field("top", "start_line"), [{ lit: order }], "Table"]);
    plain(order);
    assert.doesNotMatch(order, /: /);
  }
  const settings = titled("Settings").c!.filter(isPageNode);
  const types = titled("Ticket types"), pinged = titled("Who's pinged");
  assert.equal(settings[settings.indexOf(types) + 1], pinged);
  const typesTable = types.c!.filter(isPageNode).find((n) => n.t === "Table")!;
  assert.deepEqual(lit(typesTable.p?.columns), [
    { key: "type", label: "Type" }, { key: "form_line", label: "Form" }, { key: "handled_by", label: "Handled by", format: "markdown" },
  ]);
  const [intro, table] = pinged.c!.filter(isPageNode);
  assert.deepEqual([lit(pinged.p?.fold), intro!.t, table!.t, table!.p?.of, lit(table!.p?.columns)],
    [true, "Text", "Table", field("pinged", "pinged_types"), [{ key: "type", label: "Type" }, { key: "pinged", label: "Pinged", format: "markdown" }]]);
  const faq = titled("AI").c!.filter(isPageNode).find((n) => n.t === "Text" && n.c?.some((c) => "path" in c && c.path[0] === "faq_empty_line"))!;
  assert.deepEqual([lit(faq.p?.tone), faq.p?.when, faq.c], ["muted", field("setup", "faq_empty_line"), [field("setup", "faq_empty_line")]]);
});

test("the ticket window shows the comment as a fact, folds messages and dates the opener's other tickets", options, async () => {
  const { page } = await compiled();
  const parts = [...nodes(page.root)];
  const ticket = page.data.findIndex((f) => f.name === "tickets_ticket" && !f.args.part);
  const comment = parts.find((n) => n.t === "Section" && lit(n.p?.title) === "Their comment")!;
  const rating = { data: ticket, path: ["rating_note"] };
  assert.deepEqual([lit(comment.p?.fact), comment.p?.when, comment.c!.filter(isPageNode)[0]!.c], [true, rating, [rating]]);
  const messages = parts.find((n) => n.t === "Section" && lit(n.p?.title) === "Messages")!;
  const wrapper = parts.find((n) => n.c?.includes(messages))!;
  assert.deepEqual([wrapper.t, wrapper.p?.title, wrapper.c, lit(messages.p?.fold)], ["Section", undefined, [messages], true]);
  const others = parts.find((n) => n.t === "Section" && lit(n.p?.title) === "Their other tickets")!;
  const [line, list] = others.c!.filter(isPageNode);
  const counts = { data: ticket, path: ["others_line"] };
  assert.deepEqual([line!.t, lit(line!.p?.tone), line!.p?.when, line!.c, list!.t], ["Text", "muted", counts, [counts], "List"]);
  const opened = list!.row!.c!.filter(isPageNode)[2]!;
  assert.deepEqual([opened.t, opened.p?.format, opened.c], ["Text", undefined, [{ row: ["opened_line"] }]]);
  const join = parts.find((n) => n.t === "Button" && lit(n.p?.label) === "Join to help")!;
  assert.deepEqual(join.p?.when, { data: ticket, path: ["can_join"] });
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
    open: 0,
    waiting: 0,
    unclaimed: 0,
    closed_today: 0,
    longest: PAGE.nobodyWaiting,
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
    faq_empty_line: PAGE.faqEmpty,
    can_ping: false,
    pinged: false,
    types: TICKET_TYPES.map((type) => ({
      id: type.id,
      type: type.emoji + " " + type.name,
      form_line: PAGE.formLine(type.questions?.length ?? 0),
      handled_by: PAGE.noRoles,
      team: [],
    })),
    pinged_types: TICKET_TYPES.map((type) => ({ id: type.id, type: type.emoji + " " + type.name, pinged: PAGE.ownerPinged })),
    panels: PANELS.map((p) => ({ id: p.id, title: p.title, offers_line: PAGE.offers(joinList(p.types.map((id) => TICKET_TYPES.find((type) => type.id === id)!.name))) })),
    posted: [],
  };
  const typeChoices = [{ label: PAGE.everyType, value: "all" }, ...TICKET_TYPES.map((type) => ({ label: type.name, value: type.id }))];
  const noFlags = Object.fromEntries(flags.map((k) => [k, false]));
  for (const [name, args, expected] of [
    ...["top", "stats", "setup", "pinged"].map((part) => ["overview", { part }, empty]),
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
  for (const part of ["top", "stats", "setup", "pinged"]) {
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
const capital = (line: string) => line.charAt(0).toUpperCase() + line.slice(1);
const waitSince = (t: Stored) => (standing(t) === "staff" ? Math.max(t.last_at, t.asked_at) : t.last_at);
function stands(t: Stored, now: number) {
  const wait = span(now - waitSince(t));
  switch (standing(t)) {
    case "staff": return PAGE.stands.staff(wait);
    case "ai": return PAGE.stands.ai;
    case "member": return PAGE.stands.member(wait);
    case "closed": return PAGE.stands.closed(span(now - t.closed_at));
    case "closing": {
      const left = t.close_asked_at + DAY - now;
      return left > 0 ? PAGE.stands.closing(span(left)) : PAGE.stands.closingNow;
    }
  }
}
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
  const waiting = opened.filter((t) => standing(t) === "staff").sort((a, b) => waitSince(a) - waitSince(b) || a.number - b.number);
  const oldest = waiting[0]!;
  assert.deepEqual(top, {
    open: opened.length,
    waiting: waiting.length,
    unclaimed: opened.filter((t) => !t.claimed_by).length,
    closed_today: closed.filter((t) => date(t.closed_at) === date(Date.now())).length,
    longest: capital(span(Date.now() - waitSince(oldest))),
    longest_hint: PAGE.longestHint(oldest.number),
  });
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
      const head = {
        id: t.number, number: t.number, ref: "#" + t.number,
        title: (type?.emoji ?? "🎫") + " " + t.type_name + " #" + t.number,
        type_name: type?.name ?? PAGE.typeRemoved(t.type_name), name: t.opener_name.replace(/[\u202e\u0007]/g, ""),
        opener_id: t.opener_id, opened_at: t.opened_at, removed: !type, avatar: avatar(t.opener_id),
      };
      if (args.view === "open") {
        const state = standing(t);
        assert.deepEqual(r, {
          ...head, stands: stands(t, Date.now()), stands_tone: state === "staff" ? "warning" : state === "member" ? "default" : "muted",
          priority: PAGE.priority[t.priority], priority_tone: ["muted", "default", "warning", "danger"][t.priority],
          ...(t.claimed_by ? { claimer_id: t.claimed_by } : {}),
        });
      } else if (args.view === "closed")
        assert.deepEqual(r, {
          ...head, closed_at: t.closed_at, took: t.closed_at - t.opened_at,
          ...(t.closed_by ? { closed_by: t.closed_by } : {}), ...(t.rating > 0 ? { stars: PAGE.stars(t.rating) } : {}),
        });
      else assert.deepEqual(r, { ...head, stands: stands(t, Date.now()), opened_line: PAGE.opened(span(Date.now() - t.opened_at)) });
    }
    return got.total;
  };
  for (const show of ["all", "staff", "unclaimed", "mine", "member", "closing"]) {
    const expected = opened.filter(
      (t) => show === "all" || (show === "unclaimed" ? !t.claimed_by : show === "mine" ? t.claimed_by === ADA.id : show === standing(t)),
    );
    const total = await checkList({ view: "open", show }, expected);
    const tiles: Record<string, string> = { all: "open", staff: "waiting", unclaimed: "unclaimed" };
    const tile = tiles[show];
    if (tile) assert.equal((top as Args)[tile], total);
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
  for (const { id: member } of people) {
    const theirs = tickets.filter((t) => t.opener_id === member);
    const except = (theirs.find((t) => t.status === "closed") ?? theirs[0]!).number;
    await checkList({ view: "member", member, except },
      theirs.filter((t) => t.number !== except).sort((a, b) => b.opened_at - a.opened_at || b.number - a.number));
  }
});

test("Waiting longest has no ticket hint when the only open ticket is waiting on its member", options, async (t) => {
  const rig = await fresh(t), { ticket } = await one(rig);
  ok(await rig.message("Can you try again?", { channel: ticket.channel_id, user: ADA }));
  const answered = row(rig, ticket.number);
  assert.equal(standing(answered), "member");
  assert.deepEqual(await read(rig, "overview", { part: "top" }), {
    open: 1, waiting: 0, unclaimed: answered.claimed_by ? 0 : 1, closed_today: 0, longest: PAGE.nobodyWaiting,
  });
});

test("Waiting longest uses the later of the last message and the request for staff, then the lower number", options, async (t) => {
  const rig = await fresh(t), { panelId, ticket: first } = await one(rig);
  const second = await open(rig, panelId, BO);
  const since = Date.now() - DAY;
  const age = (t: Stored, last: number, asked: number) =>
    rig.exec("update tickets_tickets set last_at=?, asked_at=? where guild_id=? and number=?", last, asked, G, t.number);
  age(first, since - DAY, since);
  age(second, since, since - DAY);
  const oldest = async (expected: Stored) => {
    const { longest, longest_hint } = await read(rig, "overview", { part: "top" });
    assert.deepEqual([longest, longest_hint], [capital(span(Date.now() - waitSince(expected))), PAGE.longestHint(expected.number)]);
  };
  await oldest(row(rig, first.number));
  age(first, since - DAY, since + DAY / 2);
  await oldest(row(rig, second.number));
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
    const own = t.opener_id === ADA.id || members.includes(ADA.id);
    assert.deepEqual(
      flags.filter((k) => w[k]),
      flags.filter(
        (k) =>
          (
            ({
              can_join: open && !!t.claimed_by && t.claimed_by !== ADA.id && !joined.includes(ADA.id) && !helpers.includes(ADA.id),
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
        t.first_reply_at ? PAGE.firstAfter(span(t.first_reply_at - (t.asked_at || t.opened_at))) : open ? PAGE.noFirstYet : PAGE.noFirst,
        gone ? undefined : t.channel_id,
        extra.gone ? PAGE.gone : gone ? PAGE.channelDeleted : undefined,
        !open && !extra.gone && !canReopen ? PAGE.closedForGood : undefined,
      ],
    );
    assert.deepEqual(
      w.answers,
      JSON.parse(t.answers).map((a: Args, i: number) => ({ id: String(i), ...a })),
    );
    const notes: Args[] = own ? [] : JSON.parse(t.notes);
    assert.equal(w.notes_hidden_line, own ? (t.opener_id === ADA.id ? PAGE.notesHidden.opener : PAGE.notesHidden.added) : undefined);
    assert.equal(w.notes_line, notes.length > 15 ? PAGE.notesMore(15, notes.length) : notes.length > 1 ? PAGE.notesOrder : undefined);
    assert.deepEqual(
      w.notes,
      notes.slice(-15).map((note, i) => ({
        id: String(Math.max(0, notes.length - 15) + i),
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
      [open ? undefined : capital(span(t.closed_at - t.opened_at)), (!open && t.outcome) || undefined, (!open && !own && t.summary) || undefined],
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
    const others = tickets.filter((other) => other.opener_id === t.opener_id && other.number !== t.number);
    const otherOpen = others.filter((other) => other.status === "open").length;
    assert.equal(w.others_line, others.length ? PAGE.othersLine(otherOpen, others.length - otherOpen) : undefined);
    const people = new Set([t.opener_id, ...members, t.claimed_by, ...joined, ...helpers].filter(Boolean));
    assert.deepEqual(
      w.people,
      [...people].map((id) => {
        const member = id === t.opener_id ? PAGE.role.opener : members.includes(id) ? PAGE.role.added : "";
        const staff = [
          id === t.claimed_by ? (open ? PAGE.staffRole.has : PAGE.staffRole.had) : "",
          joined.includes(id) ? PAGE.staffRole.joined : "", helpers.includes(id) ? PAGE.staffRole.helper : "",
        ].filter(Boolean);
        return {
          id, number: t.number, ref: "#" + t.number, user_id: id, member: id,
          role_line: [member, staff.length ? PAGE.staffLine(capital(joinList(staff))) : ""].filter(Boolean).join(". "),
          can_remove: open && id !== t.opener_id && members.includes(id),
        };
      }),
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
  const urgent = row(rig, n.urgent);
  assert.ok(JSON.parse(urgent.answers)[0].value.length > 0);
  assert.ok(JSON.parse(urgent.notes)[0].text.length > 0);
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

test("Settings shows the saved settings, type teams, ping lists, FAQ and panel versions", options, async () => {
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
      s.faq_empty_line,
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
      undefined,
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
      team: t.id === "report" ? [REPORT] : [],
    })),
  );
  assert.ok(!Object.hasOwn(s, "pinged_types"));
  // The panel subscribed Ada, and Bo holds Report's team role and Ticket staff for Support and Appeal.
  assert.deepEqual(await read(rig, "overview", { part: "pinged" }), {
    pinged_types: TICKET_TYPES.map((t) => ({ id: t.id, type: t.emoji + " " + t.name, pinged: `<@${ADA.id}> <@${BO.id}>` })),
  });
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
  assert.deepEqual(s.posted.filter((p: Args) => p.stale).map((p: Args) => p.channel_id), [FAQ]);
  assert.deepEqual(s.posted.filter((p: Args) => !p.stale).map((p: Args) => p.channel_id), [IDS.general]);
});

test("Pinged shows current staff for each type without changing subscriptions and agrees with the next staff ping, checking the first 3 a type", options, async (t) => {
  const dee = PAGE_PEOPLE.staff.user, eve = PAGE_PEOPLE.editor.user;
  // Long: only one subscription fits after the configured ids, and Eve, Report staff too, is just beyond the cutoff. The
  // fold checks the first 3 (Cy, Dee, the first configured id) and counts the rest up to the cutoff. Short: whole lists.
  const long = [CY.id, dee.id, ...Array.from({ length: PING_MAX - 3 }, (_, i) => String(510000000000000000n + BigInt(i)))];
  for (const pingUsers of [long, [CY.id]]) for (const ownerFallback of [undefined, "no-staff-channel"] as const) {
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
    const run = await data(rig, "overview", { part: "pinged" });
    const { pinged_types } = answer(run);
    assert.deepEqual(run.sql.filter((sql) => /^\s*(insert|replace|update|delete)\b/i.test(sql)), []);
    const column = Object.fromEntries(pinged_types.map((r: Args) => [r.id, r.pinged]));
    const fallback = ownerFallback ? PAGE.nobodyPinged : PAGE.ownerPinged, rest = PING_MAX - 3;
    assert.deepEqual(column, pingUsers === long
      ? { support: PAGE.pingedMore("", rest), report: PAGE.pingedMore(`<@${dee.id}>`, rest), appeal: PAGE.pingedMore("", rest) }
      : { support: fallback, report: `<@${BO.id}> <@${eve.id}>`, appeal: fallback });
    // Long: Cy, Dee and the first configured id for every type. Short: Cy, Bo and Eve. Each read once.
    assert.equal(calls(run, "fetchMember").length, 3);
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
      if (pingUsers === long) {
        // Everyone the column names is pinged, and the checked people it leaves out aren't.
        const named = [...String(column[type]).matchAll(/<@(\d+)>/g)].map((m) => m[1]!);
        for (const id of named) assert.ok(ping.includes(`<@${id}>`), ping);
        for (const id of long.slice(0, 3).filter((id) => !named.includes(id))) assert.ok(!ping.includes(`<@${id}>`), ping);
        continue;
      }
      const expected: string = column[type] === PAGE.ownerPinged ? `<@${ADA.id}>` : column[type] === PAGE.nobodyPinged ? "" : column[type];
      assert.equal(ping.slice("🔔".length).trim(), expected);
    }
  }
});

test("the empty FAQ line shows only when the AI has no text or channel to answer from", options, async (t) => {
  const rig = await fresh(t);
  for (const [text, ai, faqChannel, line] of [
    ["", "answer", null, PAGE.faqEmpty],
    ["  \t ", "answer", null, PAGE.faqEmpty],
    ["Bring your receipt.", "answer", null, undefined],
    ["", "answer", FAQ, undefined],
    ["", "sort", null, undefined],
    ["", "off", null, undefined],
  ] as const) {
    settings(rig, { ...base, ai, faqChannel });
    rig.exec("insert into tickets_faq (guild_id, text) values (?, ?) on conflict(guild_id) do update set text=excluded.text", G, text);
    const s = await read(rig, "overview", { part: "setup" });
    assert.equal(s.faq_empty_line, line);
  }
});

test("a bot with the help desk uses its notes for the FAQ and AI totals appear only in answer mode", options, async (t) => {
  const rig = await fresh(t, ["tickets", "helpdesk"]);
  settings(rig, { ...base, ai: "answer" });
  const s = await read(rig, "overview", { part: "setup" });
  assert.deepEqual([s.faq_here, s.faq_text, s.helpdesk_line, s.faq_empty_line], [false, undefined, PAGE.helpdesk(0), undefined]);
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
      text: "The bot can't post in the channel. Its role needs Send Messages and Embed Links there.",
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
      ["staff", "no_permission", `The bot can't post in <#${STAFF}>. Its role needs Send Messages and Embed Links there.`,
        "The bot can't post in the channel. Its role needs Send Messages and Embed Links there."],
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
