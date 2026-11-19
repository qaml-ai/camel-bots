// The compiled giveaways page, the parts each viewer keeps, and the answers its cards and windows read.
// The same reads run as Ada and Cy. The action tests compare what pressing the buttons does in Discord.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { pagePickerFields, pagePickerProblem, serverPicker } from "../src/api/page-fields.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolveProp, type PageNode, type PageProp, type PageTree } from "../src/shared/pages/tree.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { BUTTONS, TEXT } from "../templates/lib/giveaways/config.ts";
import { SETTINGS } from "../templates/lib/giveaways/settings.ts";
import type { Giveaway } from "../templates/lib/giveaways/store.ts";
import { lengthWords, runningPost } from "../templates/lib/giveaways/views.ts";
import { checkBotClean, components, IDS, pageBudgetProblems, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { ADA, CHANNELS, CY, DAY, GUILD, P, ROLES, seed } from "./templates-giveaways-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 300_000 };
test.after(() => pool.close());

const MEMBER_METHOD = "ui.methods.giveaways_entry: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)";
const methods = ["giveaways_entry", "giveaways_run", "giveaways_settings"];
const tabs = ["Running", "Yours", "Results", "Start", "Manage", "Settings"];
const firstPage = { page: 1, limit: 10 };
const fetches = [
  ["giveaways_board", {}],
  ["giveaways_board", { view: "mine", ...firstPage }],
  ["giveaways_board", { view: "ended", ...firstPage }],
  ["giveaways_admin", {}],
  ["giveaways_preview", { action: "start", giveaways_runs_for: DAY, winners: 1 }],
  ["giveaways_admin", { view: "list", show: "all", ...firstPage }],
  ["giveaways_preview", { kind: "win" }],
  ["giveaways_admin", { view: "one", giveaway: "row.number" }],
  ["giveaways_admin", { view: "drawn", giveaway: "row.number", ...firstPage }],
  ["giveaways_admin", { view: "entries", giveaway: "row.number", ...firstPage }],
];

const lit = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const parts = (node: PageNode, type: PageNode["t"]) => [...nodes(node)].filter(part => part.t === type);
const fetchPlan = (tree: PageTree) => tree.data.map(fetch => [fetch.name, Object.fromEntries(
  Object.entries(fetch.args).map(([key, value]) => [key, "row" in value ? `row.${value.row.join(".")}` : lit(value)]),
)]);

async function compile(ids: string[]) {
  const { files } = await assembleTemplate(ids);
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings.filter(warning => warning !== MEMBER_METHOD), []);
  const page = checked.pages?.find(page => page.id === "giveaways");
  assert.ok(page, "giveaways page");
  return { files, checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile(["giveaways"]);

test("the giveaways bot checks cleanly and its compiled page has 172 parts, ten fetches and three methods", options, async () => {
  const { page, files } = await compiled();
  assert.deepEqual([page.access, lit(page.title), page.refresh, page.order, page.kit], ["member", "Giveaways", "off", 22, 4]);
  const counts: Record<string, number> = {};
  for (const node of nodes(page.root)) counts[node.t] = (counts[node.t] ?? 0) + 1;
  assert.deepEqual(counts, { Page: 1, Section: 36, Stat: 7, Text: 72, Button: 11, Tabs: 1, Tab: 6, List: 6, Tag: 4,
    DiscordLink: 4, Form: 2, Field: 16, Message: 2, Table: 2, Window: 2 });
  assert.equal(Object.values(counts).reduce((sum, n) => sum + n, 0), 172);
  assert.deepEqual(fetchPlan(page), fetches);
  assert.deepEqual([...page.methods].sort(), methods);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMITS.treeBytes);
  assert.ok(Buffer.byteLength(files["ui/giveaways.tsx"]!) <= PAGE_LIMITS.sourceBytes);
});

test("members can open Results, and managers and owners can also open each giveaway from Manage", options, async () => {
  const { page, checked } = await compiled();
  const ui = checked.manifest!.ui!;
  const access = {
    data: Object.fromEntries(Object.entries(ui.data).map(([name, spec]) => [name, spec.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([name, spec]) => [name, spec.access])),
  };
  for (const viewer of ["member", "guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, access);
    assert.ok(tree, viewer);
    const member = viewer === "member";
    assert.deepEqual(fetchPlan(tree), member ? fetches.slice(0, 3) : fetches, viewer);
    assert.deepEqual([...tree.methods].sort(), member ? ["giveaways_entry"] : methods, viewer);
    const visibleTabs = parts(tree.root, "Tab");
    assert.deepEqual(visibleTabs.map(tab => lit(tab.p?.title)), member ? tabs.slice(0, 3) : tabs, viewer);
    assert.deepEqual(parts(visibleTabs[2]!, "List").map(list => lit(list.p?.opens)), ["results"]);
    if (member) {
      assert.deepEqual([...nodes(tree.root)].filter(n => ["Form", "Field", "Message"].includes(n.t)), []);
      assert.deepEqual(parts(tree.root, "Stat").map(stat => {
        const value = stat.p?.value;
        return value && "data" in value && tree.data[value.data]?.name;
      }), Array(4).fill("giveaways_board"));
    }
    const openers = [...nodes(tree.root)].filter(n => (n.t === "List" || n.t === "Table") && n.p?.opens);
    assert.deepEqual(openers.map(n => lit(n.p?.opens)), member ? ["results"] : ["results", "giveaway"]);
    for (const opener of openers) {
      const id = lit(opener.p?.opens);
      const window: PageNode | undefined = parts(tree.root, "Window").find(n => lit(n.p?.id) === id);
      const children: PageNode[] | undefined = window?.row?.c?.filter(isPageNode);
      assert.ok(children, `${viewer} can open ${id}`);
      assert.equal(lit(children[0]?.p?.title), true);
      assert.ok(children.slice(1).some(n => n.t !== "Text" || lit(n.p?.size) !== "sm"), `${id} has a body after its head`);
    }
  }
});

test("Settings and Cancel use the same labels as their Discord controls", options, async () => {
  const { page } = await compiled();
  const form = parts(page.root, "Form").find(node => lit(node.p?.action) === "giveaways_settings");
  assert.ok(form);
  const labels = Object.fromEntries(parts(form, "Field").map(field => [String(lit(field.p?.name)), lit(field.p?.label)]));
  assert.deepEqual(labels, {
    giveaways_channel: SETTINGS.channel.label, giveaways_log_channel: SETTINGS.logChannel.label,
    giveaways_account_age: SETTINGS.accountAge.label, giveaways_member_age: SETTINGS.memberAge.label,
    giveaways_blocked_roles: SETTINGS.blockedRoles.label, giveaways_bonus_roles: SETTINGS.bonusRoles.label,
    bonus_entries: SETTINGS.bonusEntries.label, giveaways_claim_time: SETTINGS.claimTime.label, message: SETTINGS.message.label,
  });
  const cancel = parts(page.root, "Button").filter(button => {
    const args = button.p?.args;
    return args && "args" in args && lit(args.args.action) === "cancel";
  });
  assert.deepEqual(cancel.map(button => lit(button.p?.label)), [BUTTONS.cancel.label]);
});

test("Settings' channel and role pickers offer their settings' kinds or fewer, and the page refuses another server's channel or role before the method runs", options, async () => {
  const { page } = await compiled();
  const fields = new Map(pagePickerFields([page], "giveaways_settings").filter(serverPicker).map(field => [field.name, field]));
  // Every channel and role the method saves comes from one of these (Ping a role's Field comes with ROLE_PINGS).
  const saves = [["giveaways_channel", "channel"], ["giveaways_log_channel", "logChannel"], ["giveaways_blocked_roles", "blockedRoles"], ["giveaways_bonus_roles", "bonusRoles"]] as const;
  assert.deepEqual([...fields.keys()].sort(), saves.map(([name]) => name).sort());
  for (const [name, key] of saves) {
    const field = fields.get(name)!, setting = SETTINGS[key];
    assert.deepEqual([field.type, field.multiple], setting.kind === "channel" ? ["channel", false] : ["role", setting.kind === "roles"], name);
    if (setting.kind !== "channel") continue;
    assert.ok(field.channelTypes?.length, `${name} names its kinds`);
    for (const kind of field.channelTypes ?? []) assert.ok((setting.channelTypes as readonly string[]).includes(kind), `${name} offers ${kind}, which ${key} doesn't take`);
  }
  // The server's lists, as the page reads them for a picker (the channels the bot can see; never @everyone or a managed role).
  const news = "200000000000000059";
  const targets = {
    channels: [{ id: CHANNELS.giveaways, kind: "text" }, { id: CHANNELS.log, kind: "text" }, { id: news, kind: "announcement" }, { id: IDS.lounge, kind: "voice" }],
    roles: [{ id: ROLES.booster }, { id: ROLES.muted }],
  };
  const problem = (name: string, value: unknown) => pagePickerProblem(fields.get(name)!, value, targets);
  for (const [name, value] of [["giveaways_channel", news], ["giveaways_log_channel", CHANNELS.log], ["giveaways_bonus_roles", [ROLES.booster, ROLES.muted]], ["giveaways_blocked_roles", []]] as const) {
    assert.equal(problem(name, value), null, `${name} ${JSON.stringify(value)}`);
  }
  const channel = "That channel isn't in this server. Pick another.", role = "That role isn't in this server. Pick another.";
  for (const [name, value, words] of [
    ["giveaways_channel", IDS.otherGeneral, channel], ["giveaways_channel", IDS.lounge, channel], ["giveaways_log_channel", news, channel],
    ["giveaways_bonus_roles", [ROLES.booster, "400000000000000099"], role], ["giveaways_blocked_roles", [GUILD], role],
  ] as const) assert.equal(problem(name, value), words, `${name} ${JSON.stringify(value)}`);
});

test("giveaways composes with moderation and leveling, keeping its picker names and three handlers of each kind", options, async () => {
  const { page, checked } = await compile(["giveaways", "moderation", "leveling"]);
  assert.deepEqual(checked.pages!.map(p => p.id).sort(), ["giveaways", "leveling", "moderation"]);
  for (const field of parts(page.root, "Field")) {
    if (["channel", "role", "member", "duration"].includes(String(lit(field.p?.type))) || lit(field.p?.multiple)) {
      assert.match(String(lit(field.p?.name)), /^giveaways_/);
    }
  }
  const ui = checked.manifest!.ui!;
  const own = (items: Record<string, unknown>) => Object.fromEntries(Object.entries(items).filter(([name]) => name.startsWith("giveaways_")));
  const giveaways = { data: own(ui.data), methods: own(ui.methods) };
  assert.deepEqual(Object.keys(giveaways.data).sort(), ["giveaways_admin", "giveaways_board", "giveaways_preview"]);
  assert.deepEqual(Object.keys(giveaways.methods).sort(), methods);
  assert.deepEqual(pageBudgetProblems({ giveaways }), []);
});

type Args = Record<string, unknown>;
type Answer = Record<string, any>;
type Handler = "board" | "admin" | "preview";
type Viewer = "owner" | "member" | "Cy with Manage Server";

const forbidden = /<[@#]|<t:|<\/|\b\d{15,}\b/;
function checkWords(value: unknown, at = ""): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    // The post preview and the About field intentionally render Discord markdown.
    if (key === "about" || key === "layout") continue;
    const path = `${at}.${key}`;
    if (typeof child !== "string") { checkWords(child, path); continue; }
    assert.doesNotMatch(child, /<[@#]|<t:|<\//, path);
    if (/(?:_(?:line|title|label)|^(?:title|prize|name|host|tag|done|label|message))$/.test(key)) {
      assert.doesNotMatch(child, /\b\d{15,}\b/, path);
    }
  }
}

/** Check the actual handler contract and every list the renderer keys by id, including the lists of roles. */
async function read(rig: TemplateRig, name: Handler, args: Args, viewer: Viewer, quiet = false): Promise<Answer> {
  const full = `giveaways_${name}`;
  const run = viewer === "Cy with Manage Server"
    ? await rig.page("data", full, args, { user: CY, rights: "manager" })
    : await rig.pageAs(viewer, "data", full, args);
  assert.equal(run.outcome.ok, true, `${viewer} ${full} ${JSON.stringify(args)}: ${run.outcome.error}`);
  if (quiet || name === "preview") assert.deepEqual(run.calls, [], full);
  const answer = run.outcome.result as Answer;
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[full]!.output!, answer, Infinity), null, full);
  checkWords(answer, full);
  for (const key of ["rows", "running", "blocked_roles", "bonus_roles"]) {
    if (!Array.isArray(answer[key])) continue;
    const ids = (answer[key] as Answer[]).map(row => row.id);
    assert.ok(ids.every(id => (typeof id === "string" && id.length > 0) || Number.isInteger(id)), `${full}.${key} row ids`);
    assert.equal(new Set(ids).size, ids.length, `${full}.${key} unique row ids`);
  }
  return answer;
}

/** Cy tries the same staff reads as Ada, with ordinary member rights. */
async function memberGate(rig: TemplateRig, name: Handler, args: Args) {
  const run = await rig.pageAs("member", "data", `giveaways_${name}`, args);
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", "This page data is for server managers only"]);
  assert.doesNotMatch(run.outcome.error!, forbidden);
  assert.deepEqual(run.calls, []);
}
async function staffRead(rig: TemplateRig, name: "admin" | "preview", args: Args, quiet = false) {
  await memberGate(rig, name, args);
  // Check Cy's actual answer too when camel grants the staff read, including his host name in Start's preview.
  await read(rig, name, args, "Cy with Manage Server", quiet);
  return read(rig, name, args, "owner", quiet);
}

const emptyBoard = { running_count: 0, mine: 0, to_claim: 0, wins: 0, running: [], rows: [], total: 0, blocked_roles: [], bonus_roles: [] };
const defaultSettings = { account_age: 7 * DAY, member_age: 0, bonus_entries: 1, claim_time: 0, message: SETTINGS.message.default, blocked_roles: [], bonus_roles: [] };

test("before any event each handler returns its empty answer and makes no Discord calls", options, async t => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  t.after(() => rig.close());
  for (const viewer of ["owner", "member"] as const) {
    for (const args of [{}, { view: "mine" }]) assert.deepEqual(await read(rig, "board", args, viewer, true), emptyBoard);
  }
  assert.deepEqual(await staffRead(rig, "admin", {}, true), {
    running: 0, entries: 0, ended_week: 0, waiting: 0, rows: [], total: 0, reroll_choices: [], settings: defaultSettings,
  });
  assert.deepEqual(await staffRead(rig, "preview", {}, true), { layout: [] });
});

async function seeded() {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // The fixture ends #18 by command. Fix the key at insertion so Bo is drawn first, even on a slow runner.
    const init = await rig.command("giveaway list");
    assert.ok(init.outcome.ok, init.outcome.error);
    rig.exec(`create trigger fixture_seed after insert on giveaways_giveaways begin
      update giveaways_giveaways set seed = '0123456789abcdef0123456789abcdef' where guild_id = new.guild_id and number = new.number; end`);
    await seed(rig);
    rig.inServer.set(`${GUILD}:${CY.id}`, ["view", "send", "history"]);
    return rig;
  } catch (error) { rig.close(); throw error; }
}
let seeding: ReturnType<typeof seeded> | undefined;
const board = () => seeding ??= seeded();
test.after(async () => (await seeding?.catch(() => undefined))?.close());

const rows = (answer: Answer, key = "rows"): Answer[] => answer[key];
const numbers = (answer: Answer, key = "rows") => rows(answer, key).map(r => r.number);
function findRow(list: Answer[], number: number) {
  const row = list.find(r => r.number === number);
  assert.ok(row, `giveaway #${number} in the list`);
  return row;
}

/** Each Discord read, with null for a server-wide permission check. */
const asked = (run: Run) => run.calls.map(call => [call.method, call.args[2]]);

test("Running shows a member the giveaways in the two channels with the newest ones and a manager every channel's, by end time, with Cy's entries, chances and prize to claim", options, async () => {
  const rig = await board();
  // #17 (#events) and #16 (#staff-room) are the newest, so #13 and #15 in #giveaways are left out of members' lists.
  // Then one member read, for the rules of the cards Cy could join (the server has a role that can't enter).
  const member = await rig.pageAs("member", "data", "giveaways_board", {});
  assert.deepEqual(asked(member), [["memberPermissions", CHANNELS.events], ["memberPermissions", CHANNELS.staff], ["fetchMember", undefined]]);
  const cy = await read(rig, "board", {}, "member");
  assert.deepEqual([cy.running_count, numbers(cy, "running")], [3, [14, 16, 17]]);
  // Ada's server-wide permissions give her every channel's giveaways.
  const run = await rig.pageAs("owner", "data", "giveaways_board", {});
  assert.deepEqual(asked(run), [["memberPermissions", null], ["fetchMember", undefined]]);
  const home = await read(rig, "board", {}, "owner");
  assert.equal(home.running_count, 5);
  assert.deepEqual(numbers(home, "running"), [15, 14, 16, 13, 17]);
  assert.equal(findRow(home.running, 14).entered_line, "4 people");
  // Ada hasn't the colour giveaway's role, so its card says so instead of offering Join; the others offer Join.
  const colour = findRow(home.running, 15);
  assert.deepEqual([colour.can_join, colour.cant_line], [false, "You don't have this giveaway's role, so you can't enter."]);
  assert.ok([13, 14, 16, 17].every(n => findRow(home.running, n).can_join === true && !Object.hasOwn(findRow(home.running, n), "cant_line")));
  assert.equal(home.account_line, "Discord accounts must be at least 7 days old to enter.");
  assert.deepEqual([home.blocked_line, home.blocked_roles], ["Members with these roles can't enter:", [{ id: ROLES.muted }]]);
  assert.deepEqual([home.bonus_line, home.bonus_roles], ["These roles get 2 extra entries:", [{ id: ROLES.booster }]]);
  assert.equal(home.claim_rule_line, "Winners have 2 days to claim their prize, or someone else is drawn.");
  // A giveaway for one role says which.
  rig.exec("update giveaways_giveaways set role_id = ? where guild_id = ? and number = 17", ROLES.level, GUILD);
  try {
    assert.equal(findRow((await read(rig, "board", {}, "owner")).running, 17).role_id, ROLES.level);
  } finally { rig.exec("update giveaways_giveaways set role_id = null where guild_id = ? and number = 17", GUILD); }

  assert.deepEqual([cy.to_claim, cy.claim_giveaway, cy.claim_label, cy.wins, cy.mine], [1, 18, "Claim prize", 3, 2]);
  // The time left to claim, rounded down and said as "over", so it never says more than Claim by: the draw was moments
  // ago, with 2 days to claim.
  assert.equal(cy.claim_line, "You won Mystery game key! You have over 47 hours left to claim it.");
  const steam = findRow(cy.running, 14);
  assert.deepEqual([steam.in, steam.can_join, steam.can_leave, steam.chance_line], [true, false, true, "Your chance so far is about 1 in 4."]);
  const print = findRow(cy.running, 17);
  assert.deepEqual([print.in, print.can_join, print.can_leave], [false, true, false]);
});

test("a giveaway staff start in a third channel shows at once, and for a member the channel of the oldest ones drops out", options, async t => {
  const rig = await seeded();
  t.after(() => rig.close());
  const started = await rig.command("giveaway start", { prize: "Server t-shirt", duration: "2d", channel: CHANNELS.giveaways });
  assert.ok(started.outcome.ok, started.outcome.error);
  // Cy sees #giveaways (#21) and #events (#17), so #16 in #staff-room drops out. Ada still sees every channel.
  for (const [viewer, channels, shown] of [
    ["member", [CHANNELS.giveaways, CHANNELS.events], [15, 14, 21, 13, 17]],
    ["owner", [null], [15, 14, 16, 21, 13, 17]],
  ] as const) {
    const run = await rig.pageAs(viewer, "data", "giveaways_board", {});
    assert.deepEqual(asked(run), [...channels.map(channel => ["memberPermissions", channel]), ["fetchMember", undefined]], viewer);
    const home = await read(rig, "board", {}, viewer);
    assert.deepEqual([numbers(home, "running"), home.running_count], [shown, shown.length], viewer);
  }
  // Results checks the newest ended channels for Cy and the server for Ada. Yours needs no permissions.
  const ended = await rig.pageAs("member", "data", "giveaways_board", { view: "ended", ...firstPage });
  assert.deepEqual(asked(ended).map(([, channel]) => channel).sort(), [CHANNELS.giveaways, CHANNELS.events].sort());
  assert.deepEqual(asked(await rig.pageAs("owner", "data", "giveaways_board", { view: "ended", ...firstPage })), [["memberPermissions", null]]);
  assert.deepEqual((await rig.pageAs("member", "data", "giveaways_board", { view: "mine", ...firstPage })).calls, []);
});

test("Yours puts the unclaimed prize first, then running entries and past prizes", options, async () => {
  const rig = await board(), args = { view: "mine", ...firstPage };
  assert.deepEqual(await read(rig, "board", args, "owner"), { rows: [], total: 0 });
  const mine = await read(rig, "board", args, "member");
  assert.deepEqual(numbers(mine), [18, 14, 13, 19, 10, 4]);
  assert.deepEqual(rows(mine).map(r => r.tag), ["Won", "In", "In", "Claimed", "Claimed", "Time ran out"]);
  assert.equal(mine.total, 6);
  const prize = findRow(mine.rows, 18);
  assert.equal(prize.can_claim, true);
  assert.ok(prize.claim_by > Date.now());
  assert.equal(findRow(mine.rows, 13).can_leave, true);
});

test("Results pages and searches the draw history, and tells each viewer what happened to their entry", options, async () => {
  const rig = await board();
  for (const viewer of ["owner", "member"] as const) {
    const ended = (args: Args) => read(rig, "board", { view: "ended", ...firstPage, ...args }, viewer);
    const first = await ended({}), next = await ended({ page: 2 });
    assert.deepEqual([first.total, next.total], [14, 14]);
    assert.deepEqual(numbers(first), [19, 18, 12, 11, 10, 9, 8, 7, 6, 5]);
    assert.deepEqual(numbers(next), [4, 3, 2, 1]);
    assert.deepEqual(numbers(await ended({ q: "pizza" })), [19]);
    assert.deepEqual(numbers(await ended({ q: "#4" })), [4]);
    const result = (number: number) => findRow([...first.rows, ...next.rows], number);
    assert.equal(result(4).redraw_line, "tov was drawn in place of Cy, who didn't claim in time.");
    assert.equal(result(5).skipped_line, "1 person drawn was skipped. They had left the server or no longer met the rules.");
    assert.equal(result(6).late_line, "The bot couldn't run when this was due, so the draw was 12 minutes late. Entries closed on time.");
    assert.equal(result(7).won_line, "Nobody entered, so nobody won.");
    assert.equal(result(8).ended_line, "Ended early by Ada.");
    // A row says what happened to their entry only when they were in and didn't win: a win is in the won line ("you"),
    // and the window says "You won this one." in green. "You didn't enter" is the window's.
    for (const n of [19, 18, 10, 3, 6]) {
      const won = [19, 18, 10].includes(n);
      const row = result(n);
      if (viewer === "owner") {
        assert.deepEqual([row.your_line, row.you_won_line, row.you_in_line, row.out_line], [undefined, undefined, undefined, "You didn't enter this one."]);
      } else {
        assert.deepEqual([row.your_line, row.you_won_line, row.you_in_line, row.out_line],
          won ? [undefined, "You won this one.", undefined, undefined] : ["You were in.", undefined, "You were in.", undefined]);
      }
    }
    for (const key of ["your_line", "out_line"]) assert.ok(!Object.hasOwn(result(1), key));
    // The person viewing is "you", named first, in the won line, the window's Won by fact and the claimed line.
    const cy = viewer === "member";
    assert.deepEqual([result(18).won_line, result(18).winner_names], cy ? ["Won by you and Bo.", "You and Bo"] : ["Won by Bo and Cy.", "Bo and Cy"]);
    assert.deepEqual([result(19).won_line, result(19).claimed_line], cy ? ["Won by you.", "You claimed it."] : ["Won by Cy.", "Cy claimed it."]);
    // The window's facts, and nobody entering said once.
    assert.deepEqual([result(18).entered_fact, result(18).host], ["2 people, with 4 entries", "Ada"]);
    assert.deepEqual([result(7).nobody_line, result(7).entered_fact, Object.hasOwn(result(7), "entered_line"), Object.hasOwn(result(7), "winner_names")],
      ["Nobody entered, so nobody won.", "Nobody", false, false]);
  }
});

test("Manage counts the server, filters all twenty giveaways, and shows the settings actually in use", options, async () => {
  const rig = await board();
  const admin = await staffRead(rig, "admin", {});
  assert.deepEqual([admin.running, admin.entries, admin.ended_week, admin.waiting], [5, 22, 3, 2]);
  assert.deepEqual(admin.settings, { ...defaultSettings, channel: CHANNELS.giveaways, log_channel: CHANNELS.log,
    claim_time: 2 * DAY, bonus_entries: 2, blocked_roles: [ROLES.muted], bonus_roles: [ROLES.booster] });
  assert.equal(admin.owner_line, "The bot doesn't DM winners or ping a role when a giveaway starts. The bot's owner can ask camel-builder to turn that on.");
  const list = async (args: Args) => {
    const answer = await staffRead(rig, "admin", { view: "list", ...firstPage, ...args });
    for (const row of rows(answer)) {
      assert.equal(typeof row.id, "string");
      assert.equal(row.title, `#${row.number} · ${row.prize}`);
    }
    return answer;
  };
  const all = await list({ show: "all" }), second = await list({ show: "all", page: 2 });
  assert.equal(all.total, 20);
  assert.deepEqual([...numbers(all), ...numbers(second)].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  for (const [show, total] of [["running", 5], ["ended", 14], ["cancelled", 1]] as const) {
    const found = await list({ show, limit: 20 });
    assert.equal(found.total, total);
    assert.equal(found.rows.length, total);
    // An ended giveaway with a winner who can still claim says so.
    assert.ok(rows(found).every(r => r.tag.toLowerCase() === show || (show === "ended" && r.number === 18 && r.tag === "Waiting to claim")));
    if (show === "cancelled") assert.deepEqual(numbers(found), [20]);
  }
  assert.deepEqual(numbers(await list({ q: "nitro" })), [13]);
  // Giveaways waiting on a claim come first, then the running ones by end time, then the rest, newest first.
  assert.deepEqual(numbers(all), [18, 15, 14, 16, 13, 17, 20, 19, 12, 11]);
  assert.deepEqual([rows(all)[0].tag, rows(all)[0].tone], ["Waiting to claim", "warning"]);
});

test("the giveaway window offers actions for its current state and explains a redraw or cleared entries", options, async () => {
  const rig = await board();
  const one = (giveaway: number) => staffRead(rig, "admin", { view: "one", giveaway });
  const live = await one(13);
  assert.equal(live.tag, "Running");
  assert.ok(live.ends_at > Date.now());
  assert.deepEqual([live.can_end_now, live.can_cancel, live.end_title], [true, true, "End giveaway #13 now?"]);
  assert.ok(!Object.hasOwn(live, "ended_at"));
  const art = await one(4);
  assert.deepEqual([art.can_reroll, art.reroll_choices, art.reroll_default], [true, [{ label: "tov", value: P.tov.id }], P.tov.id]);
  assert.equal(art.redraws_line, "Drawn again once because a winner didn't claim in time.");
  const typo = await one(20), oldest = await one(1), key = await one(18);
  assert.deepEqual([typo.ended_line, typo.can_cancel], ["Cancelled by Ada.", false]);
  assert.deepEqual([oldest.cleared_line, oldest.has_entries], ["Its entries were cleared 30 days after it ended, so it can't be drawn again.", false]);
  assert.deepEqual([key.won_line, key.can_reroll, key.tag, key.tone], ["Won by Bo and Cy.", false, "Waiting to claim", "warning"]);
});

test("the giveaway window refuses an unknown number", options, async () => {
  const rig = await board(), args = { view: "one", giveaway: 999 };
  await memberGate(rig, "admin", args);
  const owner = await rig.pageAs("owner", "data", "giveaways_admin", args);
  const cy = await rig.page("data", "giveaways_admin", args, { user: CY, rights: "manager" });
  for (const { outcome } of [owner, cy]) {
    assert.equal(outcome.error, "There's no giveaway with that number.");
    assert.doesNotMatch(outcome.error, forbidden);
    assert.deepEqual([outcome.ok, outcome.reason], [false, "refused"]);
  }
});

test("the draw lists skips and replacements in order, and entries page and search by name or user id", options, async () => {
  const rig = await board();
  const drawn = (giveaway: number, page = 1) => staffRead(rig, "admin", { view: "drawn", giveaway, page, limit: 10 });
  for (const [n, expected] of [
    [5, [["rook", "Skipped", "Skipped: they had left the server."], ["dax", "Won", undefined]]],
    [4, [["Cy", "Time ran out", "Replaced by tov."], ["tov", "Won", undefined]]],
  ] as const) {
    const first = await drawn(n);
    assert.deepEqual(rows(first).map(r => [r.name, r.tag, r.reason_line]), expected);
    assert.equal(first.total, 2);
    assert.deepEqual(await drawn(n, 2), { rows: [], total: 2 });
  }
  // Bo and Cy haven't claimed the game key: each row says until when, and offers Reroll once someone new can be drawn.
  // The confirm says how long they still have, rounded down (the draw was moments ago, with 2 days to claim).
  const waiting = async () => rows(await drawn(18)).map(r => [r.name, r.tag, r.tone, typeof r.claim_by === "number" && r.claim_by > Date.now(), r.can_reroll, r.reroll_title, r.reroll_line, r.number]);
  assert.deepEqual(await waiting(), [["Bo", "Waiting to claim", "warning", true, false, undefined, undefined, 18], ["Cy", "Waiting to claim", "warning", true, false, undefined, undefined, 18]]);
  const [key] = rig.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and number = 18", GUILD);
  rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 18, ?, ?, 1, ?)", GUILD, P.mika.id, P.mika.name, key!.ends_at - 1_000);
  try {
    assert.deepEqual(await waiting(), [
      ["Bo", "Waiting to claim", "warning", true, true, "Draw someone else in place of Bo?", "Bo still has over 47 hours to claim it.", 18],
      ["Cy", "Waiting to claim", "warning", true, true, "Draw someone else in place of Cy?", "Cy still has over 47 hours to claim it.", 18],
    ]);
    // Each has Reroll on their own row, so the window's Reroll a winner isn't offered: one Reroll per winner.
    const window = await staffRead(rig, "admin", { view: "one", giveaway: 18 });
    assert.deepEqual([window.can_reroll, window.reroll_choices, Object.hasOwn(window, "reroll_title")], [false, [], false]);
  } finally { rig.exec("delete from giveaways_entries where guild_id = ? and number = 18 and user_id = ?", GUILD, P.mika.id); }
  const entries = (args: Args) => staffRead(rig, "admin", { view: "entries", giveaway: 13, ...firstPage, ...args });
  const first = await entries({});
  assert.equal(first.total, 12);
  assert.deepEqual(rows(first).map(row => row.name), ["mika", "noor", "tov", "dax", "quill", "lumen", "sable", "kato", "rook", "ash"]);
  assert.deepEqual(rows(await entries({ page: 2 })).map(row => row.name), ["Bo", "Cy"]);
  for (const [q, person] of [["mika", P.mika], [P.tov.id, P.tov]] as const) {
    const found = await entries({ q });
    assert.deepEqual([found.total, rows(found).map(r => [r.name, r.user_id])], [1, [[person.name, person.id]]]);
  }
});

test("Start previews the Discord post, including its Join button, while the form is still being filled", options, async () => {
  const rig = await board();
  const args = { action: "start", prize: "Nitro", winners: 2, giveaways_runs_for: DAY };
  const before = Date.now();
  const preview = await staffRead(rig, "preview", args);
  assert.equal(preview.layout[0].components[0].content, "## 🎁 Nitro");
  assert.deepEqual(components(preview).map(b => [b.label, b.customId]), [[BUTTONS.join.label, "giveaways:join:21"]]);
  const ends = Number(/Ends <t:(\d+):R>/.exec(textOf(preview))?.[1]) * 1000;
  assert.ok(ends >= before + DAY - 999 && ends <= Date.now() + DAY, "the preview ends one day from this call");
  const [base] = rig.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and number = 13", GUILD);
  const post = runningPost({ ...base!, ...args, about: "", number: 21, ends_at: ends, entries: 0, tickets: 0 }, {
    channel: CHANNELS.giveaways, logChannel: CHANNELS.log, pingRole: null, accountAge: 7 * DAY, memberAge: 0,
    blockedRoles: [ROLES.muted], bonusRoles: [ROLES.booster], bonusEntries: 2, claimTime: 2 * DAY, message: SETTINGS.message.default,
  });
  assert.equal(textOf(preview.layout), textOf(post.layout));
  const blank = await staffRead(rig, "preview", { ...args, prize: "   " });
  assert.equal(blank.layout[0].components[0].content, "## 🎁 Your prize");
  assert.match(textOf(await staffRead(rig, "preview", { ...args, winners: 99 })), /\*\*20\*\* winners/);
});

test("Settings previews the winners' announcement with the form's Winner message and Time to claim a prize", options, async () => {
  const rig = await board();
  // The newest giveaway that ended is the pizza (#19), won by whoever views the page.
  const custom = await staffRead(rig, "preview", { kind: "win", message: "GG {winners}! {prize} is yours.", giveaways_claim_time: DAY });
  assert.match(textOf(custom), new RegExp(`GG <@${ADA.id}>! Pizza night voucher is yours\\.`));
  assert.ok(textOf(custom).includes(TEXT.claimWithin(lengthWords(DAY))));
  assert.deepEqual(components(custom).map(b => b.label), [BUTTONS.claim.label]);
  // An empty Winner message is the default, and no time to claim means the host hands it over.
  const plain = await staffRead(rig, "preview", { kind: "win", message: "  ", giveaways_claim_time: 0 });
  assert.match(textOf(plain), /🎉 Congratulations <@\d+>! You won \*\*Pizza night voucher\*\*\./);
  assert.deepEqual(components(plain), []);
  // Without the form's values it shows the saved settings: the server's 2 days to claim.
  assert.ok(textOf(await staffRead(rig, "preview", { kind: "win" })).includes(TEXT.claimWithin(lengthWords(2 * DAY))));
});

test("a ticket prize uses Get your prize on the compiled notice and Yours buttons", options, async t => {
  const { page } = await compiled();
  const rig = await TemplateRig.start(["giveaways", "tickets"], pool);
  t.after(() => rig.close());
  const started = await rig.command("giveaway start", { prize: "A sketch", duration: "1d" });
  const post = started.actions.find(a => a.type === "send");
  assert.ok(post, started.outcome.error);
  const joined = await rig.click("giveaways:join:1", { user: CY, messageId: post.id });
  assert.ok(joined.outcome.ok, joined.outcome.error);
  rig.exec("update giveaways_giveaways set seed = ? where guild_id = ? and number = 1", "0123456789abcdef0123456789abcdef", GUILD);
  const end = await rig.command("giveaway end", { giveaway: 1 });
  assert.ok(end.outcome.ok, end.outcome.error);
  const buttons = parts(page.root, "Button").filter(button => {
    const args = button.p?.args;
    return args && "args" in args && lit(args.args.action) === "claim";
  });
  for (const viewer of ["owner", "member"] as const) {
    const home = await read(rig, "board", {}, viewer), mine = await read(rig, "board", { view: "mine" }, viewer);
    if (viewer === "member") {
      assert.equal(home.claim_label, "Get your prize");
      const labels = buttons.map(button => resolveProp(button.p!.label!, { data: [home], row: findRow(mine.rows, 1) }));
      assert.deepEqual(labels, [BUTTONS.getPrize.label, BUTTONS.getPrize.label]);
    }
  }
});
