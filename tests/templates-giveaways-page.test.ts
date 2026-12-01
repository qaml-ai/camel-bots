// The compiled giveaways page, viewer pruning, picker validation, and ticket-prize claim buttons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pagePickerFields, pagePickerProblem, serverPicker } from "../src/api/page-fields.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolveProp, type PageNode } from "../src/shared/pages/tree.ts";
import { BUTTONS } from "../templates/lib/giveaways/config.ts";
import { SETTINGS } from "../templates/lib/giveaways/settings.ts";
import { IDS, pageBudgetProblems, TemplateRig } from "./template-harness.ts";
import { CHANNELS, CY, DAY, GUILD, ROLES } from "./templates-giveaways-page-seed.ts";
import {
  compile, compiled, defaultSettings, emptyBoard, fetchPlan, findRow, firstPage, lit, methods, nodes, options, parts, pool, read,
  registerGiveawaysPageLifecycle, staffRead, tabs,
} from "./templates-giveaways-page-helpers.ts";

registerGiveawaysPageLifecycle();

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
