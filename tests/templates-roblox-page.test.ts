// Roblox's saved dashboard facts, plain words, read costs, key observations and the compiled, pruned page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, type PageNode, type PageProp, type PageValue } from "../src/shared/pages/tree.ts";
import { checkBotClean, components, IDS, pageBudgetProblems, TemplateRig, type PagePerson, type Run } from "./template-harness.ts";
import { agoWords, PAGE, TEXT } from "../templates/lib/roblox/config.ts";
import { ada, DAY, GROUP, LOG, ok, pool, RANKS, RANKS_IN_GROUP, ROLE, robloxBot, setRoblox, skip } from "./templates-roblox-rig.ts";
import { CHANNEL_NAMES, GAME_LINK, DELETED_ROLE, GAME_CHANNEL, GAME_MESSAGE, installPageDiscord, seedRobloxServer, type RobloxSeed, type SeedPerson } from "./templates-roblox-page-seed.ts";
import { offeredFields, pageFieldValues, pageNormalizedArgs, pagePickerProblem, pageVisibleArgs, type PagePickerTargets } from "../src/api/page-fields.ts";
import { SETTINGS } from "../templates/lib/roblox/settings.ts";

const options = { skip, timeout: 300_000 };
type Answer = Record<string, any>;
const opened: TemplateRig[] = [];
const restoreDiscord = installPageDiscord();
test.after(async () => { for (const rig of opened) rig.close(); restoreDiscord(); await pool.close(); });
async function seeded() {
  const world = await robloxBot(); opened.push(world.rig);
  return { ...world, seed: await seedRobloxServer(world.rig, world.roblox) };
}
let boarding: ReturnType<typeof seeded> | undefined;
const board = () => boarding ??= seeded();
async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner"): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `roblox_${name}`, args);
  ok(run); return run.outcome.result as Answer;
}
const rankName = (rank: number) => RANKS_IN_GROUP.find(([n]) => n === rank)![1];
const isHeld = (p: SeedPerson) => p.flag !== null && p.flag !== "unlinked" && !p.allowedBy;
const memberRow = (p: SeedPerson) => {
  const status = p.flag === "unlinked" ? "kept" : isHeld(p) ? "held" : p.flag && p.allowedBy ? "allowed" : p.rank === 0 ? "notIn" : "linked";
  // A held member's tag is the reason; the Rank cell is empty when the tag says they aren't in the group.
  return { id: p.id, user_id: p.id, name: p.name, roblox_name: `@${p.username}`, ...(p.rank ? { rank: PAGE.rank(rankName(p.rank), p.rank) } : {}),
    status: status === "held" ? PAGE.heldTag[p.flag!] : PAGE.status[status], tone: status === "kept" || status === "notIn" ? "muted" : status === "held" ? "warning" : status === "linked" ? "success" : "default", checked_at: p.checkedAt };
};
const sortedMembers = (people: SeedPerson[]) => [...people].sort((a, b) => Number(isHeld(b)) - Number(isHeld(a)) || b.linkedAt - a.linkedAt || a.id.localeCompare(b.id));

async function compile() {
  const { files } = await assembleTemplate(["roblox"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(page => page.id === "roblox");
  assert.ok(page, checked.problems.join("\n"));
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
const lit = (p: PageProp | undefined): unknown => p && "lit" in p ? p.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const shown = (v: PageValue) => "lit" in v ? v.lit : "row" in v ? `row.${v.row.join(".")}` : JSON.stringify(v);

test("overview: the four tiles, game snapshot, settings, group, help and Update everyone", options, async () => {
  const { rig, seed } = await board();
  const answer = await read(rig, "overview");
  assert.deepEqual(answer, {
    linked: 29, held: 4, ranked_week: 40,
    ranking: { state: "unknown", text: PAGE.ranking.unknown, hint: PAGE.rankingHint.unknown, line: PAGE.key.unknown,
      steps_line: PAGE.key.steps("ROBLOX_API_KEY", false) },
    game: { can_post: false, name: PAGE.gameName("Ace Military: Fort Hood RP"), playing: 1204, visits: 2318442, favorites: 18442, peak: 1530,
      shown_line: PAGE.shown, channel_id: GAME_CHANNEL, message_id: GAME_MESSAGE },
    settings: { ranking: true, linked_role_used: true, linked_role: ROLE.linked, min_age: 30 * DAY, must_be_in_group: true, one_account: true,
      check_every: 12 * 3_600_000, take_roles: true, on_unlink: "keep", log_channel: LOG, rank_log: RANKS, show_roblox_changes: true,
      rank_roles: [], rank_from_applications: false, game: GAME_LINK, game_channel: GAME_CHANNEL },
    everyone_line: PAGE.everyoneLine(29, 1, false), can_everyone: true, everyone_last: PAGE.everyoneLast("30 checked, 4 changed, 0 left the group, 0 unlinked.", agoWords(2 * DAY)),
    group_line: PAGE.groupNow("Ace Military", "roblox setup"), help_line: PAGE.help("roblox setup"),
  });
});

test("members: every field, held first, all five filters, paging and searches by either name or id", options, async () => {
  const { rig, seed } = await board();
  const filters: Record<string, (p: SeedPerson) => boolean> = {
    all: () => true, held: isHeld, allowed: p => Boolean(p.flag && p.flag !== "unlinked" && p.allowedBy), notin: p => p.rank === 0, kept: p => p.flag === "unlinked",
  };
  for (const [show, filter] of Object.entries(filters)) {
    const rows = sortedMembers(seed.people.filter(filter)).map(memberRow);
    assert.deepEqual(await read(rig, "members", { show, limit: 50 }), { rows, total: rows.length }, show);
  }
  const all = sortedMembers(seed.people).map(memberRow);
  assert.deepEqual(await read(rig, "members"), { rows: all.slice(0, 25), total: 30 });
  assert.deepEqual(await read(rig, "members", { page: 2 }), { rows: all.slice(25), total: 30 });
  for (const q of ["maple", "RIVERRUNNER_09", "River Runner", seed.plain.id, String(seed.plain.roblox)]) {
    assert.deepEqual(await read(rig, "members", { q }), { rows: [memberRow(seed.plain)], total: 1 }, q);
  }
  assert.deepEqual(await read(rig, "members", { q: "%_" }), { rows: [], total: 0 }, "search metacharacters are literal");
});

test("the member window: each hold, staff exception, kept unlink and ordinary member, field by field", options, async () => {
  const { rig, seed } = await board();
  for (const p of [seed.young, seed.group, seed.banned, seed.shared, seed.allowed, seed.unlinked, seed.plain]) {
    const rank = p.rank ? PAGE.rank(rankName(p.rank), p.rank) : PAGE.notIn("Ace Military");
    // The group's ladder, highest first; the pick opens on the nearest rank above theirs (else the nearest below).
    // Ada, who looks, holds the owner's rank (255): no ceiling, and "Your rank" isn't said.
    const ladder = [200, 60, 50, 40, 10, 1].filter(n => n !== p.rank);
    const choices = ladder.map(value => ({ label: PAGE.rank(rankName(value), value), value }));
    const first = [...ladder].reverse().find(n => n > p.rank) ?? ladder.find(n => n < p.rank);
    const detail: Answer = { account: PAGE.account(p.display, p.username), rank_line: rank,
      can_update: true, can_let_in: Boolean(isHeld(p)), can_rank: p.rank > 0 && p.flag !== "unlinked",
      linked_at: p.linkedAt, checked_at: p.checkedAt, made_at: p.madeAt, roblox: p.roblox, ...(isHeld(p) ? { hold: p.flag } : {}) };
    // Someone who unlinked has no account to rank: no Change rank, and their why_line says they unlinked.
    // Milo shares Cedar's Roblox account: changing it changes Cedar's rank too.
    const shared = p === seed.shared ? ` ${PAGE.sharedRank(seed.holder.name, `@${p.username}`)}` : "";
    if (p.flag === "unlinked") { /* nothing about ranks */ }
    else if (p.rank) Object.assign(detail, { rank_now: p.rank, rank_choices: choices, rank_default: first, rank_now_line: `${PAGE.rankNow(p.name, rank)}${shared}` });
    else detail.missing_line = PAGE.cantRank.notIn(p.name, "Ace Military");
    if (isHeld(p)) {
      const from = new Date(p.madeAt + 30 * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
      detail.why_line = p.flag === "young" ? PAGE.why.young(Math.floor((Date.now() - p.madeAt) / DAY), 30, from)
        : p.flag === "group" ? PAGE.why.group("Ace Military") : p.flag === "banned" ? PAGE.why.banned : PAGE.why.shared(seed.holder.name);
      detail.let_in_line = p.flag === "young" ? PAGE.letIn.young(Math.floor((Date.now() - p.madeAt) / DAY), from)
        : p.flag === "group" ? PAGE.letIn.group("Ace Military") : p.flag === "banned" ? PAGE.letIn.banned
        : PAGE.letIn.shared(p.name, seed.holder.name, `@${p.username}`);
    }
    if (p.allowedBy) detail.allowed_line = PAGE.allowed(PAGE.rule[p.flag!], "Ada");
    if (p.flag === "unlinked") detail.why_line = PAGE.why.unlinked;
    assert.deepEqual(await read(rig, "members", { member: p.id }), { rows: [], total: 0, person: detail }, p.name);
  }
});

test("binds: every role, matching members, the deleted role, and ranks without a role", options, async () => {
  const { rig, seed } = await board();
  const eligible = seed.people.filter(p => !p.flag || p.allowedBy);
  const binds = [[5, 0, ROLE.linked], [6, 200, DELETED_ROLE], [4, 60, ROLE.staffSergeant], [3, 50, ROLE.sergeant], [2, 10, ROLE.private], [1, 1, ROLE.recruit]] as const;
  assert.deepEqual(await read(rig, "binds"), {
    // One rank says its name when a member here holds it (Lieutenant, 200, is only in the rank log, so stays "Rank 200").
    rows: binds.map(([id, rank, role_id]) => ({ id, role_id,
      what: !rank ? PAGE.linkedRow : eligible.some(p => p.rank === rank) ? PAGE.rank(rankName(rank), rank) : TEXT.bindRange(rank, rank, ""),
      members: rank ? eligible.filter(p => p.rank === rank).length : eligible.length,
      ...(role_id === DELETED_ROLE ? { problem: PAGE.roleTag.deleted, tone: "danger" } : {}) })),
    about_line: PAGE.bindsAbout("roblox setup"), problems: { deleted: PAGE.deletedRoles(1, "roblox setup") }, linked_role: ROLE.linked,
    unbound: [{ id: 40, rank: PAGE.rank("Corporal", 40), members: eligible.filter(p => p.rank === 40).length }],
  });
});

function rankRows(seed: RobloxSeed) {
  return [...seed.ranks].reverse().map(r => {
    const p = seed.people.find(p => r.user ? p.id === r.user : p.roblox === r.roblox);
    const by = /^\d+$/.test(r.by) ? PAGE.byStaff(seed.people.find(p => p.id === r.by)?.name ?? PAGE.aStaffMember)
      : r.by.startsWith("applications:") ? PAGE.byApp(r.by.slice("applications:".length)) : r.by ? PAGE.byBot : PAGE.byRoblox;
    return { id: r.id, name: p?.name ?? PAGE.notHere, roblox_name: p ? `@${p.username}` : PAGE.robloxAccount(r.roblox),
      tag: r.to > r.from ? PAGE.up : PAGE.down, tone: r.to > r.from ? "success" : "warning", change: PAGE.change(rankName(r.from), rankName(r.to)), by, at: r.at,
      ...(r.group !== GROUP ? { group: PAGE.previousGroup } : {}), ...(r.reason ? { reason: r.reason } : {}) };
  });
}

test("rank log: every field, each filter, name/reason/id searches, a missing member and the long reason", options, async () => {
  const { rig, seed } = await board(), rows = rankRows(seed);
  const filters: Record<string, (r: RobloxSeed["ranks"][number]) => boolean> = {
    all: () => true, up: r => r.to > r.from, down: r => r.to < r.from, staff: r => /^\d+$/.test(r.by), apps: r => r.by.startsWith("applications:"), roblox: r => !r.by,
  };
  for (const [show, filter] of Object.entries(filters)) {
    const ids = new Set(seed.ranks.filter(filter).map(r => r.id));
    assert.deepEqual(await read(rig, "ranks", { show, limit: 50 }), { rows: rows.filter(r => ids.has(r.id)), total: ids.size }, show);
  }
  for (const q of ["MAPLE", "RiverRunner_09", seed.plain.id, String(seed.plain.roblox)]) {
    const expected = rows.filter(r => seed.ranks.find(s => s.id === r.id)!.roblox === seed.plain.roblox);
    assert.deepEqual(await read(rig, "ranks", { q }), { rows: expected, total: expected.length }, q);
  }
  assert.deepEqual(await read(rig, "ranks", { q: "Patrol review 3", limit: 50 }), { rows: rows.filter(r => r.reason?.includes("Patrol review 3")), total: rows.filter(r => r.reason?.includes("Patrol review 3")).length });
  assert.equal(rows[0]!.reason!.length, 300);
  assert.deepEqual(await read(rig, "ranks", { page: 2 }), { rows: rows.slice(25), total: 40 });
});

/** Check all leaves, even nested settings. Only the five explicitly named ID fields may hold a Discord id. */
/** Fields that hold a Discord id by design: rows' keys, links, role pills and the Settings tab's picker defaults. */
const ID_FIELDS = /^(id|user_id|role_id|channel_id|message_id|linked_role|log_channel|rank_log|game_channel|rank_roles)$/;
function plainProblems(value: unknown, path = "", field = ""): string[] {
  if (typeof value === "string") return /<@|<#|<t:|<\/|\*\*/.test(value) || (!ID_FIELDS.test(field) && /\b\d{15,}\b/.test(value)) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => plainProblems(v, `${path}[${i}]`, field));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => plainProblems(v, `${path}.${k}`, k));
  return [];
}

test("all data fields use plain page words; list rows have ids, and only the named ID fields expose ids", options, async () => {
  const { rig, seed } = await board();
  const problems: string[] = [];
  const asks: Array<[string, Record<string, unknown>]> = [["overview", {}], ["members", { limit: 50 }], ["binds", {}], ["ranks", { limit: 50 }], ...seed.people.map(p => ["members", { member: p.id }] as [string, Record<string, unknown>])];
  for (const [name, args] of asks) {
    const answer = await read(rig, name, args);
    for (const row of [...answer.rows ?? [], ...answer.unbound ?? []]) assert.ok(Object.hasOwn(row, "id"), name);
    problems.push(...plainProblems(answer, name));
    assert.doesNotMatch(JSON.stringify(answer), /value of ROBLOX_API_KEY|camel-secret-|__CAMEL_SECRET|secret-placeholder/i);
  }
  assert.deepEqual(problems, []);
});

test("data calls no Roblox; owner and manager list reads cost no Discord, binds two reads, the window only member hierarchy reads", options, async () => {
  const { rig, roblox, seed } = await board();
  const before = [...roblox.calls];
  for (const who of ["owner", "manager"] as const) {
    for (const name of ["overview", "members", "ranks"]) {
      const run = ok(await rig.pageAs(who, "data", `roblox_${name}`)); assert.deepEqual(run.calls, [], `${who} ${name}`);
    }
    const binds = ok(await rig.pageAs(who, "data", "roblox_binds"));
    assert.deepEqual(binds.calls.map(c => c.method).sort(), ["botRole", "listRoles"]);
    const window = ok(await rig.pageAs(who, "data", "roblox_members", { member: seed.young.id }));
    assert.ok(window.calls.length > 0);
    for (const call of window.calls) assert.ok(["getServer", "fetchMember", "listRoles", "botRole"].includes(call.method), call.method);
  }
  assert.deepEqual(roblox.calls, before);
});

test("Ranking observes no check, a present or missing key, and a bad key name without exposing any value", options, async () => {
  const { rig } = await seeded();
  assert.equal((await read(rig, "overview")).ranking.text, PAGE.ranking.unknown);
  rig.secrets.add("ROBLOX_API_KEY");
  ok(await rig.schedule("core:sweep"));
  let answer = await read(rig, "overview");
  assert.equal(answer.ranking.text, PAGE.ranking.working);
  assert.equal(answer.ranking.line, PAGE.key.ready(agoWords(Date.now() - Math.max(...rig.query<{ at: number }>("select at from roblox_ranks where by <> ''").map(r => r.at)))));
  // The key's state is written only when it changes: a second sweep that finds it again writes nothing.
  const seenAt = () => rig.query<{ n: number }>("select n from roblox_counters where name = 'key_seen:ROBLOX_API_KEY'")[0]?.n;
  const first = seenAt();
  rig.execIn(IDS.guildA, "update roblox_counters set n = n - 5000 where name = 'key_seen:ROBLOX_API_KEY'");
  ok(await rig.schedule("core:sweep"));
  assert.equal(seenAt(), first! - 5000, "the same state found again is not written");
  assert.doesNotMatch(JSON.stringify(answer), /value of|camel-secret-|__CAMEL_SECRET/i);
  // Avoid a tied millisecond when the two observations are made on a fast pool worker.
  rig.execIn(IDS.guildA, "update roblox_counters set n = n - 1000 where name = 'key_seen:ROBLOX_API_KEY'");
  rig.secrets.delete("ROBLOX_API_KEY");
  ok(await rig.schedule("core:sweep"));
  answer = await read(rig, "overview");
  assert.equal(answer.ranking.text, PAGE.ranking.noKey);
  assert.equal(answer.ranking.line, PAGE.key.missing("ROBLOX_API_KEY"));
  setRoblox(rig, { keyName: "not a name" });
  answer = await read(rig, "overview");
  assert.deepEqual([answer.ranking.text, answer.ranking.line], [PAGE.ranking.noKey, PAGE.key.badName]);
  assert.doesNotMatch(JSON.stringify(answer), /not a name|value of|camel-secret-|__CAMEL_SECRET/i);
});

test("a refused rank card records Key refused, a pause lasts thirty minutes, and a later working change restores Ready", options, async () => {
  const { rig, roblox, seed } = await seeded(); rig.secrets.add("ROBLOX_API_KEY");
  ok(await rig.schedule("core:sweep"));
  const opened = ok(await rig.command("roblox rank", { member: seed.plain.id, reason: "Training" }));
  const [{ id }] = rig.query<{ id: number }>("select id from roblox_cards order by id desc limit 1");
  const pressRank = () => rig.click(`roblox:rk:${id}:s`, { user: ada, values: ["60"], messageId: rig.lastMessageId(opened) });
  roblox.setRankFails = "Roblox refused the API key supplied for this group";
  ok(await pressRank());
  let answer = await read(rig, "overview");
  assert.deepEqual([answer.ranking.text, answer.ranking.line, answer.problems.key], [PAGE.ranking.refused, PAGE.key.refused("just now"), PAGE.problem.keyRefused("just now")]);
  roblox.setRankFails = "Safety limits stopped this bot's rank changes";
  ok(await pressRank());
  answer = await read(rig, "overview");
  assert.deepEqual([answer.ranking.text, answer.ranking.line, answer.problems.key], [PAGE.ranking.paused, PAGE.key.paused(PAGE.minutes(30)), PAGE.problem.paused(PAGE.minutes(30))]);
  assert.equal(answer.ranking.hint, PAGE.pausedHint(PAGE.minutes(30)));
  rig.execIn(IDS.guildA, "update roblox_counters set n = ? where name = 'key_paused'", Date.now() - 31 * 60_000);
  assert.notEqual((await read(rig, "overview")).ranking.text, PAGE.ranking.paused);
  roblox.setRankFails = null;
  ok(await pressRank());
  answer = await read(rig, "overview");
  assert.equal(answer.ranking.text, PAGE.ranking.working);
  assert.deepEqual([answer.ranking.line, answer.ranking.hint], [PAGE.key.ready("just now"), PAGE.workedHint("just now")]);
  assert.equal(answer.problems?.key, undefined);
  assert.doesNotMatch(JSON.stringify(answer), /value of|camel-secret-|__CAMEL_SECRET/i);
});

test("the assembled Roblox bot and page check clean; four data and five methods fit their budget", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const ui = checked.manifest!.ui!;
  assert.deepEqual([Object.keys(ui.data!).length, Object.keys(ui.methods!).length], [4, 5]);
  assert.deepEqual(pageBudgetProblems({ roblox: { data: ui.data!, methods: ui.methods! } }), []);
});

test("the compiled page has its five fetches, five methods and bounded parts and bytes", options, async () => {
  const { page, files } = await compiled();
  assert.deepEqual([page.access, lit(page.title)], ["guildAdmin", "Roblox"]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(page.data.map(f => [f.name, Object.fromEntries(Object.entries(f.args).map(([k, v]) => [k, shown(v)]))]), [
    ["roblox_overview", {}], ["roblox_members", { show: "all", page: 1, limit: 25 }], ["roblox_binds", {}],
    ["roblox_ranks", { show: "all", page: 1, limit: 25 }], ["roblox_members", { member: "row.user_id" }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["roblox_let_in", "roblox_rank", "roblox_settings", "roblox_update", "roblox_update_everyone"]);
  assert.deepEqual(parts, { Page: 1, Section: 22, Stat: 8, Text: 47, Tabs: 1, Tab: 5, Table: 3, Progress: 1, Button: 5,
    List: 1, Person: 2, Tag: 1, DiscordLink: 1, Form: 6, Field: 16, Window: 1 });
  const count = Object.values(parts).reduce((n, v) => n + v, 0), treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/roblox.tsx"]!);
  assert.equal(count, 121);
  assert.ok(count <= PAGE_LIMITS.nodes && treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes);
  console.log(JSON.stringify({ robloxPage: { parts, count, fetches: page.data.length, treeBytes, sourceBytes } }));
});

test("fixed action labels match the actual cards; Post the game status, Save and Save game belong to the page", options, async () => {
  const { page } = await compiled(), { rig, seed } = await seeded(); rig.secrets.add("ROBLOX_API_KEY");
  const whois = ok(await rig.command("roblox whois", { member: seed.young.id }));
  const everyone = ok(await rig.command("roblox update"));
  const labels = (run: Run) => run.actions.flatMap(a => "message" in a ? components(a.message).map(c => c.label) : []);
  for (const word of [TEXT.updateRoles, TEXT.letIn, TEXT.changeRank]) assert.ok(labels(whois).includes(word), word);
  assert.ok(labels(everyone).includes(TEXT.everyoneButton));
  const buttons = [...nodes(page.root)].filter(n => n.t === "Button").map(n => lit(n.p?.label));
  assert.deepEqual([...new Set(buttons)].sort(), [TEXT.updateRoles, TEXT.letIn, TEXT.changeRank, TEXT.everyoneButton, "Post the game status"].sort());
  assert.deepEqual([...new Set([...nodes(page.root)].filter(n => n.t === "Form").map(n => lit(n.p?.submit)))].sort(), ["Save", "Save game"]);
});

test("preview and pruning: owner and manager read every fetch and keep every method; a member gets nothing", options, async () => {
  const { page, checked } = await compiled(), { rig } = await board(), ui = checked.manifest!.ui!;
  const access = { data: Object.fromEntries(Object.entries(ui.data!).map(([n, s]) => [n, s.access])), methods: Object.fromEntries(Object.entries(ui.methods!).map(([n, s]) => [n, s.access])) };
  assert.equal(prunePage(page, "member", access), null);
  const argsUsed: Record<string, unknown>[] = [];
  for (const [who, viewer] of [["owner", "owner"], ["manager", "guildAdmin"]] as const) {
    const visible = prunePage(page, viewer, access); assert.ok(visible);
    assert.deepEqual([visible.data, visible.methods], [page.data, page.methods]);
    let row: unknown;
    for (const [i, fetch] of page.data.entries()) {
      const args = Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, "lit" in v ? v.lit : "row" in v ? resolvePath(row, v.row) : undefined]));
      const run = ok(await rig.pageAs(who, "data", fetch.name, args, { preview: true }));
      if (fetch.name === "roblox_members" && !args.member) row = (run.outcome.result as Answer).rows[0];
      argsUsed[i] = args;
    }
  }
  for (const [i, fetch] of page.data.entries()) {
    const run = await rig.pageAs("member", "data", fetch.name, argsUsed[i], { preview: true });
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
  }
});

// With the page, camel checks each picker value before roblox_settings runs (src/api/page-routes.ts, checkFields), with
// this server's lists as Discord gives them (pickerChannels, pickerRoles: no @everyone, no managed role); the method
// checks again itself (core.checkSettingIn, page-acts' refusals), for a bot without the page. The rig sends a call's
// args straight to the method, without camel's check, so that one is tried here on the compiled page, as camel runs it.
test("camel's picker check turns away another server's channel or role, and a channel of the wrong kind, before roblox_settings runs", options, async () => {
  const { page } = await compiled(), trees = [page], method = "roblox_settings";
  const fields = offeredFields(trees, trees, method);
  const pickers = Object.fromEntries(fields.filter(f => f.type === "channel" || f.type === "role").map(f => [f.name, [f.type, f.multiple, f.channelTypes ?? null]]));
  assert.deepEqual(pickers, {
    roblox_gameChannel: ["channel", false, ["text", "announcement"]], roblox_linkedRole: ["role", false, null],
    roblox_logChannel: ["channel", false, ["text"]], roblox_rankLog: ["channel", false, ["text"]], roblox_rankRoles: ["role", true, null],
  });
  // Each picker offers the setting's own kinds, as /settings' picker does.
  for (const [name, [, , kinds]] of Object.entries(pickers)) {
    const setting = SETTINGS[name.slice(7) as keyof typeof SETTINGS] as { kind: string; channelTypes?: readonly string[] };
    assert.deepEqual(kinds, setting.channelTypes ?? null, name);
  }
  const OTHER_CHANNEL = "200000000000000077", OTHER_ROLE = "400000000000000077", NEWS = "200000000000000044";
  const targets: PagePickerTargets = {
    channels: [...Object.keys(CHANNEL_NAMES).map(id => ({ id, kind: "text" })), { id: IDS.lounge, kind: "voice" }, { id: NEWS, kind: "announcement" }],
    roles: Object.values(ROLE).map(id => ({ id })),
  };
  const check = (args: Record<string, unknown>) => {
    const values = pageFieldValues(fields, pageNormalizedArgs(fields, pageVisibleArgs(trees, method, args)));
    for (const { field, value } of values) {
      const problem = pagePickerProblem(field, value) ?? pagePickerProblem(field, value, targets);
      if (problem) return problem;
    }
    return null;
  };
  const channel = "That channel isn't in this server. Pick another.", role = "That role isn't in this server. Pick another.";
  for (const [args, words] of [
    [{ action: "logs", roblox_logChannel: LOG, roblox_rankLog: RANKS, sent: ["roblox_logChannel", "roblox_rankLog"] }, null],
    [{ action: "logs", roblox_showRobloxChanges: false, sent: ["roblox_logChannel", "roblox_rankLog"] }, null],
    [{ action: "game", roblox_game: GAME_LINK, roblox_gameChannel: NEWS }, null],
    [{ action: "linked", roblox_linkedRole: ROLE.linked }, null],
    [{ action: "ranking", roblox_rankRoles: [ROLE.sergeant, ROLE.staffSergeant], roblox_rankFromApplications: false }, null],
    [{ action: "ranking", roblox_rankRoles: [] }, null],
    [{ action: "logs", roblox_logChannel: OTHER_CHANNEL, roblox_rankLog: RANKS }, channel],
    [{ action: "logs", roblox_logChannel: IDS.lounge }, channel],
    [{ action: "logs", roblox_rankLog: NEWS }, channel],
    [{ action: "game", roblox_game: GAME_LINK, roblox_gameChannel: OTHER_CHANNEL }, channel],
    [{ action: "game", roblox_gameChannel: IDS.lounge }, channel],
    [{ action: "linked", roblox_linkedRole: OTHER_ROLE }, role],
    [{ action: "linked", roblox_linkedRole: IDS.guildA }, role],
    [{ action: "ranking", roblox_rankRoles: [ROLE.sergeant, OTHER_ROLE], roblox_rankFromApplications: false }, role],
    // Every Form of the method declares its fields, so one sent with another part's action is checked as well.
    [{ action: "logs", roblox_linkedRole: OTHER_ROLE }, role],
  ] as const) assert.equal(check(args), words, JSON.stringify(args));
});

test("before the first event every data handler answers its empty value without making tables", options, async () => {
  const { files } = await assembleTemplate(["roblox"]), rig = await TemplateRig.start(files, pool); opened.push(rig);
  for (const [name, empty] of Object.entries({ overview: { linked: 0, held: 0, ranked_week: 0 }, members: { rows: [], total: 0 }, binds: { rows: [] }, ranks: { rows: [], total: 0 } })) {
    assert.deepEqual(await read(rig, name), empty);
    assert.equal(rig.queryIn(IDS.guildA, "select name from sqlite_master where name like 'roblox_%'").length, 0);
  }
});

test("Change rank is hidden, with the reason, when the viewer's own stored rank isn't above theirs, or they aren't linked here", options, async () => {
  const { rig, seed } = await seeded();
  const window = async () => (await read(rig, "members", { member: seed.plain.id })).person as Answer;
  rig.exec("update roblox_people set main_rank = 40, ranks = ? where user_id = ?", JSON.stringify({ [GROUP]: [40, "Corporal"] }), IDS.ada);
  let person = await window();
  assert.deepEqual([person.can_rank, person.missing_line], [false, PAGE.refuse.below("Corporal", 40)]);
  rig.exec("delete from roblox_people where user_id = ?", IDS.ada);
  person = await window();
  assert.deepEqual([person.can_rank, person.missing_line], [false, PAGE.refuse.linkFirst("roblox verify")]);
});

test("clean leaves names their own characters and lets no markup or pasted id through, however it is built", options, async () => {
  const { rig, seed } = await seeded();
  for (const [name, shown] of [["__Ace__", "__Ace__"], ["<<@x>t:1700000000:R>Bob", "Bob"], ["<</x>@123>Al", "Al"], ["Kit 12345678901234567_x", "Kit _x"], ["Z\u200bo\ufeffe\u061c", "Zoe"],
    // An id taken out can join what was around it into markup: they go together, again until nothing changes.
    ["<123456789012345@&99>Ann", "Ann"], ["<123456789012345t:1700000000:R>Bo", "Bo"], ["x<1234567890123456/ban:1>", "x"]]) {
    rig.exec("update roblox_people set dname = ? where user_id = ?", name, seed.plain.id);
    const row = (await read(rig, "members", { q: seed.plain.username })).rows[0] as Answer;
    assert.equal(row.name, shown, name);
  }
});
