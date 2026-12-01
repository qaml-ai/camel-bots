// Who may do what on moderation's dashboard (templates/lib/moderation/dashboard.ts, behind core's admit in compose.ts):
// its five page data and seven methods called as camel calls them (tests/template-harness.ts, PAGE_PEOPLE), on a server
// with a case of each kind, an appeal, a raid on and members with strikes, beside a second server. A read goes by
// camel's word for who is calling. An action asks Discord about the person every time, and then the plain functions
// the cards call check the action's own permission (Ban Members to ban, unban, accept a ban's appeal or ban a raid's
// accounts). Nothing the page sends names the server or the person, and one server's ids reach nothing in the other.
import { describe, test } from "node:test";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import assert from "node:assert/strict";
import { Permissions } from "../src/discord/api.ts";
import { memberPermissions } from "../src/discord/manage.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import {
  A as CHANNEL_A, ALERTS, B as CHANNEL_B, C as CHANNEL_C, calls, cases, decideWith, jobs, message, newAccount, ok, replyText, rigWith as originalRigWith, rowValue, send, setRow, setStaff, skip, snowflake,
  TIMED_OUT, type Person,
} from "./templates-moderation-rig.ts";


/** Register all moderation dashboard permission tests for one storage mode. */
export function registerModerationPageWhoSuite(storage: "bot" | "server"): void {
  describe(`moderation page permissions: ${storage} storage`, () => {
  const rigWith = async () => {
    const { files, modules } = await assembleTemplate(["moderation"]);
    files["bot.ts"] = botTs(modules, true, storage);
    return originalRigWith(files);
  };

  const options = { skip, timeout: 240_000 };
  const GUILD_A = IDS.guildA, GUILD_B = IDS.guildB;
  const name = (short: string) => `moderation_${short}`;
  const DATA = ["overview", "cases", "people", "person", "case"];
  const METHODS = ["answer", "undo", "unstrike", "act", "appeal", "allow_appeals", "raid"];
  type Args = Record<string, unknown>;
  type Op = "data" | "method";

  // The spec's words (section 4.3 and core's admit).
  const WORDS = {
    ban: "You need Ban Members in this server to do that.",
    kick: "You need Kick Members in this server to do that.",
    timeout: "You need Timeout Members in this server to do that.",
    manage: "You need Manage Server in this server to do that.",
    timedOut: "You're timed out in this server, so you can't do that until it ends.",
    cantCheck: "The bot can't check your permissions in this server.",
    notIn: "Only people in Guild A can use this.",
    reload: "That didn't work. Reload the page and try again.",
    caseGone: "That case is gone.",
    strikeGone: "That strike is gone.",
    appealGone: "That appeal is gone.",
    notStopped: "Their appeals aren't stopped.",
    raidOver: "That raid is over.",
  };

  // ── Asking, and what came back ──

  /** One of the people, calling the page's handlers by their short names. */
  const caller = (rig: TemplateRig, who: PagePerson, as: PageAs = {}) =>
    (op: Op, short: string, args: Args = {}) => rig.pageAs(who, op, name(short), args, as);

  /** The call went through: its answer. */
  function answered(run: Run): any {
    assert.equal(run.outcome.ok, true, `${run.outcome.reason ?? ""}: ${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
    return run.outcome.result;
  }

  /** The bot said no, in exactly these words, and changed nothing in Discord. */
  function said(run: Run, words: string) {
    assert.equal(run.outcome.ok, false, `it went through: ${JSON.stringify(run.outcome.result)}`);
    assert.equal(run.outcome.reason, "refused", run.outcome.error);
    assert.equal(run.outcome.error, words);
    assert.deepEqual(run.actions, []);
  }

  /**
   * Refused at the module's door, before any of its code: one look at the person's permissions, no SQL at all (and their
   * member, when the permissions read as a timed-out member's: `reads`).
   */
  function gated(run: Run, words: string, reads = ["memberPermissions"]) {
    said(run, words);
    assert.deepEqual(run.sql, []);
    assert.deepEqual(run.calls.map(call => call.method), reads);
  }

  /** camel-bots turned the call away itself: none of the bot's code ran. */
  function turnedAway(run: Run, pattern: RegExp) {
    assert.equal(run.outcome.ok, false, `it went through: ${JSON.stringify(run.outcome.result)}`);
    assert.equal(run.outcome.reason, "request", run.outcome.error);
    assert.match(run.outcome.error ?? "", pattern);
    assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
  }

  /** Every text inside a value. */
  function strings(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(strings);
    if (value && typeof value === "object") return Object.values(value).flatMap(strings);
    return [];
  }
  /** The ids of `marks` any Discord call of the run named. */
  const touches = (run: Run, marks: readonly string[]) => strings(run.calls.map(call => call.args)).filter(arg => marks.includes(arg));

  /** A server's rows, all of them: what a refused call must leave as it was. */
  const TABLES = [
    ["moderation_cases", "guild_id", "case_id"], ["moderation_members", "guild_id", "user_id"], ["moderation_raids", "guild_id", "raid_id"],
    ["moderation_server", "guild_id", "key"], ["core_queue", "guild", "id"], ["core_timers", "guild", "module, kind, key"],
  ] as const;
  const stateOf = (rig: TemplateRig, guild: string = GUILD_A) =>
    JSON.stringify(TABLES.map(([table, column, order]) => rig.queryIn(guild, `select * from ${table} where ${column} = ? order by ${order}`, guild)));
  const statusOf = (rig: TemplateRig, id: number) => rig.query<{ status: string }>("select status from moderation_cases where guild_id = ? and case_id = ?", GUILD_A, id)[0]?.status;

  // ── The server ──

  /** A member's appeal from the DM about their case (its Appeal form, submitted). */
  const appealFrom = (rig: TemplateRig, user: Person, caseId: number) => send(rig, {
    kind: "interaction", guild: null, channel: "200000000000000077", user, customId: `moderation:appeal:${GUILD_A}:${caseId}`,
    interaction: { id: snowflake(), token: "rig" }, message: { id: snowflake() }, modal: "moderation-appeal",
    fields: { what: "I posted a link once", why: "It was a mistake" },
  });

  /**
   * Guild A with a case of each kind, made as the bot makes them: something the bot removed (Hal's strike), an Unsure
   * flag (Ivy), someone at risk (Sam), two staff bans (Kim's, and Jo's, which she appealed), a staff strike (Lee, whose
   * appeals are stopped) and a raid on (a join flood of day-old accounts, three of which post an invite). Guild B has one
   * case of its own, under an id guild A doesn't have.
   */
  async function seeded() {
    const rig = await rigWith();
    const [hal, ivy, sam, jo, kim, lee, max] = ["Hal", "Ivy", "Sam", "Jo", "Kim", "Lee", "Max"].map(who => newAccount(300, who)) as [Person, Person, Person, Person, Person, Person, Person];
    decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
    ok(await message(rig, "you're so dumb nobody wants you here", { user: hal }));
    decideWith(rig, { respect: 0.95 }, { respect: 0.82 });
    ok(await message(rig, "honestly you're a clown", { user: ivy, channel: CHANNEL_B }));
    decideWith(rig, { selfharm: 0.95 });
    ok(await message(rig, "i don't want to be here anymore, i want to hurt myself", { user: sam, channel: CHANNEL_C }));
    decideWith(rig, {});
    ok(await rig.command("mod ban", { member: kim.id, reason: "spam" }));
    ok(await rig.command("mod ban", { member: jo.id, reason: "spam" }));
    ok(await rig.command("mod warn", { member: lee.id, reason: "be kind" }));
    const caseOf = (user: Person, kind: string) => {
      const found = cases(rig, user.id).find(c => c.kind === kind);
      assert.ok(found, `${user.name} has a ${kind} case`);
      return found.case_id;
    };
    const joBan = caseOf(jo, "ban");
    ok(await appealFrom(rig, jo, joBan));
    const received = storage === "server" ? (await rig.alarm("moderation:appeals"))! : rig.runs.at(-1)!;
    ok(received);
    assert.ok(rig.query<{ appeal: string }>("select appeal from moderation_cases where guild_id = ? and case_id = ?", GUILD_A, joBan)[0]?.appeal, `Jo's appeal is waiting: ${JSON.stringify(received.logs)}`);
    rig.exec("insert into moderation_members (guild_id, user_id, first_seen, no_appeals) values (?, ?, ?, 1) on conflict (guild_id, user_id) do update set no_appeals = 1", GUILD_A, lee.id, Date.now());
    const joiners = Array.from({ length: 12 }, (_, i) => newAccount(1, `J${i}`));
    for (const user of joiners) await rig.member("join", { user });
    for (const user of joiners.slice(0, 3)) await message(rig, "join https://discord.gg/abcdefg", { user, channel: CHANNEL_A });
    const [raid] = rig.query<{ raid_id: number; state: string }>("select raid_id, state from moderation_raids where guild_id = ? order by raid_id desc", GUILD_A);
    assert.equal(raid?.state, "on", "a raid is on");
    ok(await rig.command("mod history", { member: max.id }, { guild: GUILD_B }));
    rig.execIn(GUILD_B, "insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, rule_id, strikes, status, notes, at) values (?, 700, ?, 'Max', 'remove', 'respect', 1, 'open', ?, ?)",
      GUILD_B, max.id, JSON.stringify({ kind: "removal", embed: { title: "Removed · Be respectful" } }), Date.now());
    return {
      rig, hal, ivy, sam, jo, kim, lee, max, raidId: raid!.raid_id, inB: 700,
      removal: caseOf(hal, "remove"), unsure: caseOf(ivy, "unsure"), safety: caseOf(sam, "safety"), kimBan: caseOf(kim, "ban"), joBan, leeWarn: caseOf(lee, "warn"),
    };
  }
  type World = Awaited<ReturnType<typeof seeded>>;

  /** One seeded server for the tests that only read, or are refused (a refusal keeps nothing). */
  let shared: Promise<World> | undefined;
  const world = () => shared ??= seeded();
  test.after(async () => { if (shared) (await shared).rig.close(); });

  /** A call of each data handler (each list view), at the server's rows. */
  const reads = (w: World): Array<[string, Args]> => [
    ["overview", {}], ["cases", { view: "open" }], ["cases", { view: "appeals" }], ["cases", { view: "all" }], ["cases", { view: "member", member: w.hal.id }],
    ["people", {}], ["people", { who: "all" }], ["person", { member: w.hal.id }], ["case", { case: w.removal }],
  ];
  /** A call of each method, as each of the cards' buttons would make it. */
  const acts = (w: World): Array<[string, Args]> => [
    ["answer", { case: w.removal, answer: "right" }], ["answer", { case: w.unsure, answer: "remove" }], ["answer", { case: w.safety, answer: "onit" }],
    ["undo", { case: w.removal }], ["undo", { case: w.kimBan }], ["unstrike", { case: w.leeWarn }],
    ["act", { member: w.ivy.id, what: "ban" }], ["act", { member: w.hal.id, what: "note", note: "watch the links" }],
    ["appeal", { case: w.joBan, answer: "accept" }], ["appeal", { case: w.joBan, answer: "stop" }], ["allow_appeals", { member: w.lee.id }],
    ["raid", { raid: String(w.raidId), what: "ban" }], ["raid", { raid: String(w.raidId), what: "end" }],
  ];
  /** Everything that takes Ban Members: a ban, the raid's ban, undoing a staff ban, accepting a ban's appeal. */
  const bans = (w: World): Array<[string, Args]> => [
    ["act", { member: w.ivy.id, what: "ban" }], ["act", { member: w.ivy.id, what: "ban", length: "7d", delete: "none", reason: "spam" }],
    ["raid", { raid: String(w.raidId), what: "ban" }], ["undo", { case: w.kimBan }], ["appeal", { case: w.joBan, answer: "accept" }],
  ];
  /** Server A's ids a call from server B must never name to Discord: the server, Mod alerts, its cards. */
  const marksOf = (w: World) => [GUILD_A, ALERTS,
    ...w.rig.query<{ id: string }>("select card_id as id from moderation_cases where guild_id = ? and card_id != '' union select card_id from moderation_raids where guild_id = ? and card_id != ''", GUILD_A, GUILD_A).map(row => row.id)];

  /** Reads every part of the page with no ban offered, and every ban, unban and accept of a ban's appeal is refused in the same words. */
  async function readsButCannotBan(w: World, as: ReturnType<typeof caller>) {
    for (const [short, args] of reads(w)) answered(await as("data", short, args));
    assert.deepEqual((await as("data", "cases", { view: "all" })).calls, [], "History asks Discord nothing");
    assert.deepEqual((await as("data", "people")).calls, [], "People asks Discord nothing");
    assert.equal(answered(await as("data", "overview")).raid?.can_ban, false);
    assert.equal(answered(await as("data", "person", { member: w.ivy.id })).can_ban, false);
    assert.equal(answered(await as("data", "case", { case: w.kimBan })).can_undo, false, "undoing a ban takes Ban Members");
    const joBan = answered(await as("data", "case", { case: w.joBan }));
    assert.deepEqual([joBan.can_answer, joBan.can_accept], [true, false], "Keep it, and no Accept: accepting a ban's appeal unbans");
    const appeal = answered(await as("data", "cases", { view: "appeals" })).rows.find((row: any) => row.id === w.joBan);
    assert.deepEqual([appeal?.can_answer, appeal?.can_accept], [true, false], "the same on its row");
    const before = stateOf(w.rig);
    // Every one is tried, so a failure lists each ban that went through.
    const through: string[] = [];
    for (const [short, args] of bans(w)) {
      const run = await as("method", short, args);
      if (run.outcome.ok || run.outcome.error !== WORDS.ban) through.push(`${short} ${JSON.stringify(args)}: ${run.outcome.ok ? `went through (${["ban", "unban"].flatMap(method => calls(run, method)).length} ban or unban)` : run.outcome.error}`);
      else assert.deepEqual([calls(run, "ban"), calls(run, "unban"), run.actions], [[], [], []], `${short} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(through, [], "each ban refused, in the same words");
    assert.equal(stateOf(w.rig), before, "nothing was kept");
    assert.deepEqual(jobs(w.rig, "raidban"), []);
  }

  // ── B.1 The owner ──

  test("the bot's owner, who owns the server: reads every part of the page with every action offered, and one method of each kind goes through", options, async () => {
    const w = await seeded();
    const { rig } = w;
    try {
      const as = caller(rig, "owner");
      for (const [short, args] of reads(w)) answered(await as("data", short, args));
      const overview = answered(await as("data", "overview"));
      assert.deepEqual([overview.raid?.raid_id, overview.raid?.can_ban], [String(w.raidId), true]);
      assert.ok(overview.raid.accounts > 0);
      const open = answered(await as("data", "cases", { view: "open" }));
      for (const id of [w.removal, w.unsure, w.safety]) assert.ok(open.rows.some((row: any) => row.id === id), `case ${id} is open`);
      const removalRow = open.rows.find((row: any) => row.id === w.removal);
      assert.deepEqual([removalRow.can_right, removalRow.can_undo], [true, true]);
      assert.ok(answered(await as("data", "cases", { view: "appeals" })).rows.some((row: any) => row.id === w.joBan && row.can_answer === true && row.can_accept === true));
      const history = await as("data", "cases", { view: "all" });
      assert.ok(answered(history).total > 0);
      assert.deepEqual(history.calls, [], "History asks Discord nothing");
      const people = await as("data", "people");
      assert.ok(answered(people).rows.some((row: any) => row.id === w.hal.id && row.strikes === 1), "Hal has a strike");
      assert.deepEqual(people.calls, [], "People asks Discord nothing");
      const ivy = answered(await as("data", "person", { member: w.ivy.id }));
      assert.deepEqual([ivy.can_warn, ivy.can_timeout, ivy.can_kick, ivy.can_ban], [true, true, true, true]);
      assert.equal(answered(await as("data", "person", { member: w.lee.id })).can_allow, true);
      assert.equal(answered(await as("data", "case", { case: w.kimBan })).can_undo, true);

      assert.deepEqual(answered(await as("method", "answer", { case: w.removal, answer: "right" })), { done: "Thanks. The bot will keep doing this." });
      const unbanned = await as("method", "undo", { case: w.kimBan });
      assert.deepEqual(answered(unbanned), { done: "Undone. They're unbanned." });
      assert.deepEqual(calls(unbanned, "unban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.kim.id]]);
      assert.deepEqual(answered(await as("method", "unstrike", { case: w.leeWarn })), { done: "Done." });
      const banned = await as("method", "act", { member: w.ivy.id, what: "ban" });
      assert.deepEqual(answered(banned), { done: "Done." });
      assert.deepEqual(calls(banned, "ban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.ivy.id]]);
      const accepted = await as("method", "appeal", { case: w.joBan, answer: "accept" });
      assert.deepEqual(answered(accepted), { done: "Accepted. They'll see it when they press Check my appeal." });
      assert.deepEqual(calls(accepted, "unban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.jo.id]]);
      assert.deepEqual(answered(await as("method", "allow_appeals", { member: w.lee.id })), { done: "They can appeal again." });
      assert.deepEqual(answered(await as("method", "raid", { raid: String(w.raidId), what: "ban" })), { done: `Banning ${overview.raid.accounts} accounts.` }, "an old tab's Ban, with no count: all of them");

      assert.deepEqual([w.removal, w.kimBan, w.joBan].map(id => statusOf(rig, id)), ["right", "undone", "accepted"]);
      assert.deepEqual(rig.query("select cleared from moderation_cases where guild_id = ? and case_id = ?", GUILD_A, w.leeWarn), [{ cleared: 1 }]);
      assert.deepEqual(rig.query("select no_appeals from moderation_members where guild_id = ? and user_id = ?", GUILD_A, w.lee.id), [{ no_appeals: 0 }]);
      assert.equal(jobs(rig, "raidban").length, overview.raid.accounts, "the raid's accounts, queued to be banned");
    } finally { rig.close(); }
  });

  // ── B.2 Manage Server, no Ban Members ──

  test("Manage Server without Ban Members (Bo): reads every part, History and People with no call to Discord, and every flag that takes Ban, Kick or Timeout Members is false", options, async () => {
    const w = await seeded();
    const { rig } = w;
    try {
      const as = caller(rig, "manager");
      for (const [short, args] of reads(w)) answered(await as("data", short, args));
      for (const args of [{ view: "all" }, { view: "all", q: "Hal" }, { view: "all", what: "ban", by: "staff", when: "7d" }]) {
        assert.deepEqual((await as("data", "cases", args)).calls, [], `History ${JSON.stringify(args)}`);
      }
      for (const args of [{}, { who: "all" }, { q: "Lee" }]) assert.deepEqual((await as("data", "people", args)).calls, [], `People ${JSON.stringify(args)}`);
      const overview = answered(await as("data", "overview"));
      assert.ok(overview.raid.accounts > 0);
      assert.equal(overview.raid.can_ban, false);
      const ivy = answered(await as("data", "person", { member: w.ivy.id }));
      assert.deepEqual([ivy.can_warn, ivy.can_timeout, ivy.can_kick, ivy.can_ban], [false, false, false, false]);
      assert.equal(answered(await as("data", "person", { member: w.lee.id })).can_allow, true, "Manage Server lets them allow appeals again");
      assert.equal(answered(await as("data", "case", { case: w.kimBan })).can_undo, false, "undoing a ban takes Ban Members");
      const removal = answered(await as("data", "case", { case: w.removal }));
      assert.deepEqual([removal.can_right, removal.can_undo], [true, true], "a removal's Right call and Undo take Manage Server only");
    } finally { rig.close(); }
  });

  test("Manage Server without Ban Members (Bo): told they need Ban Members to ban, ban the raid's accounts, undo a staff ban or accept a ban's appeal (and Kick or Timeout Members to kick, time out or warn), nothing done; Right call and a note go through", options, async () => {
    const w = await seeded();
    const { rig } = w;
    try {
      const as = caller(rig, "manager");
      const before = stateOf(rig);
      const refused: Array<[string, Args, string]> = [
        ...bans(w).map(([short, args]): [string, Args, string] => [short, args, WORDS.ban]),
        ["act", { member: w.ivy.id, what: "kick" }, WORDS.kick], ["act", { member: w.ivy.id, what: "timeout", length: "1d" }, WORDS.timeout],
        ["act", { member: w.ivy.id, what: "warn", reason: "be kind" }, WORDS.timeout],
      ];
      for (const [short, args, words] of refused) {
        const run = await as("method", short, args);
        said(run, words);
        assert.deepEqual(["ban", "unban", "kick", "timeout", "dm"].flatMap(method => calls(run, method)), [], `${short} ${JSON.stringify(args)}`);
      }
      assert.equal(stateOf(rig), before, "nothing was kept");
      assert.deepEqual(jobs(rig, "raidban"), []);

      assert.deepEqual(answered(await as("method", "answer", { case: w.removal, answer: "right" })), { done: "Thanks. The bot will keep doing this." });
      assert.equal(statusOf(rig, w.removal), "right");
      assert.deepEqual(answered(await as("method", "act", { member: w.hal.id, what: "note", note: "watch the links" })), { done: "Note added." });
      assert.deepEqual(rig.query("select by_id, reason from moderation_cases where guild_id = ? and user_id = ? and kind = 'note'", GUILD_A, w.hal.id), [{ by_id: IDS.bo, reason: "watch the links" }]);
    } finally { rig.close(); }
  });

  // ── B.3 An owner or editor without the permission ──

  test("someone camel calls the bot's owner, in the server with Manage Server and not Ban Members, reads the page and is told they need Ban Members for every ban", options, async () => {
    const w = await seeded();
    try {
      await readsButCannotBan(w, caller(w.rig, "manager", { rights: "owner" }));
    } finally { w.rig.close(); }
  });

  // The server changed owner from Bo to Ada: Discord says so (getServer, and every permission for Ada), and the bot's
  // row of the server's facts (cases.ts serverFacts, kept a day) still names Bo. The plain functions' mayDo (exempt.ts)
  // goes by Discord's permission read alone, as the page's flags do.
  function ownerChanged(w: World) {
    w.rig.inServer.set(`${GUILD_A}:${IDS.bo}`, ["manageServer"]);
    setRow(w.rig, GUILD_A, "owner", { ...(rowValue(w.rig, GUILD_A, "owner") ?? { name: "Test server" }), owner: IDS.bo, at: Date.now() });
  }
  const cardOf = (w: World, id: number) => w.rig.query<{ card_id: string }>("select card_id from moderation_cases where guild_id = ? and case_id = ?", GUILD_A, id)[0]!.card_id;
  const appealCardOf = (w: World, id: number) => (JSON.parse(w.rig.query<{ notes: string }>("select notes from moderation_cases where guild_id = ? and case_id = ?", GUILD_A, id)[0]!.notes) as { appealCard: string }).appealCard;
  const raidCardOf = (w: World) => w.rig.query<{ card_id: string }>("select card_id from moderation_raids where guild_id = ? and raid_id = ?", GUILD_A, w.raidId)[0]!.card_id;
  /** Each card press that bans or unbans, by someone: Ban on a removal card (its form), Undo on a staff ban, Accept on a ban's appeal, the raid card's Ban and its Ban them. */
  const cardBans = (w: World, user: Person): Array<[string, () => Promise<Run>]> => [
    ["Ban on Hal's removal card", () => w.rig.click(`moderation:ban:${w.hal.id}:${w.removal}`, { messageId: cardOf(w, w.removal), channel: ALERTS, user, modal: "moderation-ban", fields: { reason: "spam", delete: "86400", length: "0" } })],
    ["Undo on Kim's ban card", () => w.rig.click(`moderation:undo:${w.kimBan}`, { messageId: cardOf(w, w.kimBan), channel: ALERTS, user })],
    ["Accept on Jo's appeal card", () => w.rig.click(`moderation:acc:${w.joBan}`, { messageId: appealCardOf(w, w.joBan), channel: ALERTS, user, modal: "moderation-answer", fields: { note: "" } })],
    ["Ban on the raid card", () => w.rig.click(`moderation:raid:ban:${w.raidId}`, { messageId: raidCardOf(w), channel: ALERTS, user })],
    ["Ban them on the raid card", () => w.rig.click(`moderation:raid:banyes:${w.raidId}`, { messageId: raidCardOf(w), channel: ALERTS, user })],
  ];

  test("after the server changes owner, the old owner (Bo, Manage Server only, still named in the bot's kept row) can't ban, unban, accept a ban's appeal or ban the raid's accounts from a card or from the page", options, async () => {
    const w = await seeded();
    const { rig } = w;
    try {
      ownerChanged(w);
      assert.equal(rowValue(rig, GUILD_A, "owner").owner, IDS.bo, "the kept row names the old owner");
      const before = stateOf(rig);
      for (const [what, press] of cardBans(w, { id: IDS.bo, name: "Bo" })) {
        const run = await press();
        assert.match(replyText(run), /^You need Discord's Ban Members permission to (un)?ban from a card\.$/, what);
        assert.deepEqual([calls(run, "ban"), calls(run, "unban")], [[], []], what);
      }
      assert.equal(stateOf(rig), before, "nothing was kept");
      await readsButCannotBan(w, caller(rig, "manager"));
      assert.equal(rowValue(rig, GUILD_A, "owner").owner, IDS.bo, "the kept row still names Bo");
    } finally { rig.close(); }
  });

  test("after the server changes owner, the owner now (Ada, whom Discord gives every permission) bans and unbans from a card and from the page while the bot's kept row names someone else", options, async () => {
    const w = await seeded();
    const { rig } = w;
    try {
      ownerChanged(w);
      const [ban, undo] = cardBans(w, { id: IDS.ada, name: "Ada" });
      const banned = await ban![1]();
      assert.deepEqual(calls(banned, "ban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.hal.id]], "Ban on the card");
      const unbanned = await undo![1]();
      assert.deepEqual(calls(unbanned, "unban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.kim.id]], "Undo on the ban's card");
      const as = caller(rig, "owner");
      assert.equal(answered(await as("data", "person", { member: w.ivy.id })).can_ban, true);
      const fromPage = await as("method", "act", { member: w.ivy.id, what: "ban" });
      answered(fromPage);
      assert.deepEqual(calls(fromPage, "ban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.ivy.id]], "Ban on the page");
      const accepted = await as("method", "appeal", { case: w.joBan, answer: "accept" });
      answered(accepted);
      assert.deepEqual(calls(accepted, "unban").map(call => call.args.slice(0, 2)), [[GUILD_A, w.jo.id]], "Accept on the page");
      assert.equal(rowValue(rig, GUILD_A, "owner").owner, IDS.bo, "the kept row still names Bo");
    } finally { rig.close(); }
  });

  // ── B.4, B.5 Staff without Manage Server, and a plain member ──

  for (const [who, label] of [["staff", "staff without Manage Server (Dee: kick, ban, time out)"], ["member", "a plain member (Cy)"]] as const) {
    test(`${label}: camel turns them away from every read and every method, and none of the bot's code runs`, options, async () => {
      const w = await world();
      const as = caller(w.rig, who);
      for (const [short, args] of reads(w)) turnedAway(await as("data", short, args), /^This page data is for server managers only$/);
      for (const [short, args] of acts(w)) turnedAway(await as("method", short, args), /^This page method is for server managers only$/);
      assert.deepEqual([...new Set(acts(w).map(([short]) => short))].sort(), [...METHODS].sort(), "every method was tried");
    });
  }

  // ── B.6 An editor who isn't in the server ──

  // Security round two, ruling 33: Discord leaves a timed-out member View Channel and Read Message History alone, and
  // the host's memberPermissions (src/discord/manage.ts) now says so, so the page's gate and the cards' checks see it.
  // Round three, ruling 41: the door says he is timed out (his member read only then), not a permission he holds.
  test("a moderator the owner timed out (Manage Server, Ban, Kick and Timeout Members by role) is refused every method at the page's door, told he is timed out, and every staff button on a card, lifting his own timeout too; his permissions come back when it ends; the owner is unaffected", options, async () => {
    const rig = await rigWith();
    try {
      const mo = newAccount(300, "Mo"), troll = newAccount(300, "Troll"), MODS = "100000000000000011";
      const roles = [
        { id: GUILD_A, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY) },
        { id: MODS, permissions: String(Permissions.MANAGE_GUILD | Permissions.BAN_MEMBERS | Permissions.KICK_MEMBERS | Permissions.MODERATE_MEMBERS) },
      ];
      // What the host answers for Mo, by the host's own function.
      const hostSays = (timedOutUntil?: number) => memberPermissions({ id: GUILD_A, owner: IDS.ada }, roles, { id: mo.id, roles: [MODS], ...(timedOutUntil ? { timedOutUntil } : {}) }, null);
      const key = `${GUILD_A}:${mo.id}`, asMo = (op: Op, short: string, args: Args = {}) => rig.page(op, name(short), args, { user: mo, rights: "manager" });
      rig.inServer.set(key, hostSays());
      rig.roles.set(mo.id, new Set([MODS]));
      decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
      ok(await message(rig, "you're so dumb nobody wants you here", { user: troll }));
      const removal = cases(rig, troll.id)[0]!;
      decideWith(rig, {});
      assert.equal(answered(await asMo("data", "person", { member: troll.id })).can_ban, true, "before: Mo may ban");

      ok(await rig.command("mod timeout", { member: mo.id, duration: "1d", reason: "cool off" }));
      const timeout = cases(rig, mo.id).at(-1)!.case_id;
      rig.inServer.set(key, hostSays(Date.now() + 86_400_000));
      assert.deepEqual(rig.inServer.get(key), ["view", "history"]);
      const before = stateOf(rig);
      for (const [short, args] of [["act", { member: troll.id, what: "ban" }], ["act", { member: troll.id, what: "warn", reason: "x" }], ["undo", { case: removal.case_id }],
        ["undo", { case: timeout }], ["raid", { raid: "1", what: "end" }]] as Array<[string, Args]>) gated(await asMo("method", short, args), WORDS.timedOut, ["memberPermissions", "fetchMember"]);
      const person = answered(await asMo("data", "person", { member: troll.id }));
      assert.deepEqual([person.can_warn, person.can_timeout, person.can_kick, person.can_ban], [false, false, false, false], "the member window offers nothing");
      const card = await rig.click(`moderation:ban:${troll.id}:${removal.case_id}`, { messageId: removal.card_id, channel: ALERTS, user: mo, modal: "moderation-ban", fields: { reason: "spam" } });
      assert.match(replyText(card), /^Only staff can use these buttons\./);
      assert.deepEqual(calls(card, "ban"), []);
      assert.equal(stateOf(rig), before, "nothing done");

      rig.inServer.set(key, hostSays(Date.now() - 1000));
      assert.ok(rig.inServer.get(key)!.includes("ban"), "a timeout that ended takes nothing");
      ok(await rig.pageAs("owner", "method", name("act"), { member: troll.id, what: "ban" }));
      assert.deepEqual(cases(rig, troll.id).map(c => c.kind), ["remove", "ban"], "the owner bans");
    } finally { rig.close(); }
  });

  // Security round three, ruling 40: a moderator who is staff by a staff role keeps that role while timed out, and the
  // cards asked only the role. The staff check reads the member it already reads for the role, and says why.
  test("a moderator who is staff by a staff role alone (no Discord permission), timed out: every card button says \"You're timed out in this server, so you can't do that until it ends.\" and nothing is done; when it ends he may press again", options, async () => {
    const rig = await rigWith();
    try {
      const mo = newAccount(300, "Mo"), troll = newAccount(300, "Troll"), STAFF = "100000000000000055";
      setStaff(rig, [STAFF]);
      rig.roles.set(mo.id, new Set([STAFF]));
      decideWith(rig, { respect: 0.95 }, { respect: 0.96 });
      ok(await message(rig, "you're so dumb nobody wants you here", { user: troll }));
      const removal = cases(rig, troll.id)[0]!;
      decideWith(rig, {});
      TIMED_OUT.set(mo.id, Date.now() + 86_400_000);
      const words = "You're timed out in this server, so you can't do that until it ends.";
      const before = stateOf(rig);
      const at = { messageId: removal.card_id, channel: ALERTS, user: mo };
      const presses = [
        await rig.click(`moderation:right:${removal.case_id}`, at), await rig.click(`moderation:undo:${removal.case_id}`, at),
        await rig.click(`moderation:hist:${troll.id}`, at), await rig.click(`moderation:note:${troll.id}`, { ...at, modal: "moderation-note", fields: { note: "watch" } }),
        await rig.click(`moderation:ban:${troll.id}:${removal.case_id}`, { ...at, modal: "moderation-ban", fields: { reason: "spam" } }),
      ];
      for (const run of presses) assert.equal(replyText(run), words);
      assert.deepEqual(presses.flatMap(run => run.calls.filter(call => ["edit", "send", "timeout", "ban", "unban", "dm"].includes(call.method))), [], "nothing done, nothing drawn");
      assert.equal(stateOf(rig), before, "nothing kept");

      TIMED_OUT.delete(mo.id);
      ok(await rig.click(`moderation:right:${removal.case_id}`, at));
      assert.equal(statusOf(rig, removal.case_id), "right", "his timeout over, his Right call goes through");
    } finally { rig.close(); }
  });

  test("an editor of the bot who isn't in the server (Eve: camel says owner, Discord says she isn't a member): reads every part with no action offered, and every method is refused because only people in the server can use it, before any SQL", options, async () => {
    const w = await world();
    const { rig } = w;
    const as = caller(rig, "editor");
    for (const [short, args] of reads(w)) answered(await as("data", short, args));
    assert.deepEqual((await as("data", "cases", { view: "all" })).calls, []);
    assert.deepEqual((await as("data", "people")).calls, []);
    assert.equal(answered(await as("data", "overview")).raid?.can_ban, false);
    const open = answered(await as("data", "cases", { view: "open" }));
    assert.ok(open.rows.length >= 3);
    const flags = ["can_right", "can_undo", "can_remove", "can_fine", "can_onit", "can_joke", "can_delete"];
    for (const row of open.rows) assert.deepEqual(flags.filter(flag => row[flag] !== false), [], `case ${row.id}`);
    const ivy = answered(await as("data", "person", { member: w.ivy.id }));
    assert.deepEqual([ivy.can_warn, ivy.can_timeout, ivy.can_kick, ivy.can_ban, ivy.can_allow], [false, false, false, false, false]);
    const removal = answered(await as("data", "case", { case: w.removal }));
    assert.deepEqual([removal.can_right, removal.can_undo, removal.can_answer, removal.can_accept, removal.can_stop], [false, false, false, false, false]);

    const before = stateOf(rig);
    for (const [short, args] of acts(w)) gated(await as("method", short, args), WORDS.notIn);
    assert.equal(stateOf(rig), before);
  });

  // ── B.7 The second server ──

  test("from the second server (Flo manages server B), the first server's case ids, member ids and names find nothing: the case window says the case is gone as for an id that never was, lists are B's alone, and a person shows nothing of A's", options, async () => {
    const w = await world();
    const { rig } = w;
    const flo = caller(rig, "otherServer");
    const marks = marksOf(w);
    const runs: Run[] = [];
    const read = async (short: string, args: Args = {}) => { const run = await flo("data", short, args); runs.push(run); return run; };
    const nobody = { rows: [], total: 0 };
    const ids = (run: Run) => answered(run).rows.map((row: any) => row.id);

    const overview = answered(await read("overview"));
    assert.deepEqual([overview.open, overview.people, "raid" in overview], [1, 1, false], "B's own numbers, and A's raid isn't B's");
    for (const id of [w.removal, w.unsure, w.safety, w.kimBan, w.joBan, w.leeWarn, 9999]) said(await read("case", { case: id }), WORDS.caseGone);
    assert.equal(answered(await read("case", { case: w.inB })).has_message, true, "B's own case reads");
    assert.deepEqual(ids(await read("cases", { view: "open" })), [w.inB]);
    assert.deepEqual(ids(await read("cases", { view: "all" })), [w.inB]);
    assert.deepEqual(answered(await read("cases", { view: "appeals" })), nobody);
    assert.deepEqual(ids(await read("people", { who: "all" })), [w.max.id]);
    for (const user of [w.hal, w.ivy, w.sam, w.jo, w.kim, w.lee]) {
      assert.deepEqual(answered(await read("cases", { view: "member", member: user.id })), nobody, user.name);
      assert.deepEqual(answered(await read("cases", { view: "all", q: user.id })), nobody, user.name);
      assert.deepEqual(answered(await read("cases", { view: "all", q: user.name })), nobody, user.name);
      assert.deepEqual(answered(await read("people", { who: "all", q: user.id })), nobody, user.name);
    }
    for (const q of [String(w.removal), String(w.joBan)]) assert.deepEqual(answered(await read("cases", { view: "all", q })), nobody, `case ${q}`);

    // A person: what B knows of A's members is what it knows of anyone (when they joined and their account's age aside).
    const bare = (result: any) => { const { account_at: _made, joined_at: _joined, ...rest } = result; return rest; };
    const anyone = bare(answered(await read("person", { member: newAccount(300, "Zed").id })));
    for (const user of [w.hal, w.ivy, w.jo, w.lee]) assert.deepEqual(bare(answered(await read("person", { member: user.id }))), anyone, user.name);
    const gone = newAccount(300, "Gus");
    rig.inServer.set(`${GUILD_B}:${gone.id}`, null);
    rig.inServer.set(`${GUILD_B}:${w.kim.id}`, null);
    const away = bare(answered(await read("person", { member: gone.id })));
    assert.equal(away.now_line, "Not in the server.");
    assert.deepEqual(bare(answered(await read("person", { member: w.kim.id }))), away, "Kim's ban is A's");

    // And the reverse: B's case is not A's.
    said(await rig.pageAs("owner", "data", name("case"), { case: w.inB }), WORDS.caseGone);
    assert.deepEqual(answered(await rig.pageAs("owner", "data", name("cases"), { view: "member", member: w.max.id })), nobody);
    for (const run of runs) assert.deepEqual(touches(run, marks), [], "Discord was asked nothing about server A");
  });

  test("from the second server, every method given the first server's ids is refused in the words for an id that never existed (or for a permission Flo lacks there), server A's rows stay as they were and Discord is asked nothing about it; a note on one of A's members lands in B", options, async () => {
    const w = await world();
    const { rig } = w;
    const flo = caller(rig, "otherServer");
    const marks = marksOf(w);
    const before = stateOf(rig);
    const tries: Array<[string, Args, string]> = [
      ["answer", { case: w.removal, answer: "right" }, WORDS.caseGone], ["answer", { case: w.unsure, answer: "remove" }, WORDS.caseGone],
      ["answer", { case: w.unsure, answer: "fine", strike: false }, WORDS.caseGone], ["answer", { case: w.safety, answer: "onit" }, WORDS.caseGone],
      ["answer", { case: w.safety, answer: "joke" }, WORDS.caseGone], ["answer", { case: 9999, answer: "right" }, WORDS.caseGone],
      ["undo", { case: w.removal }, WORDS.caseGone], ["undo", { case: w.kimBan }, WORDS.caseGone], ["undo", { case: 9999 }, WORDS.caseGone],
      ["unstrike", { case: w.leeWarn }, WORDS.strikeGone], ["unstrike", { case: w.removal }, WORDS.strikeGone], ["unstrike", { case: 9999 }, WORDS.strikeGone],
      ["appeal", { case: w.joBan, answer: "accept" }, WORDS.appealGone], ["appeal", { case: w.joBan, answer: "keep", note: "no" }, WORDS.appealGone],
      ["appeal", { case: w.joBan, answer: "stop" }, WORDS.appealGone], ["appeal", { case: 9999, answer: "keep" }, WORDS.appealGone],
      ["allow_appeals", { member: w.lee.id }, WORDS.notStopped], ["allow_appeals", { member: newAccount(300, "Zed").id }, WORDS.notStopped],
      ["raid", { raid: String(w.raidId), what: "end" }, WORDS.raidOver], ["raid", { raid: String(w.raidId), what: "not" }, WORDS.raidOver],
      ["raid", { raid: String(w.raidId), what: "ban" }, WORDS.raidOver], ["raid", { raid: "9999", what: "end" }, WORDS.raidOver],
      ["act", { member: w.hal.id, what: "ban" }, WORDS.ban], ["act", { member: w.hal.id, what: "kick" }, WORDS.kick],
      ["act", { member: w.hal.id, what: "timeout" }, WORDS.timeout], ["act", { member: w.hal.id, what: "warn", reason: "be kind" }, WORDS.timeout],
    ];
    for (const [short, args, words] of tries) {
      const run = await flo("method", short, args);
      said(run, words);
      assert.deepEqual(touches(run, marks), [], `${short} ${JSON.stringify(args)}: Discord was asked nothing about server A`);
    }
    assert.equal(stateOf(rig), before, "server A's rows are as they were");

    const noted = await flo("method", "act", { member: w.hal.id, what: "note", note: "seen in server B" });
    assert.deepEqual(answered(noted), { done: "Note added." });
    assert.deepEqual(touches(noted, marks), []);
    assert.deepEqual(rig.queryIn(GUILD_B, "select guild_id, by_id from moderation_cases where user_id = ? and kind = 'note'", w.hal.id), [{ guild_id: GUILD_B, by_id: PAGE_PEOPLE.otherServer.user.id }]);
    assert.equal(stateOf(rig), before, "the note is B's");
  });

  // ── B.8 Permissions the bot can't read ──

  /** What the host throws for a server reached by a public link that hasn't allowed the bot to read roles (src/discord/public-consent.ts). */
  const CONSENT = "This server hasn't allowed Moderation bot to manage roles. Its link is off, so nobody can allow it there for now.";

  test("a manager of a server reached by a public link that hasn't allowed the bot to read roles (the permission read throws the host's words): every method is refused because the bot can't check, before any SQL, and nothing acts; a read that fails any other way is a fault", options, async () => {
    const w = await world();
    const { rig } = w;
    const key = `memberPermissions:${IDS.bo}`;
    try {
      rig.refusals.set(key, CONSENT);
      const before = stateOf(rig);
      for (const [short, args] of acts(w)) gated(await rig.pageAs("manager", "method", name(short), args), WORDS.cantCheck);
      assert.equal(stateOf(rig), before);

      rig.refusals.set(key, "Discord is unavailable");
      for (const [short, args] of acts(w)) {
        const run = await rig.pageAs("manager", "method", name(short), args);
        assert.equal(run.outcome.ok, false, `${short}: it went through`);
        assert.equal(run.outcome.reason, "code", `${short}: a fault, not a no`);
        assert.match(run.outcome.error ?? "", /Discord is unavailable/);
        assert.deepEqual([run.sql, run.actions], [[], []], short);
      }
      assert.equal(stateOf(rig), before);
    } finally { rig.refusals.delete(key); }
  });

  // ── B.9 What the handlers take, and what they need ──

  const INPUTS: Record<string, string[]> = {
    moderation_overview: [], moderation_cases: ["by", "limit", "member", "page", "q", "view", "what", "when"], moderation_people: ["limit", "page", "q", "who"],
    moderation_person: ["member"], moderation_case: ["case"], moderation_answer: ["answer", "case", "strike"], moderation_undo: ["case", "cases"],
    moderation_unstrike: ["case"], moderation_act: ["delete", "length", "member", "note", "reason", "what"], moderation_appeal: ["answer", "case", "note"],
    moderation_allow_appeals: ["member"], moderation_raid: ["accounts", "raid", "what"],
  };
  /** Names that would claim who is calling or where (compose's own list and more). */
  const IDENTITY = /^(guild|server|user|actor|caller|viewer|rights|preview|permissions?|owner|manager|admin(istrator)?)(_?id)?$/i;
  function fieldNames(schema: unknown): string[] {
    if (!schema || typeof schema !== "object") return [];
    const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
    return [...Object.entries(properties ?? {}).flatMap(([key, child]) => [key, ...fieldNames(child)]), ...fieldNames(items)];
  }

  test("no input takes the server or the person (and one sent anyway is turned away, for the owner too); every data handler and every method needs Manage Server and nothing more", options, async () => {
    const w = await world();
    const { rig } = w;
    const ui = rig.version.manifest.ui!;
    assert.deepEqual(Object.keys(ui.data ?? {}).sort(), DATA.map(name).sort());
    assert.deepEqual(Object.keys(ui.methods ?? {}).sort(), METHODS.map(name).sort());
    for (const items of [ui.data ?? {}, ui.methods ?? {}]) {
      for (const [handler, spec] of Object.entries(items)) {
        // camel's own first door: server managers (needs has Manage Server or Administrator).
        assert.equal(spec.access, "guildAdmin", handler);
        const input = spec.input as { additionalProperties?: boolean; properties?: Record<string, { maxLength?: number }> } | undefined;
        const fields = fieldNames(input).sort();
        assert.deepEqual(fields, INPUTS[handler], handler);
        assert.deepEqual(fields.filter(field => IDENTITY.test(field)), [], handler);
        if (input) assert.equal(input.additionalProperties, false, `${handler}: no field but these`);
        for (const text of ["member", "raid"]) if (input?.properties?.[text]) assert.equal(input.properties[text]!.maxLength, 20, `${handler}.${text}`);
      }
    }
    for (const [op, list] of [["data", reads(w)], ["method", acts(w)]] as const) {
      for (const [short, args] of list) {
        for (const extra of [{ guild_id: GUILD_B }, { guild: GUILD_B }, { user: IDS.ada }, { user_id: IDS.ada }]) {
          turnedAway(await rig.pageAs("owner", op, name(short), { ...args, ...extra }), /no such field/);
        }
      }
    }

    // A method names exactly what is missing: for someone who holds nothing (whom camel calls owner), Manage Server alone.
    // (Holding nothing at all, their member is read too: a timed-out member may hold that little. Code review L7.)
    for (const [short, args] of acts(w)) gated(await rig.pageAs("member", "method", name(short), args, { rights: "owner" }), WORDS.manage, ["memberPermissions", "fetchMember"]);
    // A read that needed anything past Manage Server would ask Discord about a manager and stop one who holds nothing.
    const key = `${GUILD_A}:${IDS.bo}`;
    rig.inServer.set(key, []);
    try {
      for (const [short, args] of reads(w)) answered(await rig.pageAs("manager", "data", name(short), args));
      assert.deepEqual((await rig.pageAs("manager", "data", name("cases"), { view: "all" })).calls, []);
      assert.deepEqual((await rig.pageAs("manager", "data", name("people"))).calls, []);
    } finally { rig.inServer.delete(key); }
  });

  // ── B.10 Arguments the page never sends ──

  /** Guild A with more rows than any page holds: 120 members with a staff strike each, and 30 open removals of Member 1's. */
  async function crowded() {
    const rig = await rigWith();
    const now = Date.now();
    const id = (n: number) => `5${String(n).padStart(17, "0")}`;
    const warns = Array.from({ length: 120 }, (_, i) => ({ case: i + 1, user: id(i + 1), name: `Member ${i + 1}`, at: now - (i + 1) * 1000 }));
    rig.exec(`insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, strikes, by_id, by_name, reason, status, notes, at)
      select ?, json_extract(value, '$.case'), json_extract(value, '$.user'), json_extract(value, '$.name'), 'warn', 1, ?, 'Ada', 'be kind', 'right', ?, json_extract(value, '$.at') from json_each(?)`,
    GUILD_A, IDS.ada, JSON.stringify({ kind: "staff" }), JSON.stringify(warns));
    const removals = Array.from({ length: 30 }, (_, i) => ({ case: 121 + i, message: `6${String(i + 1).padStart(17, "0")}`, at: now - (i + 1) * 1000 }));
    rig.exec(`insert into moderation_cases (guild_id, case_id, user_id, user_name, kind, rule_id, strikes, status, text, channel_id, message_id, notes, at)
      select ?, json_extract(value, '$.case'), ?, 'Member 1', 'remove', 'respect', 1, 'open', 'you are so dumb', ?, json_extract(value, '$.message'), ?, json_extract(value, '$.at') from json_each(?)`,
    GUILD_A, id(1), IDS.general, JSON.stringify({ kind: "removal", embed: { title: "Removed · Be respectful" } }), JSON.stringify(removals));
    return { rig, first: id(1) };
  }
  const ARGS = /^The (data|method)'s args: \$/;

  test("data arguments a page could never send: camel's schema turns some away, the handler refuses the rest with words or reads them as the spec says (a missing filter is all, page 1, a clamped limit, a cut search bound as a value), and nothing crashes", options, async () => {
    const { rig, first } = await crowded();
    try {
      const as = caller(rig, "owner");
      for (const [short, args] of [
        ["cases", {}], ["cases", { view: "nope" }], ["cases", { view: "all", what: "mute" }], ["cases", { view: "all", by: "admin" }], ["cases", { view: "all", when: "1y" }],
        ["cases", { view: "all", page: 1.5 }], ["cases", { view: "all", limit: "10" }], ["cases", { view: "all", q: 5 }], ["cases", { view: "member", member: "1".repeat(21) }],
        ["people", { who: "everyone" }], ["people", { page: "2" }], ["person", {}], ["person", { member: 123 }],
        ["case", {}], ["case", { case: 0 }], ["case", { case: -1 }], ["case", { case: 1.5 }], ["case", { case: "1" }],
        // Security round one, ruling 16: a page past the most a list has (10,000 cases, 10 a page).
        ["cases", { view: "all", page: 1_001 }], ["cases", { view: "open", page: 2 ** 53 }], ["people", { page: 1e300 }],
      ] as Array<[string, Args]>) turnedAway(await as("data", short, args), ARGS);
      for (const [short, args] of [
        ["cases", { view: "member" }], ["cases", { view: "member", member: "abc" }], ["cases", { view: "member", member: "-1" }], ["cases", { view: "member", member: "1e5" }],
        ["person", { member: "abc" }], ["person", { member: "" }], ["person", { member: "12 34" }],
        // Security round one, ruling 16: a member id is 15 to 21 digits (a shorter one made the host's read throw).
        ["person", { member: "123" }], ["person", { member: "1".repeat(14) }], ["cases", { view: "member", member: "12345" }],
      ] as Array<[string, Args]>) said(await as("data", short, args), WORDS.reload);
      // Security round two, ruling 28: 20 digits past 2^64 is no Discord id. Discord answers one with a 400, which the
      // host throws (as here): the handler refuses it first, and asks Discord nothing.
      for (const big of ["99999999999999999999", "18446744073709551616"]) {
        rig.refusals.set(`fetchMember:${big}`, "Discord refused it: 400 (50035) Invalid Form Body");
        for (const [short, args] of [["person", { member: big }], ["cases", { view: "member", member: big }]] as Array<[string, Args]>) {
          const run = await as("data", short, args);
          said(run, WORDS.reload);
          assert.deepEqual(touches(run, [big]), [], `${short}: Discord was asked about ${big}`);
        }
      }
      assert.equal(typeof answered(await as("data", "person", { member: "18446744073709551615" })).strikes, "number", "the biggest id there is");
      assert.deepEqual(answered(await as("data", "cases", { view: "all", page: 1_000 })), { rows: [], total: 150 }, "the last page there can be");
      for (const id of [9999, Number.MAX_SAFE_INTEGER]) said(await as("data", "case", { case: id }), WORDS.caseGone);

      const list = async (short: string, args: Args) => answered(await as("data", short, args)) as { rows: Array<{ id: string | number }>; total: number };
      const shape = (found: { rows: unknown[]; total: number }) => [found.rows.length, found.total];
      // A limit past the most a list holds is that most; none, or one under 1, is ten.
      assert.deepEqual(shape(await list("cases", { view: "all", limit: 1_000_000 })), [50, 150]);
      assert.deepEqual(shape(await list("cases", { view: "open", limit: 1_000_000 })), [25, 30]);
      assert.deepEqual(shape(await list("cases", { view: "member", member: first, limit: 1_000_000 })), [25, 31]);
      assert.deepEqual(shape(await list("people", { who: "all", limit: 1_000_000 })), [100, 120]);
      assert.deepEqual(shape(await list("people", { limit: 1_000_000 })), [100, 120]);
      for (const limit of [undefined, 0, -5]) assert.deepEqual(shape(await list("cases", { view: "all", ...(limit === undefined ? {} : { limit }) })), [10, 150], `limit ${limit}`);
      // A page under 1 is the first.
      const ids = (found: { rows: Array<{ id: string | number }> }) => found.rows.map(row => row.id);
      const page1 = ids(await list("cases", { view: "all" }));
      for (const page of [0, -3]) assert.deepEqual(ids(await list("cases", { view: "all", page })), page1, `page ${page}`);
      assert.deepEqual(ids(await list("people", { page: 0 })), ids(await list("people", {})));
      // A missing filter is all, as "all" is.
      assert.equal((await list("cases", { view: "all", what: "all", by: "all", when: "all" })).total, 150);
      // A search is a value, never SQL: its % _ \ and quotes match only themselves; blank is no search.
      for (const q of ["%", "_", "\\", "' or '1'='1", "%' --", "\")"]) {
        assert.equal((await list("cases", { view: "all", q })).total, 0, q);
        assert.equal((await list("people", { who: "all", q })).total, 0, q);
      }
      assert.equal((await list("cases", { view: "all", q: "member 77" })).total, 1, "a name, whatever its case");
      assert.equal((await list("people", { who: "all", q: "Member 77" })).total, 1);
      assert.equal((await list("cases", { view: "all", q: "   " })).total, 150);
      // 500 characters: cut, answered, and never in the SQL or the logs.
      const long = `Member 7 ${"z".repeat(491)}`;
      for (const [short, args] of [["cases", { view: "all", q: long }], ["people", { who: "all", q: long }]] as Array<[string, Args]>) {
        const run = await as("data", short, args);
        assert.equal(answered(run).total, 0);
        assert.deepEqual([run.sql.filter(sql => sql.includes("zzzz")), run.logs.filter(line => line.includes("zzzz"))], [[], []]);
      }
    } finally { rig.close(); }
  });

  test("method arguments a page could never send: camel's schema turns some away, the handler refuses the rest with \"Reload the page\" words, nothing is kept and nothing crashes", options, async () => {
    const { rig, first } = await crowded();
    try {
      const as = caller(rig, "owner");
      const before = stateOf(rig);
      for (const [short, args] of [
        ["answer", { case: 0, answer: "right" }], ["answer", { case: -1, answer: "right" }], ["answer", { case: 1.5, answer: "right" }], ["answer", { case: "1", answer: "right" }],
        ["answer", { case: 1, answer: "ban" }], ["answer", { case: 1, answer: "right", strike: "no" }], ["answer", { case: 1 }],
        ["undo", { case: 0 }], ["undo", { case: 1.5 }], ["unstrike", { case: -1 }], ["appeal", { case: 1.5, answer: "keep" }], ["appeal", { case: 1, answer: "maybe" }],
        ["act", { member: first, what: "purge" }], ["act", { member: first, what: "ban", delete: "year" }], ["act", { member: "1".repeat(21), what: "kick" }],
        ["act", { member: first, what: "timeout", length: "2h" }], ["act", { member: first }], ["act", { member: 5, what: "kick" }],
        ["raid", { raid: "1".repeat(21), what: "end" }], ["raid", { raid: "1", what: "stop" }], ["raid", { raid: 1, what: "end" }], ["raid", { raid: "1" }],
        ["raid", { raid: "1", what: "ban", accounts: 0 }], ["raid", { raid: "1", what: "ban", accounts: 1.5 }], ["raid", { raid: "1", what: "ban", accounts: "3" }],
        ["allow_appeals", { member: 12345 }], ["allow_appeals", {}],
      ] as Array<[string, Args]>) turnedAway(await as("method", short, args), ARGS);
      for (const [short, args] of [
        ["act", { member: "abc", what: "note", note: "x" }], ["act", { member: "", what: "ban" }], ["act", { member: "12 34", what: "kick" }], ["act", { member: "-1", what: "warn", reason: "x" }],
        ["act", { member: first, what: "timeout", length: "forever" }], ["act", { member: first, what: "timeout", length: "7d" }],
        ["act", { member: first, what: "ban", length: "1h" }], ["act", { member: first, what: "ban", length: "28d" }],
        ["allow_appeals", { member: "abc" }], ["allow_appeals", { member: "-1" }], ["allow_appeals", { member: "" }],
        ["act", { member: "123", what: "kick" }], ["act", { member: "1".repeat(14), what: "note", note: "x" }], ["allow_appeals", { member: "12345" }],
        // Security round two, ruling 28: past 2^64, no Discord id (the host would throw Discord's 400 for it).
        ["act", { member: "99999999999999999999", what: "kick" }], ["act", { member: "18446744073709551616", what: "warn", reason: "x" }],
        ["act", { member: "99999999999999999999", what: "note", note: "x" }], ["allow_appeals", { member: "18446744073709551616" }],
        ["raid", { raid: "abc", what: "end" }], ["raid", { raid: "1.0", what: "ban" }], ["raid", { raid: "", what: "not" }], ["raid", { raid: "-1", what: "end" }], ["raid", { raid: "0x1", what: "end" }],
      ] as Array<[string, Args]>) said(await as("method", short, args), WORDS.reload);
      assert.equal(stateOf(rig), before, "nothing was kept");
    } finally { rig.close(); }
  });

  });
}
