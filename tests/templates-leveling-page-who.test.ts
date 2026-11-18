// Who may do what on leveling's dashboard (templates/lib/leveling/dashboard.ts, behind camel's access check and core's
// admit): its two data and three methods called as camel calls them for every person in PAGE_PEOPLE, in both storage
// modes, on the seeded server (tests/templates-leveling-page-seed.ts) beside a second server with rows of its own. A
// member reads only what /rank and /leaderboard show; staff reads and actions need Manage Server (rewards Manage Roles
// too); and the second server's managers sending the first server's ids reach only their own server's rows.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { PAGE, TEXT, WALK_ROLES_A_RUN, say } from "../templates/lib/leveling/config.ts";
import { IDS, PAGE_PEOPLE, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { act, NAMES, plainWords, read, refused, rigWith, ROLES, save, skip, stateOf, strings, type Answer } from "./templates-leveling-page-rig.ts";
import { ADA_XP, BO_XP, ODD, ON_BOARD, REWARDS, seed } from "./templates-leveling-page-seed.ts";

const A = IDS.guildA, B = IDS.guildB, BEA = "800000000000000001";
const B_LAST = 1_700_000_000_000;
const roles = "You need Manage Roles in this server to do that.";
const outside = "Only people in Guild A can use this.";
const add = { action: "add", level: 8, leveling_role: ROLES.green.id };
const methods = [
  ["xp", { action: "set", target: IDS.bo, amount: 30 }],
  ["settings", { what: "announce", announce: false }],
  ["reward", add],
] as const;
const walking = say(PAGE.rewardWalk, { rate: WALK_ROLES_A_RUN });

/** camel-bots turned the call away itself (a member's rights never reach a staff handler): none of the bot's code ran. */
function turnedAway(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, `it went through: ${JSON.stringify(run.outcome.result)}`);
  assert.deepEqual([run.outcome.reason, run.outcome.error], ["request", words]);
  assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
}

/** The module's door (core's admit) said no, after asking Discord about the person and before any SQL. */
function gated(run: Run, words: string, calls = ["memberPermissions"]) {
  refused(run, words);
  plainWords(words, "refusal");
  assert.deepEqual(run.sql, []);
  assert.deepEqual(run.calls.map(call => call.method), calls);
}

function keysIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysIn);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...keysIn(item)]);
}

for (const storage of ["bot", "server"] as const) describe(`leveling page permissions: ${storage} storage`, { skip }, () => {
  let rig: TemplateRig;
  before(async () => {
    rig = await rigWith(storage);
    await seed(rig);
    rig.execIn(B, "insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, 2, ?, ?)", B, ROLES.silver.id, ROLES.silver.name);
    rig.execIn(B, "insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value",
      B, JSON.stringify({ xpMin: 5, xpMax: 5 }));
    // The same user with a different record in each server.
    rig.execIn(B, "insert into leveling_members (guild_id, user_id, name, xp, level, last_at) values (?, ?, 'Ada in B', 1, 0, ?)", B, IDS.ada, B_LAST);
  });
  after(() => rig?.close());

  test("everyone reads their own card and their server's board, rewards and earning rules", async () => {
    for (const who of Object.keys(PAGE_PEOPLE) as PagePerson[]) {
      const { user, guild } = PAGE_PEOPLE[who];
      const card = await read(rig, "board", { view: "card" }, who);
      const top = await read(rig, "board", { view: "top" }, who);
      assert.deepEqual([card.user_id, card.name], [user.id, user.name], who);
      assert.equal(card.how_line, guild === B ? "Each message earns 5 XP, at most once a minute."
        : "Each message earns 15 to 25 XP, at most once a minute. Members with a bonus role earn 2 times as much. Messages in some channels earn none.");
      assert.deepEqual(card.rewards.map((row: Answer) => [row.level, row.role_id, row.role]), guild === B
        ? [[2, ROLES.silver.id, `<@&${ROLES.silver.id}>`]] : REWARDS.map(r => [r.level, r.role_id, `<@&${r.role_id}>`]));
      if (who === "owner" || who === "manager") {
        const xp = who === "owner" ? ADA_XP : BO_XP;
        const [{ rank }] = rig.query<{ rank: number }>("select 1 + count(*) as rank from leveling_members where guild_id = ? and left_at = 0 and xp > ?", A, xp);
        assert.deepEqual([card.has_xp, card.xp, card.rank_label, card.rank_line], [true, xp, `#${rank}`, `of ${ON_BOARD} members`]);
      } else {
        assert.deepEqual([card.has_xp, card.xp, card.none_line, card.rank_label], [false, 0, PAGE.noXp, undefined], who);
      }
      const ordered = rig.queryIn(guild, "select user_id, xp from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id limit 25", guild);
      assert.equal(top.total, guild === B ? 3 : ON_BOARD);
      assert.deepEqual(top.rows.map(({ user_id, xp }: Answer) => ({ user_id, xp })), ordered, who);
      if (guild === B) assert.deepEqual(top.rows.map((r: Answer) => [r.user_id, r.name]), [[BEA, "Bea"], [IDS.bo, "Bo"], [IDS.ada, "Ada in B"]]);
    }
  });

  test("owners, managers and the absent editor read staff data, and only Ada can edit rewards", async () => {
    for (const who of ["owner", "manager", "editor", "otherServer"] as const) {
      const inB = who === "otherServer";
      const settings = await read(rig, "admin", { view: "settings" }, who);
      assert.deepEqual([settings.xpMin, settings.xpMax], inB ? [5, 5] : [15, 25]);
      assert.equal((await read(rig, "admin", { view: "stats" }, who)).members, inB ? 3 : ON_BOARD);
      const member = await read(rig, "admin", { view: "member", member: IDS.ada }, who);
      const [{ last_at }] = rig.queryIn(PAGE_PEOPLE[who].guild, "select last_at from leveling_members where guild_id = ? and user_id = ?", PAGE_PEOPLE[who].guild, IDS.ada);
      assert.deepEqual(member, { last_at });
      const preview = await read(rig, "admin", { view: "preview", what: "messages", message: "Hello {name}" }, who);
      assert.deepEqual(preview, { preview: { content: `Hello ${PAGE_PEOPLE[who].user.name}` } });
      const rewards = await read(rig, "admin", { view: "rewards" }, who);
      assert.deepEqual([rewards.can_edit, rewards.missing_line], who === "owner" ? [true, undefined] : [false, PAGE.needRoles]);
    }
  });

  for (const who of ["staff", "member"] as const) {
    test(`${who} can't read staff data: camel turns the call away before the bot runs`, async () => {
      for (const view of ["settings", "stats", "rewards", "preview"]) {
        turnedAway(await rig.pageAs(who, "data", "leveling_admin", { view }), "This page data is for server managers only");
      }
      turnedAway(await rig.pageAs(who, "data", "leveling_admin", { view: "member", member: IDS.ada }), "This page data is for server managers only");
    });
  }

  test("Cy's board answers contain no private fields or departed member IDs, and nobody can ask for someone else's card", async () => {
    const departed = rig.query<{ user_id: string }>("select user_id from leveling_members where guild_id = ? and left_at > 0", A);
    assert.ok(departed.length > 0);
    const answers = [await read(rig, "board", { view: "card" }, "member")];
    for (const args of [{ page: 1 }, { page: 7 }, { page: 14 }, { q: "Mika" }, { q: "Gone" }]) {
      answers.push(await read(rig, "board", { view: "top", ...args }, "member"));
    }
    const privateKeys = ["last_at", "roles_at", "no_xp", "bonus", "left_at", "was_level"];
    assert.deepEqual(keysIn(answers).filter(key => privateKeys.includes(key)), []);
    const words = strings(answers);
    for (const { user_id } of departed) assert.ok(!words.some(word => word.includes(user_id)), user_id);
    for (const who of ["member", "owner"] as const) {
      const run = await rig.pageAs(who, "data", "leveling_board", { view: "card", member: IDS.bo });
      assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", "The data's args: $.member: no such field"]);
      plainWords(run.outcome.error!, "unrecognized card argument");
      assert.deepEqual([run.sql, run.calls, run.actions], [[], [], []]);
    }
  });

  for (const who of ["staff", "member", "editor"] as const) {
    test(`${who} cannot change XP, settings or rewards and leaves every row alone`, async t => {
      for (const [name, args] of methods) await t.test(name, async () => {
        const before = stateOf(rig);
        const run = await rig.pageAs(who, "method", `leveling_${name}`, args);
        assert.equal(stateOf(rig), before);
        // To camel, staff and members are members: a staff method never reaches them. The editor, an owner to camel,
        // is asked of Discord, which says they aren't in the server.
        if (who === "editor") gated(run, outside);
        else turnedAway(run, "This page method is for server managers only");
      });
    });
  }

  test("Ada and Bo change XP and settings, and Bo can add a reward once he gains Manage Roles", async () => {
    for (const who of ["owner", "manager"] as const) {
      const amount = who === "owner" ? 30 : 40;
      assert.equal((await act(rig, "xp", { action: "set", target: IDS.bo, amount }, who)).done, `Bo now has ${amount} XP. That's level 0.`);
      assert.deepEqual(rig.query("select xp from leveling_members where guild_id = ? and user_id = ?", A, IDS.bo), [{ xp: amount }]);
      const announce = who === "manager";
      assert.equal((await act(rig, "settings", { what: "announce", announce }, who)).done, announce ? PAGE.announceOn : PAGE.announceOffDone);
      assert.equal((await read(rig, "admin", { view: "settings" }, who)).announce, announce);
    }
    assert.equal((await act(rig, "reward", { ...add, level: 7, leveling_role: ROLES.bronze.id })).done,
      `Level 7 gives Bronze now. ${walking} ${PAGE.keepAbove}`);
    const before = stateOf(rig);
    gated(await rig.pageAs("manager", "method", "leveling_reward", add), roles);
    assert.equal(stateOf(rig), before);
    rig.roles.set(IDS.bo, new Set([ROLES.helper.id]));
    rig.inServer.set(`${A}:${IDS.bo}`, ["manageServer", "manageRoles"]);
    try {
      assert.equal((await act(rig, "reward", add, "manager")).done, `Level 8 gives Green now. ${walking} ${PAGE.keepAbove}`);
      assert.deepEqual(rig.query("select level, role_id from leveling_rewards where guild_id = ? and level in (7, 8) order by level", A),
        [{ level: 7, role_id: ROLES.bronze.id }, { level: 8, role_id: ROLES.green.id }]);
    } finally {
      rig.inServer.set(`${A}:${IDS.bo}`, PAGE_PEOPLE.manager.holds);
    }
  });

  test("Flo's reads and writes using guild A's IDs stay in guild B, including a reward recheck", async () => {
    const target = ODD.script;
    assert.deepEqual(await read(rig, "admin", { view: "member", member: IDS.ada }, "otherServer"), { last_at: B_LAST });
    assert.deepEqual(await read(rig, "admin", { view: "member", member: target.id }, "otherServer"), {});
    // Leave a walk already partway through A and a real problem to clear in each server.
    const recheck = say(TEXT.recheckWalk, { rate: WALK_ROLES_A_RUN });
    assert.equal((await act(rig, "settings", { what: "recheck" })).done, recheck);
    rig.exec("update kv set value = json_set(value, '$.after', ?) where key = ?", IDS.bo, `leveling:walk:${A}`);
    for (const guild of [A, B]) {
      rig.execIn(guild, "insert into core_problems (guild, module, purpose, failures, kind, detail, at) values (?, 'leveling', 'Reward roles', 1, 'other', 'role too high', ?)", guild, Date.now());
      rig.execIn(guild, "create table if not exists kv (key text primary key not null, value text not null)");
      rig.execIn(guild, "insert into kv (key, value) values (?, ?)", `leveling:role-problem:${guild}`, JSON.stringify(ROLES.silver.id));
    }
    const problems = (guild: string) => rig.queryIn(guild, "select * from core_problems where guild = ? and module = 'leveling'", guild);
    const walkAndProblem = (guild: string) => rig.queryIn(guild, "select key, value from kv where key in (?, ?) order by key", `leveling:walk:${guild}`, `leveling:role-problem:${guild}`);
    const timerA = () => rig.query("select * from core_timers where guild = ? and module = 'leveling' and kind = 'walk'", A);
    const beforeA = stateOf(rig, A), problemsA = problems(A), walkA = walkAndProblem(A), scheduled = timerA();
    assert.equal(scheduled.length, 1);
    NAMES[target.id] = target.name;
    try {
      assert.equal((await act(rig, "xp", { action: "give", target: target.id, amount: 35 }, "otherServer")).done, `${target.name} now has 35 XP. That's level 0.`);
    } finally { delete NAMES[target.id]; }
    assert.deepEqual(rig.queryIn(B, "select xp from leveling_members where guild_id = ? and user_id = ?", B, target.id), [{ xp: 35 }]);
    assert.equal(stateOf(rig, A), beforeA);
    const beforeB = stateOf(rig, B);
    gated(await rig.pageAs("otherServer", "method", "leveling_reward", { action: "remove", level: 5 }), roles);
    assert.equal(stateOf(rig, B), beforeB);
    // Pass the permission check in B so both buttons actually look up the level.
    rig.inServer.set(`${B}:${PAGE_PEOPLE.otherServer.user.id}`, ["manageServer", "manageRoles"]);
    try {
      for (const [args, words] of [[{ action: "change", level: 5, leveling_role: ROLES.green.id }, PAGE.changeGone],
        [{ action: "remove", level: 10 }, PAGE.rewardGone]] as const) {
        refused(await rig.pageAs("otherServer", "method", "leveling_reward", args), words);
        plainWords(words, args.action);
        assert.equal(stateOf(rig, B), beforeB);
        assert.equal(stateOf(rig, A), beforeA);
      }
    } finally { rig.inServer.set(`${B}:${PAGE_PEOPLE.otherServer.user.id}`, PAGE_PEOPLE.otherServer.holds); }
    assert.equal((await act(rig, "settings", { what: "recheck" }, "otherServer")).done, recheck);
    assert.deepEqual(problems(B), []);
    assert.deepEqual(walkAndProblem(B).map(row => row.key), [`leveling:walk:${B}`]);
    assert.deepEqual([walkAndProblem(A), problems(A), timerA()], [walkA, problemsA, scheduled]);
    assert.equal((await save(rig, "earning", { xpMin: 7, xpMax: 7 }, "otherServer")).done, PAGE.saved);
    assert.equal((await read(rig, "board", { view: "card" }, "otherServer")).how_line, "Each message earns 7 XP, at most once a minute.");
    assert.equal(stateOf(rig, A), beforeA);
    assert.deepEqual(await read(rig, "board", { view: "top", q: "Bea" }), { total: 0, rows: [] });
    assert.deepEqual(await read(rig, "admin", { view: "member", member: BEA }), {});
    const ada = await read(rig, "board", { view: "card" });
    assert.ok(!strings(ada).includes(ROLES.silver.id));
    assert.ok(!strings(ada).includes(BEA));
  });
});
