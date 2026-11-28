import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { compilePages } from "../src/api/pages.ts";
import { prunePage } from "../src/shared/pages/tree.ts";
import { IDS, PAGE_PEOPLE, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { COPY, PAGE } from "../templates/lib/applications/copy.ts";
import { PRESETS, contentOf } from "../templates/lib/applications/positions.ts";
import {
  DAY, G, MODERATOR, OTHER_ROLE, answerAll, appRow, apply, bo, checkpoint, cy, dee, discordDirectory, doneOf, guildState, ok,
  onCard, pageAs, read, refused, said, sendIt, sentApplication, setModule, skip, type Args, type Row
} from "./templates-applications-rig.ts";

const options = { skip, timeout: 240_000 }, B = IDS.guildB;
type Call = [string, Args];
const reads: Call[] = [["overview", {}], ["list", { view: "waiting" }], ["list", { view: "history" }], ["app", { app: 2 }],
["app", { app: 2, part: "answers" }], ["app", { app: 2, part: "notes" }], ["setup", {}], ["setup", { position: "staff" }], ["setup", { part: "panel" }], ["setup", { part: "welcome" }]];
const applicationActions = (app: number): Call[] => [
  ...["accept", "deny", "interview", "reopen", "roles"].map((action): Call => ["decide", { action, app }]),
  ...["for", "against", "note", "join", "ai", "forget"].map((action): Call => ["review", { action, app, note: "Please follow up." }]),
];
const admin: Call[] = [["position", { action: "open", position: "staff", on: false }], ["reorder", { position: "staff", ids: PRESETS.staff!.questions.map(q => q.id).reverse() }],
["settings", { part: "ai", aiNotes: false }]];
const methods: Call[] = [["decide", { action: "deny", app: 2 }], ["review", { action: "for", app: 2 }], ...admin];
const extraReview: Call[] = [["review", { action: "pings", on: true }], ["review", { action: "repost" }]];
const flags = ["accept", "deny", "interview", "vote", "note", "join", "reopen", "roles", "retry_ai", "forget"].map(k => "can_" + k);

function door(run: Run) {
  assert.equal(run.outcome.reason, "request", run.outcome.error);
  assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
}
function noButtons(head: Record<string, unknown>, forget = false) {
  assert.deepEqual(flags.map(k => head[k]), flags.map(k => k === "can_forget" && forget));
}

for (const storage of ["bot", "server"] as const) describe(`Applications permissions with ${storage} storage`, { skip }, () => {
  let rig: TemplateRig, card: string, review: string, page: ReturnType<typeof compilePages>["pages"][number];
  let reset: () => void;
  test.before(async () => {
    const { files, modules } = await assembleTemplate(["applications"]);
    files["bot.ts"] = botTs(modules, true, storage);
    const setup = await sentApplication({ files, poster: bo, staffRole: false });
    rig = setup.rig;
    review = setup.review;
    const { thread } = await apply(rig, setup.panel, cy);
    await answerAll(rig, thread, cy, 2);
    await sendIt(rig, thread, cy, 2);
    card = appRow(rig, 2).review_message_id;
    setModule(rig, "core", { staffRoles: [IDS.roleA] });
    setModule(rig, "applications", { reviewChannel: review, reviewerRoles: [IDS.roleC] });
    rig.exec("insert into applications_positions (guild_id,id,reviewer_roles,custom,sort) values (?,?,?,?,1)",
      G, "event-hosts", JSON.stringify([IDS.roleB]), JSON.stringify({ ...contentOf(PRESETS.host!), questions: [{ id: "hosts-only", kind: "long", text: "Which event?" }] }));
    ok(await rig.message("hello", { guild: B, channel: IDS.otherGeneral }));
    rig.execIn(B, "insert into applications_apps (guild_id,number,position_id,position_name,user_id,user_name,status,questions,started_at,last_at,sent_at) values (?,77,'staff','Staff',?,'Flo only','waiting','[]',1,2,2)", B, dee.id);
    page = compilePages(files, rig.version.manifest).pages.find(p => p.id === "applications")!;
    assert.ok(page);
    reset = checkpoint(rig);
  });
  test.beforeEach(() => {
    reset();
    rig.roles.set(dee.id, new Set([IDS.roleC]));
  });
  test.after(() => rig?.close());

  test("Owner reads every part and can use each kind of method", options, async () => {
    for (const [name, args] of reads) await read(rig, name, args);
    const head = await read(rig, "app", { app: 2 });
    for (const k of ["accept", "deny", "interview", "vote", "note", "join", "forget"]) assert.equal(head["can_" + k], true, k);
    const act = async (name: string, args: Args) => doneOf(await pageAs(rig, "owner", "method", name, args));
    assert.equal(await act("review", { action: "for", app: 2 }), PAGE.done.voted(true));
    assert.equal(await act("decide", { action: "accept", app: 2 }), PAGE.done.accepted("Cy"));
    assert.equal((await read(rig, "app", { app: 2 })).can_reopen, true);
    assert.equal(await act("position", admin[0]![1]), PAGE.done.closed("Staff"));
    assert.equal(await act("reorder", admin[1]![1]), PAGE.done.order);
    assert.equal(await act("settings", admin[2]![1]), PAGE.done.saved);
  });

  for (const other of [false, true]) test(other ? "A manager reviewing another position can change setup and use the staff deletion action" :
    "A manager without reviewer roles can read and change setup but cannot review", options, async () => {
      if (other) rig.roles.set(bo.id, new Set([IDS.roleA, IDS.roleB]));
      for (const [name, args] of reads) await read(rig, name, args, "manager");
      assert.equal((await read(rig, "app", { app: 2, part: "answers" }, "manager")).total, 8);
      const head = await read(rig, "app", { app: 2 }, "manager");
      noButtons(head, other);
      assert.equal(head.missing_line, PAGE.missing.reviewer("Staff"));
      const before = guildState(rig);
      // The staff exception for Forget is the only application action a different position's reviewer may use.
      const calls = applicationActions(2).filter(([, a]) => !other || a.action !== "forget");
      for (const [name, args] of calls) {
        const run = await pageAs(rig, "manager", "method", name, args);
        assert.equal(refused(run), PAGE.refusal.reviewer("Staff"), String(args.action));
      }
      if (!other) {
        for (const [name, args] of extraReview) {
          assert.equal(refused(await pageAs(rig, "manager", "method", name, args)), PAGE.refusal.notReviewer);
        }
      }
      assert.deepEqual(guildState(rig), before);
      const confirmations = [PAGE.done.closed("Staff"), PAGE.done.order, PAGE.done.saved];
      for (const [i, [name, args]] of admin.entries()) {
        assert.equal(doneOf(await pageAs(rig, "manager", "method", name, args)), confirmations[i]);
      }
      const setup = await read(rig, "setup", {}, "manager");
      assert.equal(setup.positions.find((p: { id: string }) => p.id === "staff").open, false);
      assert.equal(setup.settings.aiNotes, false);
      const { questions } = await read(rig, "setup", { position: "staff" }, "manager");
      assert.deepEqual(questions.map((q: { id: string }) => q.id), admin[1]![1].ids);
      if (other) {
        const reviewAsManager = (args: Args) => pageAs(rig, "manager", "method", "review", args);
        assert.equal(doneOf(await reviewAsManager({ action: "pings", on: false })), PAGE.done.pingsOff);
        rig.exec("update applications_apps set review_message_id='',review_channel='' where guild_id=? and number=2", G);
        assert.equal(doneOf(await reviewAsManager({ action: "repost" })), PAGE.done.posted(1));
        assert.ok(appRow(rig, 2).review_message_id);
        assert.equal(doneOf(await reviewAsManager({ action: "forget", app: 2 })), PAGE.done.forgot("Cy", 1));
      }
    });

  test("A position's own reviewers replace the server reviewer roles", options, async () => {
    rig.exec("update applications_apps set position_id='event-hosts',position_name='Event host' where guild_id=? and number=2", G);
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    const head = await read(rig, "app", { app: 2 }, "manager");
    assert.equal(head.missing_line, PAGE.missing.reviewer("Event host"));
    noButtons(head);
    const before = guildState(rig);
    for (const [name, args] of applicationActions(2).filter(([, a]) => a.action !== "forget")) {
      assert.equal(refused(await pageAs(rig, "manager", "method", name, args)), PAGE.refusal.reviewer("Event host"));
    }
    assert.deepEqual(guildState(rig), before);
    rig.roles.set(bo.id, new Set([IDS.roleB]));
    assert.equal(doneOf(await pageAs(rig, "manager", "method", "review", { app: 2, action: "for" })), PAGE.done.voted(true));
  });

  test("Staff without Manage Server has no page or callable handler", options, async () => {
    assert.equal(prunePage(page, "member"), null);
    const before = guildState(rig);
    for (const [n, a] of reads) door(await pageAs(rig, "staff", "data", n, a));
    for (const [n, a] of methods) door(await pageAs(rig, "staff", "method", n, a));
    assert.deepEqual(guildState(rig), before);
  });

  test("Timeout blocks page methods and card review actions while card ping preferences still work", options, async t => {
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    rig.inServer.set(G + ":" + bo.id, ["view", "history"]);
    const host = RecordingDiscordHost.prototype, get = host.fetchMember;
    let until = Date.now() + DAY;
    t.mock.method(host, "fetchMember", async function(this: RecordingDiscordHost, guild: string, user: string) {
      const m = await get.call(this, guild, user);
      return user === bo.id ? { ...m, timedOutUntil: until } : m;
    });
    for (const [n, a] of reads) await read(rig, n, a, "manager");
    const head = await read(rig, "app", { app: 2 }, "manager");
    noButtons(head);
    assert.equal(head.missing_line, PAGE.missing.timedOut);
    const before = guildState(rig);
    for (const [n, a] of [...methods, ...applicationActions(2), ...extraReview]) {
      const run = await pageAs(rig, "manager", "method", n, a);
      assert.equal(refused(run), "You're timed out in this server, so you can't do that until it ends.");
      assert.deepEqual(run.sql, []);
    }
    const ids = ["vote:2:up", "vote:2:down", "note:2", "full:2:0", "join:2", "accept:2", "deny:2", "interview:2", "reread:2", "reopen:2", "role:2"];
    for (const id of ids) {
      const run = await onCard(rig, review, card, "applications:" + id, bo, { fields: { note: "A note" } });
      ok(run);
      assert.equal(said(run), COPY.timedOut, id);
    }
    const records = await rig.command("apply records", { member: cy.id }, { user: bo });
    ok(records);
    const open = await rig.click("applications:rec-open", { messageId: rig.lastMessageId(records), user: bo, values: ["2"] });
    ok(open);
    assert.equal(said(open), COPY.timedOut);
    // Exercise the module refusal too, if the timeout starts after the host permission check.
    rig.inServer.set(G + ":" + bo.id, ["manageServer"]);
    assert.equal(refused(await pageAs(rig, "manager", "method", "review", { app: 2, action: "for" })), PAGE.refusal.timedOut);
    assert.deepEqual(guildState(rig), before);
    for (const on of [false, true]) {
      const toggle = await onCard(rig, review, card, "applications:pings", bo);
      ok(toggle);
      assert.equal(said(toggle), on ? COPY.pingOn : COPY.pingOff);
      assert.equal((await read(rig, "overview", {}, "manager")).pinged, on);
    }
    until = Date.now() - 1;
    assert.equal((await read(rig, "app", { app: 2 }, "manager")).can_accept, true);
    assert.equal(doneOf(await pageAs(rig, "manager", "method", "decide", { action: "accept", app: 2 })), PAGE.done.accepted("Cy"));
  });

  test("A timed-out manager without a reviewer role sees which position needs a reviewer", options, async t => {
    rig.inServer.set(G + ":" + bo.id, ["view", "history"]);
    const host = RecordingDiscordHost.prototype, fetch = host.fetchMember;
    t.mock.method(host, "fetchMember", async function(this: RecordingDiscordHost, guild: string, user: string) {
      const member = await fetch.call(this, guild, user);
      return user === bo.id ? { ...member, timedOutUntil: Date.now() + DAY } : member;
    });
    const head = await read(rig, "app", { app: 2 }, "manager");
    noButtons(head);
    assert.equal(head.missing_line, PAGE.missing.reviewer("Staff"));
  });

  test("The first panel poster keeps review power only while managing the server", options, async () => {
    setModule(rig, "core", { staffRoles: [] });
    setModule(rig, "applications", { reviewChannel: review, reviewerRoles: [] });
    assert.equal(rig.query<{ setup_by: string }>("select setup_by from applications_state where guild_id=?", G)[0]!.setup_by, bo.id);
    assert.equal(doneOf(await pageAs(rig, "manager", "method", "review", { action: "for", app: 2 })), PAGE.done.voted(true));
    rig.inServer.set(G + ":" + bo.id, []);
    assert.equal(said(await onCard(rig, review, card, "applications:accept:2", bo)), COPY.notReviewer);
    assert.equal(appRow(rig, 2).status, "waiting");
  });

  test("A manager who loses the reviewer role can still see their vote", options, async () => {
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    assert.equal(doneOf(await pageAs(rig, "manager", "method", "review", { app: 2, action: "for" })), PAGE.done.voted(true));
    const voting = await read(rig, "app", { app: 2 }, "manager");
    assert.deepEqual([voting.can_vote, voting.my_vote_line], [true, PAGE.youVoted(true, true)]);

    rig.roles.delete(bo.id);
    const former = await read(rig, "app", { app: 2 }, "manager");
    assert.deepEqual([former.can_vote, former.my_vote_line], [false, PAGE.youVoted(true, false)]);
  });

  test("An applicant who manages and reviews cannot act on their own application", options, async () => {
    rig.roles.set(bo.id, new Set([IDS.roleC, IDS.roleA]));
    const before = guildState(rig), head = await read(rig, "app", { app: 1 }, "manager");
    assert.equal(head.missing_line, PAGE.missing.own);
    // Try Forget last so a regression there cannot hide any other refusal.
    for (const [name, args] of applicationActions(1)) {
      assert.equal(refused(await pageAs(rig, "manager", "method", name, args)), args.action === "forget" ? PAGE.refusal.ownRecords : PAGE.refusal.own);
    }
    noButtons(head);
    assert.deepEqual(guildState(rig), before);
  });

  test("A manager's own application hides reviews that another manager can read", options, async () => {
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    rig.inServer.set(G + ":" + dee.id, ["manageServer"]);
    const summary = "Can cover the weekend.", note = "Ask about Sunday.";
    const ai = { state: "done", overall: 3, summary, fit: { q1: 2 }, flags: { q1: [COPY.flagNames.lowEffort!] } };
    rig.exec("update applications_apps set ai=? where guild_id=? and number=1", JSON.stringify(ai), G);
    rig.exec("insert into applications_votes values (?,1,?,1,1)", G, dee.id);
    rig.exec("insert into applications_notes values (?,1,1,?,?,2)", G, dee.id, note);
    const as = (user: typeof bo, name: string, args: Args) => read(rig, name, args, "manager", { user });
    const list = { view: "waiting", q: "#1" };
    const { rows: [mine] } = await as(bo, "list", list), { rows: [theirs] } = await as(dee, "list", list);
    assert.equal(mine.number, 1);
    assert.equal(theirs.number, 1);
    for (const key of ["votes_line", "ai_line"]) assert.ok(!Object.hasOwn(mine, key), key);
    assert.deepEqual([theirs.votes_line, theirs.ai_line], [PAGE.votes(1, 0, 1), PAGE.aiRow(4, 1)]);

    const own = await as(bo, "app", { app: 1 }), other = await as(dee, "app", { app: 1 });
    for (const key of ["ai_line", "ai_summary", "votes_line", "my_vote_line"]) assert.ok(!Object.hasOwn(own, key), key);
    assert.deepEqual([own.voters, own.has_review, own.has_notes, own.ai_done, own.missing_line], [[], false, false, false, PAGE.missing.own]);
    assert.deepEqual([other.ai_line, other.ai_summary, other.votes_line, other.my_vote_line],
      [PAGE.aiFit(4, 1), summary, PAGE.voteCount(1, 0), PAGE.youVoted(true, true)]);
    assert.deepEqual([other.has_review, other.has_notes, other.ai_done], [true, true, true]);
    assert.deepEqual(other.voters, [{ id: dee.id, user_id: dee.id, tag: PAGE.voteFor, tone: "success" }]);

    const answers = { app: 1, part: "answers" }, notes = { app: 1, part: "notes" };
    const visible = await as(dee, "app", answers);
    assert.equal(visible.rows[0].fit_line, PAGE.fitLine(PAGE.fits[2]!));
    assert.equal(visible.rows[0].flags_line, PAGE.flagsLine([PAGE.flags.lowEffort!]));
    assert.deepEqual(await as(bo, "app", answers), {
      total: visible.total, rows: visible.rows.map(({ fit_line, flags_line, ...answer }: Row) => answer),
    });
    assert.deepEqual(await as(bo, "app", notes), { total: 0, rows: [] });
    assert.deepEqual(await as(dee, "app", notes), { total: 1, rows: [{ id: "1", user_id: dee.id, text: note, at: 2 }] });
  });

  test("A manager's own application hides who decided it and who reopened it, as its votes", options, async () => {
    rig.inServer.set(G + ":" + dee.id, ["manageServer"]);
    const as = (user: typeof bo) => read(rig, "app", { app: 1 }, "manager", { user });
    rig.exec("update applications_apps set status='denied', decided_by=?, decided_at=? where guild_id=? and number=1", dee.id, Date.now() - DAY, G);
    assert.ok(!Object.hasOwn(await as(bo), "decided_by"));
    assert.equal((await as(dee)).decided_by, dee.id);
    rig.exec("update applications_apps set status='waiting', decided_by='', decided_at=null, reopened_by=?, reopened_at=? where guild_id=? and number=1", dee.id, Date.now() - DAY, G);
    assert.ok(!Object.hasOwn(await as(bo), "decided_by"));
    assert.equal((await as(dee)).decided_by, dee.id);
  });

  test("The Accept window says before the press when a role the position gives is at or above the bot's", options, async () => {
    rig.exec("update applications_positions set give_roles=? where guild_id=? and id='staff'", JSON.stringify([MODERATOR]), G);
    assert.ok(!Object.hasOwn(await read(rig, "app", { app: 2 }), "accept_role_line"), "the preview bot's role sits above the sample roles");
    rig.botRole = { id: "100000000000000010", name: "camel", position: 2 };
    const head = await read(rig, "app", { app: 2 });
    assert.deepEqual([head.can_accept, head.accept_role_line], [true, PAGE.cantGiveYet("Moderator")]);
    // Accept stays pressable: the decision is recorded.
    assert.equal(doneOf(await pageAs(rig, "owner", "method", "decide", { action: "accept", app: 2 })), PAGE.done.accepted("Cy"));
    assert.equal(appRow(rig, 2).status, "accepted");
  });

  test("Staff cannot delete their own records or delete another member's records while timed out", options, async t => {
    rig.roles.set(bo.id, new Set([IDS.roleA, IDS.roleC]));
    // Manage Server at the page door lets the method check the member's current timeout.
    rig.inServer.set(G + ":" + bo.id, ["manageServer"]);
    const before = guildState(rig);
    const check = async (app: number, user: string, cardWords: string, pageWords: string) => {
      const card = await rig.click("applications:rec-del-yes:" + user, { user: bo });
      ok(card);
      assert.equal(said(card), cardWords);
      assert.deepEqual(guildState(rig), before);
      assert.equal(refused(await pageAs(rig, "manager", "method", "review", { app, action: "forget" })), pageWords);
      assert.deepEqual(guildState(rig), before);
    };
    await check(1, bo.id, COPY.ownRecords, PAGE.refusal.ownRecords);
    const host = RecordingDiscordHost.prototype, fetch = host.fetchMember;
    t.mock.method(host, "fetchMember", async function(this: RecordingDiscordHost, guild: string, user: string) {
      const member = await fetch.call(this, guild, user);
      return user === bo.id ? { ...member, timedOutUntil: Date.now() + DAY } : member;
    });
    await check(2, cy.id, COPY.timedOut, PAGE.refusal.timedOut);
    await check(1, bo.id, COPY.ownRecords, PAGE.refusal.ownRecords);
  });

  test("An editor outside the guild can read but setup_by grants no action", options, async () => {
    rig.exec("update applications_state set setup_by=? where guild_id=?", PAGE_PEOPLE.editor.user.id, G);
    setModule(rig, "core", { staffRoles: [] });
    setModule(rig, "applications", { reviewChannel: review });
    const before = guildState(rig);
    for (const [n, a] of reads) await read(rig, n, a, "editor");
    noButtons(await read(rig, "app", { app: 2 }, "editor"));
    for (const [n, a] of [...methods, ...applicationActions(2), ...extraReview]) assert.equal(refused(await pageAs(rig, "editor", "method", n, a)), "Only people in Guild A can use this.");
    assert.deepEqual(guildState(rig), before);
  });

  test("Flo sees only guild B and foreign application, position and question ids behave like missing ids", options, async t => {
    discordDirectory(t, [review]);
    const custom = { ...contentOf(PRESETS.staff!), questions: [{ id: "only-in-a", kind: "long", text: "Which guild A shift?" }] };
    rig.exec("update applications_positions set custom=? where guild_id=? and id='staff'", JSON.stringify(custom), G);
    const state = guildState(rig);
    const list = await read(rig, "list", { view: "history" }, "otherServer");
    assert.deepEqual(list.rows.map((r: { number: number; name: string }) => [r.number, r.name]), [[77, "Flo only"]]);
    assert.equal((await read(rig, "overview", {}, "otherServer")).waiting, 1);
    const call = (op: "method" | "data", n: string, a: Args) => pageAs(rig, "otherServer", op, n, a);
    const same = async (op: "method" | "data", n: string, a: Args, b: Args, words: string) => {
      for (const args of [a, b]) assert.equal(refused(await call(op, n, args)), words);
    };
    for (const [n, a] of applicationActions(2)) await same("method", n, a, { ...a, app: 9000 }, PAGE.refusal.gone);
    for (const part of [undefined, "notes", "answers"]) {
      const args = part ? { part } : {};
      await same("data", "app", { app: 2, ...args }, { app: 9000, ...args }, PAGE.refusal.gone);
    }
    for (const op of ["position", "reorder"]) {
      const args = op === "position" ? { action: "remove" } : { ids: ["hosts-only"] };
      await same("method", op, { ...args, position: "event-hosts" }, { ...args, position: "never-made" }, PAGE.refusal.positionGone);
    }
    await same("method", "position", { action: "q-remove", position: "staff", question: "only-in-a" }, { action: "q-remove", position: "staff", question: "absent" }, PAGE.refusal.questionGone);
    await same("data", "setup", { position: "event-hosts" }, { position: "never-made" }, PAGE.refusal.positionGone);
    await same("data", "list", { view: "history", position: "event-hosts" }, { view: "history", position: "never-made" }, PAGE.refusal.reload);
    await same("method", "position", { action: "panel", applications_panelChannel: IDS.general }, { action: "panel", applications_panelChannel: "280000000000000099" }, PAGE.refusal.channelGone);
    const badSetting = (channel: string) => call("method", "settings", { part: "welcome", applications_announceChannel: channel });
    assert.equal(refused(await badSetting(IDS.general)), refused(await badSetting("280000000000000099")));
    assert.deepEqual(guildState(rig), state);
  });

  test("Channel and role pickers resolve new ids in the calling guild", options, async t => {
    discordDirectory(t, [review]);
    // Both proposed ids really work for Flo in B.
    rig.execIn(B, "insert into core_settings (guild,module,value) values (?,'applications',?)", B, JSON.stringify({ reviewerRoles: [OTHER_ROLE] }));
    rig.roles.set(PAGE_PEOPLE.otherServer.user.id, new Set([OTHER_ROLE]));
    assert.equal(doneOf(await pageAs(rig, "otherServer", "method", "position", { action: "rules", position: "staff", applications_reviewIn: IDS.otherGeneral, applications_reviewers: [OTHER_ROLE] })), PAGE.done.saved);
    const before = guildState(rig);
    const cases: Array<[Args, string, string]> = [
      [{ action: "panel", applications_panelChannel: IDS.otherGeneral }, PAGE.refusal.channelGone, "listChannels"],
      [{ action: "rules", position: "staff", applications_reviewIn: IDS.otherGeneral }, PAGE.refusal.channelGone, "listChannels"],
      ...["gives", "takes", "needs", "reviewers"].map((k): [Args, string, string] => [
        { action: "rules", position: "staff", ["applications_" + k]: [OTHER_ROLE] }, PAGE.refusal.roleGone, "listRoles"]),
    ];
    for (const [args, words, method] of cases) {
      const run = await pageAs(rig, "owner", "method", "position", args);
      assert.equal(refused(run), words);
      assert.deepEqual(run.calls.filter(c => c.method === method).map(c => c.args[0]), [G]);
    }
    for (const [part, key, value] of [["reviewing", "reviewChannel", IDS.otherGeneral], ["welcome", "announceChannel", IDS.otherGeneral],
    ["reviewing", "pingRole", OTHER_ROLE], ["reviewing", "reviewerRoles", [OTHER_ROLE]], ["applying", "blockedRoles", [OTHER_ROLE]]] as const) {
      const run = await pageAs(rig, "owner", "method", "settings", { part, ["applications_" + key]: value });
      refused(run);
      assert.ok(run.calls.some(c => c.method === (key.includes("Channel") ? "listChannels" : "listRoles") && c.args[0] === G));
    }
    assert.deepEqual(guildState(rig), before);
  });

  test("Impossible inputs cannot supply caller identity, escape the schema or crash a handler", options, async () => {
    const ui = rig.version.manifest.ui!;
    for (const [op, entries] of [["data", ui.data], ["method", ui.methods]] as const) {
      for (const [name, entry] of Object.entries(entries)) {
        const props = (entry.input as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
        for (const key of Object.keys(props)) assert.doesNotMatch(key, /^(guild|server|user|person|actor|caller|viewer|rights|preview|permissions?|owner|manager|admin(?:istrator)?)(_?id)?$/i);
        const args = (op === "data" ? reads : methods).find(([n]) => name === "applications_" + n)![1];
        for (const key of ["guild", "user"]) door(await rig.pageAs("owner", op, name, { ...args, [key]: key === "guild" ? B : bo.id }));
      }
    }
    for (const [op, n, args] of [["data", "list", { view: "yesterday" }], ["data", "app", { app: "2" }], ["data", "setup", { part: "wrong" }],
    ["method", "decide", { action: "accept", app: -1 }], ["method", "review", { action: "for", app: {} }],
    ["method", "position", { action: "q-add", applications_choices: 1 }], ["method", "settings", { part: "other" }],
    ["method", "reorder", { position: "staff", ids: {} }]] as const) door(await pageAs(rig, "owner", op, n, args));
    assert.equal(refused(await pageAs(rig, "owner", "method", "review", { action: "for" })), PAGE.refusal.reload);
    // Each read words a waiting row's age afresh, and the suite gets here about a minute after the applications were sent:
    // two reads a moment apart said "less than a minute", then "1 minute". Sent an hour and a half ago, they agree.
    rig.exec("update applications_apps set sent_at = sent_at - ? where guild_id = ?", 90 * 60_000, G);
    const defaults = await read(rig, "list", { view: "history" }), invalid = await read(rig, "list", { view: "history", limit: -8 });
    assert.deepEqual(invalid, defaults);
  });

  test("Discord reads stay within each handler's per-viewer budget", options, async () => {
    rig.roles.set(bo.id, new Set([IDS.roleC]));
    for (const who of ["owner", "manager"] as PagePerson[]) for (const [n, a] of reads) {
      const run = await pageAs(rig, who, "data", n, a);
      ok(run);
      const calls = run.calls.map(c => c.method);
      if (n === "overview" || n === "list" || a.part === "answers" || a.part === "notes") assert.deepEqual(calls, []);
      else {
        // The window's Accept line reads the bot's own role too (the roles' list is read once for the window).
        const allowed = n === "setup" ? ["listRoles"] : ["getServer", "fetchMember", "listRoles", "botRole"];
        assert.ok(calls.every(m => allowed.includes(m)), JSON.stringify(calls));
        assert.equal(calls.length, new Set(calls).size);
        for (const c of run.calls.filter(c => c.method === "fetchMember")) assert.deepEqual(c.args.slice(0, 2), [G, PAGE_PEOPLE[who].user.id]);
      }
    }
    rig.refuse.set(IDS.general, "Missing Permissions");
    try { ok(await rig.command("apply post-panel")); } finally { rig.refuse.delete(IDS.general); }
    const run = await pageAs(rig, "manager", "data", "overview");
    ok(run);
    const overview = run.outcome.result as { problems: Array<{ id: string; channel?: string }> };
    assert.equal(overview.problems.find(p => p.id === "panel")?.channel, IDS.general);
    assert.deepEqual(run.calls, []);
  });
});
