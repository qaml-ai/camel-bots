// Character's page as compiled, pruned and previewed, and every read on a realistic server. Counts and words match
// the persona and settings; none of the notes' text reaches a page. Action parity and permissions have their own files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { compilePages } from "../src/api/pages.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, type PageItemAccess, type PageNode, type PageProp, type PageValue } from "../src/shared/pages/tree.ts";
import { ALL_IN_ONE, checkBotClean, components, IDS, TemplateRig, type Checked } from "./template-harness.ts";
import { characterFiles, characterRig, dm, ok, options, pool, read, ready, seedRichServer, setStored, UNKNOWN, type SeededPerson } from "./templates-character-page-rig.ts";
import { PAGE, SAY } from "../templates/lib/character/copy.ts";
import { CHARACTER } from "../templates/lib/character/persona.ts";
import { SETTINGS } from "../templates/lib/character/settings.ts";
import { dashboardUi } from "../templates/lib/character/dashboard.ts";
import { DAY, nextMidnight } from "../templates/lib/character/store.ts";
import { fitText, joinList } from "../templates/lib/core/index.ts";

const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const valueOf = (value: PageValue): unknown => "lit" in value ? value.lit : "row" in value ? `row.${value.row.join(".")}` : JSON.stringify(value);
const accessOf = (checked: Checked): PageItemAccess => ({
  data: Object.fromEntries(Object.entries(checked.manifest!.ui!.data).map(([name, spec]) => [name, spec.access])),
  methods: Object.fromEntries(Object.entries(checked.manifest!.ui!.methods).map(([name, spec]) => [name, spec.access])),
});
async function compile() {
  const files = await characterFiles("server"), checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(page => page.id === "character");
  assert.ok(page, checked.problems.join("; "));
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();

test("the character bot, page and all, checks without problems or warnings", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
});

test("the compiled parts, exactly three fetches, two methods and the page's bytes", options, async () => {
  const { files, page } = await compiled();
  assert.deepEqual([page.access, lit(page.title)], ["guildAdmin", "Character"]);
  assert.equal(page.order, 40);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Section: 26, Person: 3, Tag: 1, Text: 26, Progress: 1, Stat: 3,
    Tabs: 1, Tab: 3, Switch: 3, Form: 4, Field: 7, Table: 2, Button: 3, Window: 1 });
  const fetches = page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, valueOf(value)]))]);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/character.tsx"]!);
  console.log(JSON.stringify({ characterPage: { parts, fetches, treeBytes, sourceBytes } }));
  assert.deepEqual(fetches, [["character_overview", {}], ["character_people", { show: "notes", page: 1, limit: 25 }], ["character_person", { member: "row.id" }]]);
  assert.deepEqual([...page.methods].sort(), ["character_forget", "character_set"]);
  assert.ok(treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes, `${treeBytes} / ${sourceBytes}`);
});

test("every setting's Switch or Field holds its label and bounds exactly once, with the page's seven hint overrides", options, async () => {
  const { page } = await compiled();
  const controls = [...nodes(page.root)].filter(node => node.t === "Field" || node.t === "Switch");
  const pageHelp: Record<string, string> = {
    starter: "It starts a conversation in its first chat channel when that channel has been quiet for hours in the daytime and people are around. Once a day at most.",
    pictures: "It makes a picture when someone asks for one. A few a day per person. Pictures follow the Content setting too.",
    chatChannels: "It answers every message in these. Pick a channel made for talking with it. New threads are added in Discord, with the bot's settings command.",
    quietChannels: "It never speaks in these, even when someone talks to it. New threads are added in Discord, with the bot's settings command.",
    dailyReplies: "The most it answers in this server each day. After that it rests until its day starts over. The top of this page says when it's back. This saves the bot's AI budget.",
    joinIn: "How often it joins in without being asked, only in channels where someone talked to it today. Anyone can tell it to stop.",
    content: "What it may talk about and draw here. Kid-friendly means no swearing, romance or scary stories. Teen allows mild swearing and spooky stories, never anything sexual.",
  };
  const names: string[] = [];
  for (const control of controls) {
    if (lit(control.p?.name) === "character_member") continue;
    const name = String(lit(control.p?.name)).replace(/^character_/, ""), setting = SETTINGS[name as keyof typeof SETTINGS];
    names.push(name);
    assert.ok(setting, name);
    assert.equal(lit(control.p?.label), setting.label, name);
    assert.equal(lit(control.p?.hint), pageHelp[name] ?? setting.help, name);
    if (setting.kind === "channels") {
      assert.equal(lit(control.p?.max), setting.max, name);
      if (name === "chatChannels") assert.deepEqual(lit(control.p?.channelTypes), SETTINGS.chatChannels.channelTypes, name);
      else if (name === "quietChannels") assert.deepEqual(lit(control.p?.channelTypes), ["text", "announcement", "voice", "stage", "forum", "media", "category", "thread"], name);
      else assert.equal(control.p?.channelTypes, undefined, name);
    } else if (setting.kind === "number") assert.deepEqual([lit(control.p?.min), lit(control.p?.max)], [setting.min, setting.max]);
    else if (setting.kind === "text") assert.equal(lit(control.p?.max), setting.max);
  }
  assert.deepEqual(names.sort(), Object.keys(SETTINGS).sort());
  const about = [...nodes(page.root)].find(node => node.t === "Form" && lit(node.p?.submit) === "Save what it knows");
  assert.ok(about);
  assert.deepEqual(about.p?.args, { args: { serverNotes: { lit: "" } } });
});

test("the all-in-one's pages compile together, including character", options, async () => {
  const { files } = await assembleTemplate([...ALL_IN_ONE]);
  const rig = await TemplateRig.start(files, pool);
  try {
    const result = compilePages(files, rig.version.manifest);
    assert.deepEqual(result.problems, []);
    assert.ok(result.pages.some(page => page.id === "character"));
  } finally { rig.close(); }
});

test("members have no page; managers and owners retain all fetches and methods and a complete person Window", options, async () => {
  const { page, checked } = await compiled(), access = accessOf(checked);
  assert.equal(prunePage(page, "member", access), null);
  for (const level of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, level, access);
    assert.ok(tree);
    assert.deepEqual([tree.data.length, tree.methods.length], [3, 2]);
    const all = [...nodes(tree.root)];
    assert.deepEqual(all.filter(node => node.t === "Table" && node.p?.opens).map(node => lit(node.p?.opens)), ["person"]);
    const window = all.find(node => node.t === "Window" && lit(node.p?.id) === "person");
    assert.ok(window?.row);
    const children = (window.row.c ?? []).filter(isPageNode);
    assert.equal(children[0]?.t, "Person");
    assert.ok(children.slice(1).length > 0);
  }
});

test("no tables yet: all data returns its declared empty, schema checked, with one migrations read and no Discord call", options, async () => {
  const rig = await characterRig("server");
  try {
    for (const [name, spec] of Object.entries(dashboardUi.data!)) {
      const run = await rig.page("data", `character_${name}`, name === "person" ? { member: IDS.bo } : {});
      ok(run);
      assert.deepEqual(run.outcome.result, spec.empty, name);
      if (name === "overview") {
        const overview = run.outcome.result as Record<string, unknown>;
        assert.equal(overview.starter_line, PAGE.starterNeedsChannel);
        assert.deepEqual(overview.join_choices, choiceRows(SETTINGS.joinIn.choices));
        assert.deepEqual(overview.content_choices, choiceRows(SETTINGS.content.choices));
        assert.ok(!("replies_tone" in overview));
        assert.ok(!("replies_hint" in overview));
      }
      assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`character_${name}`]!.output!, run.outcome.result), null);
      assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
    }
  } finally { rig.close(); }
});

const sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? "" : ".");
const choiceRows = (choices: Readonly<Record<string, string>>) => Object.keys(choices).map(value => ({ label: PAGE.choiceLabels[value], value }));
const noteDays = (row: SeededPerson) => new Set(row.texts.map((_, n) => Math.floor((row.noted + n) / DAY))).size;
const personRow = (row: SeededPerson) => ({ id: row.id, member: row.id, notes: row.texts.length,
  days: row.days ?? noteDays(row), last_at: row.last_at ?? row.noted + row.texts.length - 1,
  ...(row.memory_off ? { memory: PAGE.offForThem, memory_tone: "warning" } : {}),
});
const personDetail = (row: SeededPerson, memoryOn: boolean) => ({ notes: row.texts.length, memory_off: row.memory_off,
  days: row.days ?? noteDays(row), ...(row.first_at !== undefined ? { first_at: row.first_at } : {}), last_at: row.last_at ?? row.noted + row.texts.length - 1,
  ...(row.memory_off ? { off_line: PAGE.theyTurnedOff } : {}),
  forget_line: PAGE.forgetPersonLine(row.texts.length, row.memory_off ? { next: "theyOff" }
    : memoryOn ? { next: "new", command: "memories" } : { next: "serverOff" }),
});

test("overview: the persona, all settings, counts, rest states, and Memory off", options, async () => {
  const rig = await characterRig("server");
  try {
    const seed = await seedRichServer(rig);
    assert.deepEqual(await read(rig, "overview"), {
      name: fitText(CHARACTER.name, 80), one_line: sentence(fitText(CHARACTER.oneLine, 300)),
      personality: CHARACTER.personality.map(line => fitText(line, 300)).join("\n"),
      speech: [...CHARACTER.speech, CHARACTER.length].map(line => fitText(line, 300)).join("\n"),
      ...(CHARACTER.likes.length ? { likes: sentence(joinList([...CHARACTER.likes])) } : {}),
      ...(CHARACTER.dislikes.length ? { dislikes: sentence(joinList([...CHARACTER.dislikes])) } : {}),
      ...(CHARACTER.backstory ? { backstory: fitText(CHARACTER.backstory, 1000) } : {}),
      dm_chat: true, dm_line: PAGE.dmOn, pictures_shown: true, memory: SETTINGS.memory.default, pictures: SETTINGS.pictures.default,
      starter: SETTINGS.starter.default, chat_channels: [], quiet_channels: [], join_in: SETTINGS.joinIn.default,
      starter_line: PAGE.starterNeedsChannel,
      content: SETTINGS.content.default, daily_replies: SETTINGS.dailyReplies.default, server_notes: SETTINGS.serverNotes.default,
      join_choices: choiceRows(SETTINGS.joinIn.choices), content_choices: choiceRows(SETTINGS.content.choices),
      replies_today: 312, replies_cap: 800, people_week: seed.peopleWeek, people_kept: seed.peopleKept, notes_kept: seed.notes,
      state: PAGE.ready, state_tone: "success", memories_line: PAGE.memoriesLine("memories"),
      forget_line: PAGE.forgetServerLine(seed.notes, seed.peopleKept, true), changes: [],
    });
    rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
    rig.execIn(null, "insert into kv (key, value) values ('character:rest', ?)", String(seed.now + 3_600_000));
    let overview = await read(rig, "overview");
    assert.deepEqual([overview.state, overview.state_tone, overview.state_line, overview.back_at, overview.replies_tone, overview.replies_hint],
      [PAGE.resting, "warning", PAGE.restingLine(SAY.outOfAi), undefined, "warning", PAGE.repliesPaused]);
    rig.exec("update character_servers set replies = 800 where guild_id = ?", IDS.guildA);
    overview = await read(rig, "overview");
    assert.deepEqual([overview.state, overview.state_line, overview.back_at, overview.replies_tone, overview.replies_hint],
      [PAGE.resting, PAGE.restingLine(SAY.outOfAi), undefined, "warning", PAGE.repliesPaused]);
    rig.execIn(null, "delete from kv where key = 'character:rest'");
    for (const replies of [800, 810]) {
      rig.exec("update character_servers set replies = ? where guild_id = ?", replies, IDS.guildA);
      overview = await read(rig, "overview");
      assert.deepEqual([overview.state, overview.state_tone, overview.state_line, overview.replies_today, overview.back_at, overview.replies_tone],
        [PAGE.restingHere, "warning", PAGE.restingHereLine, 800, nextMidnight(seed.now), "warning"]);
      assert.ok(!("replies_hint" in overview));
    }
    setStored(rig, { memory: false, pictures: false, starter: false, chatChannels: [IDS.general], quietChannels: [IDS.spam], joinIn: "sometimes", content: "kids", dailyReplies: 900, serverNotes: "<@123>\u202eA\u0001 server\n\tline" });
    overview = await read(rig, "overview");
    assert.deepEqual([overview.memory_line, overview.memory, overview.pictures, overview.starter, overview.chat_channels, overview.quiet_channels,
      overview.join_in, overview.content, overview.daily_replies, overview.replies_cap, overview.server_notes],
    [PAGE.memoryOffLine, false, false, false, [IDS.general], [IDS.spam], "sometimes", "kids", 900, 900, "<@123>\u202eA server\n\tline"]);
    assert.equal(overview.state, PAGE.ready);
    assert.equal(overview.state_line, undefined);
    assert.ok(!("starter_line" in overview));
    assert.ok(!("back_at" in overview));
    assert.ok(!("replies_tone" in overview));
    assert.ok(!("replies_hint" in overview));
    assert.equal(overview.forget_line, PAGE.forgetServerLine(seed.notes, seed.peopleKept, false));
  } finally { rig.close(); }
});

test("overview choices added in settings use their words up to the first period, even before tables exist", options, async () => {
  const files = await characterFiles("server");
  const additions: Array<[string, string]> = [
    ['choices: {', 'choices: { customJoin: "Custom joining. More detail.",'],
    ['choices: CONTENT_LEVELS,', 'choices: { ...CONTENT_LEVELS, customContent: "Custom content" },'],
  ];
  for (const [from, to] of additions) {
    assert.ok(files["lib/character/settings.ts"]!.includes(from));
    files["lib/character/settings.ts"] = files["lib/character/settings.ts"]!.replace(from, to);
  }
  const rig = await TemplateRig.start(files, pool);
  try {
    for (const initialized of [false, true]) {
      if (initialized) await ready(rig);
      const overview = await read(rig, "overview");
      assert.deepEqual(overview.join_choices, [{ label: "Custom joining", value: "customJoin" }, ...choiceRows(SETTINGS.joinIn.choices)]);
      assert.deepEqual(overview.content_choices, [...choiceRows(SETTINGS.content.choices), { label: "Custom content", value: "customContent" }]);
    }
  } finally { rig.close(); }
});

test("overview shows the starter warning on a new server and only while it is on without a chat channel", options, async () => {
  const rig = await characterRig("server");
  try {
    await ready(rig);
    assert.equal((await read(rig, "overview")).starter_line, PAGE.starterNeedsChannel);
    for (const starter of [true, false]) for (const chatChannels of [[], [IDS.general]]) {
      setStored(rig, { starter, chatChannels });
      const overview = await read(rig, "overview");
      if (starter && !chatChannels.length) assert.equal(overview.starter_line, PAGE.starterNeedsChannel);
      else assert.ok(!("starter_line" in overview));
    }
  } finally { rig.close(); }
});

test("people and person: sorted counts, paging, filters, voice-only notes, empty states, and no note text in any answer", options, async () => {
  const rig = await characterRig("server");
  try {
    const seed = await seedRichServer(rig), answers = [await read(rig, "overview")];
    // Four voice notes across UTC midnight: two distinct days, with no character_people row.
    seed.voice.noted = Math.floor(seed.now / DAY) * DAY - 2;
    rig.exec("update character_notes set at = ? + id - 1 where guild_id = ? and user_id = ?", seed.voice.noted, IDS.guildA, seed.voice.id);
    assert.equal(noteDays(seed.voice), 2);
    const ordered = [...seed.people].sort((a, b) => (b.last_at ?? b.noted + b.texts.length - 1) - (a.last_at ?? a.noted + a.texts.length - 1) || a.id.localeCompare(b.id));
    const all = await read(rig, "people"); answers.push(all);
    assert.deepEqual(all, { rows: ordered.map(personRow), total: 12 });
    assert.deepEqual(all.rows.find((row: { id: string }) => row.id === seed.voice.id), personRow(seed.voice));
    const second = await read(rig, "people", { page: 2, limit: 5 }); answers.push(second);
    assert.deepEqual(second, { rows: ordered.slice(5, 10).map(personRow), total: 12 });
    const past = await read(rig, "people", { page: 9, limit: 5 }); answers.push(past);
    assert.deepEqual(past, { rows: [], total: 12 });
    const off = await read(rig, "people", { show: "off" }); answers.push(off);
    assert.deepEqual(off, { rows: [personRow(seed.off)], total: 1 });
    const offPast = await read(rig, "people", { show: "off", page: 2 }); answers.push(offPast);
    assert.deepEqual(offPast, { rows: [], total: 1 });
    for (const memoryOn of [true, false]) {
      setStored(rig, { memory: memoryOn });
      for (const row of seed.people) {
        const detail = await read(rig, "person", { member: row.id }); answers.push(detail);
        assert.deepEqual(detail, personDetail(row, memoryOn));
      }
    }
    const unknown = await read(rig, "person", { member: UNKNOWN }); answers.push(unknown);
    assert.deepEqual(unknown, { notes: 0, memory_off: false, days: 0, none_line: PAGE.noNotes });
    const bad = await rig.page("data", "character_person", { member: "abc" });
    assert.deepEqual([bad.outcome.ok, bad.outcome.reason, bad.outcome.error], [false, "refused", PAGE.reload]);
    answers.push(bad.outcome);
    rig.exec("delete from character_notes where guild_id = ?", IDS.guildA);
    rig.exec("update character_people set memory_off = 0 where guild_id = ?", IDS.guildA);
    for (const show of ["notes", "off"]) {
      const empty = await read(rig, "people", { show }); answers.push(empty);
      assert.deepEqual(empty, { rows: [], total: 0 });
    }
    for (const answer of answers) for (const note of seed.texts) assert.ok(!JSON.stringify(answer).includes(note), note);
  } finally { rig.close(); }
});

test("every compiled fetch previews for an owner or manager; camel turns a member away", options, async () => {
  const { page } = await compiled(), rig = await characterRig("server");
  try {
    const seed = await seedRichServer(rig);
    for (const fetch of page.data) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "row" in value ? seed.ids[0] : valueOf(value)]));
      for (const who of ["owner", "manager"] as const) ok(await rig.pageAs(who, "data", fetch.name, args, { preview: true }));
      const refused = await rig.pageAs("member", "data", fetch.name, args, { preview: true });
      assert.deepEqual([refused.outcome.reason, refused.outcome.error], ["request", "This page data is for server managers only"]);
    }
  } finally { rig.close(); }
});

test("persona and log text lose Discord markup and invisible controls; malformed log entries cannot leak fields", options, async () => {
  const files = await characterFiles("server");
  const original = 'name: "Mochi",';
  assert.ok(files["lib/character/persona.ts"]!.includes(original));
  files["lib/character/persona.ts"] = files["lib/character/persona.ts"]!.replace(original,
    `name: ${JSON.stringify("\u202e Mo\u0001chi <@\u202e123><@!\u0001123><@&123><#\u200e123><t:123><t:123:R></chat:123>  Cat ")},`);
  const rig = await TemplateRig.start(files, pool);
  try {
    await ready(rig);
    const rows = [null, [], "bad", { n: "1", at: 10 }, { n: 2, at: "10" },
      { n: 3, at: 10, by: "<@\u202e123>\u0001", what: "Changed  \t a <#\u0001123>setting.<t:\u2066123:R>", member: IDS.bo, by_id: IDS.ada, extra: "never returned" },
      { n: 4, at: 11, by: "Bo", what: "x".repeat(250), member: "abc" },
      { n: 5, at: 12, by: "<<@1>@123456789012345678>", what: "Changed a setting." },
      { n: 6, at: 13, by: "<<#1>t:1700000000:R>", what: "Changed a setting." },
      { n: 7, at: 14, by: "123456789012345678", what: "Changed a setting." },
      { n: 8, at: 15, by: "\u061c\u200b\u200cAda\u200d\u2060\ufeff", what: "Changed a setting." },
      { n: 9, at: 16, by: "<123456789012345@&99>", what: "Changed a setting." },
      { n: 10, at: 17, by: "<123456789012345t:1700000000:R>", what: "Changed a setting." },
      { n: 11, at: 18, by: "x<1234567890123456/ban:1>", what: "Changed a setting." },
      { n: 12, at: 19, by: "<1234567890123456#99>", what: "Changed a setting." },
    ];
    rig.exec("create table if not exists kv (key text primary key not null, value text not null)");
    rig.exec("insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", `character:log:${IDS.guildA}`, JSON.stringify(rows));
    const overview = await read(rig, "overview");
    assert.equal(overview.name, "Mochi Cat");
    assert.deepEqual(overview.changes, [
      { id: 3, at: 10, by: PAGE.log.someone, what: "Changed a setting.", member: IDS.bo },
      { id: 4, at: 11, by: "Bo", what: fitText("x".repeat(250), 200) },
      { id: 5, at: 12, by: PAGE.log.someone, what: "Changed a setting." },
      { id: 6, at: 13, by: PAGE.log.someone, what: "Changed a setting." },
      { id: 7, at: 14, by: PAGE.log.someone, what: "Changed a setting." },
      { id: 8, at: 15, by: "Ada", what: "Changed a setting." },
      { id: 9, at: 16, by: PAGE.log.someone, what: "Changed a setting." },
      { id: 10, at: 17, by: PAGE.log.someone, what: "Changed a setting." },
      { id: 11, at: 18, by: "x", what: "Changed a setting." },
      { id: 12, at: 19, by: PAGE.log.someone, what: "Changed a setting." },
    ]);
    rig.exec("update kv set value = ? where key = ?", JSON.stringify({ invalid: true }), `character:log:${IDS.guildA}`);
    assert.deepEqual((await read(rig, "overview")).changes, []);
  } finally { rig.close(); }
});

test("DM_CHAT off stops DM replies and agent sends, says so on the page, and removes the intro's DM button", options, async () => {
  for (const enabled of [false, true]) {
    const rig = await characterRig("server", enabled ? [] : [["export const DM_CHAT: boolean = true;", "export const DM_CHAT: boolean = false;"]]);
    try {
      await ready(rig);
      const heard = await dm(rig);
      ok(heard);
      assert.equal(heard.agentSends.length, enabled ? 1 : 0);
      assert.equal(heard.actions.filter(action => action.type === "reply").length, 0);
      const overview = await read(rig, "overview");
      assert.deepEqual([overview.dm_chat, overview.dm_line], [enabled, enabled ? PAGE.dmOn : PAGE.dmOff]);
      const intro = await rig.command("chat intro"); ok(intro);
      const buttons = intro.actions.flatMap(action => components(action));
      assert.equal(buttons.some(button => button.customId === "character:dm"), enabled);
    } finally { rig.close(); }
  }
});
