// The logs dashboard's compiled parts, settings, samples and private data boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, prunePage, type PageNode, type PageProp, type PageItemAccess } from "../src/shared/pages/tree.ts";
import { checkBotClean, IDS, PAGE_BUDGET, pageBudgetProblems, TemplateRig } from "./template-harness.ts";
import replay from "./page-replay-seeds/logs.ts";
import { PAGE } from "../templates/lib/logs/copy.ts";
import { SETTINGS } from "../templates/lib/logs/settings.ts";
import { GROUPS, GROUP_CHANNEL } from "../templates/lib/logs/entries.ts";
import {
  A, ADA, B, C, DAY, HOUR, LOG, audit, deleted, edited, embeds, field, flushRun, message, ok,
  pool, read, rigWith, seedLogsServer, sentTo, setModule, skip, snowflake, type Sent,
} from "./templates-logs-rig.ts";

const options = { skip, timeout: 300_000 };
const lit = (prop: PageProp | undefined): unknown => prop && "lit" in prop ? prop.lit : undefined;
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
async function compile() {
  const { files, problems } = await assembleTemplate(["logs"]);
  assert.deepEqual(problems, []);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(page => page.id === "logs");
  assert.ok(page, checked.problems.join("\n"));
  return { checked, page };
}
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();

test("logs alone and with moderation check with no problems or warnings and fit the page budget", options, async () => {
  const { checked } = await compiled();
  const { files, problems } = await assembleTemplate(["moderation", "logs"]);
  assert.deepEqual(problems, []);
  const together = await checkBotClean(files, { pool });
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
  assert.deepEqual(parts, { Page: 1, Text: 16, Section: 13, Button: 4, Field: 16, Tabs: 1, Tab: 2, Switch: 4, Form: 6, Message: 4 });
  assert.equal(Object.values(parts).reduce((sum, count) => sum + count, 0), 67);
  assert.deepEqual(page.data, [{ name: "logs_overview", args: {} }]);
  assert.deepEqual([...page.methods].sort(), ["logs_post", "logs_settings"]);
});

test("compiled switches, joins choices, skipped channels and retention use the settings labels and bounds", options, async () => {
  const { page } = await compiled();
  const all = [...nodes(page.root)];
  const switches = all.filter(node => node.t === "Switch");
  assert.equal(switches.length, 4);
  for (const node of switches) {
    const args = node.p?.args;
    assert.ok(args && "args" in args);
    const key = lit(args.args.key) as "logDeletes" | "logEdits" | "logRoles" | "logServer";
    assert.equal(lit(node.p?.label), SETTINGS[key].label);
  }
  const fields = (name: string) => all.filter(node => node.t === "Field" && lit(node.p?.name) === name);
  const joins = fields("logJoins");
  assert.equal(joins.length, 1);
  assert.equal(lit(joins[0]!.p?.label), SETTINGS.logJoins.label);
  assert.deepEqual(lit(joins[0]!.p?.choices), Object.entries(SETTINGS.logJoins.choices).map(([value, label]) => ({ label, value })));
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
      ready: true, waiting: 14, logChannel: LOG,
      logDeletes: true, logEdits: true, logRoles: true, logServer: true, logJoins: "new", logSkip: [B, C], keepText: 2 * HOUR,
      keep_shown: true, messages_to: "own", joins_to: "log", roles_to: "log", server_to: "log", messagesChannel: A,
      waiting_line: PAGE.waiting(14, "20 minutes ago"),
      problem_line: PAGE.why("no_permission", "log-messages"),
    });
    assert.deepEqual(Object.keys(samples), ["messages", "joins", "roles", "server"]);
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data.logs_overview!.output!, { ...overview, samples }), null);
    const run = rig.runs.at(-1)!;
    assert.ok(run.sql.every(sql => /^select\b/i.test(sql)), run.sql.join("\n"));
    assert.ok(!run.sql.some(sql => /select[^;]*\bdata\b[^;]*from logs_buffer/i.test(sql)), "no entry contents are read");
  } finally { rig.close(); }
});

test("the replay seed's three presses give the page's done words", options, async () => {
  const rig = await TemplateRig.start([replay.module], pool);
  try {
    const { press } = await replay.seed(rig);
    const answers = [];
    for (const { method, args } of press) {
      const run = await rig.pageAs("owner", "method", method, args);
      ok(run);
      answers.push(run.outcome.result);
    }
    assert.deepEqual(answers, [
      { done: PAGE.testSome(1, 2, PAGE.why("no_permission", "log-messages")) },
      { done: PAGE.off(PAGE.switched.logEdits!) },
      { done: PAGE.saved("joins", false) },
    ]);
  } finally { rig.close(); }
});

test("stuck entries show only current log channel problems, newest first", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
    const id = snowflake();
    ok(await message(rig, "There's a spot on the team.", { id }));
    ok(await deleted(rig, [id]));
    ok(await audit(rig, { action: "channelCreate", target: C, changes: [{ key: "name", new: "game-night" }] }));
    rig.exec("update logs_buffer set at = ? where guild_id = ?", Date.now() - 90_000, IDS.guildA);
    const waiting = await read(rig);
    assert.equal(waiting.waiting_line, PAGE.waiting(2, "1 minute ago"));
    assert.ok(!Object.hasOwn(waiting, "problem_line"));
    assert.deepEqual(rig.runs.at(-1)!.calls, []);

    for (const [purpose, channel, kind] of [["log-joins", B, "no_access"], ["log-messages", A, "invalid"]] as const) {
      rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'logs', ?, ?, 1, ?, 'Old refusal', ?)",
        IDS.guildA, purpose, channel, kind, Date.now());
    }
    assert.ok(!Object.hasOwn(await read(rig), "problem_line"));

    rig.refuse.set(A, "Missing Permissions (50013)");
    rig.refuse.set(LOG, "Missing Access (50001)");
    await flushRun(rig);
    // Give the two refusals distinct times, with messages newest.
    rig.exec("update core_problems set at = ? where guild = ? and module = 'logs' and purpose = 'log'", Date.now() - 60_000, IDS.guildA);
    assert.equal((await read(rig)).problem_line, [PAGE.why("no_permission", "log-messages"), PAGE.why("no_access", "log")].join(" "));
    assert.deepEqual(rig.runs.at(-1)!.calls, [], "core.problems names no channel, so it reads none");
  } finally { rig.close(); }
});

test("waiting is shown only past a minute with a log set, and no log omits logChannel and gives the unset words", options, async () => {
  const rig = await rigWith();
  try {
    await seedLogsServer(rig);
    rig.exec("update logs_buffer set at = ?", Date.now() - 30_000);
    assert.equal((await read(rig)).waiting_line, undefined);
    rig.exec("update logs_buffer set at = ?", Date.now() - 90_000);
    assert.equal((await read(rig)).waiting_line, PAGE.waiting(14, "1 minute ago"));
    setModule(rig, "logs", { messagesChannel: A });
    const unset = await read(rig);
    assert.equal(unset.unset_line, PAGE.unset);
    assert.equal(unset.waiting, 14);
    assert.ok(!Object.hasOwn(unset, "logChannel"));
    assert.ok(!Object.hasOwn(unset, "waiting_line"));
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
      assert.equal(overview.unset_line, mode === "unset" ? PAGE.unset : undefined);
      assert.equal(overview.logChannel, mode === "unset" ? undefined : LOG);
      assert.equal(overview.keep_shown, mode !== "moderation");
      assert.equal(overview.keep_line, mode === "moderation" ? PAGE.keepModeration : undefined);
      assert.equal(overview.keepText, mode === "moderation" ? SETTINGS.keepText.default : 2 * HOUR);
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
      for (const [group, start, count] of [["messages", 0, 2], ["joins", 2, 1], ["roles", 3, 2], ["server", 5, 1]] as const) {
        assert.equal(samples[group].embeds?.length, count);
        assert.deepEqual(shape(samples[group].embeds!), shape(posted.slice(start, start + count)), group);
        for (const embed of samples[group].embeds!) assert.ok(JSON.stringify(embed).includes(`<@${who === "owner" ? IDS.ada : IDS.bo}>`), group);
      }
      for (const embed of samples.messages.embeds!) assert.equal(field(embed, "In"), PAGE.sample.channel);
      assert.ok(samples.messages.embeds![0]!.description?.includes(PAGE.sample.deleted));
      assert.ok(field(samples.messages.embeds![1], "Before").includes(PAGE.sample.before));
      assert.ok(field(samples.messages.embeds![1], "After").includes(PAGE.sample.after));
      assert.ok(samples.roles.embeds![0]!.description?.includes(PAGE.sample.role));
      assert.ok(samples.roles.embeds![1]!.description?.includes(PAGE.sample.reason));
      assert.ok(samples.server.embeds![0]!.description?.includes(PAGE.sample.channelName));
    }
    const odd = await read(rig, {}, "owner", { user: { id: "preview-ada", name: "Ada" }, preview: true });
    assert.deepEqual(Object.values(odd.samples).map(sample => sample.embeds!.length), [2, 1, 2, 1]);
    assert.match(field(odd.samples.messages.embeds![0], "By"), /^<@\d+> Ada$/);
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
    for (const who of ["owner", "manager"] as const) assert.equal((await read(rig, {}, who, { preview: true })).ready, true);
    const member = await rig.pageAs("member", "data", "logs_overview", {}, { preview: true });
    assert.equal(member.outcome.reason, "request");
    assert.deepEqual([member.sql, member.calls, member.actions], [[], [], []]);
  } finally { rig.close(); }
});

test("before tables exist the overview returns its schema-valid empty after one read and no Discord calls", options, async () => {
  const rig = await TemplateRig.start(["logs"], pool);
  try {
    const run = await rig.pageAs("owner", "data", "logs_overview");
    ok(run);
    assert.deepEqual(run.outcome.result, { ready: false, waiting: 0 });
    assert.equal(jsonValueProblem(rig.version.manifest.ui!.data.logs_overview!.output!, run.outcome.result), null);
    assert.deepEqual([run.sql, run.calls], [["select module, count from core_migrations"], []]);
  } finally { rig.close(); }
});
