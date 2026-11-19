// Announce's four reads, the compiled forms that call them, and the Discord card for an unchanged installation.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolveProps, resolveValue, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { COLORS } from "../templates/lib/core/ui.ts";
import { ZONES } from "../templates/lib/core/panel.ts";
import { checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type PagePerson, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const opened: TemplateRig[] = [];
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });

const G = IDS.guildA, channel = IDS.general, zone = "America/New_York", day = 86_400_000;
const zones = ZONES.map(([value, label]) => ({ label, value }));
const unset = "The server's time zone isn't set, so repeating posts use UTC. Set it in Settings.";
const gone = "That post isn't here.";
const picture = "https://example.org/news.png";
const bell = { type: "row", components: [{ type: "button", customId: "announce:bell", label: "🔔 Ping me for posts", style: "secondary" }] };
type Args = Record<string, unknown>;
type List = { rows: Args[]; total: number };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error ?? run.logs.join("\n"));

async function start(fresh = false) {
  const rig = await TemplateRig.start(["announce"], pool);
  opened.push(rig);
  if (!fresh) ok(await rig.command("help"));
  return rig;
}

// setup_zone and its first choice are "" while the server's zone was never set ("Not set (UTC)" writes nothing).
const optionalText = new Set(["title", "body", "picture", "repeat_line", "status_line", "content", "setup_zone", "value"]);
// Channel and message ids are typed link targets. Empty optional form values and hidden lines are meaningful.
function checkText(value: unknown, field = ""): void {
  if (typeof value === "string") {
    if (["channel", "channel_id", "last_channel_id", "last_message_id", "post_channel", "alert_channel", "reminder_channel"].includes(field)) {
      assert.match(value, /^(?:\d{17,20})?$/, field);
      return;
    }
    assert.doesNotMatch(value, /<@|<#|<t:|<\/|\b\d{15,}\b/, field);
    if (value === "" && optionalText.has(field)) return;
    assert.ok(value.trim(), field);
    for (const sentence of value.trim().split(/(?<=[.!?])\s+/)) assert.match(sentence, /[^\s.!?…]/u, field);
  } else if (Array.isArray(value)) {
    for (const entry of value) checkText(entry, field);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) checkText(entry, key);
  }
}

async function read<T = Args>(rig: TemplateRig, short: string, args: Args = {}, person: PagePerson = "owner", preview = false): Promise<T> {
  const name = `announce_${short}`;
  const run = await rig.pageAs(person, "data", name, args, { preview });
  ok(run);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, run.outcome.result, PAGE_LIMITS.resultCharacters), null, name);
  assert.deepEqual(run.actions, []);
  assert.ok(run.sql.every(sql => !/\b(insert|update|delete|replace|create|drop|alter)\s/i.test(sql)), name);
  assert.ok(!run.calls.some(call => ["memberPermissions", "fetchMessages", "send", "dm"].includes(call.method)), name);
  checkText(run.outcome.result);
  return run.outcome.result as T;
}

function seedPost(rig: TemplateRig, id: number, title: string, at: number | null, state = "scheduled", rule: Args | null = null) {
  rig.exec(`insert into announce_posts
    (id,guild_id,channel_id,home_channel_id,author_id,title,body,picture,zone,next_at,state,rule,ping_list,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?,?,?,1,1,1)`, id, G, channel, channel, IDS.ada, title, `Body ${id}`, picture, zone, at, state, rule && JSON.stringify(rule));
}
const schedule = { kind: "weekly", days: [1], time: "09:00" };
const mentions = `<@${IDS.cy}> <#${channel}> <t:1700000000:R> </post:${IDS.guildA}> ${IDS.bo}`;
const cleaned = "@user #… 2023-11-14 22:13 UTC /post [an ID]";
async function seed() {
  const rig = await start(), now = Date.now(), at = now + day;
  rig.exec("insert or replace into core_settings values (?,?,?)", G, "core", JSON.stringify({ timezone: zone }));
  rig.exec("insert or replace into core_settings values (?,?,?)", G, "announce", JSON.stringify({
    postChannel: channel, alertChannel: IDS.spam, reminderChannel: IDS.levels, postColor: 0x123456,
  }));
  seedPost(rig, 1, "Once 100%", at);
  seedPost(rig, 2, "Mondays", at + 2, "scheduled", schedule);
  seedPost(rig, 3, "Month_end", at + 3, "scheduled", { kind: "monthly", day: 31, time: "18:45" });
  seedPost(rig, 4, "Updates", at + 4, "scheduled", { kind: "hours", every: 4, anchor: now });
  seedPost(rig, 5, "Off", null, "paused", schedule);
  seedPost(rig, 6, "Failed", null, "failed");
  seedPost(rig, 7, "Sent", null, "sent");
  seedPost(rig, 8, "From code", at + 8, "scheduled", schedule);
  seedPost(rig, 9, "Deleted", null, "deleted");
  seedPost(rig, 10, "Old", null, "sent");
  seedPost(rig, 11, "Missed", null, "missed");
  rig.exec("update announce_posts set title = ?, body = ? where id = 2", mentions, mentions);
  rig.exec("update announce_posts set body = ? where id = 4", "A backslash \\ here");
  rig.exec("update announce_posts set code_key = 'morning' where id = 8");
  rig.exec("update announce_posts set reason = 'not_added' where id = 6");
  rig.exec("update announce_posts set posts = 3, last_channel_id = ?, last_message_id = ?, last_at = ? where id in (2,7,9,10)", channel, "700000000000000001", now - 30 * day + 3_600_000);
  rig.exec("update announce_posts set last_at = ? where id = 7", now - day);
  rig.exec("update announce_posts set last_at = ? where id = 10", now - 30 * day - 3_600_000);
  for (const [person, pings] of [[IDS.ada, 1], [IDS.bo, 1], [IDS.cy, 0]] as const) {
    rig.exec("insert into announce_people (guild_id,user_id,pings,updated_at) values (?,?,?,?)", G, person, pings, now);
  }
  for (const state of ["pending", "pending", "done"]) {
    rig.exec(`insert into announce_reminders (guild_id,user_id,channel_id,text,zone,due_at,state,created_at)
      values (?,?,?,'private reminder words',?,?,?,?)`, G, IDS.cy, channel, zone, at, state, now);
  }
  return { rig, now, at };
}
let boardPromise: ReturnType<typeof seed>;
const board = () => boardPromise ??= seed();
async function compile() {
  const { files } = await assembleTemplate(["announce"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const page = checked.pages?.find(p => p.id === "announce");
  assert.ok(page);
  return { checked, page };
}
let compiledPromise: ReturnType<typeof compile>;
const compiled = () => compiledPromise ??= compile();
function* nodes(node: PageNode, descendLists = true): Generator<PageNode> {
  yield node;
  if (node.t === "FieldList" && !descendLists) return;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child, descendLists);
  if (node.row) yield* nodes(node.row, descendLists);
}
const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;

describe("Announcements dashboard", () => {
  test("the page compiles cleanly and both tables open the post window for admins and the owner", options, async () => {
    const { checked, page } = await compiled();
    const ui = checked.manifest!.ui!;
    const access = { data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
      methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])) };
    assert.equal(prunePage(page, "member", access), null);
    for (const viewer of ["guildAdmin", "owner"] as const) {
      const tree = prunePage(page, viewer, access);
      assert.ok(tree);
      assert.deepEqual([...new Set(tree.data.map(f => f.name))].sort(), ["announce_overview", "announce_post", "announce_posts", "announce_preview"]);
      assert.deepEqual([...tree.methods].sort(), ["announce_act", "announce_save", "announce_settings"]);
      assert.equal(tree.order, 40);
      const all = [...nodes(tree.root)];
      assert.deepEqual(all.filter(n => n.t === "Table").map(n => [lit(n.p?.opens), lit(n.p?.limit)]), [["post", 25], ["post", 25]]);
      const window = all.find(n => n.t === "Window" && lit(n.p?.id) === "post");
      assert.ok(window?.row);
      const body = [...nodes(window.row)].find(n => n.t === "Field" && lit(n.p?.name) === "text")?.p?.default;
      assert.ok(body && "data" in body);
      assert.deepEqual([tree.data[body.data], body.path], [{ name: "announce_post", args: { post: { row: ["id"] } } }, ["body"]]);
    }
  });

  test("every checked picker, multiple Field and FieldList in the compiled page has an announce_ name", options, async () => {
    const { page } = await compiled();
    const types = new Set(["channel", "role", "member", "date", "datetime", "duration", "time", "color", "emoji"]);
    const fields = [...nodes(page.root, false)].filter(n => n.t === "FieldList" || (n.t === "Field" &&
      (types.has(String(lit(n.p?.type))) || Object.hasOwn(n.p ?? {}, "multiple"))));
    assert.ok(fields.length > 0);
    for (const n of fields) assert.match(String(lit(n.p?.name)), /^announce_.+/, String(lit(n.p?.label)));
  });

  test("an untouched server answers each handler with its empty and creates no tables", options, async () => {
    const rig = await start(true);
    const empty = { scheduled: 0, repeating: 0, sent: 0, ping_list: 0, attention: 0, attention_rows: [], problem_rows: [], problem_count: 0,
      post_channel: "", alert_channel: "", reminder_channel: "", style: "card", color: COLORS.brand, ping_list_on: true, reminders_on: true,
      reminders_hint: "Members can set their own reminders with /remind. 0 are waiting.", zone: "UTC", zone_choices: zones, setup_zone: "", setup_zone_choices: [{ label: "Not set (UTC)", value: "" }, ...zones], zone_line: unset };
    for (const [handler, args, expected] of [
      ["overview", {}, empty], ["posts", { view: "coming" }, { rows: [], total: 0 }], ["posts", { view: "sent" }, { rows: [], total: 0 }],
      ["post", { post: 1 }, {}], ["preview", {}, { card: { content: "" } }],
    ] as const) {
      assert.deepEqual(await read(rig, handler, args), expected);
      assert.deepEqual(rig.runs.at(-1)!.sql, ["select module, count from core_migrations"]);
    }
  });

  test("overview counts scheduled, repeating and recently sent posts, opted-in people and waiting reminders", options, async () => {
    const { rig } = await board();
    const overview = await read(rig, "overview");
    assert.deepEqual(overview, { scheduled: 6, repeating: 5, sent: 2, ping_list: 2, attention: 2,
      attention_rows: [
        { id: 11, name: "Missed", reason_line: "The bot couldn't run then, so it wasn't posted late. Post it now if you still want it sent.", can_resume: false, can_now: true,
          status_line: "The bot couldn't run then, so it wasn't posted late. Post it now if you still want it sent.", channel_id: channel, on: false, can_switch: false, can_edit: true, can_again: false, can_unsend: false, can_delete: true, zone },
        { id: 6, name: "Failed", reason_line: "The bot isn't in that channel any more. Add it there, then try again.", can_resume: false, can_now: true,
          status_line: "The bot isn't in that channel any more. Add it there, then try again.", channel_id: channel, on: false, can_switch: false, can_edit: true, can_again: false, can_unsend: false, can_delete: true, zone },
      ], problem_rows: [], problem_count: 0, post_channel: channel, alert_channel: IDS.spam, reminder_channel: IDS.levels, style: "card", color: 0x123456,
      ping_list_on: true, reminders_on: true, reminders_hint: "Members can set their own reminders with /remind. 2 are waiting.",
      zone, zone_choices: zones, setup_zone: zone, setup_zone_choices: zones, zone_line: "Repeating posts follow the server's time zone (New York)." });
    assert.doesNotMatch(JSON.stringify(overview), /private reminder words/);
    assert.ok(rig.runs.at(-1)!.sql.filter(sql => sql.includes("announce_reminders")).every(sql => /^select count\(/i.test(sql.trim())));
    assert.equal((await read(await start(), "overview")).zone_line, unset);
  });

  test("a failed delivery and its refused staff alert yield one actionable post and one read-only problem", options, async () => {
    const rig = await start();
    rig.exec("insert or replace into core_settings values (?,?,?)", G, "announce", JSON.stringify({ alertChannel: IDS.spam }));
    const at = Date.now() + day;
    seedPost(rig, 1, "Daily bulletin", at, "scheduled", schedule);
    rig.exec("insert into core_timers (module,guild,kind,key,due,data,tries) values ('announce',?,'post','1',?,?,0)", G, Date.now() - 10, JSON.stringify({ at }));
    rig.refuse.set(channel, "Unknown Channel (10003)");
    rig.refuse.set(IDS.spam, "Missing Permissions (50013)");
    ok(await rig.schedule("core:timer"));
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'announce' order by purpose"), [{ purpose: "post-1" }, { purpose: "staff-alerts" }]);
    const result = await read<{ attention: number; attention_rows: Array<Args & { id: number }>; problem_rows: Array<{ id: number }>; problem_count: number }>(rig, "overview");
    assert.equal(result.attention, 2);
    // The failed post's row opens the post window, so it carries what the window shows: the schedule, the channel and the actions.
    assert.deepEqual(result.attention_rows, [{ id: 1, name: "Daily bulletin", reason_line: "That channel was deleted. Pick another channel.", can_resume: true, can_now: true,
      status_line: "That channel was deleted. Pick another channel.", repeat_line: "Every Monday at 9:00 AM, New York time", channel_id: channel,
      on: false, can_switch: true, can_edit: true, can_again: false, can_unsend: false, can_delete: true, zone }]);
    // Core's problem is not a post: a row of its own List, which opens no window (fix round 5).
    const [problem] = result.problem_rows;
    assert.ok(problem && problem.id < 0);
    assert.deepEqual([result.problem_rows, result.problem_count], [[{ id: problem.id, name: "Staff alerts",
      reason_line: "The bot can't post in the channel: its role needs Send Messages (and Embed Links) there.", channel: IDS.spam }], 1]);
    const { checked, page } = await compiled();
    const ui = checked.manifest!.ui!;
    const access = { data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
      methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access])) };
    const tree = prunePage(page, "owner", access)!;
    const listOf = (key: string) => [...nodes(tree.root)].filter(n => n.t === "List" && JSON.stringify((n.p?.of as { path?: unknown } | undefined)?.path) === JSON.stringify([key]));
    assert.deepEqual(listOf("attention_rows").map(n => lit(n.p?.opens)), ["post"]);
    assert.deepEqual(listOf("problem_rows").map(n => Object.hasOwn(n.p ?? {}, "opens")), [false]);
    // Every read the post window makes answers for the failed post's row.
    const window = [...nodes(tree.root)].find(n => n.t === "Window" && lit(n.p?.id) === "post")!;
    const fetches = [...new Set([...JSON.stringify(window).matchAll(/"data":(\d+)/g)].map(m => Number(m[1])))].map(index => tree.data[index]!);
    assert.deepEqual([...new Set(fetches.map(f => f.name))].sort(), ["announce_post", "announce_preview"]);
    const row: Args = result.attention_rows[0]!;
    for (const fetch of fetches) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "row" in value ? row[String(value.row[0])] : "lit" in value ? value.lit : undefined]));
      const answer = await read<Args>(rig, fetch.name.replace(/^announce_/, ""), args);
      if (fetch.name === "announce_post") assert.equal(answer.title, "Daily bulletin");
      if (fetch.name === "announce_preview") assert.ok(answer.card);
    }
  });

  test("coming rows are short, ordered and carry the state, schedule, actions and reason of each post", options, async () => {
    const { rig, at } = await board();
    const { rows, total } = await read<List>(rig, "posts", { view: "coming" });
    const weekly = "Every Monday at 9:00 AM, New York time", shortWeekly = "Mon 9:00 AM";
    const scheduled = { channel_id: channel, repeat_line: "", state: "Scheduled", tone: "success", status_line: "", on: true,
      can_switch: false, can_edit: true, can_now: true, can_again: false, can_unsend: false, can_delete: true, zone };
    const stopped = { ...scheduled, on: false, state: "Didn't go out", tone: "danger" };
    assert.equal(total, 8);
    assert.deepEqual(rows, [
      // A one-off has no switch, so its tag says "Once". The table's Repeats words are the short ones.
      { ...scheduled, id: 1, name: "Once 100%", next_at: at, zone_label: "New York time", state: "Once" },
      { ...scheduled, id: 2, name: cleaned, next_at: at + 2, zone_label: "New York time", repeat_line: weekly, repeat_short: shortWeekly, can_switch: true, can_unsend: true },
      { ...scheduled, id: 3, name: "Month_end", next_at: at + 3, zone_label: "New York time", repeat_line: "Every month on the 31st at 6:45 PM, New York time", repeat_short: "31st of month 6:45 PM", can_switch: true },
      { ...scheduled, id: 4, name: "Updates", next_at: at + 4, zone_label: "New York time", repeat_line: "Every 4 hours, New York time", repeat_short: "Every 4 hours", can_switch: true },
      { ...scheduled, id: 8, name: "From code", next_at: at + 8, zone_label: "New York time", repeat_line: weekly, repeat_short: shortWeekly, can_switch: true, can_edit: false,
        status_line: "This post is set in the bot's code. The bot's owner changes its words and time with camel-builder." },
      { ...stopped, id: 5, name: "Off", state: "Off", tone: "muted", repeat_line: weekly, repeat_short: shortWeekly, can_switch: true, status_line: "Off. It won't go out until you switch it on." },
      { ...stopped, id: 6, name: "Failed", status_line: "The bot isn't in that channel any more. Add it there, then try again." },
      { ...stopped, id: 11, name: "Missed", status_line: "The bot couldn't run then, so it wasn't posted late. Post it now if you still want it sent." },
    ]);
  });

  test("Show and literal title or body search preserve the true total, even beyond the last page", options, async () => {
    const { rig } = await board();
    for (const [args, ids] of [
      [{ show: "all" }, [1, 2, 3, 4, 8, 5, 6, 11]], [{ show: "once" }, [1, 6, 11]], [{ show: "paused" }, [5]],
      [{ show: "repeating" }, [2, 3, 4, 8, 5]], [{ q: "%" }, [1]], [{ q: "_" }, [3]], [{ q: "\\" }, [4]], [{ q: "bOdY 3" }, [3]],
    ] as const) {
      const result = await read<List>(rig, "posts", { view: "coming", ...args });
      assert.deepEqual(result.rows.map(r => r.id), ids);
      assert.equal(result.total, ids.length);
      assert.deepEqual(await read(rig, "posts", { view: "coming", ...args, page: 2 }), { total: ids.length, rows: [], zone });
    }
    const many = await start();
    for (let i = 1; i <= 27; i++) seedPost(many, i, `Post ${i}`, i);
    for (const [page, ids] of [[1, Array.from({ length: 25 }, (_, i) => i + 1)], [2, [26, 27]]] as const) {
      const result = await read<List>(many, "posts", { view: "coming", page });
      assert.deepEqual([result.total, result.rows.map(r => r.id)], [27, ids]);
    }
  });

  test("sent includes a repeating post and a one-off from the last 30 days, newest first, with message links", options, async () => {
    const { rig, now, at } = await board();
    const base = { channel_id: channel, can_now: true, can_again: false, can_delete: true, can_edit: false, can_unsend: true, status_line: "",
      last_message_id: "700000000000000001", last_channel_id: channel, posts: 3, where: "Open", zone };
    assert.deepEqual(await read(rig, "posts", { view: "sent" }), { total: 2, zone, rows: [
      // A sent one-off's own button says "Post it again", so it is not can_now.
      { ...base, id: 7, name: "Sent", repeat_line: "", state: "Sent", tone: "muted", last_at: now - day, on: false, can_switch: false, can_now: false, can_again: true },
      { ...base, id: 2, name: cleaned, repeat_line: "Every Monday at 9:00 AM, New York time", repeat_short: "Mon 9:00 AM", state: "Scheduled", tone: "success",
        last_at: now - 30 * day + 3_600_000, next_at: at + 2, zone_label: "New York time", on: true, can_switch: true },
    ] });
  });

  test("the post window returns each form default and omits deleted, foreign and invalid post numbers", options, async () => {
    const { rig, at } = await board();
    const base = { channel_id: channel, picture, days: [], day: 1, hours: "6", time: "09:00", zone, zone_choices: zones, ping_list: true, ping_role: false };
    for (const [id, fields] of [
      [1, { when: "once", title: "Once 100%", body: "Body 1", at_iso: new Date(at).toISOString() }],
      [2, { when: "weekly", days: ["1"], title: cleaned, body: cleaned, at_iso: new Date(at + 2).toISOString(),
        last_message_id: "700000000000000001", last_channel_id: channel }],
      [3, { when: "monthly", day: 31, time: "18:45", title: "Month_end", body: "Body 3", at_iso: new Date(at + 3).toISOString() }],
      [4, { when: "hours", hours: "4", title: "Updates", body: "A backslash \\ here", at_iso: new Date(at + 4).toISOString() }],
    ] as const) assert.deepEqual(await read(rig, "post", { post: id }), { ...base, ...fields });
    for (const post of [9, 999, 0, -5]) assert.deepEqual(await read(rig, "post", { post }), {});
    for (const bad of [{}, { post: "2" }, { post: 1.5 }]) {
      const run = await rig.page("data", "announce_post", bad);
      assert.deepEqual([run.outcome.reason, run.sql], ["request", []]);
    }
    ok(await rig.command("help", {}, { guild: IDS.guildB }));
    assert.deepEqual(await read(rig, "post", { post: 2 }, "otherServer"), {});
  });

  test("a saved preview uses the configured card, colour, bell and picture, and a foreign post has the missing-post card", options, async () => {
    const { rig } = await board();
    assert.deepEqual(await read(rig, "preview", { post: 2 }), { card: { layout: [{ type: "container", accentColor: 0x123456, components: [
      { type: "text", content: `## ${cleaned}\n${cleaned}` }, { type: "gallery", items: [{ url: picture }] }, bell,
    ] }] } });
    ok(await rig.command("help", {}, { guild: IDS.guildB }));
    assert.deepEqual(await read(rig, "preview", { post: 2 }, "otherServer"), { card: { content: gone } });
  });

  test("the plain live preview uses an image embed, fills placeholders and suppresses the bell when the setting is off", options, async () => {
    const rig = await start();
    rig.exec("insert or replace into core_settings values (?,?,?)", G, "announce", JSON.stringify({ postStyle: "plain", pingList: false }));
    const args = { when: "once", announce_at: "2030-01-01T09:15:00Z", title: "Bulletin", text: "{date}, {time}, edition {count}",
      picture, ping_list: true };
    assert.deepEqual(await read(rig, "preview", args), { card: { content: "**Bulletin**\nTuesday, January 1, 9:15 AM, edition 1",
      embeds: [{ image: { url: picture } }], components: [] } });
  });

  test("an existing server zone outside the standard choices remains selectable in the overview and saved post", options, async () => {
    const rig = await start(), custom = "Asia/Seoul";
    rig.exec("insert or replace into core_settings values (?,?,?)", G, "core", JSON.stringify({ timezone: custom }));
    seedPost(rig, 1, "Local bulletin", Date.now() + day);
    rig.exec("update announce_posts set zone = ? where id = 1", custom);
    for (const result of [await read(rig, "overview"), await read(rig, "post", { post: 1 })]) {
      assert.deepEqual([result.zone, result.zone_choices], [custom, [{ label: "Seoul", value: custom }, ...zones]]);
    }
  });

  test("the compiled preview loads as owner and manager, and a member reaches neither the page nor its data", options, async () => {
    const { page } = await compiled(), { rig } = await board();
    for (const person of ["owner", "manager"] as const) {
      const data: unknown[] = [];
      for (const [index, fetch] of page.data.entries()) {
        const args = Object.fromEntries(Object.entries(fetch.args).map(([key, val]) => [key, resolveValue(val, { data, row: { id: 2 } })]));
        data[index] = await read(rig, fetch.name.slice("announce_".length), args, person, true);
        const denied = await rig.pageAs("member", "data", fetch.name, args, { preview: true });
        assert.deepEqual([denied.outcome.reason, denied.actions, denied.calls, denied.sql], ["request", [], [], []]);
      }
    }
  });

  test("both live Messages render their actual form defaults and every When choice", options, async () => {
    const { page } = await compiled(), { rig } = await board();
    const data: unknown[] = [];
    for (const [index, f] of page.data.entries()) {
      if (f.name === "announce_overview") data[index] = await read(rig, "overview");
      if (f.name === "announce_post") data[index] = await read(rig, "post", { post: 2 });
    }
    const forms = [...nodes(page.root)].filter(n => n.t === "Form" && n.c?.some(c => isPageNode(c) && c.t === "Message" && lit(c.p?.live)));
    assert.equal(forms.length, 2);
    for (const form of forms) {
      const fields = form.c!.filter(isPageNode), scope = { data, row: { id: 2 } };
      const props = resolveProps(form, scope);
      const defaults: Args = { ...(props.args as Args | undefined) };
      for (const field of fields.filter(f => f.t === "Field")) {
        const p = resolveProps(field, scope);
        if (p.default !== undefined) defaults[String(p.name)] = p.default;
      }
      const ref = fields.find(f => f.t === "Message")!.p!.of;
      assert.ok("data" in ref);
      assert.equal(page.data[ref.data].name, "announce_preview");
      const first = await read(rig, "preview", defaults);
      const expectedContent = defaults.post ? `## ${cleaned}\n${cleaned}` : "";
      const content = (first.card as { layout: { components: { content?: string }[] }[] }).layout[0].components[0].content;
      assert.equal(content, expectedContent);
      const choices = resolveProps(fields.find(f => lit(f.p?.name) === "when")!, scope).choices as { value: string }[];
      // The window's edit form has no "Post it now": the window's own button does that and keeps the repeat.
      assert.deepEqual(choices.map(c => c.value), [...(defaults.post ? [] : ["now"]), "once", "daily", "weekdays", "weekly", "fortnightly", "monthly", "hours"]);
      for (const { value: when } of choices) {
        const result = await read(rig, "preview", { ...defaults, text: "Issue {count} at {time}", when, announce_time: "16:30",
          announce_at: "2030-01-01T21:30:00Z", announce_days: ["1"], day: 5, hours: "4", zone, ping_list: false });
        assert.match(textOf(result.card), when === "now" || when === "hours" ? /Issue 1 at \d+:\d\d [AP]M/ : /Issue 1 at 4:30 PM/);
        assert.deepEqual(components(result.card), []);
      }
    }
  });

  test("postColor defaults to brand, stays hidden throughout /settings, and the unset Discord payload matches the original", options, async () => {
    const rig = await start();
    assert.equal((await read(rig, "overview")).color, COLORS.brand);
    const root = await rig.command("settings");
    ok(root);
    const id = rig.lastMessageId(root);
    let page = await rig.click("core:s:go", { values: ["announce"], messageId: id });
    const visited = new Set<string>();
    while (true) {
      ok(page);
      const message = lastMessage(page);
      assert.doesNotMatch(JSON.stringify(message), /postColor|Card colour/);
      const next = components(message).find(c => c.label === "More ▶" && !c.disabled);
      if (!next) break;
      assert.ok(!visited.has(String(next.customId)));
      visited.add(String(next.customId));
      page = await rig.click(String(next.customId), { messageId: id });
    }
    const draft = await rig.click("post", { modal: "announce-post", fields: { title: "Notes", text: "Release", when: "", picture } });
    ok(draft);
    const send = components(lastMessage(draft)).find(c => c.label === "Post now");
    assert.ok(send);
    const posted = await rig.click(String(send.customId), { messageId: rig.lastMessageId(draft) });
    ok(posted);
    const sent = posted.actions.filter(a => a.type === "send");
    assert.equal(sent.length, 1);
    // Freeze the original sender's payload. Let the same preview host serialize both, including button and gallery.
    const legacy = { layout: [{ type: "container", accentColor: COLORS.brand, components: [
      { type: "text", content: "## Notes\nRelease" }, { type: "gallery", items: [{ url: picture }] }, bell,
    ] }] };
    const origin = await TemplateRig.start({ "bot.ts": `export const manifest = { commands: [{ name: "post", description: "Post" }] };
      export default { async command(e, ctx) { await ctx.discord.send(e.channel, ${JSON.stringify(legacy)}); } };` }, pool);
    opened.push(origin);
    const original = await origin.command("post");
    ok(original);
    const reference = original.actions.find(a => a.type === "send");
    assert.ok(reference);
    assert.equal(JSON.stringify(sent[0].message), JSON.stringify(reference.message));
    const container = sent[0].message.layout?.[0];
    assert.ok(container?.type === "container");
    assert.equal(container.accentColor, COLORS.brand);
  });
});
