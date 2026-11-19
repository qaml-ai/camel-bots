import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { Db } from "../src/db.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { offeredFields, pageBoundedArgs, pageFieldValues, pageLiveMethods, pagePickerProblem } from "../src/api/page-fields.ts";
import { isPageNode, prunePage, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { PAGE } from "../templates/lib/welcome/copy.ts";
import { welcomeUi } from "../templates/lib/welcome/dashboard.ts";
import { checkBotClean, IDS, lastMessage, textOf, type Checked } from "./template-harness.ts";
import { DAY, discord, markup, ok, open, options, pool, read, setWelcome, welcomeFiles, type Args } from "./templates-welcome-page-rig.ts";

async function compile() {
  const { files } = await assembleTemplate(["welcome"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "welcome");
  assert.ok(page, `the bot has the welcome page (pages: ${checked.pages?.map(found => found.id).join(", ")}; problems: ${checked.problems.join("; ")})`);
  return { checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;

// Child Fields are scoped by their FieldList's name; only the list itself needs the module prefix.
function checkedFields(node: PageNode, inList = false): PageNode[] {
  const types = ["channel", "role", "member", "date", "datetime", "duration", "time", "color", "emoji"];
  const checked = node.t === "FieldList" || node.t === "Field" && !inList
    && (types.includes(String(lit(node.p?.type))) || lit(node.p?.multiple) === true);
  return [
    ...(checked ? [node] : []),
    ...(node.c ?? []).filter(isPageNode).flatMap(child => checkedFields(child, inList || node.t === "FieldList")),
    ...(node.row ? checkedFields(node.row, inList) : []),
  ];
}

test("the welcome bot, page and all, checks with no problems and no warnings", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
});

test("every checked Welcome field and FieldList has the welcome_ prefix", options, async () => {
  const { page } = await compiled();
  const fields = checkedFields(page.root);
  assert.ok(fields.length > 0);
  for (const field of fields) assert.match(String(lit(field.p?.name)), /^welcome_/, `${field.t} ${String(lit(field.p?.name))}`);
  assert.deepEqual(fields.map(field => lit(field.p?.name)).sort(), [
    "welcome_channel", "welcome_emoji", "welcome_color", "welcome_roles", "welcome_delay", "welcome_bot_roles",
    "welcome_agree_role", "welcome_guide", "welcome_rules", "welcome_post_channel", "welcome_goodbye_channel", "welcome_log_channel",
  ].sort());
});

test("Welcome uses exactly four data handlers and three methods", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual(Object.keys(checked.manifest!.ui!.data).sort(), ["welcome_overview", "welcome_people", "welcome_preview", "welcome_start_preview"]);
  assert.deepEqual(Object.keys(checked.manifest!.ui!.methods).sort(), ["welcome_guide", "welcome_save", "welcome_send"]);
});

function accessOf(checked: Checked) {
  const ui = checked.manifest!.ui!;
  return { data: Object.fromEntries(Object.entries(ui.data).map(([name, item]) => [name, item.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([name, item]) => [name, item.access])) };
}
function nodes(node: PageNode): PageNode[] {
  return [node, ...(node.c ?? []).filter(isPageNode).flatMap(nodes), ...(node.row ? nodes(node.row) : [])];
}

test("a server with no tables gets each declared empty answer without contacting Discord", options, async t => {
  const rig = await open(t, ["welcome"], false);
  for (const [name, args] of [["overview", {}], ["preview", { kind: "welcome" }], ["preview", { kind: "goodbye" }],
    ["start_preview", {}], ["people", {}]] as const) {
    assert.deepEqual(await read(rig, name, args), welcomeUi.data![name]!.empty, name);
    const run = rig.runs.at(-1)!;
    assert.deepEqual(run.calls, []);
    assert.deepEqual(run.sql, ["select module, count from core_migrations"]);
  }
});

test("the owner and manager keep every fetch and method, and members and outsiders cannot open Welcome", options, async t => {
  const { checked, page } = await compiled();
  assert.equal(page.access, "guildAdmin");
  const access = accessOf(checked);
  for (const level of ["owner", "guildAdmin"] as const) {
    const visible = prunePage(page, level, access);
    assert.ok(visible);
    assert.deepEqual(visible.data.map(d => d.name), page.data.map(d => d.name));
    assert.deepEqual(visible.methods, page.methods);
  }
  assert.equal(prunePage(page, "member", access), null);
  const rig = await open(t);
  const run = await rig.pageAs("member", "data", "welcome_overview");
  assert.equal(run.outcome.reason, "request");
  assert.equal(run.outcome.error, "This page data is for server managers only");
  assert.deepEqual([run.calls, run.sql], [[], []]);

  // An outsider has no PageViewer at all. Exercise the route's membership decision before pruning.
  const db = { async query(sql: string) {
    if (sql.includes("select o.owner")) return { rows: [{ owner: IDS.ada, other: false, per_server: true, blocked: false, stranger: false, version: 1 }] };
    if (sql.includes("bot_collaborators")) return { rows: [{ owner: IDS.ada, shared: false, collaborator: false }] };
    if (sql.includes("select b.guild")) return { rows: [{ id: IDS.guildA, name: "Guild A" }] };
    assert.fail(sql);
  } };
  const guilds = new GuildAccess({ db: db as unknown as Db,
    auth: { accessToken: async () => assert.fail("snapshot supplied"), discord: async () => assert.fail("snapshot supplied") } });
  const visitor = { id: "300000000000000099", name: "Visitor", avatarUrl: null };
  await assert.rejects(guilds.pageRights({ id: "visitor", user: visitor }, "welcome", IDS.guildA, async () => []),
    { status: 403, code: "page_forbidden" });
});

for (const [name, method, args] of [
  ["welcome_preview", "welcome_save", { kind: "welcome" }],
  ["welcome_preview", "welcome_save", { kind: "goodbye" }],
  ["welcome_start_preview", "welcome_guide", { welcome_guide: [], welcome_rules: [] }],
] as const) test(`the compiled live preview accepts its initial fetch: ${name} ${JSON.stringify(args)}`, options, async () => {
  const { checked, page } = await compiled();
  const all = checked.pages!;
  for (const level of ["guildAdmin", "owner"] as const) {
    const visible = all.flatMap(tree => prunePage(tree, level, accessOf(checked)) ?? []);
    assert.ok(page.data.some(fetch => fetch.name === name && lit(fetch.args.kind) === ("kind" in args ? args.kind : undefined)));
    assert.deepEqual(pageLiveMethods(all, name), [method]);
    const fields = offeredFields(all, visible, method);
    assert.ok(fields.length > 0);
    assert.ok(fields.every(field => !field.conflict));
    if (name === "welcome_preview") assert.ok(fields.every(field => field.type !== "list"), "Start here's lists belong to its own form");
    assert.equal(pageBoundedArgs(fields, args), null);
    const errors = pageFieldValues(fields, args).flatMap(({ field, value }) => {
      const message = pagePickerProblem(field, value);
      return message ? [{ field: field.name, message }] : [];
    });
    assert.deepEqual(errors, [], `${level}: ${name} ${JSON.stringify(args)}`);
  }
});

test("overview counts this week's joins and adds the module's core problem to its plain checks", options, async t => {
  discord(t);
  const rig = await open(t);
  const now = Date.now();
  for (const [i, status, welcomed, left] of [
    [1, "welcomed", now, null], [2, "hidden", now, null], [3, "waiting", null, null], [4, "welcomed", now, now],
    [5, "quiet", null, null],
  ] as const) {
    rig.exec("insert into welcome_joins (guild_id, user_id, joined_at, name, state, welcomed_at, left_at) values (?, ?, ?, 'Person', ?, ?, ?)",
      IDS.guildA, String(i), now - (i === 5 ? 8 * DAY : 1000), status, welcomed, left);
  }
  const before = await read(rig, "overview");
  assert.deepEqual([before.joined, before.welcomed, before.hidden, before.waiting, before.left, before.waiting_hint],
    [4, 3, 1, 1, 1, PAGE.waiting]);
  assert.equal(before.days.length, 7);
  rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'welcome', 'x', ?, 1, 'other', ?, ?)",
    IDS.guildA, IDS.general, `Check <#${IDS.general}> for <@${IDS.bo}>.`, now);
  const after = await read(rig, "overview");
  assert.deepEqual(after.checks.slice(0, -1), before.checks);
  const added = after.checks.at(-1);
  assert.deepEqual([added.id, added.tag, added.tone], ["problem:x", PAGE.tag.fix, "warning"]);
  assert.match(added.text, /^Check the channel for /, "core's plain words: a channel is not named in the text");
  assert.equal(added.channel, IDS.general, "the row carries the channel id; the page shows it with format=\"channel\"");
  assert.doesNotMatch(JSON.stringify(after, (key, value) => key === "channel" ? undefined : value), markup, "a channel is an id for format=channel, not text");
});

test("People filters, searches literal names and pages in newest-first order", options, async t => {
  const rig = await open(t);
  const now = Date.now() - 60_000;
  const people = [
    [IDS.cy, "Cy%_One", "welcomed", now, null],
    [IDS.bo, "Bo <@123456789012345678>\u202e", "hidden", now, null],
    [IDS.ada, "Ada", "waiting", null, null],
    ["300000000000000004", "Cyrus", "quiet", null, null],
    ["300000000000000005", "Dee", "welcomed", now, now + 1000],
  ] as const;
  for (const [i, [id, name, status, welcomed, left]] of people.entries()) {
    rig.exec("insert into welcome_joins (guild_id, user_id, joined_at, name, state, welcomed_at, left_at) values (?, ?, ?, ?, ?, ?, ?)",
      IDS.guildA, id, now - i, name, status, welcomed, left);
  }
  const cases: [Args, number[], number][] = [
    [{ show: "all" }, [0, 1, 2, 3, 4], 5], [{ show: "welcomed" }, [0], 1], [{ show: "hidden" }, [1], 1],
    [{ show: "waiting" }, [2, 3], 2], [{ show: "left" }, [4], 1], [{ q: " cY " }, [0, 3], 2], [{ q: "%_" }, [0], 1],
    [{ page: 2, limit: 2 }, [2, 3], 5], [{ page: 4, limit: 2 }, [], 5],
  ];
  const statuses = [PAGE.status.welcomed, PAGE.status.hidden, PAGE.status.waiting, PAGE.status.waiting, PAGE.status.quick];
  const tones = ["success", "warning", "default", "default", "muted"];
  for (const [args, indexes, total] of cases) {
    const answer = await read(rig, "people", args);
    assert.equal(answer.total, total);
    assert.deepEqual(answer.rows, indexes.map(i => {
      const [id, name] = people[i]!;
      return { id, user_id: id, name: i === 1 ? "Bo" : name, avatar: `https://cdn.discordapp.com/embed/avatars/${(BigInt(id) >> 22n) % 6n}.png`,
        joined_at: now - i, status: statuses[i], tone: tones[i], roles_line: "None", can_name: i === 1 };
    }));
  }
});

test("all three live cards render their saved form defaults and unfinished edits without saving", options, async t => {
  discord(t);
  const rig = await open(t);
  setWelcome(rig, { title: "Hi {name}", message: "Have a seat.", picture: "https://example.com/seat.png", emoji: "🎉",
    accent: 0x123456, startText: "Welcome to {server}.", goodbyeMessage: "See you, {name}." });
  const o = await read(rig, "overview");
  const welcome = { kind: "welcome", part: "card", title: o.title, welcome_emoji: o.emoji, message: o.message, welcome_color: o.color, picture: o.picture };
  const goodbye = { kind: "goodbye", part: "goodbye", goodbye_message: o.goodbye_message };
  const start = { start_text: o.start_text, welcome_guide: o.guide, welcome_rules: o.rules, discord_page: o.discord_page };
  for (const [name, initial, defaults, words] of [
    ["preview", { kind: "welcome" }, welcome, "Hi Ada"], ["preview", { kind: "goodbye" }, goodbye, "See you, Ada."],
    ["start_preview", {}, start, "Welcome to Guild A."],
  ] as const) {
    const answer = await read(rig, name, defaults);
    assert.deepEqual(answer, await read(rig, name, initial));
    assert.ok(textOf(answer.card).includes(words));
  }
  const draft = await read(rig, "preview", { ...welcome, title: "", message: "still typing", picture: "https://", welcome_color: -1 });
  assert.match(textOf(draft.card), /still typing/);
  assert.doesNotMatch(JSON.stringify(draft.card), /gallery|accentColor|Hi Ada/);
  assert.deepEqual((await read(rig, "preview", { ...goodbye, goodbye_message: "Bye {" })).card.layout, [{ type: "text", content: "Bye {" }]);
  const startDraft = await read(rig, "start_preview", { ...start, start_text: "Start {", welcome_guide: [{ channel: IDS.general, note: "Half a" }] });
  assert.match(textOf(startDraft.card), /Start \{/);
  assert.match(textOf(startDraft.card), /Half a/);
  assert.deepEqual(await read(rig, "overview"), o);
});

for (const [name, draft] of [
  ["channel", { welcome_guide: [{ note: "Go here first" }], welcome_rules: [] }],
  ["rule", { welcome_guide: [], welcome_rules: [{}] }],
] as const) test(`Start here still previews while a new ${name} row is unfinished`, options, async t => {
  discord(t);
  const rig = await open(t);
  // FieldList sends the new row immediately. Empty cells are omitted until the person types or picks a value.
  const answer = await read(rig, "start_preview", { start_text: "Draft introduction.", discord_page: "none", ...draft });
  assert.match(textOf(answer.card), /Draft introduction/);
  const overview = await read(rig, "overview");
  assert.deepEqual([overview.guide, overview.rules], [[], []]);
});

test("Welcome DM visibility and the dashboard and /settings notice follow the feature, switch and app", options, async t => {
  const { page } = await compiled();
  const section = nodes(page.root).find(node => node.t === "Section" && lit(node.p?.title) === "Welcome DM");
  assert.ok(section);
  const overview = page.data.findIndex(fetch => fetch.name === "welcome_overview");
  assert.deepEqual(section.p?.when, { data: overview, path: ["has_dm"] });
  const hint = nodes(section).find(node => node.t === "Text" && node.c?.some(child => "path" in child && child.path[0] === "dm_line"));
  assert.deepEqual(hint?.p?.when, { data: overview, path: ["dm_line"] });
  for (const enabled of [false, true]) {
    const rig = await open(t, await welcomeFiles({ dm: enabled }));
    for (const dm of [false, true]) for (const prefix of ["", "greetings"]) {
      rig.commandPrefix = prefix;
      setWelcome(rig, { dm });
      const data = await read(rig, "overview");
      const warns = enabled && dm && prefix !== "";
      assert.deepEqual([data.has_dm, data.dm, Object.hasOwn(data, "dm_line")], [enabled, enabled && dm, warns]);
      if (warns) assert.equal(data.dm_line, PAGE.dmLine);
      const settings = await rig.command("settings");
      ok(settings);
      const panel = await rig.click("core:s:go:welcome:0", { messageId: rig.lastMessageId(settings) });
      ok(panel);
      assert.equal(textOf(lastMessage(panel)).includes(PAGE.dmLine), warns, JSON.stringify({ enabled, dm, prefix }));
    }
  }
});

test("the Rules cell is a single line: rules are saved with their spaces collapsed, so the page offers no line breaks it would lose", () => {
  const page = readFileSync(new URL("../templates/lib/welcome/page.tsx", import.meta.url), "utf8");
  const cell = /<Field name="text" label="Rule"[^>]*>/.exec(page)?.[0];
  assert.ok(cell, "the Rule cell is on the page");
  assert.doesNotMatch(cell, /multiline/);
});
