import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, PAGE_LIMITS, prunePage, resolveValue, type PageNode, type PageProp } from "../src/shared/pages/tree.ts";
import { checkBotClean, components, IDS, PAGE_BUDGET, TemplateRig, textOf } from "./template-harness.ts";
import { DAY, G, MEMBER, MODERATOR, appRow, doneOf, ok, pageAs, pool, read, skip, sweep, type Args, type Row } from "./templates-applications-rig.ts";
import { seedApplications, longAnswer } from "./page-replay-seeds/applications.ts";
import { COPY, PAGE, inWords } from "../templates/lib/applications/copy.ts";
import { dashboardUi } from "../templates/lib/applications/dashboard.ts";
import { PRESET_NAMES, type Question } from "../templates/lib/applications/positions.ts";
import { SETTINGS } from "../templates/lib/applications/settings.ts";
import type { Note } from "../templates/lib/applications/store.ts";
import { fillTemplate } from "../templates/lib/core/text.ts";

const options = { skip, timeout: 300_000 };
let opened: TemplateRig | undefined;
test.after(() => opened?.close());
const getBoard = async () => {
  const rig = await TemplateRig.start(["applications"], pool);
  opened = rig;
  return { rig, seed: await seedApplications(rig) };
};
let building: ReturnType<typeof getBoard> | undefined;
const board = () => building ??= getBoard();

const compile = async () => {
  const { files } = await assembleTemplate(["applications"]);
  const checked = await checkBotClean(files, { pool });
  const page = checked.pages?.find(p => p.id === "applications");
  assert.ok(page, checked.problems.join("\n"));
  return { checked, page };
};
let compiling: ReturnType<typeof compile> | undefined;
const compiled = () => compiling ??= compile();
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}
const lit = (p?: PageProp) => p && "lit" in p ? p.lit : undefined;

test("Applications checks clean alone and with tickets, moderation and leveling", options, async () => {
  const { checked } = await compiled();
  const { files } = await assembleTemplate(["tickets", "moderation", "leveling", "applications"]);
  const together = await checkBotClean(files, { pool });
  for (const bot of [checked, together]) assert.deepEqual([bot.problems, bot.warnings], [[], []]);
});

test("Compiled parts, fetches, permissions, manifest flags and window targets", options, async () => {
  const { checked, page } = await compiled(), ui = checked.manifest!.ui!;
  const parts: Record<string, number> = {};
  for (const node of nodes(page.root)) parts[node.t] = (parts[node.t] ?? 0) + 1;
  assert.deepEqual(parts, {
    Page: 1, Section: 33, Stat: 4, Text: 82, List: 8, Button: 19, Tabs: 1, Tab: 4, Switch: 4,
    Table: 1, Person: 3, Tag: 5, Field: 45, Form: 7, Message: 2, Window: 2, DiscordLink: 4
  });
  const count = Object.values(parts).reduce((a, b) => a + b, 0), bytes = Buffer.byteLength(JSON.stringify(page));
  console.log({ applicationsPage: { nodes: count, bytes, fetches: page.data.length, methods: page.methods.length } });
  assert.ok(count < PAGE_LIMITS.nodes && bytes < PAGE_LIMITS.treeBytes);
  assert.deepEqual(page.data.map(f => f.name.replace("applications_", "")), ["overview", "list", "list", "setup", "setup", "setup", "app", "app", "app", "setup"]);
  assert.deepEqual([...page.methods].sort(), ["decide", "position", "reorder", "review", "settings"].map(n => "applications_" + n));
  assert.deepEqual([Object.keys(ui.data).length, Object.keys(ui.methods).length], [PAGE_BUDGET.data, PAGE_BUDGET.methods]);
  for (const entry of [...Object.values(dashboardUi.data!), ...Object.values(dashboardUi.methods!)]) assert.deepEqual(entry.needs, ["manageServer"]);
  assert.deepEqual(Object.entries(checked.manifest!).filter(([, v]) => v === true).map(([k]) => k).sort(), ["channels", "history", "mentionRoles", "roles"]);
  assert.equal(checked.manifest!.messageEvents ?? "all", "all");
  const access = {
    data: Object.fromEntries(Object.entries(ui.data).map(([k, v]) => [k, v.access])),
    methods: Object.fromEntries(Object.entries(ui.methods).map(([k, v]) => [k, v.access]))
  };
  assert.equal(prunePage(page, "member", access), null);
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const pruned = prunePage(page, viewer, access);
    assert.ok(pruned);
    assert.deepEqual([pruned.data, pruned.methods], [page.data, page.methods]);
    const all = [...nodes(pruned.root)];
    const windows = all.filter(n => n.t === "Window" && n.row).map(n => lit(n.p?.id));
    const opens = all.filter(n => n.t === "List" && n.p?.opens).map(n => lit(n.p?.opens));
    assert.deepEqual(opens, ["app", "app", "position"]);
    for (const id of opens) assert.ok(windows.includes(id));
    const top = pruned.root.c!.filter(isPageNode);
    const problems = top.findIndex(n => n.t === "List" && JSON.stringify(n.p?.of).includes('"problems"'));
    assert.ok(problems >= 0 && problems < top.findIndex(n => n.t === "Tabs"));
    assert.ok([...nodes(top[problems]!)].some(n => lit(n.p?.format) === "channel"));
  }
});

test("Each data handler returns its schema-valid empty before the first event", options, async () => {
  const rig = await TemplateRig.start(["applications"], pool);
  try {
    for (const [name, args] of Object.entries({ overview: {}, list: { view: "waiting" }, app: { app: 1 }, setup: {} })) {
      const run = await pageAs(rig, "owner", "data", name, args);
      assert.equal(run.outcome.ok, true, run.outcome.error);
      assert.deepEqual(run.outcome.result, dashboardUi.data![name]!.empty);
      assert.equal(jsonValueProblem(rig.version.manifest.ui!.data["applications_" + name]!.output!, run.outcome.result), null);
      assert.deepEqual(run.calls, []);
    }
  } finally { rig.close(); }
});

test("A new server's page shows the code's defaults, as the handlers answer once the tables are there", options, async () => {
  const empty = dashboardUi.data!;
  const { overview, list, setup } = { overview: empty.overview!.empty, list: empty.list!.empty, setup: empty.setup!.empty } as Record<string, Row>;
  // Staff, open; settings at their defaults (AI notes on, durations filled); the next step said.
  assert.deepEqual(setup.positions.map((p: Row) => [p.id, p.open]), [["staff", true]]);
  assert.deepEqual([setup.settings.aiNotes, setup.settings.remindAfter, setup.settings.panelTitle, setup.presets.length], [true, 3 * DAY, SETTINGS.panelTitle.default, Object.keys(PRESET_NAMES).length]);
  assert.equal(setup.position.name, "Staff");
  assert.deepEqual([setup.panel_line, overview.no_panel_line, overview.help_line, setup.general_line], [PAGE.panelLine(0), PAGE.noPanel, PAGE.help(), PAGE.general()]);
  const rig = await TemplateRig.start(["applications"], pool);
  try {
    // A member's /apply status brings the tables up and writes nothing.
    ok(await rig.command("apply status"));
    assert.equal(rig.query("select name from sqlite_master where name = 'applications_positions'").length, 1);
    assert.equal(rig.query("select * from applications_positions").length, 0);
    const live = async (name: string, args: Args = {}) => {
      const run = await pageAs(rig, "owner", "data", name, args);
      assert.equal(run.outcome.ok, true, run.outcome.error);
      return run.outcome.result as Row;
    };
    // The bot's command names aren't known before its tables are.
    assert.deepEqual({ ...await live("overview"), help_line: PAGE.help() }, overview);
    for (const view of ["waiting", "history"]) assert.deepEqual(await live("list", { view }), list);
    const { position, questions, panel, welcome, ...tabs } = setup;
    assert.deepEqual({ ...await live("setup"), general_line: PAGE.general() }, tabs);
    assert.deepEqual(await live("setup", { position: "staff" }), { position, questions });
    assert.deepEqual(await live("setup", { part: "panel" }), { panel });
    assert.equal(welcome, fillTemplate(SETTINGS.announceText.default, { user: PAGE.newMember, name: PAGE.newMember, position: "Staff" }));
    for (const channel of [IDS.general, IDS.levels]) ok(await rig.command("apply post-panel", {}, { channel }));
    assert.equal((await live("setup")).panel_line, PAGE.panelLine(2));
  } finally { rig.close(); }
});

const title = (r: Row) => `${r.emoji} ${r.position_name}`.trim();
const open = (r: Row) => ["waiting", "interview"].includes(r.status);
const rounded = (ms: number) => {
  const unit = ms >= DAY ? DAY : ms >= 3_600_000 ? 3_600_000 : 60_000;
  return Math.max(1, Math.floor(ms / unit)) * unit;
};
const median = (rows: Row[]) => {
  const times = rows.map(r => r.decided_at - r.sent_at).sort((a, b) => a - b);
  return times.length ? (times[Math.floor((times.length - 1) / 2)]! + times[Math.floor(times.length / 2)]!) / 2 : undefined;
};
const allApps = (rig: TemplateRig) => rig.query<Row>("select * from applications_apps where guild_id = ? order by sent_at desc, number desc", G);

test("Overview counts decisions, waiting times, subscribers, missing cards and both problems", options, async () => {
  const { rig } = await board(), apps = allApps(rig), now = Date.now();
  const ov = await read(rig, "overview"), waiting = apps.filter(open);
  const recent = apps.filter(r => ["accepted", "denied"].includes(r.status) && r.decided_at >= now - 30 * DAY);
  assert.deepEqual([ov.waiting, ov.waiting_hint, ov.oldest_hint, ov.no_cards, ov.no_cards_line, ov.pinged, ov.ping_hint, ov.help_line, ov.decide_hint],
    [15, PAGE.inInterview(1), PAGE.pastReminder, 2, PAGE.noCards(2, false), true, PAGE.pingHint(10), PAGE.help("records"), PAGE.usualTime]);
  assert.equal((await read(rig, "overview", {}, "manager")).pinged, true);
  assert.equal((await read(rig, "overview", {}, "editor")).pinged, false);
  assert.equal(ov.accepted, recent.filter(r => r.status === "accepted").length);
  assert.equal(ov.denied_hint, PAGE.denied(recent.filter(r => r.status === "denied").length));
  assert.equal(ov.decide_ms, rounded(median(recent)!));
  const oldest = (rows: Row[]) => Math.min(...rows.filter(r => r.status === "waiting").map(r => r.sent_at));
  // Waiting times are rounded down to whole days, hours or minutes.
  const elapsed = (ms: number, at: number) => assert.ok([rounded(now - at), rounded(Date.now() - at)].includes(ms), `${ms} for ${now - at}`);
  elapsed(ov.oldest_ms, oldest(waiting));
  assert.equal(waiting.filter(r => r.status === "waiting" && now - r.sent_at > 3 * DAY).length, 3);
  assert.equal(ov.many_positions, true);
  assert.deepEqual(ov.positions.map((p: Row) => p.id), ["staff", "p-helper", "p-event-host", "p-partnership"]);
  for (const p of ov.positions) {
    const rows = apps.filter(r => r.position_id === p.id), decisions = recent.filter(r => r.position_id === p.id);
    const typical = median(decisions);
    assert.deepEqual([p.title, p.waiting, p.accepted, p.decide_ms], [title(rows[0]!), rows.filter(open).length, decisions.filter(r => r.status === "accepted").length, typical === undefined ? undefined : rounded(typical)]);
    if (Number.isFinite(oldest(rows))) elapsed(p.oldest_ms, oldest(rows)); else assert.equal(p.oldest_ms, undefined);
  }
  const problems = rig.query<Row>("select purpose,at from core_problems where guild=? and module='applications' order by at desc", G);
  assert.deepEqual(ov.problems.map((p: Row) => [p.id, p.at]), problems.map(p => [p.purpose, p.at]));
  assert.deepEqual(ov.problems.map((p: Row) => p.id), ["panel", "roles"]);
  assert.equal(ov.problems[0].channel, IDS.general);
  assert.equal(ov.problems[0].text, PAGE.problem.post("no_permission", "panel"));
  const [failed] = rig.query<Row>("select user_name from applications_apps where guild_id=? and status='accepted' and failed_roles != '[]' order by decided_at desc limit 1", G);
  assert.equal(ov.problems[1].text, PAGE.problem.roles(failed!.user_name, false));
  assert.equal(ov.problems[1].channel, undefined);
  sweep(ov);
});

test("Overview describes each post problem by its kind and channel purpose", options, async () => {
  const { rig } = await board();
  const where = "where guild=? and module='applications'";
  const columns = "guild,module,purpose,channel_id,failures,kind,detail,at";
  const saved = rig.query(`select ${columns} from core_problems ${where}`, G);
  const write = `insert or replace into core_problems (${columns}) values (?,?,?,?,?,?,?,?)`;
  const detail = "Discord said 50013: Missing Permissions";
  const purposes = ["review", "announce", "panel"];
  try {
    rig.exec(write, G, "applications", "thread", IDS.general, 1, "other", detail, Date.now());
    for (const kind of ["not_added", "no_permission", "no_access", "gone", "invalid", "other"]) {
      for (const purpose of purposes) rig.exec(write, G, "applications", purpose, IDS.general, 1, kind, detail, Date.now());
      const { problems } = await read(rig, "overview");
      for (const purpose of purposes) {
        const problem = problems.find((p: Row) => p.id === purpose);
        assert.equal(problem?.text, PAGE.problem.post(kind, purpose), `${kind} in ${purpose}`);
        assert.doesNotMatch(problem.text, /Missing Permissions|Discord said|50013/i);
      }
      assert.equal(problems.find((p: Row) => p.id === "thread")?.text, PAGE.problem.thread);
    }
  } finally {
    rig.exec(`delete from core_problems ${where}`, G);
    for (const row of saved) rig.exec(write, ...Object.values(row));
  }
});

test("Waiting and History show the stored rows in every filter, order and search", options, async () => {
  const { rig } = await board(), all = allApps(rig);
  const expected = async (args: Args, rows: Row[]) => {
    const found: Row[] = [];
    for (let page = 1; page <= Math.max(1, Math.ceil(rows.length / 10)); page++) {
      const answer = await read(rig, "list", { ...args, page });
      sweep(answer);
      assert.equal(answer.total, rows.length, JSON.stringify(args));
      found.push(...answer.rows);
      assert.deepEqual(answer.positions, [{ label: PAGE.allPositions, value: "all" }, ...["staff", "p-helper", "p-event-host", "p-partnership"].map(value => ({ value, label: title(all.find(r => r.position_id === value)!) }))]);
    }
    assert.deepEqual(found.map(r => r.number), rows.map(r => r.number), JSON.stringify(args));
    for (const [i, r] of rows.entries()) {
      const facts = JSON.parse(r.facts), ai = JSON.parse(r.ai), now = Date.now();
      const tone = ({ accepted: "success", denied: "danger", withdrawn: "muted" } as Record<string, string>)[r.status] ?? "default";
      const base: Row = {
        id: String(r.number), number: r.number, user_id: r.user_id, name: r.user_name, avatar: facts.avatar || `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(r.user_id) >> 22n) % 6n)}.png`,
        sent_at: r.sent_at, position: title(r), tag: PAGE.tag[r.status], tone
      };
      if (r.status === "waiting") {
        base.tag = inWords(now - r.sent_at);
        if (now - r.sent_at > 3 * DAY) base.tone = "warning";
      }
      if (args.view === "waiting") {
        const votes = rig.query<Row>("select vote from applications_votes where guild_id=? and number=?", G, r.number);
        const notes = rig.query("select id from applications_notes where guild_id=? and number=?", G, r.number);
        base.votes_line = PAGE.votes(votes.filter(v => v.vote === 1).length, votes.filter(v => v.vote === -1).length, notes.length);
        if (facts.before) base.history_line = PAGE.beforeRow(facts.before, facts.lastOutcome, now - facts.lastAt);
        base.ai_line = ai.state === "reading" ? PAGE.aiReadingRow : ai.state === "failed" ? PAGE.aiMissingRow(ai.why) : PAGE.aiRow(ai.overall + 1, Object.values(ai.flags).filter(v => (v as string[]).length).length);
      } else {
        if (r.reason) base.reason = r.reason;
        if (r.status === "withdrawn") base.decided_line = PAGE.withdrawn(now - r.decided_at, true);
        else if (r.decided_at) base.decided_line = PAGE.decided(PAGE.tag[r.status]!, now - r.decided_at, true);
        else if (r.reopened_at) base.decided_line = PAGE.reopened(now - r.reopened_at, true);
        else if (r.status === "waiting") base.decided_line = PAGE.waitingRow;
        if (r.answers_deleted_at) base.deleted_line = PAGE.answersDeleted(now - r.answers_deleted_at);
        assert.doesNotMatch(found[i]!.decided_line ?? "", /\.$/);
        assert.doesNotMatch(found[i]!.deleted_line ?? "", /\.$/);
      }
      assert.deepEqual(found[i], base);
    }
  };
  for (const order of ["oldest", "newest"]) for (const show of ["open", "waiting", "interview"]) {
    const rows = all.filter(r => show === "open" ? open(r) : r.status === show);
    await expected({ view: "waiting", order, show }, order === "newest" ? rows : rows.reverse());
  }
  for (const outcome of ["all", "open", "accepted", "denied", "withdrawn"]) await expected({ view: "history", outcome }, all.filter(r => outcome === "all" || (outcome === "open" ? open(r) : r.status === outcome)));
  for (const position of new Set(all.map(r => r.position_id))) for (const view of ["history", "waiting"]) {
    const rows = all.filter(r => r.position_id === position && (view === "history" || open(r)));
    await expected({ view, position }, view === "waiting" ? rows.reverse() : rows);
  }
  for (const when of ["all", "30d", "90d", "year"]) await expected({ view: "history", when }, all);
  for (const q of ["NoOr", "#12", "12", appRow(rig, 12).user_id, "no such name"]) {
    const rows = all.filter(r => q === "#12" || q === "12" ? r.number === 12 : r.user_id === q || r.user_name.toLowerCase().includes(q.toLowerCase()));
    await expected({ view: "history", q }, rows);
  }
});

test("Application windows show every action, decision, link, scored answer, voter and note", options, async () => {
  const { rig, seed } = await board(), apps = allApps(rig);
  for (const r of apps) {
    const args = { app: r.number }, head = await read(rig, "app", args), now = Date.now(), facts = JSON.parse(r.facts), ai = JSON.parse(r.ai);
    const kept = !r.answers_deleted_at && r.status !== "withdrawn", decided = ["accepted", "denied"].includes(r.status);
    const failed: string[] = JSON.parse(r.failed_roles), given = JSON.parse(r.given_roles).length ? "Moderator" : "", taken = JSON.parse(r.taken_roles).length ? "Member" : "";
    const ownRows = apps.filter(a => a.user_id === r.user_id);
    const flags = {
      can_accept: open(r), can_deny: open(r), can_interview: r.status === "waiting", can_vote: open(r), can_note: kept, can_join: kept && !!r.thread_id,
      can_reopen: decided && kept, can_roles: r.status === "accepted" && !!failed.length, can_retry_ai: open(r) && ai?.state === "failed", can_forget: true
    };
    const votes = rig.query<Row>("select user_id,vote from applications_votes where guild_id=? and number=? order by at,user_id", G, r.number);
    const noteCount = rig.query("select id from applications_notes where guild_id=? and number=?", G, r.number).length;
    const expected: Row = {
      ...flags, number: r.number, user_id: r.user_id, position: title(r), tag: PAGE.tag[r.status],
      tone: ({ accepted: "success", denied: "danger", withdrawn: "muted" } as Record<string, string>)[r.status] ?? "default",
      about_line: `${facts.before ? PAGE.before(facts.before, facts.lastOutcome, now - facts.lastAt) : PAGE.firstTime} ${PAGE.finished(inWords(r.sent_at - r.started_at), r.sent_at - facts.joinedAt < DAY)}`,
      sent_at: r.sent_at, joined_at: facts.joinedAt, account_at: Number(BigInt(r.user_id) >> 22n) + 1420070400000,
      has_answers: kept, ai_done: ai?.state === "done",
      voters: votes.map(v => ({ id: v.user_id, user_id: v.user_id, tag: v.vote === 1 ? PAGE.voteFor : PAGE.voteAgainst, tone: v.vote === 1 ? "success" : "danger" })),
      has_review: votes.length + noteCount > 0 || flags.can_vote || flags.can_note, has_notes: noteCount > 0,
      vote_for_label: PAGE.forLabel(false), vote_against_label: PAGE.againstLabel(false), again_choices: PAGE.againChoices("7 days"), again_default: "wait",
      records_line: PAGE.recordsLine(r.user_name, ownRows.length), forget_line: PAGE.forgetLine(r.user_name, ownRows.length)
    };
    // A waiting one says how long, as its row does, amber past the reminder.
    if (r.status === "waiting") Object.assign(expected, { tag: PAGE.waitingFor(inWords(now - r.sent_at)), ...(now - r.sent_at > 3 * DAY ? { tone: "warning" } : {}) });
    if (votes.length || flags.can_vote) expected.votes_line = PAGE.voteCount(votes.filter(v => v.vote === 1).length, votes.filter(v => v.vote === -1).length);
    if (ai) expected.ai_line = ai.state === "reading" ? PAGE.aiReading : ai.state === "failed" ? PAGE.aiMissing(ai.why) : PAGE.aiFit(ai.overall + 1, Object.values(ai.flags).filter(f => (f as string[]).length).length);
    if (ai?.summary) expected.ai_summary = ai.summary;
    if (kept && r.thread_id) expected.thread_id = r.thread_id;
    if (r.review_message_id) Object.assign(expected, { review_channel: r.review_channel, review_message_id: r.review_message_id });
    if (open(r)) {
      expected.accept_line = PAGE.acceptLine(r.position_name, r.position_id === "staff" ? "Moderator" : "", r.position_id === "staff" ? "Member" : "", false, true);
      expected.deny_line = PAGE.denyLine(true);
    }
    if (flags.can_interview) expected.interview_line = PAGE.interviewLine;
    if (r.answers_deleted_at) expected.deleted_line = PAGE.answersDeletedKept(now - r.answers_deleted_at, "7 days");
    else if (r.status === "withdrawn") expected.deleted_line = PAGE.withdrewKept;
    if (decided) {
      expected.decided_line = PAGE.decided(PAGE.tag[r.status]!, now - r.decided_at);
      expected.decided_by = r.decided_by;
      if (r.reason) expected.reason = r.reason;
      if (r.status === "denied") {
        const left = r.decided_at + 7 * DAY - now;
        expected.again_line = r.reapply_at === -1 ? PAGE.again.never(r.position_name) : r.reapply_at === 0 || left <= 0 ? PAGE.again.now : PAGE.again.on(inWords(left));
      }
      if (given || taken) expected.roles_line = [given && PAGE.gave(given), taken && PAGE.tookAway(taken)].filter(Boolean).join(" ");
      if (JSON.parse(r.outcome)?.noRole) expected.problem_line = PAGE.noRoleSet(r.position_name);
      if (failed.length) Object.assign(expected, { problem_line: PAGE.roleRefused("Moderator"), roles_label: PAGE.giveAgain });
      if (flags.can_reopen) expected.reopen_line = PAGE.reopenLine(r.user_name, given, false, taken, false, !!r.announce_message_id);
    } else if (r.status === "withdrawn") expected.decided_line = PAGE.withdrawn(now - r.decided_at);
    else if (r.reopened_at) Object.assign(expected, { decided_line: PAGE.reopened(now - r.reopened_at), decided_by: r.reopened_by });
    const others = ownRows.filter(a => a.number !== r.number);
    if (others.length) expected.others_line = PAGE.others(others.map(a => PAGE.other(title(a), PAGE.outcomes[a.status]!, open(a) || a.decided_at === null ? undefined : now - a.decided_at)));
    assert.deepEqual(head, expected, `application #${r.number}`);
    sweep(head);
    assert.ok(seed.names.users[r.user_id]);
    for (const v of votes) assert.ok(seed.names.users[v.user_id]);
    if (head.decided_by) assert.ok(seed.names.users[head.decided_by]);
    const answers = await read(rig, "app", { ...args, part: "answers" });
    sweep(answers);
    const qs: Question[] = JSON.parse(r.questions);
    assert.equal(answers.total, kept ? qs.length : 0);
    const stored = rig.query<Row>("select * from applications_answers where guild_id=? and number=?", G, r.number);
    assert.deepEqual(answers.rows.map((a: Row) => a.id), kept ? qs.map(q => q.id) : []);
    for (const [i, a] of answers.rows.entries()) {
      const q = qs[i]!, answer = stored.find(ans => ans.question_id === q.id);
      assert.equal(a.question, PAGE.question(i + 1, q.text));
      if (!answer) { assert.equal(a.skipped, true); continue; }
      if (answer.text) assert.equal(a.answer, ["one", "many", "yesno"].includes(q.kind) ? answer.text.split("\n").join(", ") : answer.text);
      if (answer.files) assert.deepEqual([a.files_line, a.thread_id, a.message_id], [PAGE.files(1), r.thread_id, answer.message_id]);
    }
    const notes = rig.query<Note>("select id,user_id,text,at from applications_notes where guild_id=? and number=? order by id desc", G, r.number);
    for (let page = 1; page <= Math.max(1, Math.ceil(notes.length / 5)); page++) {
      const part = await read(rig, "app", { ...args, part: "notes", page });
      assert.deepEqual(part, { total: notes.length, rows: notes.slice((page - 1) * 5, page * 5).map(n => ({ ...n, id: String(n.id) })) });
      for (const n of part.rows) assert.ok(seed.names.users[n.user_id]);
      sweep(part);
    }
  }
  const { rows } = await read(rig, "app", { app: 12, part: "answers" });
  assert.equal(rows[0].answer, longAnswer);
  assert.equal(rows[7].skipped, true);
  assert.equal(rows[8].files_line, PAGE.files(1));
  const lines = (field: "fit_line" | "flags_line") =>
    Object.fromEntries(rows.filter((r: Row) => Object.hasOwn(r, field)).map((r: Row) => [r.id, r[field]]));
  assert.deepEqual(lines("fit_line"), {
    q1: PAGE.fitLine(PAGE.fits[3]!), q2: PAGE.fitLine(PAGE.fits[2]!), q4: PAGE.fitLine(PAGE.fits[1]!), q5: PAGE.fitLine(PAGE.fits[0]!)
  });
  assert.deepEqual(lines("flags_line"), {
    q2: PAGE.flagsLine([PAGE.flags.notOwnWords!, PAGE.sameAs("mika")]), q4: PAGE.flagsLine([PAGE.flags.lowEffort!]),
    q5: PAGE.flagsLine([PAGE.flags.short!, PAGE.flags.concern!, PAGE.flags.steers!])
  });
  const mine = await read(rig, "app", { app: 12 }, "manager");
  assert.deepEqual([mine.can_vote, mine.my_vote_line, mine.vote_for_label, mine.vote_against_label],
    [true, PAGE.youVoted(true, true), PAGE.forLabel(true), PAGE.againstLabel(false)]);
  const decided = await read(rig, "app", { app: 1 }, "manager");
  assert.deepEqual([decided.can_vote, decided.my_vote_line], [false, PAGE.youVoted(true, false)]);
});

test("Decision details name refused takeaways, missing threads and reapplication without a wait", options, async () => {
  const { rig } = await board();
  const original = appRow(rig, 1);
  const saved = rig.query<{ value: string }>("select value from core_settings where guild=? and module='applications'", G)[0]!.value;
  try {
    for (const [outcome, failed, problem, label] of [
      [{ takeFailed: [MEMBER] }, [MEMBER], PAGE.takeRefused("Member"), PAGE.takeAgain],
      [{ left: true }, [], PAGE.leftServer, undefined],
      [{ grantFailed: true }, [], PAGE.grantFailed, undefined],
      [{ threadGone: true }, [], PAGE.notTold, undefined],
    ] as const) {
      rig.exec("update applications_apps set failed_roles=?, outcome=? where guild_id=? and number=1", JSON.stringify(failed), JSON.stringify(outcome), G);
      const head = await read(rig, "app", { app: 1 });
      assert.equal(head.roles_label, label);
      assert.equal(head.problem_line, problem);
      sweep(head);
    }
    rig.exec("update core_settings set value=? where guild=? and module='applications'", JSON.stringify({ ...JSON.parse(saved), reapplyWait: 0 }), G);
    const denied = await read(rig, "app", { app: 2 });
    assert.deepEqual([denied.again_choices, denied.again_default, denied.again_line], [PAGE.againChoicesNoWait, "now", PAGE.again.now]);
    sweep(denied);
  } finally {
    rig.exec("update applications_apps set failed_roles=?, outcome=? where guild_id=? and number=1", original.failed_roles, original.outcome, G);
    rig.exec("update core_settings set value=? where guild=? and module='applications'", saved, G);
  }
});

test("Application reads turn Discord markup into words, strip hidden characters and keep answer line breaks", options, async () => {
  const { rig } = await board(), app = 41;
  const marks = "\u202e\u2066\u061c\u200f\u0085";
  const markup = [
    "<@310000000000000001>", "<@!310000000000000001>", "<@&100000000000000011>", "<#200000000000000001>",
    "<t:1763500000:R>", "</apply status:123456789012345678>", "<:camel:123456789012345678>", "123456789012345678",
    "<@\u200b310000000000000001>", "week\u200d\u2060\ufeffend", "<t:999999999999999999>"
  ].join(" ");
  const plain = `@someone @someone @role #channel ${PAGE.date(new Date(1763500000 * 1000))} /apply status :camel: an ID @someone weekend a date`;
  const ai = { state: "done", overall: 2, fit: {}, flags: {}, summary: "Summary" + marks + " " + markup };
  const question = { id: "shift", kind: "long", text: "Which shift in <#200000000000000001>?" };
  try {
    rig.exec(`insert into applications_apps (guild_id,number,position_id,position_name,user_id,user_name,status,questions,started_at,last_at,sent_at,ai)
      values (?,?,'staff','Staff',?,?,'waiting',?,1,2,2,?)`, G, app, IDS.cy, "C" + marks + "y", JSON.stringify([question]), JSON.stringify(ai));
    rig.exec("insert into applications_answers (guild_id,number,question_id,text,at) values (?,?,'shift',?,2)", G, app, "Friday" + marks + "\nSaturday " + markup);
    rig.exec("insert into applications_notes values (?,?,1,?,?,3)", G, app, IDS.bo, "Note" + marks + " " + markup);
    const waiting = await read(rig, "list", { view: "waiting", q: "#" + app });
    rig.exec("update applications_apps set status='denied', decided_at=4, reason=? where guild_id=? and number=?", "Reason" + marks + " " + markup, G, app);
    const history = await read(rig, "list", { view: "history", q: "#" + app });
    const head = await read(rig, "app", { app }), answers = await read(rig, "app", { app, part: "answers" }), notes = await read(rig, "app", { app, part: "notes" });
    assert.deepEqual([waiting.rows[0].name, history.rows[0].name, history.rows[0].reason], ["Cy", "Cy", "Reason " + plain]);
    assert.deepEqual([head.records_line, head.reason, head.ai_summary], [PAGE.recordsLine("Cy", 1), "Reason " + plain, "Summary " + plain]);
    assert.equal(answers.rows[0].question, PAGE.question(1, "Which shift in #channel?"));
    assert.equal(answers.rows[0].answer, "Friday\nSaturday " + plain);
    assert.equal(notes.rows[0].text, "Note " + plain);
    for (const result of [waiting, history, head, answers, notes]) {
      assert.doesNotMatch(JSON.stringify(result), /[\u202e\u2066\u061c\u200f\u0085\u200b\u200d\u2060\ufeff]/u);
      sweep(result);
    }
  } finally {
    for (const table of ["answers", "notes", "apps"]) rig.exec(`delete from applications_${table} where guild_id=? and number=?`, G, app);
  }
});

test("Position forms keep source markup and accept server emoji", options, async () => {
  const { rig } = await board(), position = "weekend", channel = "<#200000000000000001>";
  const question = { id: "shift", kind: "one", text: `Which shift in ${channel}?`, help: channel, good: channel, choices: [channel, "Other"] };
  const content = { name: channel, description: channel, criteria: channel, questions: [question] };
  const withEmoji = (emoji: string) => {
    rig.exec("insert or replace into applications_positions (guild_id,id,custom) values (?,?,?)", G, position, JSON.stringify({ ...content, emoji }));
    return read(rig, "setup", { position });
  };
  try {
    const emoji = "<:camel:123456789012345678>";
    const { position: form, questions: [q] } = await withEmoji(emoji);
    assert.equal(form.emoji, emoji);
    assert.deepEqual([form.name, form.description, form.criteria], [channel, channel, channel]);
    assert.deepEqual([q.text, q.help, q.good, q.choices], [question.text, question.help, question.good, question.choices]);
    const mention = await withEmoji("<@123456789012345678>");
    assert.ok(!Object.hasOwn(mention.position, "emoji"));
  } finally {
    rig.exec("delete from applications_positions where guild_id=? and id=?", G, position);
  }
});

test("Setup shows position defaults, questions, settings and live form previews", options, async () => {
  const { rig } = await board(), setup = await read(rig, "setup"), apps = allApps(rig);
  const review = appRow(rig).review_channel;
  assert.deepEqual(setup.settings, {
    reviewChannel: review, reviewerRoles: [MODERATOR], announceChannel: IDS.levels,
    blockedRoles: [], atOnce: "one", aiNotes: true, reapplyWait: 7 * DAY, timeToFinish: 7 * DAY, remindAfter: 3 * DAY, keepAnswers: 7 * DAY,
    panelTitle: SETTINGS.panelTitle.default, panelText: SETTINGS.panelText.default, announceText: SETTINGS.announceText.default
  });
  assert.deepEqual(setup.presets, Object.keys(PRESET_NAMES).map(value => ({ label: PAGE.presets[value], value })));
  assert.equal(setup.full, false);
  assert.equal(setup.general_line, PAGE.general("settings"));
  assert.equal(setup.ping_line, undefined);
  const [posted] = rig.query<Row>("select channel_id, message_id from applications_panels where guild_id=? order by at desc limit 1", G);
  assert.ok(!Object.hasOwn(setup, "panel_line"));
  assert.deepEqual([setup.panel_channel, setup.panel_message], [posted!.channel_id, posted!.message_id]);
  const stored = rig.query<Row>("select * from applications_positions where guild_id=? order by sort", G);
  assert.equal(stored.length, 4);
  for (const [i, p] of stored.entries()) {
    const c = JSON.parse(p.custom), count = apps.filter(r => r.position_id === p.id && open(r)).length;
    assert.deepEqual(setup.positions[i], {
      id: p.id, name: c.name, title: `${c.emoji} ${c.name}`, open: !!p.open,
      facts_line: PAGE.positionFacts(c.questions.length, i === 0 ? "Moderator" : "", count), who_line: PAGE.whoCanApply([PAGE.accountAge("7 days")])
    });
    const detail = await read(rig, "setup", { position: p.id });
    assert.deepEqual(detail.position, {
      name: c.name, emoji: c.emoji, description: c.description, criteria: c.criteria, gives: i === 0 ? [MODERATOR] : [], takes: i === 0 ? [MEMBER] : [], needs: [], reviewers: i === 2 ? [MEMBER] : [], ...(i === 2 ? { review_in: IDS.spam } : {}),
      min_account: 7, min_member: 0, own: i === 0, ...(i === 0 ? { origin_line: PAGE.ownCopy } : {}), undo_label: PAGE.undoMine, undo_line: PAGE.undoLine, ...(count ? { remove_line: PAGE.removeLine(count) } : {}), questions_full: false
    });
    assert.deepEqual(detail.questions, c.questions.map((q: Question) => ({
      id: q.id, position: p.id, text: q.text, kind: q.kind, kind_line: PAGE.kindLine(q.kind, !q.optional),
      choices: q.choices ?? [], required: !q.optional, ...(q.choices ? { choices_line: PAGE.choicesLine(q.choices) } : {}),
      ...(q.help ? { help: q.help } : {}), ...(q.good ? { good: q.good } : {})
    })));
    sweep(detail);
  }
  sweep(setup);
  const panel = await read(rig, "setup", { part: "panel", panelTitle: "Weekend shifts", panelText: "Pick a team for Saturday." });
  assert.ok(textOf(panel).includes("Weekend shifts") && textOf(panel).includes("Pick a team for Saturday."));
  assert.deepEqual(components(panel).map(c => c.customId), ["applications:apply:staff", "applications:apply:p-helper", "applications:apply:p-event-host", "applications:closed:p-partnership"]);
  const welcome = await read(rig, "setup", { part: "welcome", announceText: "Welcome {user}! {name} joins {position} on Saturday." });
  assert.deepEqual(welcome, { welcome: `Welcome <@${IDS.ada}>! Ada joins Staff on Saturday.` });
  assert.deepEqual((await read(rig, "setup")).settings, setup.settings);
});

test("Compiled fetches preview for owner and manager and turn away a member", options, async () => {
  const { rig } = await board(), { page } = await compiled();
  for (const who of ["owner", "manager", "member"] as const) {
    const data: unknown[] = [];
    for (const fetch of page.data) {
      const row = { number: 12, id: "staff" };
      const args: Args = {};
      for (const [key, value] of Object.entries(fetch.args)) {
        const resolved = resolveValue(value, { data, row });
        if (resolved !== undefined) args[key] = resolved;
      }
      const run = await rig.pageAs(who, "data", fetch.name, args, { preview: true });
      if (who === "member") {
        assert.equal(run.outcome.reason, "request");
        assert.deepEqual([run.sql, run.calls], [[], []]);
      } else {
        assert.equal(run.outcome.ok, true, run.outcome.error);
        data.push(run.outcome.result);
        const ordinary = await rig.pageAs(who, "data", fetch.name, args);
        assert.equal(ordinary.outcome.ok, true, ordinary.outcome.error);
        const withoutClock = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => k === "oldest_ms" ? 0 : x));
        assert.deepEqual(withoutClock(run.outcome.result), withoutClock(ordinary.outcome.result));
      }
    }
  }
});

test("Review buttons, deny choices and the note title use the page and card wording", options, async () => {
  const { rig } = await board(), { page } = await compiled(), all = [...nodes(page.root)];
  const labels = all.filter(n => n.t === "Button").map(n => lit(n.p?.label));
  const cardButtons = rig.runs.flatMap(run => run.actions.flatMap(act => "message" in act ? components(act.message) : []));
  const label = (id: string) => cardButtons.find(c => c.customId === id)?.label;
  for (const act of ["accept", "deny", "interview", "reopen"]) {
    const word = label("applications:" + act + ":1");
    assert.ok(typeof word === "string" && labels.includes(word), act);
  }
  const modals = rig.version.manifest.modals!;
  assert.ok(JSON.stringify(all.filter(n => n.t === "Text" && lit(n.p?.title))).includes(modals["applications-note"]!.title));
  const again = modals["applications-deny"]!.fields.find(f => f.type === "radio" && f.id === "again");
  assert.ok(again?.type === "radio");
  const window = await read(rig, "app", { app: 1 });
  assert.deepEqual(window.again_choices.map((o: Row) => ({ value: o.value, label: o.label.replace(/ \(7 days\)$/, "") })), again.options.map(o => ({ value: o.value, label: o.label })));
  assert.equal(window.roles_label, PAGE.giveAgain);
  assert.equal(label("applications:role:1"), COPY.giveRole);
});

test("Replay searches and application windows have plain display text", options, async () => {
  const { rig, seed } = await board();
  for (const f of seed.extra!) sweep(await read(rig, f.name.replace("applications_", ""), f.args));
});

test("Replay presses return the vote and note confirmations", options, async () => {
  const { rig, seed } = await board();
  for (const [i, p] of seed.press!.entries()) assert.equal(doneOf(await rig.pageAs("owner", "method", p.method, p.args)), [PAGE.done.voted(true), PAGE.done.note][i]);
});
