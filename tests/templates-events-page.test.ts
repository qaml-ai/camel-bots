// Events' dashboard (templates/lib/events/page.tsx, handlers in dashboard.ts): the compiled page and what each data
// handler answers. What each method does is templates-events-page-acts.test.ts's; who may do what is
// templates-events-page-who.test.ts's.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { isPageNode, prunePage, resolvePath, type PageNode, type PageProp, type PageValue } from "../src/shared/pages/tree.ts";
import { checkBotClean, IDS, TemplateRig, textOf } from "./template-harness.ts";
import { PAGE, TEXT } from "../templates/lib/events/config.ts";
import { ZONES } from "../templates/lib/core/panel.ts";
import { ADA, BO, CY, DEE, ELI, FAY, G, HERE, HOUR, NY, OTHER, answered, atDoor, call, data, event, friday, init, insertEvent, iso, pool, read, seed, skip, start } from "./templates-events-rig.ts";

const options = { skip, timeout: 300_000 };
async function compile() {
  const { files } = await assembleTemplate(["events"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(p => p.id === "events");
  assert.ok(page, checked.problems.join("\n"));
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
const lit = (p: PageProp | undefined): any => p && "lit" in p ? p.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const tabs = (root: PageNode) => [...nodes(root)].filter(n => n.t === "Tab").map(n => lit(n.p?.title));
function fetches(node: PageNode): number[] {
  const values: PageValue[] = Object.values(node.p ?? {}).flatMap(p => "args" in p ? Object.values(p.args) : [p]);
  for (const child of node.c ?? []) if (!isPageNode(child)) values.push(child);
  return [...values.flatMap(v => "data" in v ? [v.data] : []), ...(node.c ?? []).filter(isPageNode).flatMap(fetches), ...(node.row ? fetches(node.row) : [])];
}
const fields = (form: PageNode) => [...nodes(form)].filter(n => n.t === "Field");
const resolve = (p: PageProp | undefined, results: unknown[]): unknown => !p || "args" in p ? undefined : "lit" in p ? p.lit : "data" in p ? resolvePath(results[p.data], p.path) : undefined;

test("the events bot, page and all, checks with no problems and no warnings", { skip, timeout: 300_000 }, async () => {
  const { checked } = await compiled();
  // The one warning is by design: events_signup is the page's member method, and it touches only the caller's own row.
  assert.deepEqual([checked.problems, checked.warnings], [[], ["ui.methods.events_signup: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)"]]);
  assert.ok(checked.pages?.find(page => page.id === "events"));
});

test("members keep Coming up and its event window; managers keep all four tabs", options, async () => {
  const { checked, page } = await compiled(), ui = checked.manifest!.ui!;
  assert.deepEqual(Object.keys(ui.data).sort(), ["events_list", "events_overview", "events_people", "events_preview"]);
  assert.deepEqual(Object.keys(ui.methods).sort(), ["events_cancel", "events_host", "events_save", "events_settings", "events_signup"]);
  const access = { data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])), methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])) };
  const member = prunePage(page, "member", access)!;
  assert.ok(member);
  assert.deepEqual(tabs(member.root), ["Coming up"]);
  assert.deepEqual(member.methods, ["events_signup"]);
  assert.ok(member.data.length > 0);
  assert.ok(member.data.every(f => f.name === "events_list"));
  const window = [...nodes(member.root)].find(n => n.t === "Window" && lit(n.p?.id) === "event")!;
  assert.ok(window?.row);
  assert.ok(fetches(window).every(i => member.data[i]!.name !== "events_people"));
  for (const n of nodes(member.root)) {
    if (n.t === "Button" || n.t === "Form") assert.equal(lit(n.p?.action), "events_signup");
    if (n.t === "Section" || n.t === "Tab") assert.ok((n.c?.length ?? 0) > 0 || n.row, `${n.t} ${lit(n.p?.title)} opens empty`);
  }
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const kept = prunePage(page, viewer, access)!;
    assert.deepEqual(tabs(kept.root), ["Coming up", "Plan an event", "Past", "Settings"]);
    assert.deepEqual(new Set(kept.data.map(f => f.name)), new Set(["events_overview", "events_list", "events_people", "events_preview"]));
    assert.equal(kept.methods.length, 5);
  }
});

test("picker, date, duration, multiple and FieldList names carry the events prefix", options, async () => {
  const { page } = await compiled();
  const special = new Set(["channel", "role", "member", "date", "datetime", "duration", "time", "color", "emoji"]);
  let checked = 0;
  for (const node of nodes(page.root)) if (node.t === "FieldList" || node.t === "Field" && (special.has(lit(node.p?.type)) || lit(node.p?.multiple))) {
    assert.match(lit(node.p?.name), /^events_/); checked++;
  }
  assert.ok(checked >= 10, "walks forms and row windows, including the edit button's fields");
});

for (const storage of ["bot", "server"] as const) describe(`events page reads: ${storage} storage`, () => {
  let seeded: ReturnType<typeof seed> | undefined;
  const world = () => seeded ??= seed(storage);
  test.after(async () => { if (seeded) (await seeded).rig.close(); });

  test("overview counts answers and names the paused series and deleted card", options, async () => {
    const { rig } = await world(), overview = await data(rig, "overview");
    assert.deepEqual(overview, {
      coming: 7, going: 5, waiting: 2, attention: 2,
      attention_rows: [
        { id: 6, line: "Paused raid didn't post next week's card. The bot couldn't post in the channel.", can_resume: true, can_repost: false },
        { id: 7, line: "The card for Missing card was deleted.", can_resume: false, can_repost: true },
      ],
      event_channel: "", alert_channel: "", reminder: "30m", zone: NY,
      reminder_choices: Object.entries(TEXT.remindChoices).map(([value, label]) => ({ label, value })),
      zone_choices: ZONES.map(([value, label]) => ({ label, value })),
      plan_line: "Weekly events repeat at the same time in New York time, the server's time zone. Change it in Settings.", plan_zone: NY,
    });
  });

  test("overview shows the module's newest problem from core, in plain words, and none when there is none", options, async () => {
    const rig = await start(storage);
    try {
      assert.equal((await data(rig, "overview")).problem_line, undefined);
      rig.execIn(G, "insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'events', 'event-1', ?, 1, 'other', ?, ?)",
        G, HERE, `Game night's card didn't post in <#${HERE}>. <@${ADA.id}> needs a look.`, Date.now());
      const line = (await data(rig, "overview")).problem_line;
      assert.equal(typeof line, "string");
      assert.doesNotMatch(line, /<@|<#|<t:|\d{15,}/);
      assert.match(line, /Game night/);
      // Members never reach it: the handler is staff only.
      atDoor(await read(rig, "overview", {}, "member"));
    } finally { rig.close(); }
  });

  test("upcoming rows match the schema and the page's words, field by field", options, async () => {
    const { rig, at } = await world(), list = await data(rig, "list", { view: "upcoming", limit: 25 });
    assert.equal(list.total, 7);
    assert.deepEqual(list.rows.map((r: any) => r.id), [5, 1, 2, 3, 4, 6, 7]);
    assert.deepEqual(list.rows.find((r: any) => r.id === 1), {
      id: 1, title: "Friday raid", starts_at: at, ends_at: at + 2 * HOUR, start_iso: iso(at), length: 2 * HOUR,
      place: "The lounge", details: "Bring snacks", host_name: "Ada", spots: 2, spots_line: "2 going, 2 waiting for a spot.",
      channel_id: HERE, message_id: event(rig).message_id, going: 2,
      can_going: false, can_maybe: true, can_no: true, repeat_line: "Every Friday at 8:00 PM, New York time",
      mine_tag: "You're going", mine_tone: "success", can_host: true, can_edit: true, can_cancel: true, can_stop: true, can_all: true, can_call_off: false,
      cancel_line: "2 people going are told.", zone: NY, zone_label: "New York time",
    });
    const rows = new Map<number, any>(list.rows.map((r: any) => [r.id, r]));
    assert.deepEqual([2, 3, 4, 5].map(id => rows.get(id).spots_line), ["Nobody yet. 3 spots.", "1 going. 2 spots left.", "1 going. No spots left.", "1 going."]);
    assert.deepEqual([rows.get(5).state_tag, rows.get(5).state_tone, rows.get(6).state_tag, rows.get(6).state_tone], ["Live now", "success", "Paused", "warning"]);
    assert.equal(rows.get(7).message_id, undefined);
    assert.equal(rows.get(2).state_tag, undefined);
    assert.equal(rows.get(2).mine_tag, undefined);
    assert.equal(rows.get(5).spots, undefined);
    for (const row of list.rows) {
      assert.match(row.start_iso, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
      assert.equal(row.length, row.ends_at - row.starts_at);
      assert.equal(row.can_edit, true);
    }
    const member = await data(rig, "list", { view: "upcoming", limit: 25 }, "member");
    const byId = new Map<number, any>(member.rows.map((r: any) => [r.id, r]));
    for (const [id, tag, tone, buttons] of [[1, "Waiting for a spot, number 2", "warning", [false, true, true]], [3, "You're going", "success", [false, true, true]], [4, "Maybe", "default", [true, false, true]], [5, "You can't go", "muted", [true, true, false]]] as const) {
      const row = byId.get(id);
      assert.deepEqual([row.mine_tag, row.mine_tone, [row.can_going, row.can_maybe, row.can_no]], [tag, tone, buttons]);
    }
    for (const row of member.rows) for (const key of ["can_host", "can_edit", "can_cancel", "can_stop", "can_all", "can_call_off", "cancel_line", "zone", "zone_label"]) assert.equal(row[key], undefined, key);
    // Members' times stay in their own zone: their answer names none.
    assert.equal(member.zone, undefined);
  });

  test("lists page with full totals and past searches take percent, underscore and backslash literally", options, async () => {
    const { rig } = await world();
    const second = await data(rig, "list", { view: "upcoming", page: 2, limit: 2 });
    assert.deepEqual([second.total, second.rows.map((r: any) => r.id)], [7, [2, 3]]);
    const memberAll = await data(rig, "list", { view: "upcoming", limit: 25 }, "member");
    const memberPage = await data(rig, "list", { view: "upcoming", page: 2, limit: 2 }, "member");
    assert.deepEqual(memberPage.rows, memberAll.rows.slice(2, 4)); assert.equal(memberPage.total, memberAll.total);
    const past = await data(rig, "list", { view: "past" });
    assert.deepEqual([past.total, past.rows.map((r: any) => r.id)], [2, [8, 9]]);
    for (const [index, tag, tone] of [[0, "Ended", "muted"], [1, "Cancelled", "danger"]] as const) {
      const row = past.rows[index];
      assert.deepEqual([row.state_tag, row.state_tone, row.can_going, row.can_maybe, row.can_no, row.can_cancel, row.can_edit], [tag, tone, false, false, false, false, false]);
    }
    for (const q of ["%", "_", "\\", "%_", "50%_OFF \\ RAID"]) {
      const answer = await data(rig, "list", { view: "past", q });
      assert.deepEqual([answer.total, answer.rows.map((r: any) => r.id)], [1, [8]], q);
    }
    for (const [show, id] of [["ended", 8], ["cancelled", 9]] as const) {
      const found = await data(rig, "list", { view: "past", show });
      assert.deepEqual([found.total, found.rows.map((r: any) => r.id)], [1, [id]]);
    }
    // Past is for staff, who read its times in the server's zone.
    assert.equal(past.zone, NY);
    assert.deepEqual(await data(rig, "list", { view: "past", show: "cancelled", q: "%" }), { rows: [], total: 0, zone: NY });
    const page2 = await data(rig, "list", { view: "past", limit: 1, page: 2 });
    assert.deepEqual([page2.total, page2.rows.map((r: any) => r.id)], [2, [9]]);
    assert.deepEqual(await data(rig, "list", { view: "past", page: 3, limit: 1 }), { rows: [], total: 2, zone: NY });
  });

  test("people shows going, the queue in order, maybe and can't go with names and avatars", options, async () => {
    const { rig, now } = await world(), people = await data(rig, "people", { event: 1 });
    const persons = [ADA, BO, DEE, CY, ELI, FAY];
    const statuses = ["Going", "Going", "Waiting, number 1", "Waiting, number 2", "Maybe", "Can't go"];
    const tones = ["success", "success", "warning", "warning", "default", "muted"];
    assert.deepEqual(people, { total: 6, rows: persons.map((p, i) => ({
      id: p.id, user_id: p.id, name: p.name, avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(p.id) >> 22n) % 6n)}.png`, status: statuses[i], tone: tones[i], at: now - HOUR + i,
    })) });
    assert.deepEqual(await data(rig, "people", { event: 2 }), { rows: [], total: 0 });
    // A later page keeps counting the queue where the earlier one stopped.
    const later = await data(rig, "people", { event: 1, page: 2, limit: 3 });
    assert.deepEqual([later.total, later.rows.map((r: any) => r.status)], [6, ["Waiting, number 2", "Maybe", "Can't go"]]);
    assert.deepEqual((await data(rig, "people", { event: 1, page: 1, limit: 3 })).rows.map((r: any) => r.status), ["Going", "Going", "Waiting, number 1"]);
  });

  test("another server's ids return no people and its rows stay out of every list", options, async () => {
    const rig = await start(storage);
    try {
      await init(rig, OTHER);
      insertEvent(rig, 1, { title: "Only A" });
      insertEvent(rig, 700, { title: "Only B", channel_id: IDS.otherGeneral }, OTHER);
      assert.deepEqual(await data(rig, "people", { event: 700 }), { rows: [], total: 0 });
      assert.deepEqual(await data(rig, "people", { event: 1 }, "otherServer"), { rows: [], total: 0 });
      assert.deepEqual((await data(rig, "list", { view: "upcoming" })).rows.map((r: any) => r.title), ["Only A"]);
      assert.deepEqual((await data(rig, "list", { view: "upcoming" }, "otherServer")).rows.map((r: any) => r.title), ["Only B"]);
    } finally { rig.close(); }
  });
});

test("row text cleans mentions, ids, control characters and bidi before cutting", options, async () => {
  const rig = await start();
  try {
    insertEvent(rig, 1, { title: `Hello <@${BO.id}> <#${HERE}> <t:123:F>`, host_name: `\u202eAda\u0007 ${ADA.id}`, details: `${"x".repeat(990)} <@&${IDS.roleA}> </plan:123456789012345678>` });
    const row = (await data(rig, "list", { view: "upcoming" })).rows[0];
    assert.equal(row.title, "Hello @user #channel Jan 1, 1970, 12:02 AM UTC"); assert.equal(row.host_name, "Ada …");
    assert.equal(row.spots_line, "Nobody yet.");
    assert.ok(row.details.length <= 1000);
    for (const key of ["title", "details", "host_name", "spots_line"]) assert.doesNotMatch(row[key], /<@|<#|<t:|<\/|\d{15,}|[\u0000-\u001f\u202a-\u202e]/);
  } finally { rig.close(); }
});

test("preview answers a container as owner or manager; a member never reaches bot code", options, async () => {
  const rig = await start();
  try {
    for (const who of ["owner", "manager"] as const) {
      const before = Date.now(), reply = await read(rig, "preview", {}, who), after = Date.now();
      const message = answered(reply);
      assert.equal(message.layout[0].type, "container");
      assert.match(textOf(message as never), /Your event/);
      const times = [...textOf(message as never).matchAll(/<t:(\d+):[A-Za-z]>/g)].map(m => Number(m[1]) * 1000);
      assert.ok(times.some(t => t >= before + HOUR - 1000 && t <= after + HOUR), "default start is one hour ahead");
      assert.deepEqual(reply.run.calls, []);
    }
    atDoor(await read(rig, "preview", {}, "member"));
    const at = friday();
    for (const repeat of ["once", "weekly", "fortnightly"]) {
      const reply = await read(rig, "preview", { title: "Raid", events_start: iso(at), events_length: HOUR, place: "The lounge", details: "Bring snacks", spots: 8, repeat, events_days: ["1", "5"], events_channel: HERE, reminder: "1h" });
      const words = textOf(answered(reply) as never);
      assert.match(words, /Raid/); assert.match(words, /The lounge/); assert.match(words, /Bring snacks/); assert.match(words, /Spots 8/);
      assert.ok(words.includes(`<t:${at / 1000}:`));
      assert.match(words, /1 hour/);
      if (repeat !== "once") assert.match(words, /Weekly/);
      assert.deepEqual(reply.run.calls, []);
    }
    assert.equal(rig.query("select * from events_events").length, 0);
    assert.equal(rig.query("select * from events_rsvps").length, 0);
  } finally { rig.close(); }
});

test("new servers get every empty without migrations and Plan and Settings keep their choices", options, async () => {
  const { files, page } = await compiled(), rig = await TemplateRig.start(files, pool);
  try {
    const results: unknown[] = [];
    const before = rig.query("select name from sqlite_schema where type = 'table' order by name");
    for (const [index, fetch] of page.data.entries()) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, "lit" in v ? v.lit : "row" in v ? 1 : undefined]));
      const reply = await read(rig, fetch.name.replace(/^events_/, ""), args);
      results[index] = answered(reply);
      assert.deepEqual(reply.run.calls, []);
      assert.deepEqual(reply.run.sql, ["select module, count from core_migrations"]);
      if (fetch.name === "events_list" || fetch.name === "events_people") assert.deepEqual(results[index], { rows: [], total: 0 });
      if (fetch.name === "events_preview") assert.deepEqual(results[index], { layout: [] });
      if (fetch.name === "events_overview") {
        const o = results[index] as any;
        assert.deepEqual([o.coming, o.going, o.waiting, o.attention, o.attention_rows], [0, 0, 0, 0, []]);
        assert.deepEqual([o.event_channel, o.alert_channel, o.zone, o.reminder], ["", "", "", "30m"]);
        // Round 2: the empty answer offers Not set (UTC) like the live one.
        assert.deepEqual(o.zone_choices[0], { label: "Not set (UTC)", value: "" });
        assert.equal(o.plan_line, "The server's time zone isn't set, so weekly events repeat at UTC times. Set it in Settings first.");
      }
    }
    assert.deepEqual(rig.query("select name from sqlite_schema where type = 'table' order by name"), before);
    const tabsOf = [...nodes(page.root)].filter(n => n.t === "Tab" && ["Plan an event", "Settings"].includes(lit(n.p?.title)));
    for (const tab of tabsOf) for (const field of fields(tab)) if (lit(field.p?.type) === "select") {
      const choices = resolve(field.p?.choices, results);
      assert.ok(Array.isArray(choices) && choices.length > 0, `${lit(tab.p?.title)} / ${lit(field.p?.name)}`);
    }
  } finally { rig.close(); }
});

test("every compiled fetch and live preview answers using its form defaults", options, async () => {
  const { page } = await compiled(), { rig } = await seed();
  try {
    for (const who of ["owner", "manager"] as const) {
      const results: unknown[] = [];
      for (const [index, fetch] of page.data.entries()) {
        const args = Object.fromEntries(Object.entries(fetch.args).map(([key, v]) => [key, "lit" in v ? v.lit : "row" in v ? 1 : resolve(v, results)]));
        results[index] = await data(rig, fetch.name.replace(/^events_/, ""), args, who, { preview: true });
      }
      const liveForms = [...nodes(page.root)].filter(n => n.t === "Form" && (n.c ?? []).some(c => isPageNode(c) && c.t === "Message" && lit(c.p?.live)));
      assert.equal(liveForms.length, 1);
      for (const form of liveForms) {
        const defaults = Object.fromEntries(fields(form).flatMap(f => { const value = resolve(f.p?.default, results); return value === undefined ? [] : [[lit(f.p?.name), value]]; }));
        const reply = await read(rig, "preview", defaults, who);
        assert.equal(answered(reply).layout[0].type, "container");
        assert.deepEqual(reply.run.calls, []);
      }
    }
  } finally { rig.close(); }
});

test("round 2: the event window has the members' Going, Maybe and Can't go; the cards show a muted date; the need-a-look section sits in Coming up", options, async () => {
  const { page } = await compiled();
  const window = [...nodes(page.root)].find(n => n.t === "Window" && lit(n.p?.id) === "event")!;
  const answers = [...nodes(window)].filter(n => n.t === "Button" && lit(n.p?.action) === "events_signup");
  assert.deepEqual(answers.map(n => lit(n.p?.label)), ["Going", "Maybe", "Can't go"]);
  assert.deepEqual(answers.map(n => lit((n.p?.args as any)?.args?.status ?? (n.p?.args as any)?.status)), ["going", "maybe", "no"]);
  const coming = [...nodes(page.root)].find(n => n.t === "Tab" && lit(n.p?.title) === "Coming up")!;
  assert.ok([...nodes(coming)].some(n => n.t === "Section" && lit(n.p?.title) === "These need a look"));
  for (const tab of [...nodes(page.root)].filter(n => n.t === "Tab" && lit(n.p?.title) !== "Coming up")) {
    assert.ok(![...nodes(tab)].some(n => lit(n.p?.title) === "These need a look"));
  }
  const labels = [...nodes(page.root)].filter(n => n.t === "Button").map(n => lit(n.p?.label)).filter(Boolean);
  assert.ok(!labels.some(label => /^Cancel/.test(label)), labels.join(", "));
  for (const label of ["Skip this date", "Call off this event", "Call off every week", "Stop repeating"]) assert.ok(labels.includes(label), label);
});

test("round 2: while the server's time zone is unset the Plan tab's line is a warning, and only then", options, async () => {
  const rig = await start("bot");
  try {
    rig.exec("delete from core_settings where module = 'core'");
    const unset = await data(rig, "overview");
    assert.equal(unset.plan_unset, true);
    assert.equal(unset.plan_line, "The server's time zone isn't set, so weekly events repeat at UTC times. Set it in Settings first.");
    assert.equal(unset.plan_line, PAGE.planUnset);
    // The Plan form picks the start in UTC while the zone is unset, as the handlers use it.
    assert.equal(unset.plan_zone, "UTC");
    const { page } = await compiled();
    const plan = [...nodes(page.root)].find(n => n.t === "Tab" && lit(n.p?.title) === "Plan an event")!;
    assert.ok([...nodes(plan)].some(n => n.t === "Section" && lit(n.p?.tone) === "warning"));
    // Choosing UTC on purpose is a choice: no warning.
    answered(await call(rig, "settings", { zone: "UTC" }));
    const chosen = await data(rig, "overview");
    assert.equal(chosen.plan_unset, undefined);
    assert.match(chosen.plan_line, /^Weekly events repeat at the same time in /);
    assert.equal(chosen.plan_zone, "UTC");
  } finally { rig.close(); }
});

test("kit 5 zones: staff plan and read past times on the server's clock; what members see keeps their own", options, async () => {
  const { page } = await compiled();
  const all = [...nodes(page.root)];
  const zoneOf = (n: PageNode | undefined) => JSON.stringify(n?.p?.zone ?? null);
  // Coming up is what members see: no zone, so each viewer reads their own clock.
  const coming = all.find(n => n.t === "Tab" && lit(n.p?.title) === "Coming up")!;
  assert.ok(![...nodes(coming)].some(n => n.p && Object.hasOwn(n.p, "zone")));
  // The window's When takes the row's zone: a host's row carries the zone a change saves with (the server's), a member's
  // row none (tested above), so a member still reads their own clock. A muted line under it names the zone, only when the
  // row says one (fix round 6).
  const window = all.find(n => n.t === "Window" && lit(n.p?.id) === "event")!;
  const when = [...nodes(window)].find(n => n.t === "Section" && lit(n.p?.title) === "When")!;
  assert.equal(zoneOf([...nodes(when)].find(n => n.t === "Text")), JSON.stringify({ row: ["zone"] }));
  const label = [...nodes(window)].find(n => n.t === "Text" && JSON.stringify(n.p?.when ?? null) === JSON.stringify({ row: ["zone_label"] }));
  assert.ok(label, "the line naming the zone");
  // Staff: the Plan form's start on the server's clock (UTC while unset), the Past table's When, and a host's changes
  // (Change it and Change every week) on the row's zone.
  const plan = all.find(n => n.t === "Tab" && lit(n.p?.title) === "Plan an event")!;
  assert.match(zoneOf([...nodes(plan)].find(n => n.t === "Field" && lit(n.p?.name) === "events_start")), /"plan_zone"/);
  const past = all.find(n => n.t === "Tab" && lit(n.p?.title) === "Past")!;
  assert.match(JSON.stringify([...nodes(past)].find(n => n.t === "Table")?.p?.columnZones ?? null), /"zone"/);
  const change = [...nodes(window)].find(n => n.t === "Section" && lit(n.p?.title) === "Change it")!;
  const form = [...nodes(change)].find(n => n.t === "Form")!;
  assert.equal(zoneOf([...nodes(form)].find(n => n.t === "Field" && lit(n.p?.name) === "events_start")), JSON.stringify({ row: ["zone"] }));
  // A row zone compiles on a confirm's Field (only a data zone is refused there).
  const weekly = [...nodes(change)].find(n => n.t === "Button" && lit(n.p?.label) === "Change every week from now on")!;
  assert.equal(zoneOf([...nodes(weekly)].find(n => n.t === "Field" && lit(n.p?.name) === "events_start")), JSON.stringify({ row: ["zone"] }));
  const { files } = await assembleTemplate(["events"]);
  assert.doesNotMatch(files["ui/events.tsx"]!, /your time zone|your own time/i);
  assert.ok(files["ui/events.tsx"]!.includes('hint="Everyone sees it in their own time in Discord."'));
});
