import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { currentUi } from "../src/templates/released-ui.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolvePath, type PageNode, type PagePath, type PageProp } from "../src/shared/pages/tree.ts";
import { DENY_ALL_REASON, PAGE, TEXT } from "../templates/lib/verification/config.ts";
import { PREVIEW_ROLES } from "../src/app/preview.ts";
import { checkBotClean, IDS, type TemplateRig } from "./template-harness.ts";
import { checkRunsAndClose, A, DAY, HOUR, MINUTE, LOGS, STAFF, STAFF_ROLE, VERIFY, account, ada, configure, general, longAnswer, member, method, ok, options, pool, press, putMember, read, seedBusy, setUp, start, steps, type Answer, type Args } from "./templates-verification-rig.ts";

checkRunsAndClose();

async function compile() {
  const { files } = await assembleTemplate(["verification"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const page = checked.pages!.find(p => p.id === "verification")!;
  const access = { data: { verification_overview: "guildAdmin", verification_people: "guildAdmin", verification_person: "guildAdmin" },
    methods: { verification_act: "guildAdmin", verification_settings: "guildAdmin" } } as const;
  const ui = checked.manifest!.ui!;
  for (const group of ["data", "methods"] as const) assert.deepEqual(Object.fromEntries(Object.entries(ui[group]).map(([key, item]) => [key, item.access])), access[group]);
  return { files, page, access };
}
let compilation: ReturnType<typeof compile> | undefined;
const compiled = () => compilation ??= compile();
async function seed() { const rig = await start(); return { rig, ...await seedBusy(rig) }; }
let seeded: ReturnType<typeof seed> | undefined;
const board = () => seeded ??= seed();
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
const partFor = (view: string, args: Args = {}) => ({ view, ...args });

test("verification checks without problems or warnings and its compiled page and handler shapes match the replay fixtures byte for byte", options, async () => {
  const { files, page } = await compiled();
  const ui = (await currentUi()).verification!;
  for (const [name, value] of [["verification", page], ["verification-ui", ui]] as const) {
    const path = new URL(`./fixtures/pages/template/${name}.json`, import.meta.url);
    const compiledJson = JSON.stringify(value, null, 2) + "\n";
    if (process.env.WRITE_FIXTURES === "1") writeFileSync(path, compiledJson);
    assert.equal(readFileSync(path, "utf8"), compiledJson, name);
  }
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Section: 30, Text: 64, List: 4, Stat: 4, Button: 15, Progress: 1, Field: 34, Tabs: 1,
    Tab: 5, Person: 3, Tag: 2, Table: 2, Chart: 1, Form: 11, Message: 1, Window: 1 });
  const sections = page.root.c!.filter(isPageNode);
  assert.deepEqual(sections.slice(1, 4).map(n => lit(n.p?.title) ?? lit(n.p?.columns)), ["Raid mode is on", "Needs fixing", 4]);
  const problem = [...nodes(sections[2]!)].filter(n => n.t === "Text");
  assert.deepEqual(problem.map(n => [lit(n.p?.format) ?? lit(n.p?.tone), n.c]), [
    ["warning", [{ row: ["text"] }]], ["channel", [{ row: ["channel"] }]], ["relative", [{ row: ["at"] }]],
  ]);
  const staffRoles = [...nodes(page.root)].find(n => n.t === "Field" && lit(n.p?.name) === "verification_staffRoles");
  assert.deepEqual([lit(staffRoles?.p?.type), lit(staffRoles?.p?.multiple), staffRoles?.p?.default],
    ["role", true, { data: 0, path: ["settings", "verification_staffRoles"] }]);
  assert.deepEqual(page.data.map(f => [f.name, Object.fromEntries(Object.entries(f.args).map(([k, v]) => [k, "row" in v ? v.row.join(".") : lit(v)]))]), [
    ["verification_overview", {}], ["verification_people", { view: "waiting", age: "any", page: 1, limit: 10 }],
    ["verification_people", { view: "unfinished", since: "day", page: 1, limit: 25 }], ["verification_people", { view: "turned", show: "denied", page: 1, limit: 10 }],
    ["verification_people", { view: "activity", when: "month", page: 1, limit: 25 }], ["verification_overview", { part: "panel" }],
    ["verification_person", { member: "user_id" }], ["verification_people", { view: "member", member: "user_id", page: 1, limit: 10 }],
  ]);
  assert.deepEqual(page.methods, ["verification_act", "verification_settings"]);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMITS.treeBytes);
  assert.ok(Buffer.byteLength(files["ui/verification.tsx"]!) <= PAGE_LIMITS.sourceBytes);
});

test("staff actions share the card labels and both Deny all buttons show the overview's waiting count", options, async () => {
  const all = [...nodes((await compiled()).page.root)];
  const cards = [TEXT.approve, TEXT.deny, TEXT.verifyNow, TEXT.removeVerification, TEXT.reset, TEXT.unlinkMinecraft, TEXT.endRaid, TEXT.keepRaid];
  assert.deepEqual(cards, ["Approve", "Deny", "Verify now", "Remove verification", "Reset", "Unlink Minecraft", "End raid mode", "Keep it on for 2 hours"]);
  const buttons = all.filter(n => n.t === "Button").map(n => lit(n.p?.label)).filter(Boolean);
  assert.deepEqual([...new Set(buttons)].sort(), [...cards, "Turn on raid mode", "Post the Verify button again"].sort());
  const bulk = all.filter(n => n.t === "Button" && n.p?.args && "args" in n.p.args && lit(n.p.args.args.action) === "deny_all");
  const labels = [{ data: 0, path: ["raid", "deny_all_label"] }, { data: 0, path: ["deny_all_label"] }];
  assert.deepEqual(bulk.map(n => n.p?.label), labels);
  assert.deepEqual(bulk.map(n => n.p?.when), labels);
  assert.deepEqual([TEXT.denyReason, TEXT.denyRemove], ["Reason (they'll see it)", "Also remove them from the server"]);
  const denyButtons = all.filter(n => n.t === "Button" && lit(n.p?.label) === "Deny");
  assert.equal(denyButtons.length, 2);
  for (const button of denyButtons) {
    assert.equal(lit(button.p?.confirm), "They see your reason the next time they press Verify.");
    const fields = [...nodes(button)].filter(n => n.t === "Field");
    assert.deepEqual(fields.map(n => lit(n.p?.label)), [TEXT.denyReason, TEXT.denyRemove]);
    assert.equal(lit(fields.find(n => lit(n.p?.name) === "remove")?.p?.hint), "Someone removed gets no ping.");
  }
});

test("owner and manager keep the lists, the populated Member window, every fetch and both methods; a member gets no page", options, async () => {
  const { page, access } = await compiled();
  assert.equal(prunePage(page, "member", access), null);
  for (const rights of ["guildAdmin", "owner"] as const) {
    const pruned = prunePage(page, rights, access)!;
    assert.deepEqual([pruned.data, pruned.methods], [page.data, page.methods]);
    const all = [...nodes(pruned.root)], openers = all.filter(n => n.p?.opens);
    assert.deepEqual(openers.map(n => [n.t, lit(n.p?.opens)]), [["List", "person"], ["Table", "person"], ["List", "person"], ["Table", "person"]]);
    for (const list of openers) {
      const window = all.find(n => n.t === "Window" && lit(n.p?.id) === lit(list.p?.opens));
      const parts = window?.row?.c?.filter(isPageNode);
      assert.equal(parts?.[0].t, "Person");
      assert.ok(parts?.some(n => n.t === "Section" && lit(n.p?.title) === "Reason they see"));
      assert.ok(parts?.slice(1).some(n => n.t === "Section" && lit(n.p?.title) === "The last 30 days"));
    }
  }
});

const disabled = { can_approve: false, can_deny: false, can_kick: false, can_verify: false, can_remove: false, can_reset: false, can_unlink: false };
test("a new server shows the default panel, settings and filters with one SQL read and no Discord call per handler", options, async () => {
  const rig = await start({ fresh: true });
  async function fresh(name: string, args: Args) {
    const key = `verification_${name}`, run = await rig.pageAs("owner", "data", key, args);
    ok(run);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[key]!.output!, run.outcome.result), null);
    assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
    return run.outcome.result as Answer;
  }
  const empty = await fresh("overview", {});
  const hidden = { hideVerify: true, robloxRequired: true, minecraftRequired: true, minecraftOnePer: true, minecraftNames: "trust",
    verification_removeAfter: 0, removeMisses: false };
  assert.deepEqual(empty, {
    waiting: 0, passed: 0, unfinished: 0, missed: 0, days: [], active: false, set_up: false,
    setup_line: "Not set up yet. In Discord, run the bot's verification setup command in the channel where the Verify button should go.",
    help_line: "Staff without Manage Server use the cards and the bot's verification commands in Discord.",
    quiet: { raid_at: 10, young: 0, hint_line: "Raid mode turns on by itself at 10.", start_line: mode, can_start: false },
    settings: { challenge: "emoji", question, goodAnswer: "", verification_newAccounts: 7 * DAY, checkNames: true, agreeRules: false, rules,
      review: "unsure", verification_staffYounger: 0, verification_staffRoles: [], verification_alsoGive: [], panelMessage: panelWords, beforeSetup: true,
      raidAt: 10, raidMode: "stricter", verification_raidLasts: 30 * MINUTE, ...hidden },
    panel: { layout: [{ type: "container", accentColor: 0x5865f2, components: [
      { type: "text", content: panelWords.replace("{server}", "your server") }, { type: "separator", divider: false },
      { type: "row", components: [{ type: "button", customId: "verification:go", label: "Verify", emoji: "✅", style: "success" }] },
    ] }] },
    welcome_on: false, roblox_on: false, minecraft_on: false, kicks_on: false, channels_on: false,
  });
  assert.deepEqual((await fresh("overview", { part: "panel" })).panel, empty.panel);
  const input = rig.version.manifest.ui!.data.verification_overview!.input!;
  assert.ok(jsonValueProblem(input, { part: "staff" }));
  assert.equal(jsonValueProblem(input, { part: "panel" }), null);
  const people = await fresh("people", { view: "waiting" });
  assert.deepEqual(people, { rows: [], total: 0,
    steps: [{ value: "any", label: "Anywhere" }, { value: "emoji", label: "The emoji" }, { value: "question", label: "The question" },
      { value: "agree", label: "The rules" }, { value: "break", label: "Break after misses" }, { value: "none", label: "Not known" }],
    whats: whatChoices });
  assert.deepEqual(await fresh("person", { member: IDS.cy }), disabled);

  const live = await start(); // Its help command has initialized the tables.
  const visible = Object.fromEntries(Object.entries(empty.settings).filter(([key]) => !Object.hasOwn(hidden, key)));
  assert.deepEqual((await read(live, "overview")).settings, visible);
  assert.deepEqual((await read(live, "people", { view: "unfinished" })).steps, people.steps);
  assert.deepEqual((await read(live, "people", { view: "activity" })).whats, people.whats);
  // The role picker's default is General's saved list, including an id Discord can no longer resolve.
  const moderator = PREVIEW_ROLES.find(r => r.name === "Moderator")!.id;
  const staffRoles = [moderator, "900000000000000077"];
  general(live, { staffRoles });
  assert.deepEqual((await read(live, "overview")).settings, { ...visible, verification_staffRoles: staffRoles });
});

test("the setup line identifies a new server, a lost Verified role and a lost panel", options, async () => {
  const rig = await start();
  async function check(line?: string) {
    const overview = await read(rig, "overview");
    assert.deepEqual([overview.set_up, overview.setup_line, overview.panel_channel], [!line, line, line ? undefined : VERIFY]);
  }
  await check(PAGE.setup("setup"));
  const { role } = await setUp(rig);
  await check();
  configure(rig, { verifiedRole: null });
  await check(PAGE.stopped.role("setup"));
  configure(rig, { verifiedRole: role });
  rig.exec("update verification_servers set panel_channel = null, panel_message = null where guild_id = ?", A);
  await check(PAGE.stopped.panel("setup"));
});

const panelWords = "## Welcome to {server}\nTo keep out spam accounts, new members verify before they see the rest of the server. It takes a few seconds.\n-# Been here before? Press Verify and you're back in with one tap. Only you will see the next step.";
const mode = "Until it ends, everyone answers the question, and accounts under 7 days old wait for staff.";
const rules = "Be kind. No spam, ads or scams. Keep it safe for work. Listen to staff. Follow Discord's rules.";
const question = "What brings you to this server? A few words is fine.";
function age(ms: number) {
  for (const [size, unit] of [[365 * DAY, "year"], [DAY, "day"], [HOUR, "hour"], [MINUTE, "minute"]] as const) {
    if (ms >= 2 * size) return `${Math.floor(ms / size)} ${unit}s`;
    if (ms >= size) return unit === "hour" ? "an hour" : `a ${unit}`;
  }
  return "a minute";
}
type Event = { kind: string; at: number; user_id: string; account_at: number; young: number };
const events = (rig: TemplateRig) => rig.query<Event>("select * from verification_events where guild_id = ? order by at desc,kind,user_id", A);
test("the overview counts people, shows the oldest wait, all fourteen UTC days and only the settings visible in this bot", options, async () => {
  const { rig, role, waiting, unfinished, noor } = await board();
  const result = await read(rig, "overview"), now = Date.now(), first = Math.floor(now / DAY) * DAY - 13 * DAY;
  const history = events(rig);
  const count = (kind: string, from: number, until = Infinity) => new Set(history.filter(e => e.kind === kind && e.at >= from && e.at < until).map(e => e.user_id)).size;
  const days = Array.from({ length: 14 }, (_, i) => {
    const from = first + i * DAY;
    return { day: new Date(from).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
      passed: count("pass", from, from + DAY), waited: count("staff", from, from + DAY), missed: count("miss", from, from + DAY) };
  });
  const times = waiting.map(p => member(rig, p.id)!.at);
  assert.deepEqual(result, {
    waiting: waiting.length, passed: count("pass", now - DAY), missed: count("miss", now - DAY),
    unfinished: [...unfinished, noor].filter(p => member(rig, p.id)!.at > now - DAY).length, set_up: true, panel_channel: VERIFY,
    oldest_line: `Longest wait ${age(now - Math.min(...times))}`, newest_wait_at: Math.max(...times),
    deny_all_title: PAGE.denyAllTitle(waiting.length), deny_all_label: PAGE.denyAllLabel(waiting.length), deny_all_line: PAGE.denyAllLine(DENY_ALL_REASON.calm),
    help_line: "Staff without Manage Server use the cards, /pending and /lookup.", never_line: "1 person joined in the last 7 days and never pressed Verify.",
    quiet: { raid_at: 10, young: new Set(history.filter(e => e.kind === "start" && e.young && e.at > now - 2 * MINUTE).map(e => e.user_id)).size,
      hint_line: PAGE.quietHint(10), start_line: mode, can_start: true },
    days, active: true, welcome_on: false, roblox_on: false, minecraft_on: false, kicks_on: false, channels_on: false,
    settings: { challenge: "emoji", question, goodAnswer: "", verification_newAccounts: 7 * DAY, checkNames: true, agreeRules: false, rules,
      review: "unsure", verification_staffYounger: 7 * DAY, verification_staffRoles: [STAFF_ROLE], verification_staffChannel: STAFF, verification_logChannel: LOGS,
      verification_verifiedRole: role, verification_alsoGive: [], panelMessage: panelWords, beforeSetup: false,
      raidAt: 10, raidMode: "stricter", verification_raidLasts: 30 * MINUTE },
  });
});

test("the live panel preview fills the server name into the typed words and draws the same Verify button", options, async () => {
  const { rig } = await board();
  assert.deepEqual(await read(rig, "overview", { part: "panel", panelMessage: "Welcome to {server}. Ask <#123456789123456789>." }), {
    panel: { layout: [{ type: "container", accentColor: 0x5865f2, components: [
      { type: "text", content: "Welcome to Test server. Ask someone." }, { type: "separator", divider: false },
      { type: "row", components: [{ type: "button", customId: "verification:go", label: "Verify", emoji: "✅", style: "success" }] },
    ] }] },
  });
});

test("the raid box offers Deny all only to staff with people waiting and names a single person", options, async () => {
  const rig = await start();
  configure(rig, { staffChannel: STAFF });
  ok(await method(rig, "act", { action: "raid_on" }));
  rig.exec("update core_settings set value = json_set(value, '$.on.since', ?) where guild = ? and module = 'core.raid'", Date.now() - 20_000, A);
  const empty = await read(rig, "overview");
  assert.equal(empty.raid.started_line, "Started just now. Ada turned it on.");
  assert.equal(empty.raid.deny_all_label, undefined);
  assert.equal(empty.deny_all_label, undefined);
  putMember(rig, account(400, "Kai"), { status: "pending", at: Date.now() });
  const one = await read(rig, "overview");
  assert.deepEqual([one.raid.deny_all_label, one.deny_all_title, one.deny_all_label], ["Deny the one person waiting", "Deny the one person waiting?", undefined]);
  assert.equal((await read(rig, "overview", {}, "editor")).raid.deny_all_label, undefined);
  assert.deepEqual([PAGE.denyAllLabel(1_000), PAGE.denyAllTitle(1_000)], ["Deny all 1,000 waiting", "Deny all 1,000 waiting?"]);
});

const activityWords: Record<string, [string, string]> = { pass: ["Got in", "success"], staff: ["Waited for staff", "warning"], miss: ["Missed", "danger"],
  start: ["Pressed Verify", "default"], join: ["Joined", "muted"] };
const whatChoices = [{ value: "all", label: "Everything" }, ...Object.entries(activityWords).map(([value, [label]]) => ({ value, label }))];
const stepNames = ["The emoji", "The question", "The rules", PAGE.step.break, "Between steps"];
const picture = (id: string) => `https://cdn.discordapp.com/embed/avatars/${(BigInt(id) >> 22n) % 6n}.png`;

test("each list and the person window show the stored record, cleaned names, answers, signals, and exactly the actions the owner can take", options, async () => {
  const { rig, waiting, denied, removed, unfinished, verified, users, noor } = await board();
  const header = (r: Answer) => ({ id: r.user_id, user_id: r.user_id, name: users[r.user_id], avatar: r.avatar || picture(r.user_id), at: r.at });
  assert.deepEqual(rig.query("select status,count(*) as n from verification_members where guild_id = ? group by status order by status", A), [
    { status: "denied", n: denied.length }, { status: "pending", n: waiting.length }, { status: "removed", n: removed.length },
    { status: "started", n: unfinished.length + 1 }, { status: "verified", n: verified.length },
  ]);
  assert.deepEqual([...new Set(verified.map(p => member(rig, p.id)!.via))].sort(),
    ["application", "before-setup", "button", "emoji", "manual", "minecraft", "question", "returning", "roblox", "staff"]);
  const now = Date.now();
  const one = async (id: string, view: string, extra: Args = {}) => (await read(rig, "people", { q: id, view, ...extra })).rows[0];
  const ari = waiting.find(p => p.name.startsWith("Ari"))!;
  assert.equal((await one(ari.id, "waiting")).name, "Ari Park");
  for (const [i, p] of waiting.slice(1, 3).entries()) {
    const r = member(rig, p.id)!;
    const why = i ? `their answer mentioned “${waiting[0]!.name}”` : "their name looks like it pretends to be staff";
    const lines = { why_line: `Staff are checking because ${why}.`, remove_line: PAGE.removeHow(false), ...(i ? { answer: longAnswer, signals_line: "Answered quickly. No profile picture." } : {}) };
    assert.deepEqual(await one(p.id, "waiting"), { ...header(r), account_line: `Account made ${i ? "11 months" : "1 year"} ago. Joined ${age(now - r.joined_at)} ago.`,
      ...(i ? { denied_line: "Turned away 2 times before." } : { tag: "Left", tone: "muted" }), ...lines, can_approve: !!i, can_deny: true, can_kick: false });
    assert.deepEqual(await read(rig, "person", { member: p.id }), { ...disabled, ...lines, can_approve: !!i, can_deny: true,
      status_line: `Waiting for staff for ${age(now - r.at)}.${i ? "" : " They left the server " + age(now - r.left_at) + " ago."}`,
      account_at: r.account_at, ...(i ? { joined_at: r.joined_at, question_line: "They were asked “What brings you to this server? A few words is fine.”" } : {}) });
  }
  assert.equal((await one(waiting[3]!.id, "waiting")).denied_line, "Turned away once before.");
  const recent = await read(rig, "people", { view: "unfinished", limit: 25 });
  const recentIds = [...unfinished.slice(0, 10), noor].map(p => p.id);
  assert.equal(recent.total, recentIds.length);
  assert.deepEqual(recent.rows.map((r: Answer) => r.id).sort(), recentIds.sort());
  assert.equal((await read(rig, "person", { member: noor.id })).misses_line, PAGE.misses(5) + PAGE.missesAt.last(2, PAGE.missesAt.emoji));
  const endings = ["and stopped at the emoji.", "and stopped at the question.", "and stopped at the rules.", "and missed too many times.", "and didn't finish."];
  for (const [i, p] of unfinished.slice(0, 5).entries()) {
    const r = member(rig, p.id)!, ago = age(now - r.at);
    assert.deepEqual(await one(p.id, "unfinished"), { ...header(r), step_name: stepNames[i], account_age: i ? "11 months" : "10 months", misses: i === 3 ? 3 : 0 });
    assert.equal((await read(rig, "person", { member: p.id })).status_line, `Pressed Verify ${ago} ago ${endings[i]}`);
  }
  const unnamed = unfinished.find(p => !p.name)!;
  const old = await one(unnamed.id, "unfinished", { since: "quarter" });
  assert.deepEqual([old.name, old.step_name], ["Unknown member", "Not kept past a day"]);
  assert.equal((await read(rig, "person", { member: unnamed.id })).status_line, `Pressed Verify ${age(now - old.at)} ago. Where they stopped isn't kept past a day.`);
  for (const [show, people] of [["denied", denied.slice(0, 3)], ["removed", removed.slice(0, 2)]] as const) for (const p of people) {
    const r = member(rig, p.id)!;
    assert.deepEqual(await one(p.id, "turned", { show }), { ...header(r), can_reset: true,
      by_line: PAGE.by[show](r.by === ada.id ? PAGE.you : users[r.by]!),
      ...(r.deny_reason ? { deny_reason: r.deny_reason } : {}),
      ...(r.denials === 3 ? { denials_line: "Turned away 3 times." } : {}) });
    assert.equal((await read(rig, "person", { member: p.id })).deny_reason, r.deny_reason ?? undefined);
  }
  for (const [via, words] of [["button", "by pressing Verify"], ["minecraft", "with a Minecraft name"]]) {
    const p = verified.find(p => member(rig, p.id)!.via === via)!, r = member(rig, p.id)!;
    assert.deepEqual(await read(rig, "person", { member: p.id }), { ...disabled, can_remove: true,
      status_line: `Verified ${age(now - r.at)} ago ${words}.`, account_at: r.account_at, joined_at: r.joined_at });
  }
});

test("Activity defaults to 30 days and only describes young accounts; a member's history puts the decision before the events", options, async () => {
  const { rig, users, visitor, waiting, denied, removed, verified, kato, wren, newest } = await board();
  const history = events(rig).filter(e => e.at > Date.now() - 30 * DAY);
  function eventRow(e: Event, activity: boolean) {
    const m = member(rig, e.user_id);
    return { id: `${e.kind}:${e.at}:${e.user_id}`, user_id: e.user_id, name: e.user_id === visitor.id ? "Someone who joined" : users[e.user_id],
      avatar: m?.avatar || picture(e.user_id), at: e.at, what: activityWords[e.kind]![0], tone: activityWords[e.kind]![1],
      ...(activity && e.young ? { line: `New account, ${age(e.at - e.account_at)} old.` } : {}) };
  }
  const activity = await read(rig, "people", { view: "activity" });
  assert.deepEqual(activity, { total: history.length, rows: history.slice(0, 10).map(e => eventRow(e, true)), whats: whatChoices });
  const latestPass = (await read(rig, "people", { view: "activity", q: newest.id, what: "pass", limit: 1 })).rows[0];
  assert.deepEqual([latestPass.user_id, latestPass.at], [newest.id, member(rig, newest.id)!.at]);
  // These searches also cover Details when a seed's newest ten events all fall on the same side of the age cutoff.
  for (const p of [waiting[0]!, visitor]) {
    const found = history.filter(e => e.user_id === p.id);
    assert.deepEqual((await read(rig, "people", { view: "activity", q: p.id })).rows, found.map(e => eventRow(e, true)));
  }
  for (const [p, what, tone, who] of [[denied[1]!, "Turned away", "danger", kato.name], [removed[0]!, "Verification removed", "muted", kato.name],
    [removed[1]!, "Verification removed", "muted", wren.name], [verified[0]!, "Let in", "success", PAGE.you], [waiting[0]!, null, null, ""]] as const) {
    const r = member(rig, p.id)!, args = { view: "member", member: p.id, limit: 10 };
    const rows = history.filter(e => e.user_id === p.id).map(e => eventRow(e, false));
    const decision = { id: `decision:${r.status}:${r.at}`, user_id: p.id, name: p.name, avatar: r.avatar || picture(p.id), at: r.at, what, tone, line: PAGE.byWho(who) };
    const expected = what ? [decision, ...rows] : rows;
    assert.deepEqual(await read(rig, "people", args), { total: expected.length, rows: expected.slice(0, 10) });
    if (p === denied[1]) {
      assert.ok(rows.length >= 10);
      const second = await read(rig, "people", { ...args, page: 2 });
      assert.deepEqual(second, { total: expected.length, rows: rows.slice(9, 19) });
    }
  }
});

test("the filters, literal searches, paging, totals and out-of-date filter words agree with the seed", options, async () => {
  const { rig, waiting, unfinished, denied, removed, noor } = await board();
  const now = Date.now(), history = events(rig);
  async function check(args: Args, ids: string[]) {
    const all: string[] = [];
    const limit = 7;
    for (let page = 1; page <= Math.ceil(ids.length / limit) + 1; page++) {
      const data = await read(rig, "people", { ...args, page, limit });
      assert.equal(data.total, ids.length, JSON.stringify(args));
      assert.equal(data.rows.length, ids.slice((page - 1) * limit, page * limit).length);
      all.push(...data.rows.map((r: Answer) => r.id));
    }
    assert.deepEqual(all.sort(), [...ids].sort(), JSON.stringify(args));
  }
  for (const [age, days] of [["any", 0], ["day", 1], ["week", 7], ["month", 30], ["older", 30]] as const) {
    await check({ view: "waiting", age }, waiting.filter(p => {
      const elapsed = now - (Number(BigInt(p.id) >> 22n) + 1_420_070_400_000);
      return age === "any" || (age === "older" ? elapsed >= days * DAY : elapsed < days * DAY);
    }).map(p => p.id));
  }
  for (const [since, days] of [["day", 1], ["week", 7], ["month", 30], ["quarter", 90]] as const) {
    for (const step of ["any", ...steps]) {
      const matches = unfinished.filter((p, i) => member(rig, p.id)!.at > now - days * DAY && (step === "any" || (i < 10 ? steps[i % 5] : "none") === step));
      if (step === "any" || step === "emoji") matches.push(noor);
      await check({ view: "unfinished", since, step }, matches.map(p => p.id));
    }
  }
  for (const [show, rows] of [["denied", denied], ["removed", removed]] as const) await check({ view: "turned", show }, rows.map(p => p.id));
  const eventId = (e: Event) => `${e.kind}:${e.at}:${e.user_id}`;
  for (const [when, days] of [["day", 1], ["week", 7], ["month", 30]] as const) for (const what of ["all", ...Object.keys(activityWords)]) {
    await check({ view: "activity", when, what }, history.filter(e => e.at > now - days * DAY && (what === "all" || e.kind === what)).map(eventId));
  }
  for (const q of ["pArK", waiting[0]!.id, "%", "_"]) await check({ view: "waiting", q }, waiting.filter(p => p.id === q || p.name.toLowerCase().includes(q.toLowerCase())).map(p => p.id));
  for (const args of [partFor("waiting", { age: "yesterday" }), partFor("unfinished", { since: "year" }), partFor("turned", { show: "retired" }),
    partFor("activity", { when: "year" }), partFor("activity", { what: "unknown" }), partFor("unfinished", { step: "unknown" }), partFor("unfinished", { step: "minecraft" }), partFor("unfinished", { step: "roblox" }), partFor("activity", { what: "kick" })]) {
    const run = await rig.pageAs("owner", "data", "verification_people", args);
    assert.deepEqual([run.outcome.reason, run.outcome.error], ["refused", "This page is out of date. Reload it and try again."]);
  }
});

test("the preview resolves every fetch including both member-window fetches from the first opener's first row", options, async () => {
  const { rig } = await board(), { page, access } = await compiled();
  const opener = [...nodes(page.root)].find(n => lit(n.p?.opens) === "person")!.p!.of as { data: number; path: PagePath };
  for (const who of ["owner", "manager"] as const) {
    const results: unknown[] = [];
    for (const fetch of page.data) {
      const row = (resolvePath(results[opener.data], opener.path) as unknown[] | undefined)?.[0];
      if (Object.values(fetch.args).some(v => "row" in v)) assert.ok(row, "the first Waiting row opens the Member window");
      const args = Object.fromEntries(Object.entries(fetch.args).map(([k, v]) => [k, "row" in v ? resolvePath(row, v.row) : lit(v)]));
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      ok(run);
      const result = run.outcome.result as Answer;
      results.push(result);
      if (fetch.name === "verification_person") assert.match(result.status_line, /^Waiting for staff /);
      if (args.view === "member") assert.deepEqual(result.rows.map((r: Answer) => [r.user_id, r.what]), [
        [args.member, "Waited for staff"], [args.member, "Pressed Verify"],
      ]);
      const no = await rig.pageAs("member", "data", fetch.name, args, { preview: true });
      assert.deepEqual([no.outcome.reason, no.sql, no.calls], ["request", [], []]);
    }
  }
  assert.equal(prunePage(page, "member", access), null);
});

// Picker defaults and the panel's channel reference carry Discord ids. Prose fields, including settings text, never show one.
const pickers = new Set(["verification_verifiedRole", "verification_unverifiedRole", "verification_alsoGive", "verification_staffRoles",
  "verification_staffChannel", "verification_logChannel", "verification_rulesChannel", "verification_sendTo"]);
function plain(value: unknown, key = "") {
  if (Array.isArray(value)) { for (const item of value) plain(item, key); return; }
  if (value && typeof value === "object") { for (const [k, v] of Object.entries(value)) plain(v, k); return; }
  if (typeof value !== "string") return;
  assert.doesNotMatch(value, /<[@#]|<t:|<\/|[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u, key);
  if (!["answer", "content", "panelMessage", "rules"].includes(key)) assert.doesNotMatch(value, /\n/, key);
  if (pickers.has(key) || key === "panel_channel" || key === "channel") assert.match(value, /^\d{15,21}$/);
  else if (key !== "id" && key !== "user_id") assert.doesNotMatch(value, /\d{15,}/, key);
  if (key.endsWith("_line") && key !== "oldest_line") assert.match(value, /[.”"]$/u, key);
}

test("every seeded person's record and history, every list page, the panel and both raid states contain plain display words", options, async () => {
  const { rig, people, visitor, noor, waiting } = await board();
  async function sweep(args: Args) {
    const limit = 25;
    const first = await read(rig, "people", { ...args, limit }); plain(first);
    for (let page = 2; page <= Math.ceil(first.total / limit); page++) plain(await read(rig, "people", { ...args, page, limit }));
  }
  for (const args of [{ view: "waiting" }, { view: "unfinished", since: "quarter" }, { view: "turned" }, { view: "turned", show: "removed" }, { view: "activity", when: "month" }]) await sweep(args);
  for (const p of [...people, visitor, noor]) { plain(await read(rig, "person", { member: p.id })); await sweep({ view: "member", member: p.id }); }
  plain(await read(rig, "overview")); plain(await read(rig, "overview", { part: "panel" }));
  ok(await method(rig, "act", { action: "raid_on", verification_raidFor: 95 * MINUTE }));
  try {
    const result = await read(rig, "overview");
    assert.deepEqual(result.raid, { started_line: "Started just now. Ada turned it on.", mode_line: mode,
      ends_line: "It ends by itself in an hour if things calm down.", deny_all_label: PAGE.denyAllLabel(waiting.length) });
    assert.equal(result.deny_all_label, undefined);
    assert.equal(result.quiet, undefined); plain(result);
  } finally { ok(await method(rig, "act", { action: "raid_end" })); }
  configure(rig, { raidAt: 0 });
  try {
    const { quiet, raid } = await read(rig, "overview");
    assert.equal(raid, undefined); assert.equal(quiet.hint_line, undefined);
    assert.equal(quiet.manual_line, "Raid mode at is 0, so raid mode only turns on when staff turn it on.");
  } finally { configure(rig, { raidAt: 10 }); }
});

test("Needs fixing keeps the module's own explanations and uses the page's words for invalid and other post refusals", options, async () => {
  const rig = await start(); await setUp(rig);
  async function problems() {
    const rows = (await read(rig, "overview")).problems as Array<{ id: string; at: number; text: string; channel?: string }>;
    const times = new Map(rig.query<{ purpose: string; at: number }>("select purpose, at from core_problems where guild = ? and module = 'verification'", A)
      .map(row => [row.purpose, row.at]));
    for (const row of rows) {
      assert.ok(Number.isSafeInteger(row.at) && row.at > 0, row.id);
      assert.equal(row.at, times.get(row.id), row.id);
    }
    plain(rows);
    return rows.map(({ at, ...row }) => row);
  }
  assert.equal((await read(rig, "overview")).problems, undefined);
  configure(rig, { review: "everyone", challenge: "button", beforeSetup: false, checkNames: false, newAccounts: 0, logChannel: LOGS });
  ok(await press(rig, account(450, "Gwen")));
  rig.refusals.set("edit", "Missing Permissions");
  ok(await method(rig, "settings", { part: "panel", panelMessage: "A new welcome" }));
  assert.deepEqual(rig.query("select detail from core_problems where guild = ? and module = 'verification' and purpose = 'panel'", A),
    [{ detail: TEXT.panelGone("setup") }]);
  assert.deepEqual(await problems(), [{ id: "panel", text: PAGE.problemPanel("setup") }, { id: "no-staff", text: TEXT.noStaffChannel(1) }]);

  configure(rig, { staffChannel: STAFF });
  rig.refuse.set(STAFF, "invalid message: private review detail");
  rig.refuse.set(LOGS, "private log rejection from Discord");
  ok(await press(rig, account(500, "Sid")));
  const stored = rig.query<{ purpose: string; kind: string; detail: string }>(
    "select purpose,kind,detail from core_problems where guild = ? and module = 'verification' and purpose in ('log','review') order by purpose", A);
  assert.deepEqual(stored.map(row => [row.purpose, row.kind]), [["log", "other"], ["review", "invalid"]]);
  assert.ok(stored[0]!.detail.includes("private log rejection"));
  assert.ok(stored[1]!.detail.includes("private review detail"));
  const refused = await problems();
  assert.deepEqual(refused.find(p => p.id === "log"), { id: "log", channel: LOGS, text: PAGE.problemPost });
  assert.deepEqual(refused.find(p => p.id === "review"), { id: "review", channel: STAFF, text: PAGE.problemPost });
  assert.doesNotMatch(JSON.stringify(refused), /private log rejection|private review detail/);

  // An invalid message still uses the page's words when the problem has no channel recorded.
  rig.exec("update core_problems set channel_id = '' where guild = ? and module = 'verification' and purpose = 'review'", A);
  const withoutChannel = (await problems()).find(p => p.id === "review");
  assert.deepEqual(withoutChannel, { id: "review", text: PAGE.problemPost });

  // A refusal core knows the kind of is said in the page's words by that kind, with no colon join.
  rig.refuse.set(LOGS, "Missing Permissions");
  ok(await press(rig, account(520, "Tam")));
  assert.deepEqual((await problems()).find(p => p.id === "log"), { id: "log", channel: LOGS, text: PAGE.problemKind.no_permission });
  rig.refuse.set(STAFF, "Missing Permissions");
  ok(await method(rig, "act", { action: "raid_on" }));
  assert.deepEqual((await problems()).find(p => p.id === "raid"), { id: "raid", channel: STAFF, text: PAGE.problemKind.no_permission });

  // Core extracts the channel from the module's own problem text even when channel_id is empty.
  const at = Date.now();
  for (const [purpose, detail] of [["gate", TEXT.verifyHidden(`<#${VERIFY}>`)], ["safety", TEXT.grew(6, 2, `<#${VERIFY}>`)]]) {
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'verification', ?, '', 1, 'other', ?, ?)",
      A, purpose, detail, at);
  }
  const own = await problems();
  assert.deepEqual(own.find(p => p.id === "gate"), { id: "gate", text: TEXT.verifyHidden("the channel"), channel: VERIFY });
  assert.deepEqual(own.find(p => p.id === "safety"), { id: "safety", text: TEXT.grew(6, 2, "the channel"), channel: VERIFY });
  for (const words of Object.values(PAGE.problemKind)) assert.doesNotMatch(words, /: /);
});
