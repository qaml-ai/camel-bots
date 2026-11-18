// Leveling's dashboard (templates/lib/leveling/page.tsx, its handlers in dashboard.ts): what each data handler answers
// on a seeded server (tests/templates-leveling-page-seed.ts), field by field and in the page's words; the settings
// forms held against /settings' own labels; and the page itself, compiled, pruned for members and staff. What each
// method does is templates-leveling-page-acts.test.ts's; who may do what is templates-leveling-page-who.test.ts's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, type PageItemAccess, type PageNode, type PageProp, type PageTree, type PageValue } from "../src/shared/pages/tree.ts";
import { checkBotClean, IDS, pageBudgetProblems, TemplateRig, type Checked } from "./template-harness.ts";
import { act, pool, read, rigWith, save, skip, plainWords, type Answer } from "./templates-leveling-page-rig.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import replay from "./page-replay-seeds/leveling.ts";
import { fitText } from "../templates/lib/core/text.ts";
import { ADA_BAR, ADA_XP, BOOSTER, GUILD, LEFT, ODD, ON_BOARD, REWARDS, seed } from "./templates-leveling-page-seed.ts";
import { PAGE, TEXT } from "../templates/lib/leveling/config.ts";
import { SETTINGS } from "../templates/lib/leveling/settings.ts";
import { progress } from "../templates/lib/leveling/xp.ts";

const options = { skip, timeout: 300_000 };
const READY = "select module, count from core_migrations";
const opened: TemplateRig[] = [];
test.after(() => { for (const rig of opened) rig.close(); });

let seeding: Promise<TemplateRig> | undefined;
const seeded = () => seeding ??= (async () => {
  const rig = await rigWith();
  opened.push(rig);
  await seed(rig);
  return rig;
})();

// ── The compiled page ──

async function compile() {
  const { files } = await assembleTemplate(["leveling"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(found => found.id === "leveling");
  assert.ok(page, `the bot has the leveling page (pages: ${checked.pages?.map(found => found.id).join(", ")}; problems: ${checked.problems.join("; ")})`);
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();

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
/** The data fetches a node and everything in it read. */
function dataIn(node: PageNode, found = new Set<number>()): Set<number> {
  const values: PageValue[] = [];
  for (const prop of Object.values(node.p ?? {})) values.push(...("args" in prop ? Object.values(prop.args) : [prop]));
  for (const child of node.c ?? []) if (isPageNode(child)) dataIn(child, found); else values.push(child);
  for (const value of values) if ("data" in value) found.add(value.data);
  if (node.row) dataIn(node.row, found);
  return found;
}
const tabsOf = (tree: PageTree) => [...nodes(tree.root)].filter(node => node.t === "Tab").map(node => String(lit(node.p?.title)));
const fieldsOf = (tree: PageTree) => [...nodes(tree.root)].filter(node => node.t === "Field");

test("the leveling bot, page and all, checks with no problems and no warnings", options, async () => {
  const { checked } = await compiled();
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
});

test("the compiled page: a member page that doesn't refresh by itself, 20th in the bot's pages; its fetches in order, its 3 methods; within the page limits", options, async () => {
  const { files, checked, page } = await compiled();
  assert.deepEqual(checked.problems, []);
  assert.deepEqual([page.access, page.refresh, page.order, lit(page.title), page.kit], ["member", "off", 20, "Leveling", 4]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  const count = Object.values(parts).reduce((sum, n) => sum + n, 0);
  assert.ok(count <= 600, `${count} parts`);
  assert.deepEqual(page.data.map(fetch => [fetch.name, Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, shown(value)]))]), [
    ["leveling_board", { view: "card" }],
    ["leveling_board", { view: "top", page: 1, limit: 25 }],
    ["leveling_admin", { view: "rewards" }],
    ["leveling_admin", { view: "stats" }],
    ["leveling_admin", { view: "settings" }],
    // The live preview gets its Form's args too.
    ["leveling_admin", { view: "preview", what: "messages" }],
    ["leveling_admin", { view: "member", member: "row.user_id" }],
  ]);
  assert.deepEqual([...page.methods].sort(), ["leveling_reward", "leveling_settings", "leveling_xp"]);
  assert.deepEqual(tabsOf(page), ["Leaderboard", "Rewards", "XP", "Level-up messages"]);
  const treeBytes = Buffer.byteLength(JSON.stringify(page)), sourceBytes = Buffer.byteLength(files["ui/leveling.tsx"]!);
  assert.ok(treeBytes <= PAGE_LIMITS.treeBytes && sourceBytes <= PAGE_LIMITS.sourceBytes, `${treeBytes} / ${sourceBytes}`);
  console.log(JSON.stringify({ levelingPage: { parts, count, fetches: page.data.length, treeBytes, sourceBytes } }));
});

test("the handlers: 2 data and 3 methods; the members' board needs nothing, everything else Manage Server, and a reward Manage Roles too", options, async () => {
  const { checked } = await compiled();
  const ui = checked.manifest!.ui!;
  assert.deepEqual(Object.keys(ui.data).sort(), ["leveling_admin", "leveling_board"]);
  assert.deepEqual(Object.keys(ui.methods).sort(), ["leveling_reward", "leveling_settings", "leveling_xp"]);
  assert.deepEqual(accessOf(checked), {
    data: { leveling_board: "member", leveling_admin: "guildAdmin" },
    methods: { leveling_xp: "guildAdmin", leveling_reward: "guildAdmin", leveling_settings: "guildAdmin" },
  });
  const { dashboardUi } = await import("../templates/lib/leveling/dashboard.ts");
  assert.deepEqual([dashboardUi.data!.board!.needs, dashboardUi.data!.admin!.needs], [[], ["manageServer"]]);
  assert.deepEqual([dashboardUi.methods!.xp!.needs, dashboardUi.methods!.reward!.needs, dashboardUi.methods!.settings!.needs], [["manageServer"], ["manageServer", "manageRoles"], ["manageServer"]]);
});

test("pruned for a member: the card, Leaderboard and Rewards, with no staff fetch, method or word; the member window keeps the row's level and bar and loses its staff part. For a manager and the owner everything stays", options, async () => {
  const { checked, page } = await compiled();
  const access = accessOf(checked);
  const member = prunePage(page, "member", access);
  assert.ok(member, "members get the page");
  assert.deepEqual(tabsOf(member), ["Leaderboard", "Rewards"]);
  assert.deepEqual(member.data.map(fetch => [fetch.name, shown(fetch.args.view!)]), [["leveling_board", "card"], ["leveling_board", "top"]]);
  assert.deepEqual(member.methods, []);
  // No fixed sentence of a staff part is left: every Text a member gets reads the board, a row, or is a Button window's (none left).
  for (const node of nodes(member.root)) {
    assert.notEqual(node.t, "Button", "no button");
    assert.notEqual(node.t, "Form", "no form");
    assert.notEqual(node.t, "Switch", "no switch");
    if (node.t === "Text") assert.ok((node.c ?? []).every(part => !isPageNode(part) && !("lit" in part)), `a fixed Text for members: ${JSON.stringify(node.c)}`);
  }
  const window = [...nodes(member.root)].find(node => node.t === "Window")!;
  assert.deepEqual([...nodes(window.row!)].map(node => node.t), ["Section", "Person", "Section", "Stat", "Stat", "Stat", "Progress", "Text"]);
  assert.deepEqual(dataIn(window), new Set(), "the member window reads its row alone");
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, access)!;
    assert.deepEqual([tree.data.length, tree.methods.length, tabsOf(tree).length], [7, 3, 4], viewer);
    const staffWindow = [...nodes(tree.root)].find(node => node.t === "Window")!;
    assert.deepEqual([...nodes(staffWindow.row!)].filter(node => node.t === "Button").map(node => lit(node.p?.label)), ["Give XP", "Take XP", "Set XP", "Reset their XP"], viewer);
  }
});

test("the settings forms say what /settings says: each Field's label and hint are the setting's own, its choices the setting's, and each picker or duration carries the module's id in its name; the two switches save Level-up messages and the reward mode", options, async () => {
  const { page } = await compiled();
  const settings = SETTINGS as Record<string, { label: string; help?: string; kind: string; choices?: Record<string, string> }>;
  const forms = [...nodes(page.root)].filter(node => node.t === "Form" && lit((node.p?.args as { args?: Record<string, PageValue> } | undefined)?.args?.what as PageProp) !== undefined);
  const saved = new Map<string, PageNode>();
  for (const form of forms) for (const field of [...nodes(form)].filter(node => node.t === "Field")) saved.set(String(lit(field.p?.name)), field);
  const keys = (Object.keys(SETTINGS) as Array<keyof typeof SETTINGS>).filter(key => key !== "announce" && key !== "rewardMode");
  const nameOf = (key: string) => ["cooldown", "channel", "bonusRoles", "ignoredChannels", "ignoredRoles"].includes(key) ? `leveling_${key}` : key;
  assert.deepEqual([...saved.keys()].sort(), keys.map(nameOf).sort(), "every setting but the switches' has its Field");
  for (const key of keys) {
    const field = saved.get(nameOf(key))!, setting = settings[key]!;
    assert.equal(lit(field.p?.label), setting.label, `${key}'s label`);
    // The channel picker has no "empty" choice, so its hint also says what empty means.
    const hint = key === "channel" ? `${setting.help!.split(". ")[0]}. Empty means where they leveled up. The bot must be added there.` : setting.help;
    if (hint) assert.equal(lit(field.p?.hint), hint, `${key}'s hint`);
    if (setting.choices) {
      assert.deepEqual(lit(field.p?.choices), Object.entries(setting.choices).map(([value, label]) => ({ label, value })), `${key}'s choices`);
    }
  }
  // Level-up messages' switch is /settings' toggle, in its words; the reward mode's says what on means.
  const switches = [...nodes(page.root)].filter(node => node.t === "Switch");
  const toggle = switches.find(node => lit(node.p?.name) === "announce")!;
  assert.deepEqual([lit(toggle.p?.label), lit(toggle.p?.hint), lit(toggle.p?.name)], [SETTINGS.announce.label, SETTINGS.announce.help, "announce"]);
  const mode = switches.find(node => lit(node.p?.name) === "replace")!;
  assert.deepEqual([lit(mode.p?.label), lit(mode.p?.hint), switches.length], ["Keep only the highest reward role", "On: members lose a reward role when they reach the next one.", 2]);
  // Every picker, duration and multiple Field on the page (the XP window's member too) is named for the module.
  for (const field of fieldsOf(page)) {
    const type = String(lit(field.p?.type));
    if (["channel", "role", "member", "duration", "date", "datetime"].includes(type) || field.p?.multiple) {
      assert.match(String(lit(field.p?.name)), /^leveling_/, `${type} field ${lit(field.p?.name)}`);
    }
  }
});

test("a bot with no tables yet: each data handler answers its empty, which fits its output, after one read and no call to Discord", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const ui = rig.version.manifest.ui!;
  for (const [name, args] of [["leveling_board", { view: "card" }], ["leveling_board", { view: "top" }], ["leveling_admin", { view: "settings" }], ["leveling_admin", { view: "rewards" }]] as const) {
    const run = await rig.pageAs("owner", "data", name, args);
    assert.equal(run.outcome.ok, true, `${name}: ${run.outcome.error}`);
    assert.equal(jsonValueProblem(ui.data[name]!.output!, run.outcome.result), null, `${name}: its empty fits its output`);
    assert.deepEqual([run.sql, run.calls], [[READY], []], name);
  }
  assert.deepEqual((await rig.pageAs("member", "data", "leveling_board", { view: "top" })).outcome.result, { has_xp: false, rewards: [], rows: [], total: 0 });
  const empty = (await rig.pageAs("owner", "data", "leveling_admin", { view: "settings" })).outcome.result as Answer;
  assert.deepEqual([empty.announce, empty.xpMin, empty.xpMax, empty.cooldown, empty.rewardMode, empty.can_edit], [true, 15, 25, 60_000, "stack", false], "the defaults, and nothing allowed");
  // The forms open with the defaults and send them back as what they opened with, so the first save works too.
  assert.deepEqual(empty.was, {
    earning: { xpMin: 15, xpMax: 25, cooldown: 60_000, bonusRoles: [], bonusMultiplier: 2, ignoredChannels: [], ignoredRoles: [] },
    messages: { announceLevels: "every", message: TEXT.settings.messageDefault },
  });
  const first = await act(rig, "settings", { what: "earning", was: empty.was.earning, xpMin: 20, xpMax: 25, leveling_cooldown: 60_000, bonusMultiplier: 2, leveling_bonusRoles: [], leveling_ignoredChannels: [], leveling_ignoredRoles: [] });
  assert.equal(first.done, PAGE.saved);
  assert.equal((await read(rig, "admin", { view: "settings" })).xpMin, 20);
});

// ── What members read ──

const expectedReached = (rig: TemplateRig, level: number) =>
  Number(rig.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0 and level >= ?", GUILD, level)[0]!.n);

test("the viewer's card: Ada's level, rank among those on the board, XP and bar, her next reward, how XP is earned here, and each reward with how many reached it and how far she is", options, async () => {
  const rig = await seeded();
  const card = await read(rig, "board", { view: "card" });
  const { level } = progress(ADA_XP);
  const above = Number(rig.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > ?", GUILD, ADA_XP)[0]!.n);
  assert.equal(level, 22);
  assert.deepEqual(card, {
    user_id: IDS.ada, name: "Ada", avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(IDS.ada) >> 22n) % 6n)}.png`, has_xp: true,
    level: 22, xp: ADA_XP, into: ADA_BAR.into, needed: ADA_BAR.needed, progress_label: "1,420 XP to level 23",
    how_line: "Each message earns 15 to 25 XP, at most once a minute. Members with a bonus role earn 2 times as much. Messages in some channels earn none.",
    rank_label: `#${above + 1}`, rank_line: `of ${ON_BOARD} members`,
    // The role's whole name: the line wraps, so it isn't cut.
    next_line: `The next reward is **${REWARDS[4].role_name}**, at level 35.`,
    rewards_line: "Members keep every reward role they reach.",
    rewards: REWARDS.map(reward => {
      const reached = expectedReached(rig, reward.level), role = `<@&${reward.role_id}>`;
      const members = reached === 0 ? "No member has" : reached === 1 ? "1 member has" : `${reached} members have`;
      return {
        id: reward.level, level: reward.level, role, role_id: reward.role_id, reached,
        change_line: `It gives ${role} now. ${members} reached level ${reward.level}.`,
        ...(reward.level <= 22 ? { tag: "Reached", tone: "success" } : { tag: `${reward.level - 22} levels to go`, tone: "muted" }),
      };
    }),
  });
  const veteran = card.rewards.find((row: Answer) => row.level === 20)!;
  assert.deepEqual([veteran.role_id, veteran.change_line], ["400000000000000014", "It gives <@&400000000000000014> now. 26 members have reached level 20."]);
  assert.ok(card.rewards.every((row: Answer, i: number) => i === 0 || row.reached <= card.rewards[i - 1].reached), "fewer reach each higher reward");
  assert.equal(card.rewards[0].reached, ON_BOARD - Number(rig.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0 and xp < 100", GUILD)[0]!.n));
});

test("the card says what /rank says: a member with no XP yet (Cy), and someone who left, have no rank and every reward still to go", options, async () => {
  const rig = await seeded();
  const cy = await read(rig, "board", { view: "card" }, "member");
  assert.deepEqual([cy.has_xp, cy.level, cy.xp, cy.none_line, "rank_label" in cy, cy.next_line], [false, 0, 0, "No XP yet. Chatting in this server earns it.", false, "The next reward is **Newcomer**, at level 1."]);
  assert.deepEqual(cy.rewards.map((row: Answer) => row.tag), ["1 level to go", "5 levels to go", "10 levels to go", "20 levels to go", "35 levels to go", "50 levels to go"]);
  const rank = await rig.command("rank", {}, { user: { id: IDS.cy, name: "Cy" } });
  assert.match(JSON.stringify(rank.actions), /No XP yet\. Chatting in this server earns it\./, "the /rank card says the same");
  const gone = "700000000000000003";
  const card = await read(rig, "board", { view: "card" }, "member", { user: { id: gone, name: "Gone Noor" } });
  assert.deepEqual([card.has_xp, card.none_line], [false, PAGE.noXp]);
});

test("the board: /leaderboard's order (XP, then id), 25 a page with each place, the 340 on it over 14 pages and no one who left; every row has an id, Discord's default picture and its next reward", options, async () => {
  const rig = await seeded();
  const first = await read(rig, "board", { view: "top", page: 1, limit: 25 }, "member");
  const order = rig.query<{ user_id: string }>("select user_id from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id", GUILD).map(row => row.user_id);
  assert.equal(first.total, ON_BOARD);
  assert.deepEqual(first.rows.map((row: Answer) => row.user_id), order.slice(0, 25));
  assert.deepEqual(first.rows.map((row: Answer) => row.place), Array.from({ length: 25 }, (_, i) => i + 1));
  const top = first.rows[0];
  const xp = Number(rig.query<{ xp: number }>("select xp from leveling_members where guild_id = ? and user_id = ?", GUILD, top.user_id)[0]!.xp);
  const p = progress(xp);
  assert.deepEqual(top, {
    id: top.user_id, user_id: top.user_id, place: 1, place_label: "#1", name: top.name, row_name: top.name, avatar: `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(top.user_id) >> 22n) % 6n)}.png`,
    level: p.level, xp, into: p.into, needed: p.needed, progress_label: `${(p.needed - p.into).toLocaleString("en-US")} XP to level ${p.level + 1}`,
    ...(p.level < 50 ? { next_line: "The next reward is **Hall of Fame**, at level 50." } : {}),
  });
  const last = await read(rig, "board", { view: "top", page: 14, limit: 25 }, "member");
  assert.deepEqual([last.rows.length, last.rows[0].place, last.total], [ON_BOARD - 13 * 25, 13 * 25 + 1, ON_BOARD]);
  assert.deepEqual(last.rows.map((row: Answer) => row.user_id), order.slice(13 * 25));
  assert.deepEqual(await read(rig, "board", { view: "top", page: 15, limit: 25 }, "member"), { rows: [], total: ON_BOARD });
  // Ada sees the same board, with her own row marked.
  const all: Answer[] = [];
  for (let page = 1; page <= 14; page++) all.push(...(await read(rig, "board", { view: "top", page, limit: 25 }, "owner")).rows);
  assert.deepEqual(all.map(row => row.user_id), order);
  assert.equal(all.filter(row => row.user_id.startsWith("7000")).length, 0, `the ${LEFT} who left`);
  assert.equal(all.find(row => row.user_id === IDS.ada)?.row_name, "Ada (you)");
  for (const row of all.filter(row => row.user_id !== IDS.ada)) assert.equal(row.row_name, row.name);
  // The /leaderboard card's first page: the same members' XP, in the same order.
  const card = await rig.command("leaderboard");
  const xps = [...JSON.stringify(card.actions).matchAll(/· ([\d,]+) XP/g)].map(match => Number(match[1]!.replace(/,/g, "")));
  assert.deepEqual(xps, first.rows.slice(0, 10).map((row: Answer) => row.xp));
});

test("search finds names in any case, treats % and _ as letters, and keeps each member's place on the board", options, async () => {
  const rig = await seeded();
  const order = rig.query<{ user_id: string; name: string }>("select user_id, name from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id", GUILD);
  const found = await read(rig, "board", { view: "top", page: 1, limit: 25, q: "MIKA" }, "member");
  const mikas = order.map((row, i) => ({ ...row, place: i + 1 })).filter(row => row.name.toLowerCase().includes("mika"));
  assert.ok(mikas.length > 1);
  assert.equal(found.total, mikas.length);
  assert.deepEqual(found.rows.map((row: Answer) => [row.user_id, row.place]), mikas.slice(0, 25).map(row => [row.user_id, row.place]));
  assert.deepEqual(await read(rig, "board", { view: "top", q: "%" }, "member"), { rows: [], total: 0 });
  assert.deepEqual(await read(rig, "board", { view: "top", q: "_" }, "member"), { rows: [], total: 0 });
  assert.equal((await read(rig, "board", { view: "top", q: "  日本  " }, "member")).rows[0]?.user_id, ODD.script.id, "trimmed, any script");
});

test("names as the page shows them: a bidi control taken out, a long one cut to 100 characters, one never kept is the board card's \"Member …0005\"", options, async () => {
  const rig = await seeded();
  const rows: Answer[] = [];
  for (let page = 1; page <= 14; page++) rows.push(...(await read(rig, "board", { view: "top", page, limit: 25 }, "member")).rows);
  const byId = new Map(rows.map(row => [row.user_id, row.name]));
  assert.equal(byId.get(ODD.bidi.id), "evileman");
  assert.equal(byId.get(ODD.empty.id), "Member …0005");
  assert.equal(byId.get(ODD.script.id), "日本の友達");
  assert.ok(ODD.long.name.length > 100);
  assert.equal(byId.get(ODD.long.id), fitText(ODD.long.name, 100));
  for (const row of rows) assert.ok(row.name.length <= 100 && !/[\u202a-\u202e\u2066-\u2069]/.test(row.name), row.name);
});

// ── What staff read ──

test("the staff reads: the settings with their values, the XP tiles, Rewards (Manage Roles asked once), a member's last XP and role flags", options, async () => {
  const rig = await seeded();
  const settings = await read(rig, "admin", { view: "settings" });
  assert.deepEqual(settings, {
    announce: true, announceLevels: "every", message: TEXT.settings.messageDefault, cooldown: 60_000, xpMin: 15, xpMax: 25, channel: IDS.levels, rewardMode: "stack",
    bonusRoles: [BOOSTER], bonusMultiplier: 2, ignoredChannels: [IDS.spam], ignoredRoles: [], channels_line: PAGE.channels,
    // What each form opened with, which it sends back as `was`.
    was: {
      earning: { xpMin: 15, xpMax: 25, cooldown: 60_000, bonusRoles: [BOOSTER], bonusMultiplier: 2, ignoredChannels: [IDS.spam], ignoredRoles: [] },
      messages: { announceLevels: "every", message: TEXT.settings.messageDefault, channel: IDS.levels },
    },
  });
  const week = Number(rig.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0 and no_xp = 0 and last_at > ?", GUILD, Date.now() - 7 * 86_400_000)[0]!.n);
  assert.deepEqual(await read(rig, "admin", { view: "stats" }), {
    members: ON_BOARD, active_week: week, left_kept: LEFT, can_reset: true,
    reset_line: `${ON_BOARD} members have XP, and ${LEFT} people who left keep theirs.`,
    reset_who: "This resets 340 members and 12 people who left.",
  });
  const rewards = await rig.pageAs("owner", "data", "leveling_admin", { view: "rewards" });
  assert.deepEqual(rewards.outcome.result, { can_edit: true, full: false, replace: false, can_recheck: true, recheck_line: PAGE.recheckLine });
  assert.deepEqual(rewards.calls.map(call => call.method), ["memberPermissions"], "Manage Roles, asked once");
  const asManager = await rig.pageAs("manager", "data", "leveling_admin", { view: "rewards" });
  assert.deepEqual([(asManager.outcome.result as Answer).can_edit, (asManager.outcome.result as Answer).missing_line], [false, PAGE.needRoles]);
  // Ada earned XP three minutes ago; Bo has a bonus role; a no-XP member's last message earned nothing, so no time is shown.
  const ada = await read(rig, "admin", { view: "member", member: IDS.ada });
  assert.ok(Math.abs(ada.last_at - (Date.now() - 3 * 60_000)) < 60_000 && !("flags_line" in ada), JSON.stringify(ada));
  assert.equal((await read(rig, "admin", { view: "member", member: IDS.bo })).flags_line, PAGE.bonusRole);
  assert.deepEqual(await read(rig, "admin", { view: "member", member: "600000000000000023" }), { flags_line: PAGE.noXpRole });
  assert.deepEqual(await read(rig, "admin", { view: "member", member: "600000000000000009" }), {}, "XP set by staff: no time, no flags");
  assert.deepEqual(await read(rig, "admin", { view: "member", member: IDS.cy }), {}, "no row");
});

test("the live preview is the message as the bot would post it for the viewer: the form's values over the saved ones, an emptied message is the default, and the level is the next one that gets a message", options, async () => {
  const rig = await seeded();
  const preview = async (args: Record<string, unknown>) => (await read(rig, "admin", { view: "preview", ...args })).preview.content as string;
  // Ada is level 22: the next level, the next fifth level, the next reward's.
  assert.equal(await preview({}), `🎉 <@${IDS.ada}> reached **level 23**!`);
  assert.equal(await preview({ what: "messages", announceLevels: "five", message: "GG {name}, level {level}! {user}", leveling_channel: IDS.general }), `GG Ada, level 25! <@${IDS.ada}>`);
  assert.equal(await preview({ what: "messages", announceLevels: "rewards" }), `${TEXT.settings.messageDefault.replace("{user}", `<@${IDS.ada}>`).replace("{level}", "35")}`);
  // A name is the bot's own escape (earn.ts): markdown escaped, no pings.
  const named = await read(rig, "admin", { view: "preview", what: "messages", message: "{name}" }, "owner", { user: { id: IDS.ada, name: "*@everyone*" } });
  assert.equal(named.preview.content, "\\*@\u200beveryone\\*");
  // Cy, with no XP, would reach level 1.
  assert.equal((await read(rig, "admin", { view: "preview", what: "messages", message: "{level}" }, "manager", { user: { id: IDS.cy, name: "Cy" } })).preview.content, "1");
});

test("the preview is what the bot posts: a new member's first level-up message, in the server's own message, reads as the preview did", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  const newbie = { id: "900000000000000001", name: "New_bie" };
  await rig.message("hello");
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?)", GUILD,
    JSON.stringify({ xpMin: 150, xpMax: 150, cooldown: 0, message: "{user} is {name}, now level {level}", channel: IDS.levels }));
  const preview = (await read(rig, "admin", { view: "preview" }, "manager", { user: newbie })).preview.content;
  const posted = await rig.message("my first message", { user: newbie });
  assert.deepEqual(posted.calls.filter(call => call.method === "send").map(call => [call.args[0], call.args[1]]), [[IDS.levels, preview]]);
  assert.equal(preview, `<@${newbie.id}> is New\\_bie, now level 1`);
});

test("every answer fits its output's schema, and every word it shows is plain (no Discord markup, no bare id), but for the next reward's bold name and the rewards' role mentions", options, async () => {
  const rig = await seeded();
  const ui = rig.version.manifest.ui!;
  const calls: Array<[string, Record<string, unknown>]> = [
    ["board", { view: "card" }], ["board", { view: "top", page: 1, limit: 25 }], ["board", { view: "top", page: 14, limit: 25, q: "a" }],
    ["admin", { view: "settings" }], ["admin", { view: "stats" }], ["admin", { view: "rewards" }], ["admin", { view: "member", member: IDS.bo }],
  ];
  for (const [name, args] of calls) {
    const answer = await read(rig, name, args);
    assert.equal(jsonValueProblem(ui.data[`leveling_${name}`]!.output!, answer), null, `${name} ${JSON.stringify(args)}`);
    const checkWords = (key: string, value: string) => {
      if (key === "next_line") value = value.replace(/\*\*(.+?)\*\*/, "$1");
      if (key === "role" || key === "change_line") value = value.replace(/<@&\d+>/, "role");
      plainWords(value, `${name}.${key}`);
    };
    for (const [key, value] of Object.entries(answer)) {
      if (key.endsWith("_line") || key.endsWith("_label") || key === "reset_who") checkWords(key, value);
    }
    for (const row of [...(answer.rows ?? []), ...(answer.rewards ?? [])] as Answer[]) {
      assert.ok(row.id !== undefined, "every row has an id");
      for (const key of ["name", "row_name", "tag", "next_line", "progress_label", "place_label", "role", "change_line"]) {
        if (row[key] !== undefined) checkWords(key, row[key]);
      }
    }
  }
});

test("leveling and moderation compile beside welcome and tickets, with distinct page fields and working leveling handlers and /level rank", options, async () => {
  const { files } = await assembleTemplate(["moderation", "leveling", "welcome", "tickets"]);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual([checked.problems, checked.warnings], [[], []]);
  const pages = ["moderation", "leveling"].map(id => {
    const page = checked.pages?.find(tree => tree.id === id);
    assert.ok(page, `compiled ${id} page`);
    return page;
  });
  const ui = checked.manifest!.ui!;
  const byModule = Object.fromEntries(pages.map(({ id }) => [id, {
    data: Object.fromEntries(Object.entries(ui.data).filter(([name]) => name.startsWith(`${id}_`))),
    methods: Object.fromEntries(Object.entries(ui.methods).filter(([name]) => name.startsWith(`${id}_`))),
  }]));
  assert.deepEqual(pageBudgetProblems(byModule), []);
  const data = ["leveling_admin", "leveling_board"], methods = ["leveling_reward", "leveling_settings", "leveling_xp"];
  assert.deepEqual(Object.keys(byModule.leveling.data).sort(), data);
  assert.deepEqual(Object.keys(byModule.leveling.methods).sort(), methods);
  const leveling = pages.find(page => page.id === "leveling")!;
  assert.deepEqual([...new Set(leveling.data.map(fetch => fetch.name))].sort(), data);
  assert.deepEqual([...leveling.methods].sort(), methods);

  const fields = pages.flatMap(page => fieldsOf(page).map(field => ({
    page: page.id, name: String(lit(field.p?.name)), type: String(lit(field.p?.type)), multiple: lit(field.p?.multiple) === true,
  })));
  for (const field of fields) {
    if (field.multiple || ["channel", "role", "member", "duration", "date", "datetime", "color", "emoji", "time"].includes(field.type)) {
      assert.ok(!fields.some(other => other.page !== field.page && other.name === field.name), `${field.name} belongs to ${field.page}`);
    }
  }

  const rig = await TemplateRig.start(files, pool);
  opened.push(rig);
  assert.equal(rig.version.manifest.storage, "server");
  assert.ok(rig.version.manifest.commands?.some(cmd => cmd.group === "level" && cmd.name === "rank"));
  assert.equal((await save(rig, "earning", { xpMin: 125, xpMax: 125 })).done, PAGE.saved);
  const message = await rig.message("hello");
  assert.equal(message.outcome.ok, true, message.outcome.error);
  const card = await read(rig, "board", { view: "card" });
  assert.deepEqual([card.user_id, card.xp, card.level, card.rank_label, card.how_line],
    [IDS.ada, 125, 1, "#1", "Each message earns 125 XP, at most once a minute."]);
  const rank = await rig.command("level rank");
  assert.equal(rank.outcome.ok, true, rank.outcome.error);
  const reply = JSON.stringify(rank.actions.filter(action => action.type === "reply"));
  assert.match(reply, /Level 1\*\* · Rank #1/);
  assert.match(reply, /125 XP in all/);
});

test("a refused level-up message shows on the Level-up messages tab in /settings' plain words, and goes once one gets through", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  await rig.message("hello");
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", GUILD,
    JSON.stringify({ xpMin: 150, xpMax: 150, cooldown: 0, channel: IDS.levels }));
  const newbie = { id: "900000000000000002", name: "Newbie" };
  rig.refusals.set(`send:${IDS.levels}`, "Missing Permissions (50013)");
  await rig.message("my first message", { user: newbie });
  rig.refusals.delete(`send:${IDS.levels}`);
  const line = (await read(rig, "admin", { view: "settings" })).problem_line as string;
  assert.match(line, /^The bot can't post in (#\S+|the channel): its role needs Send Messages \(and Embed Links\) there\.$/);
  plainWords(line, "problem_line");
  await rig.message("my second message", { user: newbie });
  assert.equal("problem_line" in await read(rig, "admin", { view: "settings" }), false, "a level-up message got through");
});

test("Rewards' walk line: nothing while no walk runs, the rate while one does, on hold once a role was refused; Check reward roles only when there's something to check", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  await rig.message("hello");
  const rewards = () => read(rig, "admin", { view: "rewards" });
  const none = await rewards();
  assert.deepEqual(["walk_line" in none, none.can_recheck, "recheck_line" in none], [false, false, false], "no rewards, no walk");
  rig.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, 5, ?, 'Regular')", GUILD, REWARDS[1].role_id);
  const idle = await rewards();
  assert.deepEqual(["walk_line" in idle, idle.can_recheck, idle.recheck_line], [false, true, PAGE.recheckLine]);
  rig.exec("create table if not exists kv (key text primary key not null, value text not null)");
  rig.exec("insert into kv (key, value) values (?, ?)", `leveling:walk:${GUILD}`, JSON.stringify({ phase: "walk", reset: false, from: 5, take: [], after: "" }));
  assert.equal((await rewards()).walk_line, PAGE.walking.replace("{rate}", "20"));
  rig.exec("insert into kv (key, value) values (?, ?)", `leveling:role-problem:${GUILD}`, JSON.stringify(REWARDS[1].role_id));
  assert.equal((await rewards()).walk_line, PAGE.held);
});

test("Rewards says the missing permission only when Discord says no: when the read fails (a rate limit), it says the bot couldn't check, and shows no buttons", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  await rig.message("hello");
  const rewards = () => read(rig, "admin", { view: "rewards" });
  const yes = await rewards();
  assert.deepEqual([yes.can_edit, "missing_line" in yes, "check_line" in yes], [true, false, false]);
  rig.refusals.set("memberPermissions", "slow down: a bot can make 200 Discord actions per 10 s");
  const failed = await rewards();
  rig.refusals.delete("memberPermissions");
  assert.deepEqual([failed.can_edit, "missing_line" in failed, failed.check_line], [false, false, PAGE.cantCheck]);
  plainWords(PAGE.cantCheck, "cantCheck");
  const no = await read(rig, "admin", { view: "rewards" }, "manager");
  assert.deepEqual([no.can_edit, no.missing_line, "check_line" in no], [false, PAGE.needRoles, false]);
});

test("the level-up form's live preview takes what the form sends, what it opened with included", options, async () => {
  const rig = await rigWith();
  opened.push(rig);
  await rig.message("hello");
  const was = (await read(rig, "admin", { view: "settings" })).was.messages;
  assert.deepEqual(await read(rig, "admin", { view: "preview", what: "messages", was, announceLevels: "five", message: "Hi {name}" }), { preview: { content: "Hi Ada" } });
});

test("the replay seed's server is its own rig's: the host it changes is put back when that rig closes, and its presses still answer with done words", options, async () => {
  const host = RecordingDiscordHost.prototype;
  const methods = () => [host.fetchMember, host.listRoles, host.listChannels];
  const before = methods();
  const rig = await rigWith();
  try {
    const made = await replay.seed(rig) as { press?: Array<{ method: string; args: Record<string, unknown> }> } | undefined;
    assert.notDeepEqual(methods(), before, "the seed's server, while it records");
    for (const press of made?.press ?? []) {
      const run = await rig.pageAs("owner", "method", press.method, press.args);
      assert.equal(run.outcome.ok, true, `${press.method} ${JSON.stringify(press.args)}: ${run.outcome.reason}: ${run.outcome.error}`);
      assert.equal(typeof (run.outcome.result as { done?: unknown }).done, "string");
    }
  } finally { rig.close(); }
  assert.deepEqual(methods(), before, "the test server as it was, for whatever is recorded next");
});
