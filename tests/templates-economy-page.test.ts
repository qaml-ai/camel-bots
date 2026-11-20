// Economy's dashboard as members and staff see it: its compiled tabs and windows, the empty answers before the
// first event, and the words and rows of every view on a server with a shop, wallets and requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pagePickerFields, pagePickerProblem } from "../src/api/page-fields.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { isPageNode, PAGE_LIMITS, prunePage, type PageItemAccess, type PageNode, type PageProp, type PageTree } from "../src/shared/pages/tree.ts";
import { PAGE } from "../templates/lib/economy/copy.ts";
import { IDS, checkBotClean, pageBudgetProblems, type Checked, type PageAs, type TemplateRig } from "./template-harness.ts";
import { A, DAY, LONG_NAME, MEDAL, POWER, PRIVATE, SHOUT, SHOUT_ABOUT, TROPHY, VIP, ada, answer, bo, cy, dee, economyRig, patchHost, pool, roles, seed, skip,
  type Answer, type Args } from "./templates-economy-page-seed.ts";

const options = { skip, timeout: 300_000 };
test.after(patchHost());
test.after(() => pool.close());
async function compile(modules: string[]) {
  const { files, problems } = await assembleTemplate(modules);
  assert.deepEqual(problems, []);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  const page = checked.pages?.find(p => p.id === "economy");
  assert.ok(page);
  return { checked, page, files };
}
let compilation: ReturnType<typeof compile> | undefined;
const compiled = () => compilation ??= compile(["economy"]);
async function start() {
  const rig = await economyRig();
  testRig = rig;
  return { rig, ...await seed(rig) };
}
let testRig: TemplateRig | undefined, seeded: ReturnType<typeof start> | undefined;
const world = () => seeded ??= start();
test.after(() => testRig?.close());
const warning = "ui.methods.economy_item: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)";
const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const accessOf = (checked: Checked): PageItemAccess => {
  const ui = checked.manifest!.ui!;
  return { data: Object.fromEntries(Object.entries(ui.data).map(([key, spec]) => [key, spec.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([key, spec]) => [key, spec.access])) };
};
const openers = (tree: PageTree) => [...nodes(tree.root)].filter(n => (n.t === "List" || n.t === "Table") && n.p?.opens);
const tabs = ["Wallet", "Shop", "Leaderboard", "Members", "Requests", "Earning", "Settings"];

test("the economy page checks and compiles with its four reads and five actions", options, async () => {
  const { page, checked, files } = await compiled();
  assert.deepEqual(checked.warnings, [warning]);
  assert.deepEqual([page.access, lit(page.title), page.refresh], ["member", "Economy", "off"]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Section: 47, Text: 75, Stat: 8, Progress: 1, Tabs: 1, Tab: 7, Table: 5, List: 7, Chart: 1,
    Form: 14, Field: 64, Button: 14, Switch: 5, Person: 2, Tag: 4, DiscordLink: 2, Window: 3 });
  const fetches = page.data.map(({ name, args }) => [name, Object.fromEntries(Object.entries(args).map(([key, v]) =>
    [key, "lit" in v ? v.lit : "row" in v ? `row.${v.row.join(".")}` : v]))]);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/economy.tsx"]!);
  console.log(JSON.stringify({ economyPage: { fetches, parts, treeBytes, sourceBytes } }));
  assert.deepEqual(fetches, [
    ["economy_me", {}], ["economy_lists", { view: "history", page: 1, limit: 10 }],
    ["economy_lists", { view: "shop", page: 1, limit: 24 }], ["economy_overview", {}], ["economy_records", { view: "items", page: 1, limit: 10 }],
    ["economy_lists", { view: "board", board: "rich", page: 1, limit: 10 }], ["economy_records", { view: "members", show: "all", page: 1, limit: 10 }],
    ["economy_records", { view: "requests", status: "open", page: 1, limit: 10 }],
    ["economy_overview", { view: "member", member: "row.user_id" }], ["economy_records", { view: "history", member: "row.user_id", page: 1, limit: 10 }],
    ["economy_records", { view: "item", item: "row.item_id" }], ["economy_records", { view: "job", job: "row.job_id" }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["economy_change", "economy_item", "economy_settings", "economy_shop", "economy_staff"]);
  assert.ok(treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes);
});

test("members see their three tabs, the shop without Manage the shop, and no staff windows", options, async () => {
  const { page, checked } = await compiled();
  const tree = prunePage(page, "member", accessOf(checked))!;
  assert.deepEqual(tree.data, page.data.filter(f => ["economy_me", "economy_lists"].includes(f.name)));
  assert.deepEqual(tree.methods, ["economy_item"]);
  const parts = [...nodes(tree.root)];
  assert.deepEqual({ tabs: parts.filter(n => n.t === "Tab").map(n => lit(n.p?.title)), windows: parts.filter(n => n.t === "Window").map(n => lit(n.p?.id)) },
    { tabs: tabs.slice(0, 3), windows: [] });
  // Staff's section of the Shop tab, its heading and its fold go with the staff data they read.
  const titles = parts.map(n => lit(n.p?.title)).filter(Boolean);
  for (const title of ["Manage the shop", "Add an item"]) assert.ok(!titles.includes(title), title);
  const staff = prunePage(page, "guildAdmin", accessOf(checked))!;
  const shop = [...nodes(staff.root)].find(n => n.t === "Tab" && lit(n.p?.title) === "Shop")!;
  assert.deepEqual([...nodes(shop)].filter(n => n.t === "Section" && lit(n.p?.title)).map(n => lit(n.p?.title)), ["Manage the shop", "Add an item"]);
});

test("managers and the owner see all seven tabs and can open each window from a row", options, async () => {
  const { page, checked } = await compiled();
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, accessOf(checked))!;
    assert.deepEqual([tree.data, tree.methods], [page.data, page.methods]);
    const parts = [...nodes(tree.root)];
    assert.deepEqual(parts.filter(n => n.t === "Tab").map(n => lit(n.p?.title)), tabs);
    const targets = openers(tree).map(n => lit(n.p?.opens));
    assert.deepEqual(targets, ["item", "member", "job"]);
    for (const target of targets) {
      const row = parts.find(n => n.t === "Window" && lit(n.p?.id) === target)?.row;
      const children = (row?.c ?? []).filter(isPageNode);
      assert.ok(children[0]?.t === "Person" || lit(children[0]?.p?.title), String(target));
      assert.ok(children.slice(1).some(n => n.t !== "Text" || lit(n.p?.size) !== "sm"), String(target));
    }
  }
});

test("economy beside leveling and moderation checks every page's Field names and fits its handler budget", options, async () => {
  const { checked } = await compile(["economy", "leveling", "moderation"]);
  assert.deepEqual(checked.warnings, [warning]);
  const fields = new Map<string, string>();
  for (const page of checked.pages!) for (const field of nodes(page.root)) {
    if (field.t !== "Field") continue;
    const name = String(lit(field.p?.name));
    const type = `${lit(field.p?.type)}${lit(field.p?.multiple) ? " multiple" : ""}`;
    if (fields.has(name)) assert.equal(type, fields.get(name), `${page.id}: ${name}`);
    else fields.set(name, type);
  }
  const ui = checked.manifest!.ui!;
  const own = (items: object) => Object.fromEntries(Object.entries(items).filter(([name]) => name.startsWith("economy_")));
  assert.deepEqual(pageBudgetProblems({ economy: { data: own(ui.data), methods: own(ui.methods) } }, ["economy"]), []);
});

// The page API checks every picker Field's value before the method runs, where this bot's page offers it; the method
// checks again with core.checkSettingIn (templates-economy-page-acts.test.ts), as a call can come without the page.
test("the web picker admits guild A's channels for each channel setting and refuses a channel from guild B or of the wrong kind", options, async () => {
  const { page } = await compiled();
  const fields = pagePickerFields([page], "economy_settings").filter(f => f.type === "channel");
  assert.deepEqual(fields.map(f => [f.name, f.multiple, f.channelTypes ?? null]).sort(), [
    ["economy_casinoChannels", true, null], ["economy_logChannel", false, ["text"]], ["economy_noCoinChannels", true, null], ["economy_requestChannel", false, ["text"]],
  ]);
  const channels = [{ id: IDS.levels, kind: "text" }, { id: IDS.general, kind: "text" }, { id: IDS.lounge, kind: "voice" }];
  for (const field of fields) {
    const value = (ids: string[]) => (field.multiple ? ids : ids[0]);
    assert.equal(pagePickerProblem(field, value([IDS.levels]), { channels }), null, field.name);
    assert.ok(pagePickerProblem(field, value([IDS.otherGeneral]), { channels }), field.name);
    if (field.multiple) assert.ok(pagePickerProblem(field, [IDS.general, IDS.otherGeneral], { channels }), field.name);
    else assert.ok(pagePickerProblem(field, IDS.lounge, { channels }), field.name);
  }
});

test("before any tables exist each read returns its empty after one readiness query", options, async () => {
  const rig = await economyRig();
  try {
    const list = { rows: [], total: 0 };
    for (const [short, args, empty] of [
      ["me", {}, { days: [], items: [], roles: [] }], ["lists", { view: "shop" }, list],
      ["overview", {}, { days: [], jobs: [], pay: [], open_requests: 0, boost_on: false }], ["records", { view: "members" }, list],
    ] as const) {
      const run = await rig.pageAs("owner", "data", `economy_${short}`, args);
      assert.deepEqual(answer(rig, "data", short, run), empty);
      assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
    }
  } finally { rig.close(); }
});

// Every successful read passes through the same word, row-id and Discord-read checks, including later pages.
function checkWords(value: unknown, key = "") {
  const idField = /^(id|user_id|role_id|needs_role|channel_id|message_id|ticket_id|economy_.*)$/.test(key);
  if (typeof value === "number" && !idField) {
    assert.doesNotMatch(String(value), /\d{15,}/, key);
  } else if (typeof value === "string" && key === "currencyEmoji") {
    // The emoji Field's own value: a server's emoji is `<:name:id>` there, as the picker gives it.
    assert.match(value, /^(<a?:\w+:\d+>|\P{ASCII}+)$/u, key);
  } else if (typeof value === "string") {
    assert.doesNotMatch(value, /<[@#:]|<t:|<a:|\*\*|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u, key);
    if (key === "name") assert.doesNotMatch(value, /[\p{Cc}\p{Bidi_Control}]/u, key);
    if (!idField) assert.doesNotMatch(value, /\d{15,}/, key);
  } else if (Array.isArray(value)) {
    const rows = value.filter(v => v && typeof v === "object");
    for (const row of rows) assert.ok(typeof row.id === "number" || typeof row.id === "string", key);
    assert.equal(new Set(rows.map(r => r.id)).size, rows.length, key);
    for (const row of value) checkWords(row, key);
  } else if (value && typeof value === "object") {
    for (const [field, child] of Object.entries(value)) checkWords(child, field);
  }
}
async function read(rig: TemplateRig, short: string, args: Args = {}, as: PageAs = {}) {
  const run = await rig.page("data", `economy_${short}`, args, as);
  const value = answer(rig, "data", short, run);
  checkWords(value);
  const calls = run.calls.map(c => c.method);
  if (short === "me" || short === "lists" && args.view !== "shop") assert.deepEqual(calls, []);
  // A member's shop costs one Discord read at most: their own member, never the server's roles.
  if (short === "lists" && args.view === "shop") assert.ok(calls.length <= 1 && calls.every(c => c === "fetchMember"), calls.join(", "));
  if (short === "records" && args.view === "items") assert.ok(calls.length <= 3, calls.join(", "));
  return value;
}

// A no-break space joins the emoji and the number, so a phone never splits them.
const coins = (n: number) => `🪙\u00a0${n.toLocaleString("en-US")}`;
test("a full wallet shows the balance, streak, waits, seven days, boost and the items its owner holds", options, async () => {
  const { rig, items, people } = await world();
  const workAt = Number(rig.query("select work_at from economy_members where user_id=?", ada.id)[0]!.work_at);
  const before = Date.now(), me = await read(rig, "me"), after = Date.now();
  assert.equal(me.balance_line, coins(12_579));
  assert.equal(me.earned_line, coins(2443));
  assert.equal(me.place_line, "1 of 27"); // 28 wallets, one frozen.
  assert.equal(me.streak_line, PAGE.streak(3));
  assert.equal(me.daily_line, PAGE.dailyWait("20 hours"));
  // Under an hour in minutes, and 59.6 minutes rounds to "1 hour", never "60 minutes".
  const minutesLeft = (at: number) => Math.round((workAt + 3_600_000 - at) / 60_000);
  const waits = new Set<string>();
  for (let minutes = minutesLeft(after); minutes <= minutesLeft(before); minutes++) waits.add(PAGE.workWait(minutes >= 60 ? "1 hour" : `${minutes} minutes`));
  assert.ok(waits.has(me.work_line), me.work_line);
  assert.doesNotMatch(me.work_line, /60 minutes/);
  assert.equal(me.boost_line, PAGE.boost(2, "24 hours"));
  assert.equal(me.chat_line, PAGE.chat(coins(2), coins(10), "1 minute", coins(200)));
  assert.match(me.chat_line, /, once a minute, /);
  assert.equal(me.frozen_line, undefined);
  assert.equal(me.days.length, 7);
  for (const [i, day] of me.days.entries()) {
    const daily = i === 0 ? 340 : 100;
    assert.equal(day.id, me.days[0].id - i);
    const label = i === 0 ? "Today" : new Date(day.id * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    assert.deepEqual(day, { id: day.id, label, total_line: "+" + coins(daily + 46), tone: "success",
      line: `Daily ${coins(daily)}, 1 shift ${coins(40)}, chat ${coins(12)}, casino 1 game −${coins(6)}.` });
  }
  const shout = me.items.find((r: Answer) => r.item_id === items[SHOUT]);
  // Its Use window says where staff see it (the request channel) and that the member tells them what they want.
  assert.deepEqual(shout, { id: items[SHOUT], item_id: items[SHOUT], name: SHOUT, can_use: true, use_label: PAGE.useLabel(SHOUT), use_line: PAGE.useChannel,
    qty_line: "×2", about_line: SHOUT_ABOUT, reply_line: PRIVATE });
  assert.equal(me.items.find((r: Answer) => r.name === MEDAL).use_line, undefined);
  assert.deepEqual(me.items.map((r: Answer) => r.name), [MEDAL, SHOUT]);
  assert.deepEqual(me.roles, [{ id: IDS.roleA, role_id: IDS.roleA, until_line: PAGE.roleFor("7 days") }]);
  assert.equal(me.has_roles, true);
  assert.equal(me.request_line, PAGE.requestFoot);
  assert.equal((await read(rig, "me", {}, { user: people.frozen, rights: "member" })).frozen_line, PAGE.frozen);
  const fresh = await read(rig, "me", {}, { user: dee, rights: "member" });
  assert.deepEqual([fresh.balance_line, fresh.place_line, fresh.daily_line, fresh.work_line],
    [coins(0), PAGE.notOnBoard, PAGE.dailyFirst("/daily"), PAGE.workReady("/work")]);
  const [saved] = rig.query<{ daily_at: number }>("select daily_at from economy_members where user_id=?", ada.id);
  try {
    for (const [age, expected] of [[DAY, PAGE.dailyKeep("/daily", 3)], [3 * DAY, PAGE.dailyReady("/daily")]] as const) {
      rig.exec("update economy_members set daily_at=? where user_id=?", Date.now() - age, ada.id);
      assert.equal((await read(rig, "me")).daily_line, expected);
    }
  } finally { rig.exec("update economy_members set daily_at=? where user_id=?", saved!.daily_at, ada.id); }
});

test("the shop explains every unavailable buy and what a purchase or a renewal would leave", options, async () => {
  const { rig, people } = await world();
  const shop = async (user = people.ada, page = 1, limit = 25) =>
    read(rig, "lists", { view: "shop", page, limit }, { user, rights: "member" });
  const row = (list: Answer, name: string) => {
    const found = list.rows.find((r: Answer) => r.name === name);
    assert.ok(found, name);
    return found;
  };
  const all = await shop();
  const first = await shop(ada, 1, 12), second = await shop(ada, 2, 12);
  assert.ok(second.rows.length > 0);
  assert.equal(first.rows.length, 12);
  assert.deepEqual([...first.rows, ...second.rows], all.rows);
  assert.equal(all.total, all.rows.length);
  assert.equal(all.rows.some((r: Answer) => r.name === "Backstage"), false);
  assert.ok(!JSON.stringify(all).includes(PRIVATE));
  for (const r of all.rows) {
    // Short of coins shows how far they've saved (saved_line) in place of a reason.
    assert.equal(r.cannot, !!(r.why_line || r.saved_line));
    assert.ok(!(r.why_line && r.saved_line));
    assert.equal(r.buy_label, PAGE.buyLabel(coins(r.price)));
    assert.equal(r.price_line, coins(r.price));
    assert.equal(r.reply_line, undefined);
  }
  assert.equal(row(all, MEDAL).why_line, PAGE.why.have);
  assert.equal(row(all, "Last print").why_line, PAGE.why.soldOut);
  // The role it needs shows as a role (the page names it), since the list reads no roles of the server.
  assert.deepEqual([row(all, "Crew pin").why_line, row(all, "Crew pin").needs_role, row(all, "Crew pin").cannot], [PAGE.why.onlyForRole, IDS.roleB, true]);
  assert.ok(all.rows.filter((r: Answer) => r.name !== "Crew pin").every((r: Answer) => r.needs_role === undefined));
  // What a role itself keeps from being sold (staff powers here) needs the server's roles: Buy says it at the press
  // (templates-economy-page-acts.test.ts), so the list offers it.
  const canBuy = (r: Answer) => [r.cannot, r.why_line];
  assert.deepEqual(canBuy(row(all, "Old badge")), [false, undefined]);
  assert.deepEqual([row(all, TROPHY).why_line, row(all, TROPHY).saved_line, row(all, TROPHY).saved, row(all, TROPHY).price],
    [undefined, PAGE.why.short(coins(25000 - 12579)), 12579, 25000]);
  assert.ok(all.rows.filter((r: Answer) => r.name !== TROPHY).every((r: Answer) => r.saved === undefined && r.saved_line === undefined));
  // A timed role they have says so on its card, and that buying again adds time; the confirm says it too.
  assert.equal(row(all, VIP).have_line, PAGE.haveRole("7 days", "7 days"));
  assert.ok(all.rows.filter((r: Answer) => r.name !== VIP).every((r: Answer) => r.have_line === undefined));
  assert.equal(row(all, VIP).buy_line, PAGE.afterBuy(coins(12279)) + " " + PAGE.adds("@VIP", "7 days", "7 days"));
  assert.equal(row(await shop(cy), VIP).have_line, undefined);
  // A request item says staff do it when it's used, before its own description.
  assert.equal(row(all, SHOUT).about_line, `${PAGE.asksStaff} ${SHOUT_ABOUT}`);
  assert.equal(row(all, SHOUT).buy_line, PAGE.afterBuy(coins(12479)));
  assert.equal(row(await shop(people.frozen), SHOUT).why_line, PAGE.why.frozen);
  try {
    rig.roles.set(cy.id, new Set([IDS.roleC]));
    assert.equal(row(await shop(cy), "Gold").why_line, PAGE.why.have);
    rig.roles.set(cy.id, new Set([IDS.roleA]));
    assert.equal(row(await shop(cy), VIP).why_line, PAGE.why.timed("@VIP"));
    rig.roles.set(cy.id, new Set([POWER]));
    assert.deepEqual(canBuy(row(await shop(cy), "Gold")), [false, undefined]);
    rig.exec("insert into core_settings(guild,module,value) values(?,'core',?) on conflict(guild,module) do update set value=excluded.value", A, JSON.stringify({ staffRoles: [IDS.roleC] }));
    assert.deepEqual(canBuy(row(await shop(bo), "Gold")), [false, undefined]);
    const i = roles.findIndex(r => r.id === IDS.roleC), [gone] = roles.splice(i, 1);
    try { assert.deepEqual(canBuy(row(await shop(bo), "Gold")), [false, undefined]); }
    finally { roles.splice(i, 0, gone!); }
  } finally {
    rig.roles.delete(cy.id);
    rig.exec("delete from core_settings where guild=? and module='core'", A);
  }
});

test("the boards, members, requests and form defaults describe the rows in this server", options, async () => {
  const { rig, people, jobs, items, requests } = await world();
  const records = (view: string, args: Args = {}) => read(rig, "records", { view, limit: 50, ...args });
  const server = await read(rig, "overview", { view: "server" });
  assert.deepEqual([server.members, server.days.length, server.open_requests, server.boost_on], [28, 14, 5, true]);
  // While the boost is on, the Coin boost card says what's on.
  assert.deepEqual([server.boost_line, server.items_help], [PAGE.boostNow(2, "24 hours"), PAGE.itemsHelp]);
  assert.deepEqual(server.pay, [{ id: IDS.roleB, role_id: IDS.roleB, amount_line: PAGE.payDaily(coins(25)) }]);
  assert.deepEqual(server.jobs.map((r: Answer) => [r.name, r.pay_line]), [["Captain", PAGE.pay(coins(80), coins(150))], ["Courier", PAGE.pay(coins(40), coins(80))]]);
  assert.deepEqual([server.held_line, server.earned_line, server.spent_line], [coins(48_655), coins(7 * 1520 + 315), coins(6200)]);
  const today = server.days.at(-1).id;
  const purchases = rig.query<{ at: number; delta: number }>("select at,delta from economy_log where guild_id=? and kind='bought'", A);
  for (const [i, day] of server.days.entries()) {
    const id = today - 13 + i;
    const label = i === 13 ? "Today" : new Date(id * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    const spent = purchases.filter(row => Math.floor(row.at / DAY) === id).reduce((sum, row) => sum - row.delta, 0);
    assert.deepEqual(day, { id, day: label, earned: 1520 + (id === today ? 315 : 0), spent, lost: 60 });
  }
  assert.deepEqual([server.settings.economy_logChannel, server.settings.economy_requestChannel, server.settings.chatCoins], [IDS.levels, IDS.spam, true]);
  const member = await read(rig, "overview", { view: "member", member: ada.id });
  assert.deepEqual([member.name, member.balance_line, member.place_line, member.can_change], ["Ada", coins(12579), "1 of 27", true]);
  assert.deepEqual([member.earned_line, member.streak_line, member.frozen, member.spent_line], [coins(2443), PAGE.streak(3), false, coins(5800)]);
  assert.deepEqual([member.give_line, member.take_line, member.set_line, member.freeze_line, member.reset_line], [
    PAGE.giveLine("Ada", coins(12579)), PAGE.takeLine("Ada", coins(12579)), PAGE.setLine("Ada", coins(12579)),
    PAGE.freezeLine("Ada"), PAGE.resetLine("Ada", coins(12579)),
  ]);
  assert.equal(member.items_list, `${MEDAL}, ${SHOUT} ×2`);
  // Ada's own +16,000 (the seed's welcome) is more than she has now: Undo says she'd have 0 after, never less.
  assert.equal(member.undo_line, PAGE.undoLine("+" + coins(16000), "Ada", coins(0), coins(12579)));
  assert.equal(member.roles_list, "@VIP for 7 days");
  const members = await records("members");
  assert.equal(members.total, 28);
  assert.ok(members.rows.some((r: Answer) => r.name === LONG_NAME));
  assert.ok(members.rows.some((r: Answer) => r.name === "Rena"));
  for (const q of ["aDa", ada.id]) assert.deepEqual((await records("members", { q })).rows, [members.rows[0]]);
  assert.deepEqual((await records("members", { show: "frozen" })).rows.map((r: Answer) => r.id), [people.frozen.id]);
  // A frozen member's name says so in the list; the window keeps the plain name.
  for (const r of members.rows) assert.equal(r.name_line, r.id === people.frozen.id ? PAGE.frozenName(r.name) : r.name, r.id);
  for (const board of ["rich", "week"]) {
    const args = { view: "board", board, limit: 25 };
    const first = await read(rig, "lists", args);
    const rows = [...first.rows];
    if (rows.length < first.total) rows.push(...(await read(rig, "lists", { ...args, page: 2 })).rows);
    assert.equal(first.total, board === "rich" ? 27 : 9);
    // The viewer (Ada) is marked on the board.
    assert.deepEqual(rows[0], { id: ada.id, user_id: ada.id, name: PAGE.you("Ada"), place: 1, amount_line: coins(board === "rich" ? 12579 : 7 * 152 + 240 + 75) });
    assert.equal(rows.filter(r => r.name.endsWith(" (you)")).length, 1);
    assert.ok(rows.every((r, i) => r.place === i + 1 && r.user_id !== people.frozen.id));
    assert.equal(new Set(rows.map(r => r.id)).size, first.total);
  }
  const all = await records("items");
  assert.equal(all.rows.find((r: Answer) => r.name === "Backstage").in_shop, false);
  assert.deepEqual(["Last print", "Postcard"].map(name => all.rows.find((r: Answer) => r.name === name).stock_line), ["Sold out", PAGE.noLimit]);
  const powers = "@Steward has staff powers (Manage Messages), so the shop can't sell it. Pick a role without staff powers.";
  assert.equal(all.rows.find((r: Answer) => r.name === "Old badge").role_line, powers);
  assert.equal((await records("item", { item: items["Old badge"] })).role_line, powers);
  assert.deepEqual(await records("item", { item: items[VIP] }), { name: VIP, price: 300, description: "A week in the lounge.", reply: "", limit: 0,
    kind: "role", length: String(7 * DAY), in_shop: true, sold: 1, gives_line: "@VIP for 7 days", economy_role: IDS.roleA });
  assert.equal((await records("item", { item: items["Crew pin"] })).economy_only_for, IDS.roleB);
  assert.equal((await records("item", { item: items["Last print"] })).stock, 0);
  assert.equal((await records("item", { item: items[SHOUT] })).reply, PRIVATE);
  assert.deepEqual(await records("job", { job: jobs.Captain }), { name: "Captain", low: 80, high: 150, lines: "Made the rounds for {coins}.", economy_role: IDS.roleB });
  for (const status of ["open", "done"] as const) {
    const list = await records("requests", { status });
    assert.equal(list.total, requests[status].length);
    assert.deepEqual(list.rows.map((r: Answer) => r.request_id).sort((a: number, b: number) => a-b), requests[status]);
    for (const r of list.rows) {
      assert.deepEqual([r.item_line, r.about_line], [PAGE.usedItem(SHOUT), SHOUT_ABOUT]);
      assert.deepEqual([r.channel_id, r.tag, r.can_done, r.done_line], [IDS.spam, undefined, status === "open", status === "open" ? undefined : PAGE.doneBy("Ada")]);
      assert.ok(r.message_id);
    }
  }
});

test("Cy sees only Cy's wallet and history, and only an item holder sees its message in their wallet", options, async () => {
  const { rig } = await world();
  const mine = { user: cy, rights: "member" } as const;
  const wallet = await read(rig, "me", {}, mine);
  assert.deepEqual([wallet.balance_line, wallet.items, wallet.roles], [coins(6250), [], []]);
  assert.ok(!JSON.stringify(wallet).includes(PRIVATE));
  const history = await read(rig, "lists", { view: "history", limit: 25 }, mine);
  const expected = rig.query<{ id: number }>("select id from economy_log where guild_id=? and user_id=? order by id desc", A, cy.id);
  assert.deepEqual(history.rows.map((r: Answer) => r.id), expected.map(r => String(r.id)));
  assert.equal(history.total, expected.length);
  assert.deepEqual(history, await read(rig, "records", { view: "history", member: cy.id, limit: 50 }));
  const adas = await read(rig, "lists", { view: "history", limit: 25 });
  const words = adas.rows.map((r: Answer) => r.line);
  // Each line leaves its amount to its tag (delta_line), so it isn't said twice.
  for (const [line, delta] of [['Prize from trivia. "Quiz night"', "+" + coins(75)], ['Gift to Bo. "For the poster"', "−" + coins(30)],
    ['Gift from Cy. "Thanks for hosting"', "+" + coins(50)], ['Staff (Ada) gave coins. "Welcome, Ada"', "+" + coins(16_000)],
    ["Bought 🎖️ Medal.", "−" + coins(5000)], ["Used Shout-out.", undefined]] as const) {
    assert.ok(adas.rows.some((r: Answer) => r.line === line && r.delta_line === delta), line);
  }
  assert.ok(words.every((line: string) => !line.includes("🪙")), words.join(" | "));
});

test("a server emoji makes amounts read as 1,250 tacos", options, async () => {
  const rig = await economyRig();
  try {
    await seed(rig);
    for (const [short, args] of [["settings", { currencyName: "tacos", currencyEmoji: "<:taco:400000000000000099>", was: {} }],
      ["change", { what: "set", member: cy.id, amount: 1250 }]] as const) answer(rig, "methods", short, await rig.page("method", `economy_${short}`, args));
    assert.equal((await read(rig, "me", {}, { user: cy, rights: "member" })).balance_line, "1,250\u00a0tacos");
    const shop = await read(rig, "lists", { view: "shop", limit: 25 }, { user: cy, rights: "member" });
    assert.equal(shop.rows.find((r: Answer) => r.name === SHOUT).buy_line, PAGE.afterBuy("1,150\u00a0tacos"));
    assert.equal((await read(rig, "records", { view: "members", q: cy.id })).rows[0].balance_line, "1,250\u00a0tacos");
    await read(rig, "overview", { view: "server" });
  } finally { rig.close(); }
});
