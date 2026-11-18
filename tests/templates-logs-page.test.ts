// The logs dashboard's compiled parts, settings, samples and private data boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, type PageNode, type PageProp, type PageItemAccess } from "../src/shared/pages/tree.ts";
import { checkBotClean, IDS, PAGE_BUDGET, pageBudgetProblems, TemplateRig } from "./template-harness.ts";
import type { ReplayPress } from "./page-replay.ts";
import replay, { moderation, unset } from "./page-replay-seeds/logs.ts";
import { LOG as WORDS, PAGE } from "../templates/lib/logs/copy.ts";
import { SETTINGS } from "../templates/lib/logs/settings.ts";
import { GROUPS, GROUP_CHANNEL } from "../templates/lib/logs/entries.ts";
import {
  A, ADA, B, C, D, DAY, HOUR, LOG, audit, deleted, edited, embeds, field, flushRun, message, ok,
  pool, read, rigWith, seedLogsServer, sentTo, setModule, skip, snowflake, type Sent,
} from "./templates-logs-rig.ts";

const options = { skip, timeout: 300_000 };
const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
async function compile(modules: string[]) {
  const { files, problems } = await assembleTemplate(modules);
  assert.deepEqual(problems, []);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(page => page.id === "logs");
  assert.ok(page, checked.problems.join("\n"));
  return { files, checked, page };
}
const compiling: Partial<Record<"alone" | "together", ReturnType<typeof compile>>> = {};
const compiled = (mode: "alone" | "together" = "alone") => compiling[mode] ??= compile(mode === "alone" ? ["logs"] : ["moderation", "logs"]);

test("logs alone and with moderation check with no problems or warnings and fit the page budget", options, async () => {
  const { checked } = await compiled();
  const { checked: together } = await compiled("together");
  for (const found of [checked, together]) assert.deepEqual([found.problems, found.warnings], [[], []]);
  assert.equal(checked.manifest!.roles, undefined);
  assert.equal(checked.manifest!.moderation, undefined);
  const ui = checked.manifest!.ui!;
  assert.deepEqual(Object.keys(ui.data), ["logs_overview"]);
  assert.deepEqual(Object.keys(ui.methods).sort(), ["logs_post", "logs_settings"]);
  assert.ok(Object.keys(ui.data).length <= PAGE_BUDGET.data);
  assert.ok(Object.keys(ui.methods).length <= PAGE_BUDGET.methods);
  assert.deepEqual(pageBudgetProblems({ logs: ui }), []);
});

test("the compiled page has its fixed parts, one overview fetch and the two methods", options, async () => {
  const { page } = await compiled();
  assert.deepEqual([page.access, lit(page.title), page.refresh, page.order], ["guildAdmin", "Server log", "live", 12]);
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, { Page: 1, Text: 15, Section: 14, Button: 4, Field: 16, Form: 6, Switch: 5, Message: 4, List: 1, DiscordLink: 1 });
  assert.ok(!Object.hasOwn(parts, "Tabs"));
  assert.ok(!Object.hasOwn(parts, "Tab"));
  assert.deepEqual(page.data, [{ name: "logs_overview", args: {} }]);
  assert.deepEqual([...page.methods].sort(), ["logs_post", "logs_settings"]);
});

test("the page is one column in the ruling's order", options, async () => {
  const { page } = await compiled();
  const data = page.data.findIndex(fetch => fetch.name === "logs_overview");
  const overview = (key: string) => ({ data, path: [key] });
  const children = page.root.c!.filter(isPageNode);
  assert.deepEqual(children.map(node => [node.t, lit(node.p?.title) ?? lit(node.p?.tone) ?? lit(node.p?.label), node.p?.when]), [
    ["Text", "muted", undefined], ["DiscordLink", "Open the server log", overview("logChannel")],
    ["Section", "warning", overview("unset_line")], ["Section", "Needs fixing", overview("problems")],
    ["Section", "danger", overview("waiting_line")], ["Section", "Server log", overview("logChannel")],
    ["Section", "Messages", undefined], ["Section", "Joins and leaves", undefined],
    ["Section", "Roles and staff actions", undefined], ["Section", "Server changes", undefined],
    ["Section", "Stop logging", overview("logChannel")],
  ]);

  const fixing = children.find(node => lit(node.p?.title) === "Needs fixing")!;
  assert.deepEqual(fixing.p?.description, overview("problems_hint"));
  const row = fixing.c!.filter(isPageNode).find(node => node.t === "List")!.row!;
  assert.deepEqual(row.c!.filter(isPageNode).map(node => node.c), [[{ row: ["text"] }], [{ row: ["channel"] }], [{ row: ["steps"] }]]);
  const all = [...nodes(page.root)], forms = all.filter(node => node.t === "Form");
  const hasField = (form: PageNode, name: string) => form.c?.some(child => isPageNode(child) && child.t === "Field" && lit(child.p?.name) === name);
  const postForms = forms.filter(form => hasField(form, "post"));
  assert.deepEqual(postForms.map(form => {
    const args = form.p?.args;
    assert.ok(args && "args" in args);
    return [lit(args.args.group), hasField(form, "logs_keepText"), form.p?.when];
  }), [
    ["messages", true, overview("keep_shown")], ["messages", false, overview("keep_line")],
    ["joins", false, overview("joins_on")], ["roles", false, overview("logRoles")], ["server", false, overview("logServer")],
  ]);
  const joins = forms.filter(form => hasField(form, "logJoins"));
  assert.deepEqual(joins.map(form => form.p?.when), [overview("joins_on")]);
  assert.deepEqual(joins[0]!.c!.filter(isPageNode).map(node => lit(node.p?.name)), ["logJoins", "post", "logs_joinsChannel"]);
  const folds = all.filter(node => node.t === "Section" && lit(node.p?.fold) === true);
  assert.equal(folds.length, 4);
  for (const fold of folds) assert.deepEqual(fold.p?.when, overview("samples"));
});

test("compiled switches, joins choices, skipped channels and retention use the settings labels and bounds", options, async () => {
  const { page } = await compiled();
  const all = [...nodes(page.root)];
  const switches = all.filter(node => node.t === "Switch");
  const keys = ["logDeletes", "logEdits", "logJoins", "logRoles", "logServer"] as const;
  const data = page.data.findIndex(fetch => fetch.name === "logs_overview");
  assert.deepEqual(switches.map(node => {
    const args = node.p?.args;
    assert.ok(args && "args" in args);
    return [lit(args.args.key), lit(node.p?.label), node.p?.value];
  }), keys.map(key => [key, SETTINGS[key].label, { data, path: [key === "logJoins" ? "joins_on" : key] }]));
  const fields = (name: string) => all.filter(node => node.t === "Field" && lit(node.p?.name) === name);
  const joins = fields("logJoins");
  assert.equal(joins.length, 1);
  assert.equal(lit(joins[0]!.p?.label), "What to log");
  assert.deepEqual(lit(joins[0]!.p?.choices), (["new", "all"] as const).map(value => ({ label: SETTINGS.logJoins.choices[value], value })));
  assert.equal(fields("logs_logSkip").length, 2);
  for (const node of fields("logs_logSkip")) assert.equal(lit(node.p?.label), SETTINGS.logSkip.label);
  const keep = fields("logs_keepText");
  assert.equal(keep.length, 1);
  assert.deepEqual([lit(keep[0]!.p?.label), lit(keep[0]!.p?.min), lit(keep[0]!.p?.max)], [SETTINGS.keepText.label, SETTINGS.keepText.min, SETTINGS.keepText.max]);
});

test("the busy server overview gives every setting, destination and waiting line, with own channels only when set", options, async () => {
  const rig = await rigWith();
  try {
    await seedLogsServer(rig);
    const { samples, ...overview } = await read(rig);
    assert.deepEqual(overview, {
      waiting: 14, logChannel: LOG,
      logDeletes: true, logEdits: true, logRoles: true, logServer: true, logJoins: "new", logSkip: [B, C], keepText: 2 * HOUR,
      keep_shown: true, joins_on: true, messages_to: "own", joins_to: "log", roles_to: "log", server_to: "log", messagesChannel: A,
      waiting_line: PAGE.waiting(14, "20 minutes ago"),
      problems: [{ text: PAGE.problem("no_permission", "log-messages"), steps: PAGE.steps("no_permission"), channel: A }],
      problems_hint: PAGE.problemsHint.waiting,
    });
    assert.deepEqual(Object.keys(samples), ["messages", "joins", "roles", "server"]);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data.logs_overview!.output!, { ...overview, samples }), null);
    const run = rig.runs.at(-1)!;
    assert.ok(run.sql.every(sql => /^select\b/i.test(sql)), run.sql.join("\n"));
    assert.ok(!run.sql.some(sql => /select[^;]*\bdata\b[^;]*from logs_buffer/i.test(sql)), "no entry contents are read");
  } finally { rig.close(); }
});

async function pressAll(rig: TemplateRig, presses: ReplayPress[]) {
  const answers = [];
  for (const { method, args } of presses) {
    const run = await rig.pageAs("owner", "method", method, args);
    ok(run);
    answers.push(run.outcome.result);
  }
  return answers;
}

test("the busy replay names the viewer and its four presses give the page's done words", options, async () => {
  const rig = await TemplateRig.start([replay.module], pool);
  try {
    const { press } = await replay.seed(rig);
    const { samples } = await read(rig);
    assert.equal(field(samples.messages.embeds![0], "By"), `<@${IDS.ada}> Rowan`);
    assert.deepEqual(await pressAll(rig, press), [
      { done: PAGE.testSome(1, 2, PAGE.why("no_permission", "log-messages")) },
      { done: PAGE.off(PAGE.switched.logEdits!) },
      { done: PAGE.joinsSaved("all", false, true) },
      { done: PAGE.off(PAGE.switched.logJoins!) },
    ]);
  } finally { rig.close(); }
});

test("the moderation replay shows a roles problem with nothing waiting and gives three press results", options, async () => {
  const rig = await TemplateRig.start([moderation.module, ...moderation.modules], pool);
  try {
    const { press } = await moderation.seed(rig);
    const overview = await read(rig);
    assert.equal(overview.waiting, 0);
    assert.ok(!Object.hasOwn(overview, "waiting_line"));
    assert.equal(overview.keep_line, PAGE.keepModeration);
    assert.equal(overview.joins_on, false);
    assert.equal(overview.logServer, false);
    assert.equal(overview.rolesChannel, D);
    assert.deepEqual(overview.problems, [{ text: PAGE.problem("no_access", "log-roles"), steps: PAGE.steps("no_access"), channel: D }]);
    assert.equal(overview.problems_hint, PAGE.problemsHint.test);
    assert.deepEqual(await pressAll(rig, press), [
      { done: PAGE.joinsOn("new", true) },
      { done: PAGE.on(PAGE.switched.logServer!, true) },
      { done: PAGE.testSome(2, 3, PAGE.why("no_access", "log-roles")) },
    ]);
  } finally { rig.close(); }
});

test("the unset replay keeps the group's choices and starts logging with its one press", options, async () => {
  const rig = await TemplateRig.start([unset.module], pool);
  try {
    const { press } = await unset.seed(rig);
    const overview = await read(rig);
    assert.equal(overview.unset_line, PAGE.unsetOwn);
    assert.ok(!Object.hasOwn(overview, "logChannel"));
    assert.ok(!Object.hasOwn(overview, "waiting_line"));
    assert.equal(overview.messagesChannel, A);
    assert.deepEqual(overview.logSkip, [B, C]);
    assert.equal(overview.keepText, 2 * HOUR);
    assert.equal(press.length, 1);
    const { method, args } = press[0]!;
    const run = await rig.pageAs("owner", "method", method, args);
    ok(run);
    assert.deepEqual(run.outcome.result, { done: PAGE.logStarted });
  } finally { rig.close(); }
});

test("problems show whether or not entries wait, each with its channel, newest first, only for channels in use", options, async () => {
  const rig = await rigWith();
  try {
    const channels = { logChannel: LOG, messagesChannel: A };
    setModule(rig, "logs", { ...channels, logDeletes: false, logEdits: false });
    for (const [purpose, channel, kind] of [["log-joins", B, "no_access"], ["log", LOG, "invalid"], ["log-messages", A, "no_permission"]] as const) {
      rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'logs', ?, ?, 1, ?, 'Old refusal', ?)",
        IDS.guildA, purpose, channel, kind, Date.now());
    }
    const clear = await read(rig);
    assert.ok(!Object.hasOwn(clear, "problems"));
    assert.ok(!Object.hasOwn(clear, "problems_hint"));

    setModule(rig, "logs", channels);
    const messages = { text: PAGE.problem("no_permission", "log-messages"), steps: PAGE.steps("no_permission"), channel: A };
    const quiet = await read(rig);
    assert.equal(quiet.waiting, 0);
    assert.ok(!Object.hasOwn(quiet, "waiting_line"));
    assert.deepEqual(quiet.problems, [messages]);
    assert.equal(quiet.problems_hint, PAGE.problemsHint.test);

    const id = snowflake();
    ok(await message(rig, "There's a spot on the team.", { id }));
    ok(await deleted(rig, [id]));
    ok(await audit(rig, { action: "channelCreate", target: C, changes: [{ key: "name", new: "game-night" }] }));
    rig.exec("update logs_buffer set at = ? where guild_id = ?", Date.now() - 90_000, IDS.guildA);
    const waiting = await read(rig);
    assert.equal(waiting.waiting_line, PAGE.waiting(2, "1 minute ago"));
    assert.deepEqual(waiting.problems, [messages]);
    assert.equal(waiting.problems_hint, PAGE.problemsHint.waiting);

    rig.refuse.set(A, "Missing Permissions (50013)");
    rig.refuse.set(LOG, "Missing Access (50001)");
    await flushRun(rig);
    // Give the two refusals distinct times, with messages newest.
    rig.exec("update core_problems set at = ? where guild = ? and module = 'logs' and purpose = 'log'", Date.now() - 60_000, IDS.guildA);
    const serverLog = { text: PAGE.problem("no_access", "log"), steps: PAGE.steps("no_access"), channel: LOG };
    assert.deepEqual((await read(rig)).problems, [messages, serverLog]);
  } finally { rig.close(); }
});

test("problem lines are logs' own words by kind and place, never Discord's or the host's text", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, joinsChannel: B, rolesChannel: C, serverChannel: D });
    const rows = [["log", LOG, "no_permission"], ["log-messages", A, "no_access"], ["log-joins", B, "gone"], ["log-roles", C, "not_added"], ["log-server", D, "something_new"]] as const;
    rows.forEach(([purpose, channel, kind], i) => rig.exec(
      "insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'logs', ?, ?, 1, ?, ?, ?)",
      IDS.guildA, purpose, channel, kind, `Missing Permissions (50013) in <#${channel}> for <@${IDS.ada}>`, Date.now() - i * 1000));
    const { problems, problems_hint } = await read(rig);
    assert.deepEqual(problems, rows.map(([purpose, channel, kind]) => ({ text: PAGE.problem(kind, purpose), steps: PAGE.steps(kind), channel })));
    assert.equal(problems_hint, PAGE.problemsHint.test);
    const json = JSON.stringify(problems);
    for (const host of ["Missing Permissions", "50013", "<#", "<@"]) assert.ok(!json.includes(host), host);
  } finally { rig.close(); }
});

test("waiting is shown only past a minute with a log set, and no log omits logChannel and gives the unset words", options, async () => {
  const rig = await rigWith();
  try {
    await seedLogsServer(rig);
    rig.exec("update logs_buffer set at = ?", Date.now() - 30_000);
    const recent = await read(rig);
    assert.equal(recent.waiting_line, undefined);
    assert.equal(recent.problems_hint, PAGE.problemsHint.test);
    rig.exec("update logs_buffer set at = ?", Date.now() - 90_000);
    assert.equal((await read(rig)).waiting_line, PAGE.waiting(14, "1 minute ago"));
    setModule(rig, "logs", { messagesChannel: A });
    const unset = await read(rig);
    assert.equal(unset.unset_line, PAGE.unsetOwn);
    assert.equal(unset.waiting, 14);
    assert.ok(!Object.hasOwn(unset, "logChannel"));
    assert.ok(!Object.hasOwn(unset, "waiting_line"));
    assert.ok(!Object.hasOwn(unset, "problems"));
    assert.ok(!Object.hasOwn(unset, "problems_hint"));
  } finally { rig.close(); }
});

test("the unset notice mentions own channels only for groups that are on", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", {});
    assert.equal((await read(rig)).unset_line, PAGE.unset);
    setModule(rig, "logs", { joinsChannel: B, logJoins: "off" });
    assert.equal((await read(rig)).unset_line, PAGE.unset);
    setModule(rig, "logs", { joinsChannel: B, logJoins: "new" });
    assert.equal((await read(rig)).unset_line, PAGE.unsetOwn);
  } finally { rig.close(); }
});

test("every saved switch, joins choice and own channel is read back, with cleared channel fields omitted", options, async () => {
  const rig = await rigWith();
  try {
    const channels = [A, B, C, IDS.spam];
    setModule(rig, "logs", {
      logChannel: LOG, logDeletes: false, logEdits: false, logRoles: false, logServer: false, logJoins: "all",
      logSkip: [IDS.general], keepText: SETTINGS.keepText.max,
      ...Object.fromEntries(GROUPS.map((group, i) => [GROUP_CHANNEL[group], channels[i]])),
    });
    const overview = await read(rig);
    assert.deepEqual([overview.logDeletes, overview.logEdits, overview.logRoles, overview.logServer, overview.logJoins, overview.logSkip, overview.keepText],
      [false, false, false, false, "all", [IDS.general], SETTINGS.keepText.max]);
    for (const [i, group] of GROUPS.entries()) {
      assert.equal(overview[`${group}_to`], "own");
      assert.equal(overview[GROUP_CHANNEL[group]], channels[i]);
    }
    setModule(rig, "logs", { logChannel: LOG });
    const cleared = await read(rig);
    for (const group of GROUPS) {
      assert.equal(cleared[`${group}_to`], "log");
      assert.ok(!Object.hasOwn(cleared, GROUP_CHANNEL[group]));
    }
  } finally { rig.close(); }
});

test("the seed supports no log and nothing waiting, and moderation replaces retention editing with its own line", options, async () => {
  for (const mode of ["unset", "quiet", "moderation"] as const) {
    const rig = await rigWith(mode === "moderation" ? ["moderation", "logs"] : ["logs"]);
    try {
      await seedLogsServer(rig, { noLog: mode === "unset", waiting: false, moderation: mode === "moderation" });
      const overview = await read(rig);
      assert.equal(overview.waiting, 0);
      assert.ok(!Object.hasOwn(overview, "waiting_line"));
      assert.equal(overview.unset_line, mode === "unset" ? PAGE.unsetOwn : undefined);
      assert.equal(overview.logChannel, mode === "unset" ? undefined : LOG);
      assert.equal(overview.keep_shown, mode !== "moderation");
      assert.equal(overview.keep_line, mode === "moderation" ? PAGE.keepModeration : undefined);
      assert.equal(overview.keepText, mode === "moderation" ? SETTINGS.keepText.default : 2 * HOUR);

      setModule(rig, "logs", { logChannel: LOG, logDeletes: false, logEdits: false, logJoins: "off" });
      const off = await read(rig);
      assert.equal(off.keep_shown, false);
      assert.ok(!Object.hasOwn(off, "keep_line"));
      assert.equal(off.joins_on, false);
    } finally { rig.close(); }
  }
});

test("samples have the real entries' titles, colours, fields and inline flags, with the viewer and sample words", options, async () => {
  const rig = await rigWith();
  try {
    const gone = snowflake(), changed = snowflake();
    ok(await message(rig, PAGE.sample.deleted, { id: gone, user: ADA }));
    ok(await deleted(rig, [gone]));
    ok(await message(rig, PAGE.sample.before, { id: changed, user: ADA }));
    ok(await edited(rig, changed, PAGE.sample.after));
    ok(await rig.member("join", { user: { id: snowflake(2 * DAY), name: "Ada" } }));
    ok(await audit(rig, { action: "memberRoleUpdate", target: ADA.id, changes: [{ key: "$add", new: [{ id: IDS.roleA, name: PAGE.sample.role }] }] }));
    ok(await audit(rig, { action: "memberUpdate", target: ADA.id, reason: PAGE.sample.reason, changes: [{ key: "communication_disabled_until", new: new Date(Date.now() + HOUR).toISOString() }] }));
    ok(await audit(rig, { action: "channelCreate", target: A, changes: [{ key: "name", new: PAGE.sample.channelName }] }));
    const posted = embeds(sentTo(await flushRun(rig), LOG));
    assert.equal(posted.length, 6);
    const shape = (entries: NonNullable<Sent["embeds"]>) => entries.map(embed => ({
      title: embed.title, color: embed.color, fields: (embed.fields ?? []).map(({ name, inline }) => ({ name, inline })),
    }));
    for (const who of ["owner", "manager"] as const) {
      const { samples } = await read(rig, {}, who);
      const viewer = `<@${who === "owner" ? IDS.ada : IDS.bo}>`;
      for (const [group, start, count] of [["messages", 0, 2], ["joins", 2, 1], ["roles", 3, 2], ["server", 5, 1]] as const) {
        assert.equal(samples[group].embeds?.length, count);
        assert.deepEqual(shape(samples[group].embeds!), shape(posted.slice(start, start + count)), group);
        for (const embed of samples[group].embeds!) assert.ok(JSON.stringify(embed).includes(viewer), group);
      }
      for (const embed of samples.messages.embeds!) assert.equal(field(embed, "In"), PAGE.sample.channel);
      assert.ok(samples.messages.embeds![0]!.description?.includes(PAGE.sample.deleted));
      const footer = samples.messages.embeds![0]!.footer?.text;
      const id = footer?.match(/\b\d{15,21}\b/)?.[0];
      assert.ok(id);
      assert.equal(footer, WORDS.messageId(id));
      assert.ok(field(samples.messages.embeds![1], "Before").includes(PAGE.sample.before));
      assert.ok(field(samples.messages.embeds![1], "After").includes(PAGE.sample.after));
      const roles = samples.roles.embeds!;
      for (const { description } of roles) {
        assert.ok(description && description.includes(PAGE.sample.member));
        assert.equal(description.split(viewer).length - 1, 1);
      }
      assert.equal(roles[0]!.description, WORDS.gave(viewer, PAGE.sample.member, PAGE.sample.role));
      assert.equal(roles[1]!.description, WORDS.staffAction(PAGE.sample.member, viewer, PAGE.sample.reason));
      assert.equal(samples.server.embeds![0]!.description, WORDS.server(PAGE.sample.channelName, viewer));
    }
    const odd = await read(rig, {}, "owner", { user: { id: "preview-ada", name: "Ada" }, preview: true });
    assert.deepEqual(Object.values(odd.samples).map(sample => sample.embeds!.length), [2, 1, 2, 1]);
    assert.match(field(odd.samples.messages.embeds![0], "By"), /^<@\d+> Ada$/);
  } finally { rig.close(); }
});

test("samples strip control, bidi and zero-width characters from the viewer's name", options, async () => {
  const rig = await rigWith();
  try {
    const name = "\u0085A\u061cd\u200ba\u2060\ufeff\u202e\u0007";
    const { samples } = await read(rig, {}, "owner", { user: { id: IDS.ada, name } });
    assert.equal(field(samples.messages.embeds![0], "By"), `<@${IDS.ada}> Ada`);
    assert.ok(samples.joins.embeds![0]!.description?.includes("Ada ·"));
    assert.doesNotMatch(JSON.stringify(samples), /[\u0085\u061c\u200b\u2060\ufeff\u202e]|\\u0007/);
  } finally { rig.close(); }
});

test("owner and manager overviews never contain a real deleted message or staff reason, buffered or posted", options, async () => {
  const rig = await rigWith();
  try {
    const text = "PRIVATE-DELETED-cedar-58291", reason = "PRIVATE-REASON-orchid-73924", id = snowflake();
    ok(await message(rig, text, { id }));
    ok(await deleted(rig, [id]));
    ok(await audit(rig, { action: "ban", target: IDS.cy, reason }));
    const buffered = JSON.stringify(rig.query("select data from logs_buffer"));
    for (const secret of [text, reason]) assert.ok(buffered.includes(secret));
    for (const stage of ["buffered", "posted"]) {
      if (stage === "posted") {
        const posted = JSON.stringify(sentTo(await flushRun(rig), LOG));
        for (const secret of [text, reason]) assert.ok(posted.includes(secret));
      }
      for (const who of ["owner", "manager"] as const) {
        const json = JSON.stringify(await read(rig, {}, who));
        for (const secret of [text, reason]) assert.ok(!json.includes(secret), `${who}, ${stage}`);
      }
    }
  } finally { rig.close(); }
});

test("members get no pruned page; managers and owners retain the fetch and both methods and can preview it", options, async () => {
  const { checked, page } = await compiled();
  const ui = checked.manifest!.ui!;
  const access: PageItemAccess = {
    data: Object.fromEntries(Object.entries(ui.data).map(([name, spec]) => [name, spec.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([name, spec]) => [name, spec.access])),
  };
  assert.equal(prunePage(page, "member", access), null);
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const tree = prunePage(page, viewer, access);
    assert.ok(tree);
    assert.deepEqual([tree.data, tree.methods], [page.data, page.methods]);
  }
  const rig = await rigWith();
  try {
    for (const who of ["owner", "manager"] as const) {
      const overview = await read(rig, {}, who, { preview: true });
      assert.equal(typeof overview.waiting, "number");
      assert.equal(overview.logChannel, LOG);
    }
    const member = await rig.pageAs("member", "data", "logs_overview", {}, { preview: true });
    assert.equal(member.outcome.reason, "request");
    assert.deepEqual([member.sql, member.calls, member.actions], [[], [], []]);
  } finally { rig.close(); }
});

const emptyOverview = {
  waiting: 0, unset_line: PAGE.unset,
  logDeletes: SETTINGS.logDeletes.default, logEdits: SETTINGS.logEdits.default, logRoles: SETTINGS.logRoles.default, logServer: SETTINGS.logServer.default,
  logJoins: SETTINGS.logJoins.default, logSkip: [], keepText: SETTINGS.keepText.default, keep_shown: true, joins_on: true,
  messages_to: "log", joins_to: "log", roles_to: "log", server_to: "log",
};

test("before tables exist the overview returns its schema-valid empty after one read and no Discord calls", options, async () => {
  const rig = await TemplateRig.start(["logs"], pool);
  try {
    const run = await rig.pageAs("owner", "data", "logs_overview");
    ok(run);
    assert.deepEqual(run.outcome.result, emptyOverview);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data.logs_overview!.output!, run.outcome.result), null);
    assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
  } finally { rig.close(); }
});

test("a new server's page shows every setting at its default", options, async () => {
  const optional = new Set(["logChannel", "waiting_line", "problems", "problems_hint", "keep_line", "samples", "messagesChannel", "joinsChannel", "rolesChannel", "serverChannel"]);
  for (const mode of ["alone", "together"] as const) {
    const { files, page } = await compiled(mode);
    const rig = await TemplateRig.start(files, pool);
    try {
      const answer = await read(rig);
      assert.deepEqual(answer, emptyOverview);
      for (const node of nodes(page.root)) {
        const values = Object.values(node.p ?? {}).flatMap(prop => "args" in prop ? Object.values(prop.args) : [prop]);
        for (const child of node.c ?? []) if (!isPageNode(child)) values.push(child);
        for (const value of values) {
          if (!("data" in value) || page.data[value.data]?.name !== "logs_overview") continue;
          const [key] = value.path;
          assert.ok(typeof key === "string" && (Object.hasOwn(answer, key) || optional.has(key)), `${mode}: missing ${value.path.join(".")} on ${node.t}`);
        }
      }
    } finally { rig.close(); }
  }
});
