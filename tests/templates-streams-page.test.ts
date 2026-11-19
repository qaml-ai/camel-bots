// Stream alerts' page: its compiled tree and labels, every read's shape and plain words, and the preview walk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, type PageItemAccess, type PageNode, type PagePath, type PageProp, type PageTree, type PageValue } from "../src/shared/pages/tree.ts";
import { checkBotClean, components, type Checked } from "./template-harness.ts";
import { dashboardUi } from "../templates/lib/streams/dashboard.ts";
import { SETTINGS } from "../templates/lib/streams/settings.ts";
import { setupCard } from "../templates/lib/streams/views.ts";
import { logPrefix } from "../templates/lib/streams/history.ts";
import { addRow, ALERTS, DATA, DAY, HOUR, IDS, MEMBERS, PAGE, PING, QUIET, TemplateRig, logEntry, ok, pageBot, pool, read, seedServer, setStreams, skip, type Answer } from "./templates-streams-page-rig.ts";

const options = { skip, timeout: 300_000 };
const opened: TemplateRig[] = [];
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });
const start = async () => { const made = await pageBot(); opened.push(made.rig); return made; };
let boarding: Promise<Awaited<ReturnType<typeof seedServer>> & { rig: TemplateRig }> | undefined;
const board = () => boarding ??= (async () => { const { rig } = await start(); return { rig, ...await seedServer(rig) }; })();
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
async function compile() {
  const { files, modules } = await assembleTemplate(["streams"]);
  files["bot.ts"] = botTs(modules, true, "server");
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "streams");
  assert.ok(page, checked.problems.join("; "));
  return { files, checked, page };
}

// The moderation page tests' tree helpers, unchanged.
const lit = (prop: PageProp | undefined): unknown => (prop && "lit" in prop ? prop.lit : undefined);
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const shown = (value: PageValue): unknown => ("lit" in value ? value.lit : "row" in value ? `row.${value.row.join(".")}` : JSON.stringify(value));
const accessOf = (checked: Checked): PageItemAccess => {
  const ui = checked.manifest!.ui!;
  return { data: Object.fromEntries(Object.entries(ui.data).map(([name, spec]) => [name, spec.access])), methods: Object.fromEntries(Object.entries(ui.methods).map(([name, spec]) => [name, spec.access])) };
};
const openers = (tree: PageTree) => [...nodes(tree.root)].filter(node => (node.t === "List" || node.t === "Table") && node.p?.opens);
function afterHead(window: PageNode): PageNode[] {
  const root = window.row;
  if (!root) return [];
  const parts = root.t === "Section" && !root.p?.title ? (root.c ?? []).filter(isPageNode) : [root];
  let next = 0;
  const first = parts[0];
  if (first && (first.t === "Person" || (first.t === "Text" && lit(first.p?.title)))) next = 1;
  while (next < parts.length && parts[next]!.t === "Text" && lit(parts[next]!.p?.size) === "sm") next++;
  return parts.slice(next);
}
function dataIn(node: PageNode, found = new Set<number>()): Set<number> {
  const values: PageValue[] = [];
  for (const prop of Object.values(node.p ?? {})) values.push(...("args" in prop ? Object.values(prop.args) : [prop]));
  for (const child of node.c ?? []) if (isPageNode(child)) dataIn(child, found); else values.push(child);
  for (const value of values) if ("data" in value) found.add(value.data);
  if (node.row) dataIn(node.row, found);
  return found;
}

const firstText = (message: Answer) => message.layout[0].content as string;
const lines = (overview: Answer) => (overview.notices as Answer[]).map(notice => notice.line).join("\n");
function plainFields(value: unknown, path = ""): Array<[string, string]> {
  if (Array.isArray(value)) return value.flatMap((child, i) => plainFields(child, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    // Discord Messages deliberately contain mentions, Markdown and timestamp tags.
    if (["preview", "last"].includes(key)) return [];
    return typeof child === "string" && /(_line|line|name|title|game|detail|tag|status)$/.test(key)
      ? [[`${path}.${key}`, child] as [string, string]] : plainFields(child, `${path}.${key}`);
  });
}
function assertPlain(value: unknown) {
  for (const [path, words] of plainFields(value)) assert.doesNotMatch(words, /<@|<#|<t:|\*\*|\d{15,}/, `${path}: ${words}`);
}

test("the streams bot and page check with no problems or warnings", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
});

test("the compiled page has 118 parts, seven fetches in order, five methods and order 50, within the page byte limits", options, async () => {
  const { page, files } = await compiled();
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  const fetches = page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, shown(value)]))]);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/streams.tsx"]!);
  console.log(JSON.stringify({ streamsPage: { parts, fetches, treeBytes, sourceBytes } }));
  assert.deepEqual(parts, { Page: 1, Section: 22, Stat: 4, List: 3, Text: 37, Button: 6, Person: 4, Tag: 4, DiscordLink: 4, Tabs: 1, Tab: 4, Field: 18, Table: 2, Form: 3, Message: 3, Window: 2 });
  assert.equal(Object.values(parts).reduce((sum, n) => sum + n, 0), 118);
  assert.deepEqual([page.access, lit(page.title), page.order], ["guildAdmin", "Stream alerts", 50]);
  assert.deepEqual(fetches, [
    ["streams_overview", {}], ["streams_channels", { scope: "server", show: "all", page: 1, limit: 25 }],
    ["streams_channels", { scope: "members", show: "all", page: 1, limit: 25 }], ["streams_history", { show: "all", page: 1, limit: 25 }],
    ["streams_preview", { part: "alerts" }], ["streams_preview", { id: "row.id" }], ["streams_preview", { id: "row.id" }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["streams_add", "streams_edit", "streams_remove", "streams_run", "streams_settings"]);
  assert.ok(treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes, `${treeBytes} / ${sourceBytes}`);
  const channelTab = [...nodes(page.root)].find(node => node.t === "Tab" && lit(node.p?.title) === "Channels")!;
  // The tile and the Channels tab show one count; the notice box shows while it has a line.
  const troubleTile = [...nodes(page.root)].find(node => node.t === "Stat" && lit(node.p?.label) === "Channels with a problem")!;
  assert.deepEqual(channelTab.p?.count, { data: 0, path: ["own_trouble"] });
  assert.deepEqual(troubleTile.p?.value, { data: 0, path: ["own_trouble"] });
  const box = [...nodes(page.root)].find(node => node.t === "Section" && lit(node.p?.title) === "Needs a look")!;
  assert.deepEqual(box.p?.when, { data: 0, path: ["notices"] });
});

test("the notice and channel windows put actions beside their rows", options, async () => {
  const { page } = await compiled(), parts = [...nodes(page.root)];
  const list = (field: string) => parts.find(node => node.t === "List" && node.p?.of && "data" in node.p.of && node.p.of.path[0] === field)!;
  const testAlert = [...nodes(list("notices"))].find(node => node.t === "Button");
  assert.equal(lit(testAlert?.p?.label), "Test alert");
  assert.deepEqual(testAlert?.p?.when, { row: ["can_test"] });
  assert.deepEqual(testAlert?.p?.args, { args: { action: { lit: "test" } } });
  const live = [...nodes(list("live_now"))].filter(node => node.t === "Text").flatMap(node => node.c ?? []);
  assert.ok(live.some(value => "row" in value && Array.isArray(value.row) && value.row[0] === "live_line"));
  const window = parts.find(node => node.t === "Window" && lit(node.p?.id) === "channel")!;
  const form = [...nodes(window)].find(node => node.t === "Form");
  assert.deepEqual(form?.p?.args, { args: { id: { row: ["id"] } } });
  // Remove sits in a titled Section, so the window pins no Button of its own (window.tsx's footer rule).
  const remove = [...nodes(window)].find(node => node.t === "Section" && lit(node.p?.title) === "Remove channel")!;
  assert.equal(remove.p?.fold, undefined);
  assert.ok((remove.c ?? []).filter(isPageNode).some(node => node.t === "Button" && lit(node.p?.label) === "Remove"));
  const table = parts.find(node => node.t === "Table" && lit(node.p?.opens) === "member");
  const columns = lit(table?.p?.columns) as Array<{ key: string }>;
  assert.deepEqual(columns.map(col => col.key), ["member", "status", "name", "last_at"]);
  const member = parts.find(node => node.t === "Window" && lit(node.p?.id) === "member")!;
  const quote = [...nodes(member)].find(node => node.t === "Text" && lit(node.p?.quote));
  assert.deepEqual(quote?.c, [{ row: ["held_title"] }]);
  const hidden = [...nodes(member)].find(node => node.t === "Text" && node.c?.some(child => "row" in child && Array.isArray(child.row) && child.row[0] === "held_title_line"));
  assert.deepEqual(hidden?.p?.when, { row: ["held_title_line"] });
  assert.ok(parts.some(node => node.t === "Text" && node.c?.some(child => "data" in child && child.path[0] === "own_ping_line")));
});

test("every Settings label and select choice is the setting's own, and the shared button labels appear on the setup card", options, async () => {
  const { page } = await compiled();
  const fields = new Map([...nodes(page.root)].filter(node => node.t === "Field").map(node => [lit(node.p?.name), node]));
  const names: Record<keyof typeof SETTINGS, string> = { channel: "streams_channel", pingRole: "streams_ping_role", quietFor: "streams_quiet_for",
    memberRole: "streams_member_role", memberChannel: "streams_member_channel", liveMessage: "liveMessage", videoMessage: "videoMessage",
    ended: "ended", shorts: "shorts", memberAdds: "memberAdds", memberTopic: "memberTopic", memberMature: "memberMature" };
  for (const [key, setting] of Object.entries(SETTINGS)) {
    const field = fields.get(names[key as keyof typeof SETTINGS]);
    if (key === "memberRole") {
      assert.equal(field, undefined);
      continue;
    }
    assert.ok(field, key);
    assert.equal(lit(field.p?.label), setting.label, key);
    if (setting.kind === "choice") assert.deepEqual(lit(field.p?.choices), Object.entries(setting.choices).map(([value, label]) => ({ label, value })));
  }
  assert.deepEqual([...fields.keys()].filter(key => lit(fields.get(key)?.p?.type) === "select"), ["pingMode", "ended"]);
  assert.deepEqual(lit(fields.get("streams_ping_role")?.p?.showIf), { key: "pingMode", equals: "role" });
  assert.deepEqual(lit(fields.get("pingMode")?.p?.choices), [{ label: "A role", value: "role" }, { label: "No role", value: "none" }]);
  const card = setupCard({ rows: [], channel: ALERTS, memberChannel: MEMBERS, pingRole: null, memberAdds: true, problems: [], names: new Map(), everyone: false, settingsCommand: "/settings", joinRole: null });
  const labels = components(card).map(part => part.label);
  for (const label of ["Add channels", "Test alert", "Make a ping role"]) {
    assert.ok(labels.includes(label));
    assert.ok([...nodes(page.root)].some(node => node.t === "Button" && lit(node.p?.label) === label));
  }
});

test("members' settings show Who may link their own as a role or Anyone beside the form", options, async () => {
  const { page } = await compiled();
  const section = [...nodes(page.root)].find(node => node.t === "Section" && lit(node.p?.title) === "Members' channels");
  assert.ok(section);
  const parts = (section.c ?? []).filter(isPageNode);
  const form = parts.find(node => node.t === "Form");
  assert.ok(form);
  assert.deepEqual(form.p?.args, { args: { part: { lit: "members" } } });
  assert.deepEqual((form.c ?? []).filter(isPageNode).map(field => lit(field.p?.name)),
    ["memberAdds", "streams_member_channel", "memberTopic", "memberMature"]);
  const facts = parts.filter(node => node.t === "Section" && lit(node.p?.title) === SETTINGS.memberRole.label && lit(node.p?.fact));
  const role = { data: 0, path: ["member_role"] };
  assert.deepEqual(facts.map(node => node.p?.when), [role, { data: 0, path: ["member_role_anyone"] }]);
  const [roleText, anyone] = facts.flatMap(node => (node.c ?? []).filter(isPageNode));
  assert.equal(lit(roleText?.p?.format), "role");
  assert.deepEqual(roleText?.c, [role]);
  assert.deepEqual(anyone?.c, [{ lit: "Anyone" }]);
  const hint = parts.find(node => node.t === "Text" && node.c?.some(child => "lit" in child &&
    child.lit === "Change this with the bot's settings command in Discord, which also allows Twitch subscriber and booster roles."));
  assert.deepEqual(hint?.p?.when, { data: 0, path: ["member_adds"] });
});

test("a member gets no page while managers and the owner keep every fetch, method and populated Window", options, async () => {
  const { checked, page } = await compiled(), access = accessOf(checked);
  assert.equal(prunePage(page, "member", access), null);
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, access)!;
    assert.ok(tree);
    // Every fetch and method stays. (Pruning takes the window's live preview's own `id` out of its fetch, as a copy of
    // the Form's `id` arg: the page sends it with the Form's args when it asks, so the preview still names its row.)
    assert.deepEqual([tree.data.map(fetch => fetch.name), tree.methods], [page.data.map(fetch => fetch.name), page.methods]);
    const windows = new Map((tree.root.c ?? []).filter(isPageNode).filter(node => node.t === "Window").map(node => [lit(node.p?.id), node]));
    assert.deepEqual(openers(tree).map(list => lit(list.p?.opens)), ["channel", "member"]);
    for (const list of openers(tree)) assert.ok(afterHead(windows.get(lit(list.p?.opens))!).length > 0);
  }
});

test("before any tables exist every handler returns its declared empty, fitting its output and asking Discord nothing", options, async () => {
  const { files, modules } = await assembleTemplate(["streams"]);
  files["bot.ts"] = botTs(modules, true, "server");
  const rig = await TemplateRig.start(files, pool); opened.push(rig);
  for (const [name, args] of DATA) {
    const run = await rig.pageAs("owner", "data", `streams_${name}`, args);
    ok(run);
    assert.deepEqual(run.outcome.result, dashboardUi.data![name]!.empty, name);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`streams_${name}`]!.output!, run.outcome.result), null);
    assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
  }
});

test("the shared replay seed needs no Twitch or feeds and supplies 25 own channels, 12 member rows and 40 events", options, async () => {
  const rig = await TemplateRig.start(["streams"], pool); opened.push(rig);
  assert.deepEqual([rig.twitchApi, rig.feedsApi], [undefined, undefined]);
  const seed = await seedServer(rig);
  assert.deepEqual([seed.own.length, seed.members.length, seed.history.length], [25, 12, 40]);
  assert.ok(seed.history.some(entry => (entry.title?.length ?? 0) >= 130));
  assert.deepEqual(new Set(seed.history.map(entry => entry.kind)), new Set(["live", "ended", "video", "held", "failed", "gone", "back", "renamed"]));
  assert.ok(seed.history.some(entry => entry.short));
  assert.deepEqual([rig.twitchApi, rig.feedsApi, rig.fetches], [undefined, undefined, []]);
  await read(rig, "overview");
});

test("the overview shows grouped notices, room, ping settings and time live", options, async () => {
  const { rig, now, ids, settings, alert } = await board();
  assert.deepEqual(await read(rig, "overview"), {
    own: 25, own_max: 25, members: 11, members_max: 25, live: 1, own_trouble: 5, held: 1,
    own_hint: "of 25", members_hint: "of 25", twitch_on: true, member_adds: true, member_role_anyone: true, can_make_role: false,
    full: true, room_line: PAGE.full, members_line: PAGE.membersOn, ping_mode: "role", own_ping_line: PAGE.ownPing(1),
    notices: [{ id: `row:${ids.pixel}`, line: PAGE.feedQuiet("Pixel Workshop", 3) },
      { id: `failed:${ALERTS}:no_permission`, line: PAGE.failed(["Ari After Hours", "Nova Speedruns"], 0, "no_permission", { test: true, pick: "alerts" }), channel_id: ALERTS, can_test: true },
      { id: "row:twitch:hazel_draws", line: PAGE.gone("Hazel Draws") }, { id: `row:${ids.lee}`, line: PAGE.gone("Lee Builds") }],
    panel_line: PAGE.panel("setup"),
    live_now: [{ id: ids.sam, name: "Sam Plays", detail: "Twitch", title: "Ranked grind with viewers | !discord", game: "VALORANT", started_at: now - 2 * HOUR,
      live_line: "Live for 2 hours", alert_channel: ALERTS, alert_id: alert(1) }],
    settings: { liveMessage: SETTINGS.liveMessage.default, videoMessage: SETTINGS.videoMessage.default, ended: "edit", quietFor: 2 * HOUR,
      shorts: false, memberMature: false, ...settings },
  });
  assert.deepEqual(rig.runs.at(-1)!.calls, []);
});

test("Add channels shows how many more fit", options, async () => {
  const { rig } = await start();
  for (let n = 1; n <= 24; n++) {
    addRow(rig, { platform: "twitch", key: `stream_${n}` });
    if ([15, 16, 24].includes(n)) {
      const overview = await read(rig, "overview");
      assert.equal(overview.full, false);
      assert.equal(overview.room_line, n === 15 ? undefined : PAGE.room(25 - n));
    }
  }
});

test("the named channels and members answer field by field, including gone, failed, quiet, held and blocked rows", options, async () => {
  const { rig, now, ids, alert } = await board();
  const own = (await read(rig, "channels", { scope: "server", limit: 50 })).rows as Answer[];
  const members = (await read(rig, "channels", { scope: "members", limit: 50 })).rows as Answer[];
  const base = (id: string, name: string, more: Answer = {}) => ({ id, key: id.split(":")[1], name, platform: "twitch", platform_name: "Twitch",
    handle_line: `twitch.tv/${id.split(":")[1]}`, status: "Posting", status_tone: "success", post_channel: ALERTS, ping_role: PING, live: false,
    message_hint: PAGE.messageHint.twitch, ...more });
  const expected = [
    base(ids.sam, "Sam Plays", { status: "Live", status_tone: "danger", live: true, last_at: now - 2 * HOUR, title: "Ranked grind with viewers | !discord", game: "VALORANT", alert_channel: ALERTS, alert_id: alert(1) }),
    base(ids.kim, "Kim Cooks", { post_channel: MEMBERS, ping_role: QUIET, last_at: now - DAY, alert_channel: MEMBERS, alert_id: alert(2) }),
    base(ids.lee, "Lee Builds", { status: "Needs a look", status_tone: "warning", trouble_line: PAGE.gone("Lee Builds") }),
    base(ids.nova, "Nova Speedruns", { status: "Needs a look", status_tone: "warning", last_at: now - 3 * DAY, trouble_line: PAGE.failed(["Nova Speedruns"], 0, "no_permission", { test: true, pick: "alerts" }) }),
    { id: ids.pixel, key: ids.pixel.split(":")[1], name: "Pixel Workshop", platform: "youtube", platform_name: "YouTube", handle_line: "YouTube channel",
      status: "Needs a look", status_tone: "warning", post_channel: ALERTS, ping_role: PING, live: false, trouble_line: PAGE.feedQuiet("Pixel Workshop", 3), message_hint: PAGE.messageHint.youtube },
  ];
  for (const row of expected) assert.deepEqual(own.find(found => found.id === row.id), row);
  const member = (id: string, name: string, user: string, more: Answer = {}) => ({ id, key: id.split(":")[1], name, platform: "twitch", platform_name: "Twitch",
    handle_line: `twitch.tv/${id.split(":")[1]}`, status: "Posting", status_tone: "success", post_channel: MEMBERS, member: user, member_id: user, ...more });
  assert.deepEqual(members.find(row => row.id === ids.cy), member(ids.cy, "Cy Mines", IDS.cy, { last_at: now - 4 * HOUR }));
  assert.deepEqual(members.find(row => row.id === ids.bo), member(ids.bo, "Bo Blocks", IDS.bo, { status: PAGE.heldTag.topic, status_tone: "warning", held_line: PAGE.heldLine("topic"), held_title: "Climbing the mountain" }));
  const blocked = member(ids.blocked, "Dee Digs", "300000000000000004", { status: "Blocked", status_tone: "muted", blocked: true, blocked_line: PAGE.blockedLine(89) });
  assert.deepEqual(members.find(row => row.id === ids.blocked), blocked);
});

test("both channel scopes and History page, filter and search with exact totals and rows", options, async () => {
  const { rig, history, ids } = await board();
  for (const [scope, show, total] of [["server", "all", 25], ["server", "twitch", 23], ["server", "youtube", 2], ["server", "trouble", 5],
    ["members", "all", 12], ["members", "held", 1], ["members", "blocked", 1]] as const) {
    const full = await read(rig, "channels", { scope, show, limit: 50 });
    assert.equal(full.total, total, `${scope} ${show}`);
    const paged: Answer[] = [];
    for (let page = 1; page <= Math.ceil(total / 2) + 1; page++) {
      const part = await read(rig, "channels", { scope, show, limit: 2, page });
      assert.equal(part.total, total); assert.deepEqual(part.rows, full.rows.slice((page - 1) * 2, page * 2)); paged.push(...part.rows);
    }
    assert.deepEqual(paged, full.rows);
  }
  assert.deepEqual((await read(rig, "channels", { scope: "server", q: "  SAM_plays  " })).rows.map((row: Answer) => row.id), [ids.sam]);
  assert.deepEqual((await read(rig, "channels", { scope: "members", q: "BO BLOCKS" })).rows.map((row: Answer) => row.id), [ids.bo]);
  const kinds: Record<string, string[]> = { all: [...new Set(history.map(entry => entry.kind))], lives: ["live", "ended"], videos: ["video"], held: ["held"], problems: ["failed", "gone"] };
  const tones = { live: "success", ended: "muted", video: "success", held: "warning", failed: "danger", gone: "warning", back: "success", renamed: "default" };
  const expected = history.map(entry => ({ id: entry.id, at: entry.at, kind: entry.kind, tag: PAGE.tag[entry.short ? "short" : entry.kind], tone: tones[entry.kind], name: entry.name,
    detail: entry.member ? PAGE.memberDetail : PAGE.platform[entry.platform],
    line: entry.kind === "live" ? PAGE.wentLive(entry.game ?? "") : entry.kind === "ended" ? PAGE.ended(PAGE.length(entry.ms!)) : entry.kind === "video" ? PAGE.video(!!entry.short)
      : entry.kind === "held" ? PAGE.heldEntry(entry.why!, entry.game ?? "") : entry.kind === "failed" ? PAGE.failedEntry(entry.why!) : entry.kind === "gone" ? PAGE.goneEntry : entry.kind === "back" ? PAGE.backEntry : PAGE.renamed(entry.from!),
    ...(["live", "ended", "video", "held"].includes(entry.kind) && entry.title ? { title: entry.title } : {}), ...(entry.kind === "failed" ? { channel_id: entry.channel } : {}),
    ...(["live", "video"].includes(entry.kind) && entry.alert ? { alert_channel: entry.channel, alert_id: entry.alert } : {}) }));
  const all = await read(rig, "history", { limit: 50 });
  assert.deepEqual(all, { rows: expected, total: 40 });
  const held = all.rows.find((row: Answer) => row.kind === "held");
  assert.ok(held, "the seeded history includes Bo's held stream");
  assert.equal(held.title, "Climbing the mountain");
  assert.match(held.line, /^A stream in Celeste was held back\./);
  for (const [show, included] of Object.entries(kinds)) {
    const wanted = expected.filter(row => included.includes(row.kind));
    for (let page = 1; page <= Math.ceil(wanted.length / 2) + 1; page++) assert.deepEqual(await read(rig, "history", { show, limit: 2, page }), { rows: wanted.slice((page - 1) * 2, page * 2), total: wanted.length });
  }
  assert.ok(expected.some(row => row.line === "The stream ended after 1 hour."));
  assert.ok(expected.some(row => row.line === "The stream ended after 3 hours 12 minutes."));
  assert.ok(expected.some(row => row.kind === "live" && row.tag === "Went live"));
  const pasta = expected.filter(row => row.title === "Sunday pasta from scratch");
  assert.deepEqual(await read(rig, "history", { q: "PASTA" }), { rows: pasta, total: 2 });
  for (const [handler, args] of [["history", { q: "' OR 1=1 --" }], ["channels", { scope: "server", q: "%" }]] as const) {
    const { rows, total } = await read(rig, handler, args);
    assert.deepEqual({ rows, total }, { rows: [], total: 0 });
  }
});

test("previews draw saved Twitch and YouTube messages, refuse member and foreign rows, and use form values including a cleared override", options, async () => {
  const { rig, ids } = await board();
  const sam = await read(rig, "preview", { id: ids.sam });
  assert.equal(firstText(sam.preview), `<@&${PING}> **Sam Plays** is live on Twitch!`);
  assert.equal(sam.id, ids.sam); assert.equal(sam.found, true); assert.ok(sam.last);
  const kim = await read(rig, "preview", { id: ids.kim });
  assert.equal(firstText(kim.preview), `<@&${QUIET}> Kim Cooks is cooking! Sunday pasta from scratch`);
  assert.deepEqual([kim.post_channel, kim.ping_role, kim.message], [MEMBERS, QUIET, "{ping} {name} is cooking! {title}"]);
  assert.match(JSON.stringify(kim.last), /was live/);
  assert.equal(sam.message, SETTINGS.liveMessage.default);
  // An emptied Message field (the form sends it empty) is the server's line, and the emptied pickers the server's choices.
  assert.equal(firstText((await read(rig, "preview", { id: ids.kim, message: "" })).preview), `<@&${PING}> **Kim Cooks** is live on Twitch!`);
  const video = await read(rig, "preview", { id: ids.retro });
  assert.equal(video.preview.content, `<@&${PING}> **Retro Repair Shop** posted a new video!\nhttps://www.youtube.com/channel/${ids.retro.split(":")[1]}`);
  assert.equal(video.message, SETTINGS.videoMessage.default);
  assert.equal(video.last_line, "Last video: Saving a Game Boy with a broken screen");
  for (const id of [ids.cy, ids.blocked, "twitch:only_elsewhere", "wrong:id"]) assert.deepEqual(await read(rig, "preview", { id }), { found: false });
  assert.equal(firstText((await read(rig, "preview", { id: ids.sam, streams_ping: QUIET, message: "x {name}" })).preview), "x Sam Plays");
  assert.equal(firstText((await read(rig, "preview", { id: ids.sam, streams_ping: QUIET, message: "{ping} x {name}" })).preview), `<@&${QUIET}> x Sam Plays`);
  assert.equal(firstText((await read(rig, "preview", { id: ids.kim, message: "{ping} {name}" })).preview), `<@&${PING}> Kim Cooks`);
  const sample = await read(rig, "preview", { part: "alerts" });
  assert.equal(sample.found, true); assert.doesNotMatch(firstText(sample.preview), /<@/);
  assert.equal(firstText((await read(rig, "preview", { part: "alerts", streams_ping_role: QUIET, liveMessage: "{ping} x {name}" })).preview), `<@&${QUIET}> x Ari After Hours`);
  assert.match(firstText((await read(rig, "preview")).preview), new RegExp(`<@&${PING}>`));
});

test("real core problems come first in Needs a look, each with its channel, a live problem a row already explains is left out, and none asks Discord", options, async () => {
  const { rig, twitch } = await start();
  await seedServer(rig);
  await read(rig, "overview"); assert.deepEqual(rig.runs.at(-1)!.calls, []);
  setStreams(rig, { memberAdds: false });
  rig.refuse.set(ALERTS, "Missing Permissions");
  ok(await rig.click("streams:test"));
  const withTest = await read(rig, "overview");
  // The server's own problems come first, each with the channel it is about.
  assert.deepEqual(withTest.notices[0], { id: "problem:test", line: PAGE.postProblem("test", "no_permission", { test: true, pick: "alerts" }), channel_id: ALERTS, can_test: true });
  assert.deepEqual(rig.runs.at(-1)!.calls, []);
  // The tile counts channels (Ari and Nova share a line but count two) and the server's own problem.
  // A server-wide problem is a notice line, not a channel: the tile's count stays the channels'.
  assert.equal(withTest.own_trouble, 5);
  rig.execIn(IDS.guildA, "delete from core_problems where purpose = 'test'");
  ok(await rig.click("streams:who", { values: [QUIET] }));
  const withRole = await read(rig, "overview");
  assert.equal(withRole.notices[0].id, "problem:ping-role");
  assert.equal(withRole.role_line, PAGE.pickedRole);
  assert.equal(withRole.panel_line, undefined);
  assert.equal(withRole.notices[0].line, PAGE.pingRole);
  assert.doesNotMatch(lines(withRole), /⚠|\*\*|→|<@&/);
  assert.deepEqual(rig.runs.at(-1)!.calls, []);
  rig.execIn(IDS.guildA, "delete from core_problems where purpose = 'ping-role'");
  setStreams(rig, { pingRole: null });
  twitch.know("nova_speedruns").goLive("nova_speedruns", { id: "new-failed", title: "New run" });
  ok(await rig.twitch("online", "nova_speedruns", { id: "new-failed", name: "Nova Speedruns", title: "New run" }));
  assert.ok(!lines(await read(rig, "overview")).includes(PAGE.postProblem("live", "no_permission", { test: true, pick: "alerts" })));
  rig.execIn(null, "delete from kv where key like ? and json_extract(value, '$.kind') = 'failed'", `${logPrefix(IDS.guildA)}%`);
  const withoutRow = await read(rig, "overview");
  assert.ok(withoutRow.notices.some((notice: Answer) => notice.line === PAGE.postProblem("live", "no_permission", { test: true, pick: "alerts" })));
  assert.deepEqual(rig.runs.at(-1)!.calls, []);
});

test("every handler keeps Discord markup and bare ids out of its plain text fields", options, async () => {
  const { rig, ids } = await board();
  for (const [name, args] of [...DATA, ["channels", { scope: "server", limit: 50 }], ["history", { limit: 50 }], ["preview", { id: ids.kim }]] as Array<[string, Record<string, unknown>]>) assertPlain(await read(rig, name, args));
});

test("a stranger's name, title and game lose controls, bidi marks, mentions and long digit runs, and keep their own words", options, async () => {
  const { rig } = await start();
  const { ids } = await seedServer(rig);
  // \u0007, not \u0000: SQLite's text ends at a NUL, which would cut the stored name itself.
  const dirty = "hi\u0007\u061C\u202E <<#1>t:1700000000:R> <@&123456789012345678> @everyone **bold** 123456789012345678";
  rig.execIn(null, "update streams_channels set name = ?, title = ?, game = ? where key = 'sam_plays'", dirty, dirty, dirty);
  await logEntry(rig, IDS.guildA, { at: Date.now(), kind: "live", platform: "twitch", key: "sam_plays", name: dirty, title: dirty, game: dirty });
  const answers = [await read(rig, "overview"), await read(rig, "channels", { scope: "server", q: "sam_plays" }), await read(rig, "history", { q: "sam_plays" }), await read(rig, "preview", { id: ids.sam })];
  assert.equal(answers[1].rows[0].name, "hi @everyone **bold** …");
  // A stranger's own words stay as written (**bold**, @everyone): on the page they are plain text that formats and pings nothing.
  for (const answer of answers) for (const [path, words] of plainFields(answer)) {
    assert.doesNotMatch(words, /[\u0000-\u0009\u000b-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]|<@|<#|<t:|\d{15,}/, path);
  }
});

test("only a topic hold shows its title, including for entries saved before the change", options, async () => {
  const { rig } = await start();
  const hidden = "Title not shown. The bot didn't check it.";
  for (const [i, why] of ["topic", "unsafe", "role", "mature", "unchecked"].entries()) {
    const key = `held_${why}`, title = `Saved title for ${why}`;
    const row = addRow(rig, { key, platform: "twitch", source: "member", member_id: String(BigInt(IDS.bo) + BigInt(i)), skipped: why, title });
    await logEntry(rig, IDS.guildA, { at: Date.now(), kind: "held", platform: "twitch", key, name: row.name, member: true, why, title, game: "Celeste" });
    const [member] = (await read(rig, "channels", { scope: "members", q: key })).rows;
    const [entry] = (await read(rig, "history", { show: "held", q: key })).rows;
    const uncheckedTitle = ["role", "mature", "unchecked"].includes(why);
    assert.equal(member.status, PAGE.heldTag[why]);
    assert.equal(member.held_line, `Their last stream wasn't posted. ${PAGE.held[why]}`);
    assert.equal(member.held_title_line, uncheckedTitle ? hidden : undefined);
    assert.equal(entry.line, `A stream in Celeste was held back. ${PAGE.held[why]}${uncheckedTitle ? " " + hidden : ""}`);
    if (why === "topic") assert.deepEqual([member.held_title, entry.title], [title, title]);
    else {
      assert.equal(member.held_title, undefined);
      assert.equal(entry.title, undefined);
      assert.ok(!JSON.stringify([member, entry]).includes(title));
    }
  }
});

test("every compiled fetch answers in a preview as owner and manager, using each Window's row, while a member is turned away", options, async () => {
  const { checked, page } = await compiled(), { rig } = await board();
  const lists = openers(page), windows = (page.root.c ?? []).filter(isPageNode).filter(node => node.t === "Window");
  const windowOf = new Map<number, string>();
  for (const window of windows) for (const index of dataIn(window)) windowOf.set(index, String(lit(window.p?.id)));
  const argsUsed: Array<Record<string, unknown>> = [];
  for (const who of ["owner", "manager"] as const) {
    const results: unknown[] = [];
    for (const [index, fetch] of page.data.entries()) {
      const window = windowOf.get(index);
      let row: unknown;
      if (window) {
        const of = lists.find(list => lit(list.p?.opens) === window)!.p!.of as { data: number; path: PagePath };
        row = (resolvePath(results[of.data], of.path) as unknown[] | undefined)?.[0];
        assert.ok(row, `${who}: a row opens ${window}`);
      }
      const args = Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, "lit" in value ? value.lit : "row" in value ? resolvePath(row, value.row) : undefined]));
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      ok(run); assert.equal(jsonValueProblem(checked.manifest!.ui!.data[fetch.name]!.output!, run.outcome.result), null);
      results[index] = run.outcome.result; argsUsed[index] = args;
    }
  }
  for (const [index, fetch] of page.data.entries()) {
    const run = await rig.pageAs("member", "data", fetch.name, argsUsed[index], { preview: true });
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
  }
  assert.equal(prunePage(page, "member", accessOf(checked)), null);
});
