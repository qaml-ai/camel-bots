import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDS, PAGE_PEOPLE, type PagePerson, type Run } from "./template-harness.ts";
import { checkRunsAndClose, A, B, DAY, HOUR, STAFF, TIMED_OUT, account, answer, answerQuestion, configure, decisions, denyCard, general, method, ok, options, press, putMember, read, setUp, start, tap, verifiedRole, type Answer, type Args } from "./templates-verification-rig.ts";
import { currentUi } from "../src/templates/released-ui.ts";
import { PAGE, TEXT } from "../templates/lib/verification/config.ts";

checkRunsAndClose();

const target = { id: "300000000000000091", name: "Mae" }, other = { id: "300000000000000092", name: "Fran" };
const absent = "300000000000000093";
const reads: Array<[string, Args]> = [["overview", {}], ["overview", { part: "panel" }], ...["waiting", "unfinished", "turned", "activity", "member"].map((view): [string, Args] =>
  ["people", { view, ...(view === "member" ? { member: target.id } : {}) }]), ["person", { member: target.id }]];
const methods: Array<[string, Args]> = [
  ...["approve", "deny", "verify", "remove", "reset", "unlink"].map((action): [string, Args] => ["act", { action, member: target.id }]),
  ...["raid_on", "raid_end", "raid_keep", "post_panel"].map((action): [string, Args] => ["act", { action }]),
  ["act", { action: "deny_all", before: Date.now() }], ["settings", { part: "raid", raidAt: 8 }],
];
const handlers: Array<["data" | "method", string, Args]> = [
  ...reads.map(([n, a]): ["data", string, Args] => ["data", n, a]), ...methods.map(([n, a]): ["method", string, Args] => ["method", n, a]),
];
function refused(run: Run, words: string, reason = "refused") {
  assert.deepEqual([run.outcome.reason, run.outcome.error, run.actions, run.sql], [reason, words, [], []]);
}
function flags(row: Args) { return Object.entries(row).filter(([key]) => key.startsWith("can_")).map(([, value]) => value); }

for (const storage of ["bot", "server"] as const) describe(`verification in ${storage} storage`, () => {
  async function prepare(kicks = false) {
    const rig = await start({ storage, kicks });
    await setUp(rig);
    configure(rig, { staffChannel: STAFF });
    ok(await rig.command("help", {}, { guild: B }));
    for (const [guild, person] of [[A, target], [B, other]] as const) {
      putMember(rig, person, { status: "pending", at: Date.now(), reason: `${person.name} asked for a review` }, guild);
      rig.execIn(guild, "insert into verification_events (guild_id,kind,at,user_id) values (?,'staff',?,?)", guild, Date.now(), person.id);
    }
    return rig;
  }
  let prepared: ReturnType<typeof prepare> | undefined;
  const world = () => prepared ??= prepare();

  test("every handler needs Manage Server alone and rejects caller and server ids in input before running", options, async () => {
    const rig = await world(), ui = (await currentUi()).verification!;
    for (const spec of [...Object.values(ui.data), ...Object.values(ui.methods)]) assert.deepEqual(spec.needs, ["manageServer"]);
    for (const [op, n, args] of handlers) for (const key of ["guild", "user", "actor", "server"]) {
      const run = await rig.pageAs("owner", op, `verification_${n}`, { ...args, [key]: other.id });
      assert.deepEqual([run.outcome.reason, run.sql, run.calls], ["request", [], []]);
    }
  });
  for (const who of ["owner", "manager"] as const) {
    test(`the ${who} reads every view and can change settings and decide a review without a configured staff role`, options, async () => {
      const rig = await prepare();
      // Manage Server itself makes someone verification staff, even with no staff role.
      for (const [name, args] of reads) ok(await rig.pageAs(who, "data", `verification_${name}`, args));
      const changed = await method(rig, "settings", { part: "raid", raidAt: 8 }, who);
      ok(changed); assert.deepEqual(changed.outcome.result, { done: "Saved Raid mode at." });
      const acted = await method(rig, "act", { action: "approve", member: target.id }, who);
      ok(acted); assert.deepEqual(acted.outcome.result, { done: "Approved. They get a ping in the verify channel." });
      assert.equal(rig.query("select status from verification_members where guild_id = ? and user_id = ?", A, target.id)[0]?.status, "verified");
    });
  }
  for (const kicks of [false, true]) test(`a manager's reads with KICKS ${kicks ? "on" : "off"} only look up the panel, staff names, kick permission and eligible role order`, options, async () => {
    const rig = await prepare(kicks), viewer = PAGE_PEOPLE.manager.user;
    const fetch = (id: string) => ({ method: "fetchMember", args: [A, id] });
    const server = { method: "getServer", args: [A] };
    const permission = { method: "memberPermissions", args: [A, viewer.id, null] };
    async function checked(name: string, args: Args, expected: Run["calls"]) {
      const run = await rig.pageAs("manager", "data", `verification_${name}`, args);
      ok(run);
      assert.deepEqual(run.calls, expected, JSON.stringify({ name, args }));
      return run.outcome.result as Answer;
    }
    await checked("overview", {}, []);
    await checked("overview", { part: "panel" }, [server]);
    for (const view of ["unfinished", "activity", "member"]) {
      await checked("people", { view, ...(view === "member" ? { member: target.id } : {}) }, []);
    }
    putMember(rig, viewer, { status: "pending", at: Date.now() });
    for (const holdsKick of [false, true]) {
      rig.inServer.set(`${A}:${viewer.id}`, holdsKick ? ["manageServer", "kick"] : ["manageServer"]);
      const waiting = await checked("people", { view: "waiting" }, kicks ? [permission] : []);
      assert.deepEqual(waiting.rows.map((r: Answer) => [r.id, r.can_kick]).sort(), [[target.id, kicks && holdsKick], [viewer.id, false]].sort());
      const person = await checked("person", { member: target.id }, kicks ? [fetch(target.id), permission] : [fetch(target.id)]);
      assert.equal(person.can_kick, kicks && holdsKick);
      assert.equal(person.missing_line, kicks && !holdsKick ? PAGE.missing.kick : undefined);
      const remove = kicks ? (holdsKick ? undefined : PAGE.missing.kick) : PAGE.removeHow(false);
      assert.equal(person.remove_line, remove);
      assert.equal(waiting.rows.find((r: Answer) => r.id === target.id).remove_line, remove);
      assert.equal(waiting.rows.find((r: Answer) => r.id === viewer.id).remove_line, undefined);
    }
    await checked("people", { view: "waiting", q: viewer.id }, []);

    // More names than the page may look up, and one decision by the viewer.
    const reviewers = Array.from({ length: 7 }, (_, i) => String(310000000000000000n + BigInt(i)));
    for (const [i, by] of [viewer.id, ...reviewers].entries()) {
      const id = i === 1 ? absent : String(320000000000000000n + BigInt(i));
      putMember(rig, { id, name: `Applicant ${i}` }, { status: "denied", by, at: Date.now() - i });
    }
    const turned = await rig.pageAs("manager", "data", "verification_people", { view: "turned" });
    ok(turned);
    assert.equal((turned.outcome.result as Answer).total, reviewers.length + 1);
    assert.ok(turned.calls.length <= 5);
    for (const call of turned.calls) {
      const id = String(call.args[1]);
      assert.ok(reviewers.includes(id));
      assert.deepEqual(call, fetch(id));
    }
    await checked("person", { member: absent }, [fetch(absent), fetch(reviewers[0]!)]);
    rig.exec("update verification_members set status = 'verified', by = '' where guild_id = ? and user_id = ?", A, absent);
    await checked("person", { member: absent }, [fetch(absent)]);
    rig.roles.set(absent, new Set([verifiedRole(rig)!]));
    await checked("person", { member: absent }, [fetch(absent), server, { method: "listRoles", args: [A] }, fetch(viewer.id)]);
    rig.inServer.set(`${A}:${absent}`, null);
    await checked("person", { member: absent }, [fetch(absent)]);
  });

  for (const who of ["member", "staff"] as const) test(`camel turns away the ${who} before any SQL or Discord call; core checks a lost Manage Server permission again`, options, async () => {
    const rig = await world();
    for (const [op, name, args] of handlers) {
      const run = await rig.pageAs(who, op, `verification_${name}`, args);
      refused(run, `This page ${op} is for server managers only`, "request");
      assert.deepEqual(run.calls, []);
      if (op === "method") refused(await rig.pageAs(who, op, `verification_${name}`, args, { rights: "manager" }), "You need Manage Server in this server to do that.");
    }
  });
  test("an editor outside the server reads every data handler and core refuses both methods before SQL", options, async () => {
    const rig = await world();
    for (const [name, args] of reads) ok(await rig.pageAs("editor", "data", `verification_${name}`, args));
    for (const [name, args] of methods) refused(await method(rig, name, args, "editor"), "Only people in Guild A can use this.");
  });
  test("an editor in the server without Manage Server can read the records and sees why every staff button is absent", options, async () => {
    const rig = await world(), key = `${A}:${PAGE_PEOPLE.editor.user.id}`;
    rig.inServer.set(key, []);
    try {
      for (const [n, args] of reads) ok(await rig.pageAs("editor", "data", `verification_${n}`, args));
      const p = await read(rig, "person", { member: target.id }, "editor");
      assert.equal(p.missing_line, "You can read this because you made or edit the bot. To act here, you need Manage Server in this server.");
      assert.deepEqual(flags(p), Array(7).fill(false));
      assert.deepEqual(flags((await read(rig, "people", { view: "waiting" }, "editor")).rows[0]), [false, false, false]);
      for (const [n, args] of methods) refused(await method(rig, n, args, "editor"), "You need Manage Server in this server to do that.");
    } finally { rig.inServer.delete(key); }
  });
  test("a manager in the other server sees its own rows; a guild A id behaves exactly like an absent id for every record action", options, async () => {
    const rig = await world();
    const before = rig.query("select * from verification_members where guild_id = ?", A);
    const who: PagePerson = "otherServer";
    for (const id of [target.id, absent]) rig.inServer.set(`${B}:${id}`, null);
    for (const [n, args] of reads) {
      const data = await read(rig, n, args, who);
      if (args.view === "waiting" || args.view === "activity") assert.deepEqual(data.rows.map((r: Args) => r.user_id), [other.id]);
      if (args.view === "member" || args.view === "turned" || args.view === "unfinished") assert.equal(data.total, 0);
      if (n === "overview" && !args.part) assert.equal(data.waiting, 1);
      assert.doesNotMatch(JSON.stringify(data), /Mae/);
    }
    for (const [action, words] of Object.entries({
      approve: "They aren't waiting for staff any more. Reload the page to see where they are.",
      deny: "They aren't waiting for staff any more. Reload the page to see where they are.",
      reset: "There's nothing to reset for them. Reload the page to see where they are.", unlink: "They have no Minecraft name linked.",
      verify: "They aren't in the server any more.", remove: "They aren't in the server any more.",
    })) for (const id of [target.id, absent]) {
      const run = await method(rig, "act", { action, member: id }, who);
      assert.deepEqual([run.outcome.reason, run.outcome.error, run.actions], ["refused", words, []]);
    }
    for (const id of [target.id, absent]) {
      assert.equal((await read(rig, "person", { member: id }, who)).status_line, "Hasn't pressed Verify. They aren't in the server.");
      assert.equal((await read(rig, "people", { view: "waiting", q: id }, who)).total, 0);
    }
    ok(await method(rig, "settings", { part: "raid", raidAt: 5 }, who));
    ok(await method(rig, "act", { action: "deny", member: other.id }, who));
    assert.deepEqual(rig.query("select * from verification_members where guild_id = ?", A), before);
    assert.deepEqual(rig.queryIn(B, "select status from verification_members where guild_id = ?", B), [{ status: "denied" }]);
  });
  test("a role-only staff member timed out by Discord cannot use the review, record, pending or raid cards; a timed-out manager cannot use either method", options, async () => {
    const rig = await prepare(), staff = PAGE_PEOPLE.staff.user, manager = PAGE_PEOPLE.manager.user;
    general(rig, { staffRoles: [IDS.roleA] });
    rig.roles.set(staff.id, new Set([IDS.roleA]));
    const words = TEXT.timedOut;
    assert.equal(words, "You're timed out in this server, so you can't do that until it ends.");
    try {
      for (const person of [staff, manager]) {
        TIMED_OUT.set(person.id, Date.now() + DAY); rig.inServer.set(`${A}:${person.id}`, ["view", "history"]);
      }
      const snapshot = () => ["verification_members", "verification_servers", "verification_events", "core_settings", "core_queue"].map(table => rig.query(`select * from ${table}`));
      const before = snapshot();
      const ids = [`ok:${target.id}`, `more:${target.id}`, ...["v", "r", "x", "u"].map(k => `rec:${k}:${target.id}`),
        "pend:all", "pend:pick", "pend:no", "pend:0", `pend:yes:${Date.now()}`, "raid:keep", "raid:end", "raid:deny"];
      const cards = [await denyCard(rig, target.id, "test", false, staff)];
      for (const id of ids) cards.push(await rig.click(`verification:${id}`, { user: staff, channel: STAFF, permissions: ["view", "history"] }));
      for (const run of cards) {
        ok(run); assert.equal(answer(run), words);
        assert.deepEqual(run.calls.filter(c => ["send", "edit", "addRole", "removeRole", "kick"].includes(c.method)), []);
      }
      for (const [n, args] of methods) refused(await method(rig, n, args, "manager"), words);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(rig.query("select * from core_queue"), []);
    } finally { TIMED_OUT.delete(staff.id); TIMED_OUT.delete(manager.id); }
  });
  test("when a public-link server denies the permission read, both methods stop before any SQL", options, async () => {
    const rig = await world();
    rig.refusals.set("memberPermissions", "This server hasn't allowed this bot to read roles.");
    try {
      for (const [name, args] of methods) refused(await method(rig, name, args, "manager"), "The bot can't check your permissions in this server.");
    } finally { rig.refusals.delete("memberPermissions"); }
  });
});

test("without verification kicks, the Deny window points to the installed moderation commands", options, async () => {
  const rig = await start({ modules: ["moderation"] });
  putMember(rig, target, { status: "pending", at: Date.now() });
  const { rows } = await read(rig, "people", { view: "waiting" });
  const person = await read(rig, "person", { member: target.id });
  for (const data of [rows[0], person]) {
    assert.deepEqual([data.can_deny, data.can_kick, data.remove_line], [true, false, PAGE.removeHow(true)]);
  }
});

test("Waiting shows whole years for older accounts and staff can still deny someone who left", options, async () => {
  const rig = await start(), now = Date.now();
  await setUp(rig);
  const present = account(400, "Kit", 1, now), gone = account(800, "Mae", 2, now);
  putMember(rig, present, { status: "pending", at: now - 2 * HOUR });
  putMember(rig, gone, { status: "pending", at: now - HOUR });
  // Discord can already report a departure before the bot hears the leave event.
  rig.inServer.set(`${A}:${gone.id}`, null);
  const person = await read(rig, "person", { member: gone.id });
  assert.deepEqual([person.can_approve, person.can_deny], [false, true]);
  ok(await rig.member("leave", { user: gone }));
  const waiting = await read(rig, "people", { view: "waiting" });
  assert.deepEqual(waiting.rows.map((r: Answer) => [r.id, r.account_line, r.tag, r.can_approve, r.can_deny]), [
    [present.id, PAGE.account("1 year", null), undefined, true, true],
    [gone.id, PAGE.account("2 years", null), PAGE.tag.left, false, true],
  ]);
});

test("the Member window attributes real misses to the emoji and question until the member is on a break", options, async () => {
  const rig = await start();
  await setUp(rig);
  configure(rig, { beforeSetup: false, checkNames: false });
  decisions(rig, { genuine: 0.05 });
  const user = account(400, "Kai"), other = account(800, "Min");
  const person = (id: string) => read(rig, "person", { member: id });
  const first = await press(rig, user);
  ok(first);
  const wrong = await tap(rig, user, first, { wrong: true });
  ok(wrong);
  assert.equal((await person(user.id)).misses_line, "Missed 1 time in the last 24 hours, at the emoji.");
  const question = await tap(rig, user, wrong);
  ok(question);
  const missed = await answerQuestion(rig, user, question, "asdfgh");
  ok(missed);
  assert.ok(answer(missed).includes(TEXT.answerMiss));
  assert.equal((await person(user.id)).misses_line, PAGE.misses(2) + PAGE.missesAt.mixedAll(1, 1));
  // An earlier try still counts in the total, but only the open try records which steps they missed.
  rig.exec("insert into verification_events (guild_id, user_id, kind, at) values (?, ?, 'miss', ?)", A, user.id, Date.now() - 20 * HOUR);
  assert.equal((await person(user.id)).misses_line, PAGE.misses(3) + PAGE.missesAt.mixedLast(2, 1, 1));

  let card = await press(rig, other);
  ok(card);
  for (let i = 0; i < 3; i++) {
    card = await tap(rig, other, card, { wrong: true });
    ok(card);
  }
  assert.ok(answer(card).includes(TEXT.threeMisses));
  const paused = await person(other.id);
  assert.equal(paused.misses_line, PAGE.misses(3) + PAGE.missesAt.unknown);
  assert.match(paused.break_line, /^A break after too many misses\. They can try again in /);
});

test("when the host won't say what a presser holds, the cards and the page say so instead of calling them not staff", options, async t => {
  const rig = await start({ kicks: true }), manager = PAGE_PEOPLE.manager.user, staff = PAGE_PEOPLE.staff.user;
  await setUp(rig);
  configure(rig, { staffChannel: STAFF });
  putMember(rig, target, { status: "pending", at: Date.now(), reason: "Mae asked for a review" });
  // A server reached by a public link that allowed neither roles nor moderation: the host refuses the read itself.
  const consent = "This server hasn't allowed this bot to read roles. Its link is off, so nobody can allow it there for now.";
  const words = TEXT.cantCheck, rows = () => rig.query("select * from verification_members order by user_id");
  assert.equal(words, "The bot can't check your permissions in this server.");
  const kept = rows();
  rig.refusals.set("memberPermissions", consent);
  try {
    // A manager with no staff role is staff by Discord permission alone, so the read decides it.
    const approve = await rig.click(`verification:ok:${target.id}`, { user: manager, channel: STAFF, permissions: ["manageServer"] });
    ok(approve); assert.equal(answer(approve), words);
    // Staff by role pass without it, and Deny's "Also remove them" asks the presser's Kick Members.
    general(rig, { staffRoles: [IDS.roleA] }); rig.roles.set(staff.id, new Set([IDS.roleA]));
    const remove = await denyCard(rig, target.id, "Read the rules.", true, staff);
    ok(remove); assert.equal(answer(remove), words);
    assert.deepEqual(rows(), kept);
  } finally { rig.refusals.delete("memberPermissions"); }
  // The page: camel's door reads its caller first (a page call may read its own caller there). Should the module's own
  // read be refused after it, the page gets the same words, and nothing is written.
  let reads = 0;
  t.mock.method(rig.refusals, "get", (key: string) => key === "memberPermissions" && ++reads > 1 ? consent : Map.prototype.get.call(rig.refusals, key));
  const page = await method(rig, "act", { action: "approve", member: target.id }, "manager");
  assert.deepEqual([page.outcome.reason, page.outcome.error, page.actions], ["refused", PAGE.refusal.cantCheck, []]);
  assert.equal(reads, 2);
  assert.deepEqual(rows(), kept);
});

test("a moderator by Discord permission alone who is timed out is told so on the cards, and a member who only reads is told only staff can", options, async () => {
  const rig = await start(), staff = PAGE_PEOPLE.staff.user, member = PAGE_PEOPLE.member.user;
  await setUp(rig);
  configure(rig, { staffChannel: STAFF });
  putMember(rig, target, { status: "pending", at: Date.now(), reason: "Mae asked for a review" });
  // No staff roles: Dee is staff only by Kick, Ban and Timeout, which Discord leaves out while she's timed out.
  TIMED_OUT.set(staff.id, Date.now() + DAY);
  for (const person of [staff, member]) rig.inServer.set(`${A}:${person.id}`, ["view", "history"]);
  try {
    for (const id of [`ok:${target.id}`, `rec:x:${target.id}`, "raid:end"]) {
      const timedOut = await rig.click(`verification:${id}`, { user: staff, channel: STAFF, permissions: ["view", "history"] });
      ok(timedOut); assert.equal(answer(timedOut), TEXT.timedOut, id);
      const reader = await rig.click(`verification:${id}`, { user: member, channel: STAFF, permissions: ["view", "history"] });
      ok(reader); assert.equal(answer(reader), TEXT.onlyStaff, id);
    }
    assert.equal(rig.query<{ status: string }>("select status from verification_members where user_id = ?", target.id)[0]?.status, "pending");
  } finally { TIMED_OUT.delete(staff.id); }
});
