// Trivia's page as each caller, in both storage modes. Members see their own stats and viewable rounds.
// Staff actions recheck membership, and a caller's ids cannot read or change another server's data.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { JsonSchema } from "../src/shared/bot-ui.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { CommandPermission, SqlRow } from "../src/types.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type PagePerson, type Person, type Run } from "./template-harness.ts";
import { ADA, CHANNELS, CY, GUILD, PLAYERS, seed, seedOther } from "./templates-trivia-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 240_000 };
test.after(() => pool.close());
type Args = Record<string, unknown>;
type Answer = Record<string, any>;
type Call = [op: "method" | "data", short: string, args: Args];
const reads: Call[] = [
  ["data", "me", {}], ["data", "board", { view: "board" }], ["data", "board", { view: "rounds" }],
  ["data", "questions", { view: "own" }], ["data", "questions", { view: "reported" }], ["data", "admin", {}],
];
const methods: Call[] = [
  ["method", "notify", { on: true }], ["method", "settings", { difficulty: "easy", was: { difficulty: "mixed" } }],
  ["method", "points", { action: "give", member: ADA.id, amount: 3 }],
  ["method", "question", { what: "add", question: "Who keeps score here?", answer: "The quiz host" }],
];
const manage = "You need Manage Server in this server to do that.";
const notIn = "Only people in Guild A can use this.";
const gone = "That question is gone.";
const reload = "That didn't work. Reload the page and try again.";
/** A member's one line for an empty Rounds, whatever the reason, so it never says that rounds ran where they can't look. */
const noRoundsYet = "No rounds to show yet.";

function answer(run: Run): Answer {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);
  return run.outcome.result as Answer;
}

function turnedAway(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", words]);
  assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
}

function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
}

// Include the score history, question cache and related rows as well as settings and timers in the comparison.
const triviaTables = ["questions", "ids", "seen", "benched", "reports", "rounds", "round_questions", "answers",
  "guesses", "scores", "periods", "daily", "daily_answers", "usage", "weeks"];
function rowsOf(rig: TemplateRig, guild: string): Record<string, SqlRow[]> {
  const trivia = Object.fromEntries(triviaTables.map(table => [table,
    rig.queryIn(guild, `select * from trivia_${table} where guild_id in (?, '') order by rowid`, guild)]));
  const core = Object.fromEntries(["settings", "timers", "queue", "cooldowns", "failures", "problems"].map(table => [`core_${table}`,
    rig.queryIn(guild, `select * from core_${table} where guild = ? order by rowid`, guild)]));
  return { ...trivia, ...core };
}

/** Discord answers for these people in guild A only. Null is the server-wide read. A failed channel read throws. */
type ByChannel = Map<string | null, readonly CommandPermission[] | Error>;
function permissions(t: TestContext, people: Map<string, ByChannel>) {
  const host = RecordingDiscordHost.prototype, original = host.memberPermissions;
  host.memberPermissions = async function (guild, user, channel) {
    const held = guild === GUILD ? people.get(user) : undefined;
    if (!held) return original.call(this, guild, user, channel);
    const result = held.get(channel);
    if (result instanceof Error) throw result;
    return [...(result ?? [])];
  };
  t.after(() => { host.memberPermissions = original; });
}

const visible = [CHANNELS.general, CHANNELS.night, CHANNELS.movies, CHANNELS.offTopic];
const view = (): ByChannel => new Map<string | null, readonly CommandPermission[]>([
  [null, ["view", "send"]], ...visible.map(channel => [channel, ["view", "send"]] as [string, CommandPermission[]]), [CHANNELS.staff, []],
]);
const roundsAsCy = (rig: TemplateRig, args: Args = {}) => rig.page("data", "trivia_board", { view: "rounds", ...args }, { user: CY, rights: "member" });
const permissionReads = (run: Run) => run.calls.filter(c => c.method === "memberPermissions").map(c => c.args);

for (const storage of ["bot", "server"] as const) describe(`Trivia page permissions with ${storage} storage`, () => {
  async function seeded(t: TestContext) {
    const { files, modules } = await assembleTemplate(["trivia"]);
    files["bot.ts"] = botTs(modules, true, storage);
    const rig = await TemplateRig.start(files, pool);
    t.after(() => rig.close());
    const { now } = await seed(rig);
    await seedOther(rig, now);
    return rig;
  }

  for (const who of Object.keys(PAGE_PEOPLE) as PagePerson[]) {
    const person = PAGE_PEOPLE[who];
    test(`${person.user.name} can use the trivia reads and methods allowed by their server permissions.`, options, async t => {
      const rig = await seeded(t);
      const member = person.rights === "member";
      for (const [op, short, args] of reads) {
        const run = await rig.pageAs(who, op, `trivia_${short}`, args);
        if (member && (short === "admin" || short === "questions")) {
          turnedAway(run, "This page data is for server managers only");
        } else {
          answer(run);
        }
      }
      // Try every method before comparing the refusals so a difference at one gate doesn't hide the other calls.
      const refusals = [], expected = [];
      for (const [op, short, args] of methods) {
        const no = who === "editor" || (member && short !== "notify");
        const before = no ? rowsOf(rig, person.guild) : undefined;
        const run = await rig.pageAs(who, op, `trivia_${short}`, args);
        if (no) {
          assert.deepEqual(rowsOf(rig, person.guild), before, short);
          assert.deepEqual([run.actions, run.sql], [[], []], short);
          if (member) assert.deepEqual(run.calls, [], short);
          refusals.push([short, run.outcome.ok, run.outcome.reason, run.outcome.error]);
          expected.push(member ? [short, false, "request", "This page method is for server managers only"] : [short, false, "refused", notIn]);
        } else {
          assert.equal(typeof answer(run).done, "string", short);
        }
      }
      assert.deepEqual(refusals, expected);
    });
  }

  test("If the page still calls Cy or Dee a manager, core checks Discord and refuses every manager method before touching any rows.", options, async t => {
    const rig = await seeded(t);
    const before = rowsOf(rig, GUILD);
    for (const who of ["member", "staff"] as const) {
      for (const [op, short, args] of methods.filter(([, short]) => short !== "notify")) {
        const run = await rig.pageAs(who, op, `trivia_${short}`, args, { rights: "manager" });
        refused(run, manage);
        assert.deepEqual(run.sql, []);
        assert.deepEqual(permissionReads(run), [[GUILD, PAGE_PEOPLE[who].user.id, null]]);
        assert.deepEqual(rowsOf(rig, GUILD), before);
      }
    }
  });

  test("Cy sees only Cy's stats, and the leaderboard shares only names, pictures, places, points and the row's member id.", options, async t => {
    const rig = await seeded(t);
    const me = answer(await rig.pageAs("member", "data", "trivia_me"));
    assert.deepEqual([me.week_points, me.month_points, me.all_points, me.right, me.answered, me.rounds, me.wins, me.best_streak, me.daily_streak, me.daily_best],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual([me.week_place, me.week_place_hint, me.all_place_line, me.notify, me.days], ["No points yet", undefined, undefined, false, []]);
    const board = answer(await rig.pageAs("member", "data", "trivia_board", { when: "all", limit: 50 }));
    assert.equal(board.total, 44);
    assert.equal(board.rows.length, 44);
    assert.deepEqual(Object.keys(board).sort(), ["rows", "total"]);
    for (const row of board.rows) {
      assert.deepEqual(Object.keys(row).sort(), ["all_line", "all_points", "avatar", "id", "month_line", "month_points",
        "name", "place", "place_label", "points", "row_name", "user_id", ...(row.week_points ? ["week_line"] : []), "week_points"]);
    }
    assert.equal(board.rows.find((r: Answer) => r.user_id === ADA.id)?.points, 8420);
  });

  test("Changing every private answer leaves every member page identical, including for a player who answered the open day.", options, async t => {
    const rig = await seeded(t);
    const [id, name] = PLAYERS[0], player = { id, name };
    permissions(t, new Map([[CY.id, view()], [player.id, view()]]));
    const memberRead = async (user: Person, short: string, args: Args = {}) =>
      answer(await rig.page("data", `trivia_${short}`, args, { user, rights: "member" }));
    const mine = await memberRead(player, "me");
    assert.deepEqual(mine.days.map((r: Answer) => [r.id, Object.hasOwn(r, "answer_line")]), [["30", false]]);
    const ada = await memberRead(ADA, "me");
    const past = rig.query<{ day: number; snap: string }>(
      `select d.day, d.snap from trivia_daily d join trivia_daily_answers a using (guild_id, day)
       where d.guild_id = ? and a.user_id = ? and d.day < 30 order by d.day desc`, GUILD, ADA.id);
    assert.equal(past.length, 27);
    // Her newest 10.
    assert.deepEqual(ada.days.map((r: Answer) => [r.id, r.answer_line]), past.slice(0, 10).map(r => [String(r.day), `The answer was ${JSON.parse(r.snap).a}.`]));

    const collect = async (user: Person) => {
      const results = [await memberRead(user, "me")];
      const pages = async (args: Args, limit: number) => {
        const first = await memberRead(user, "board", { ...args, page: 1, limit });
        results.push(first);
        for (let page = 2; page <= Math.ceil(first.total / limit) + 1; page++) {
          results.push(await memberRead(user, "board", { ...args, page, limit }));
        }
      };
      for (const when of ["week", "month", "all", "last"]) {
        await pages({ view: "board", when }, 10);
        await pages({ view: "board", when, q: "Ada" }, 1);
      }
      await pages({ view: "rounds" }, 2);
      return results;
    };
    const before = [await collect(CY), await collect(player)];

    // Some actual answers are public names ("Mika") or places ("2"). Give each private answer a unique value, then
    // compare every response with the original as well. An answer embedded in a sentence is a leak too.
    const secrets = rig.query<{ guild_id: string; source: string; id: number; answer: string; also: string }>(
      "select guild_id, source, id, answer, also from trivia_questions where (guild_id = ? and source = 'own') or (guild_id = '' and source = 'ai')", GUILD);
    assert.deepEqual([secrets.filter(r => r.source === "own").length, secrets.filter(r => r.source === "ai").length], [42, 2]);
    const originalText = JSON.stringify(before);
    for (const q of secrets) {
      if (!/^\d+$/.test(q.answer) && !PLAYERS.some(([, name]) => name.includes(q.answer))) {
        assert.ok(!originalText.includes(q.answer), `Private answer to ${q.source} question ${q.id}`);
      }
      const marker = `PRIVATE-ANSWER-${q.source}-${q.id}`;
      const also = (JSON.parse(q.also) as string[]).map((_, i) => `${marker}-also-${i}`);
      rig.exec("update trivia_questions set answer = ?, also = ? where guild_id = ? and id = ?", marker, JSON.stringify(also), q.guild_id, q.id);
    }
    const [today] = rig.query<{ snap: string }>("select snap from trivia_daily where guild_id = ? and day = 30", GUILD);
    const snap = JSON.parse(today.snap), marker = "PRIVATE-ANSWER-open-day";
    assert.ok(snap.a && snap.options.includes(snap.a));
    assert.ok(!originalText.includes(snap.a), "The open day's answer");
    snap.options = snap.options.map((s: string) => s === snap.a ? marker : s);
    snap.also = snap.also.map((_: string, i: number) => `${marker}-also-${i}`);
    snap.a = marker;
    rig.exec("update trivia_daily set snap = ? where guild_id = ? and day = 30", JSON.stringify(snap), GUILD);
    const after = [await collect(CY), await collect(player)];
    assert.doesNotMatch(JSON.stringify(after), /PRIVATE-ANSWER/);
    assert.deepEqual(after, before);
  });

  test("Cy sees the rounds of the two newest channels Cy can view, after one read each, and never the staff room's title, result or players when it is one of them.", options, async t => {
    const rig = await seeded(t);
    permissions(t, new Map([[CY.id, view()]]));
    const run = await roundsAsCy(rig);
    const result = answer(run);
    assert.deepEqual([result.total, result.rows.map((r: Answer) => r.channel_id)], [2, [CHANNELS.general, CHANNELS.night]]);
    assert.deepEqual(permissionReads(run), [[GUILD, CY.id, CHANNELS.general], [GUILD, CY.id, CHANNELS.night]]);
    // The staff room's round is the second newest now: it is asked about and left out.
    rig.exec("update trivia_rounds set asked_at = ? where guild_id = ? and channel_id = ?", Date.now() - 60_000, GUILD, CHANNELS.staff);
    const staff = await roundsAsCy(rig), hidden = answer(staff);
    assert.deepEqual([hidden.total, hidden.rows.map((r: Answer) => r.channel_id)], [1, [CHANNELS.general]]);
    assert.deepEqual(permissionReads(staff).map(args => args[2]), [CHANNELS.general, CHANNELS.staff]);
    assert.doesNotMatch(JSON.stringify(hidden), /Trivia with our questions|Bo won|Started by Bo/);
    rig.exec("update trivia_answers set name = 'Staff room player' where guild_id = ? and channel_id = ?", GUILD, CHANNELS.staff);
    assert.deepEqual(answer(await roundsAsCy(rig)), hidden);
    const manager = await rig.pageAs("manager", "data", "trivia_board", { view: "rounds" });
    assert.equal(answer(manager).total, 5);
    assert.match(JSON.stringify(answer(manager)), /Staff room player won/);
    assert.deepEqual(permissionReads(manager), []);
  });

  test("Cy still sees only viewable rounds in the two newest channels when Discord grants Manage Server in a channel.", options, async t => {
    const rig = await seeded(t);
    const held = view();
    held.set(CHANNELS.general, ["manageServer", "view"]);
    held.set(CHANNELS.night, ["manageServer", "view"]);
    held.set(CHANNELS.staff, ["manageServer"]);
    permissions(t, new Map([[CY.id, held]]));
    const run = await roundsAsCy(rig), result = answer(run);
    assert.deepEqual([result.total, result.rows.map((r: Answer) => r.channel_id)], [2, [CHANNELS.general, CHANNELS.night]]);
    assert.deepEqual(permissionReads(run), [[GUILD, CY.id, CHANNELS.general], [GUILD, CY.id, CHANNELS.night]]);

    rig.exec("update trivia_rounds set asked_at = ? where guild_id = ? and channel_id = ?", Date.now() - 60_000, GUILD, CHANNELS.staff);
    const staff = await roundsAsCy(rig), hidden = answer(staff);
    assert.deepEqual([hidden.total, hidden.rows.map((r: Answer) => r.channel_id)], [1, [CHANNELS.general]]);
    assert.deepEqual(permissionReads(staff), [[GUILD, CY.id, CHANNELS.general], [GUILD, CY.id, CHANNELS.staff]]);
  });

  test("Bo sees all five rounds without a Discord read and Ada sees them after one read of her server permissions.", options, async t => {
    const rig = await seeded(t);
    const owner = await rig.pageAs("owner", "data", "trivia_board", { view: "rounds" });
    assert.equal(answer(owner).total, 5);
    assert.deepEqual(permissionReads(owner), [[GUILD, ADA.id, null]]);
    const manager = await rig.pageAs("manager", "data", "trivia_board", { view: "rounds" });
    assert.deepEqual(answer(manager), answer(owner));
    assert.deepEqual(permissionReads(manager), []);
  });

  test("Of twelve recent channels only the newest two are asked about, so a member's Rounds makes two Discord reads at most, and paging never reveals an unchecked round.", options, async t => {
    const rig = await seeded(t);
    const held = view();
    permissions(t, new Map([[CY.id, held]]));
    const now = Date.now();
    const extra = Array.from({ length: 7 }, (_, i) => String(299000000000000001n + BigInt(i)));
    for (const [i, channel] of extra.entries()) {
      held.set(channel, ["view"]);
      rig.exec(`insert into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, difficulty, want, total, n, state, asked_at, due_at)
        values (?, ?, 'recent', ?, 'Cy', 'buttons', 'bank', 'mixed', 'mixed', 3, 3, 3, 'done', ?, 0)`, GUILD, channel, CY.id, now - i * 60000);
    }
    const first = [CHANNELS.general, ...extra, CHANNELS.night, CHANNELS.staff];
    const bo = answer(await rig.pageAs("manager", "data", "trivia_board", { view: "rounds" }));
    assert.deepEqual(bo.rows.map((r: Answer) => r.channel_id), [...first, CHANNELS.movies, CHANNELS.offTopic]);
    const asked = first.slice(0, 2);
    for (const page of [1, 2]) {
      const run = await roundsAsCy(rig, { page, limit: 1 }), result = answer(run);
      assert.equal(result.total, 2);
      assert.deepEqual(result.rows.map((r: Answer) => r.channel_id), asked.slice(page - 1, page));
      assert.deepEqual(permissionReads(run), asked.map(channel => [GUILD, CY.id, channel]));
    }
    assert.deepEqual(answer(await roundsAsCy(rig, { page: 3, limit: 1 })).rows, [], "nothing past the two asked about");
  });

  test("Rounds gives a member one line whenever their list is empty: a failed Discord read, rounds only in channels they can't see and no round at all read the same; with no round to list it asks Discord nothing; a manager still sees the rounds hidden from them.", options, async t => {
    const rig = await seeded(t);
    const held = view();
    permissions(t, new Map([[CY.id, held]]));
    for (const channel of [...visible, CHANNELS.staff]) held.set(channel, new Error("Discord did not answer"));
    assert.deepEqual(answer(await roundsAsCy(rig)), { total: 0, rows: [], empty_line: noRoundsYet });
    // The latest rounds in channels Cy can't see, and more past them.
    for (const channel of [...visible, CHANNELS.staff]) held.set(channel, []);
    assert.deepEqual(answer(await roundsAsCy(rig)), { total: 0, rows: [], empty_line: noRoundsYet });
    // Only two rounds listed, neither viewable: every listed one was asked about.
    rig.exec("delete from trivia_rounds where guild_id = ? and channel_id not in (?, ?)", GUILD, CHANNELS.general, CHANNELS.night);
    assert.deepEqual(answer(await roundsAsCy(rig)), { total: 0, rows: [], empty_line: noRoundsYet });
    // A manager sees both, so nothing hidden to say.
    assert.equal(answer(await rig.pageAs("owner", "data", "trivia_board", { view: "rounds" })).rows.length, 2);
    rig.exec("delete from trivia_rounds where guild_id = ?", GUILD);
    const none = await roundsAsCy(rig);
    assert.deepEqual(answer(none), { total: 0, rows: [], empty_line: noRoundsYet });
    assert.deepEqual(permissionReads(none), []);
  });

  test("trivia_notify, the one method members may call, changes only the presser's own notify flag in this server", options, async t => {
    const rig = await seeded(t);
    const B = IDS.guildB;
    rig.exec("insert into trivia_scores (guild_id, user_id, name) values (?, ?, ?)", GUILD, CY.id, CY.name);
    rig.execIn(B, "update trivia_scores set notify = 1 where guild_id = ? and user_id = ?", B, ADA.id);

    // Bot storage holds both guilds in one database. Server storage has a database for each guild and a shared one.
    const stores = storage === "bot" ? [GUILD] : [GUILD, B, null];
    const snapshot = () => stores.map(guild => {
      const tables = rig.queryIn<{ name: string }>(guild,
        "select name from sqlite_schema where type = 'table' and (name glob 'trivia_*' or name glob 'core_*') order by name");
      return Object.fromEntries(tables.map(({ name }) =>
        [name, rig.queryIn(guild, `select * from "${name.replaceAll('"', '""')}" order by rowid`)]));
    });
    const expected = snapshot();
    const guildA = expected[0];
    const press = async (who: "member" | "owner", on: boolean, done: string) => {
      const id = PAGE_PEOPLE[who].user.id;
      const ownRow = (row: SqlRow) => row.guild_id === GUILD && row.user_id === id;
      assert.equal(guildA.trivia_scores.find(ownRow)?.notify, Number(!on));
      const run = await rig.pageAs(who, "method", "trivia_notify", { on });
      assert.deepEqual(answer(run), { done });
      assert.deepEqual(run.calls, [{ method: "fetchMember", args: [GUILD, id] }]);
      guildA.trivia_scores = guildA.trivia_scores.map(row => ownRow(row) ? { ...row, notify: Number(on) } : row);
      assert.deepEqual(snapshot(), expected);
    };

    await press("member", true, "Done. I'll mention you when each question of the day posts.");
    await press("owner", false, "Done. No more mentions for the daily question.");
    assert.deepEqual(rig.queryIn(B, "select notify from trivia_scores where guild_id = ? and user_id = ?", B, ADA.id), [{ notify: 1 }]);

    for (const [field, id] of [["user", ADA.id], ["member", IDS.bo]] as const) {
      turnedAway(await rig.pageAs("member", "method", "trivia_notify", { on: true, [field]: id }), `The method's args: $.${field}: no such field`);
      assert.deepEqual(snapshot(), expected);
    }
  });

  test("A public-link server that allowed neither roles nor moderation hides every round from Cy while Leaderboard, You, notify and Bo's Rounds still work.", options, async t => {
    const rig = await seeded(t);
    const boardArgs = { view: "board", when: "all", limit: 50 };
    const board = answer(await rig.pageAs("member", "data", "trivia_board", boardArgs));
    const me = answer(await rig.pageAs("member", "data", "trivia_me"));

    rig.refusals.set("memberPermissions", "This server hasn't allowed Trivia bot to manage roles. Its link is off, so nobody can allow it there for now.");
    assert.deepEqual(answer(await roundsAsCy(rig)), { rows: [], total: 0, empty_line: noRoundsYet });
    assert.deepEqual(answer(await rig.pageAs("member", "data", "trivia_board", boardArgs)), board);
    assert.deepEqual(answer(await rig.pageAs("member", "data", "trivia_me")), me);

    const notify = await rig.pageAs("member", "method", "trivia_notify", { on: true });
    assert.deepEqual(answer(notify), { done: "Done. I'll mention you when each question of the day posts." });
    assert.deepEqual(notify.calls, [{ method: "fetchMember", args: [GUILD, CY.id] }]);
    assert.deepEqual(rig.query("select notify from trivia_scores where guild_id = ? and user_id = ?", GUILD, CY.id), [{ notify: 1 }]);

    // Both of Cy's channel reads were refused.
    const cy = await roundsAsCy(rig);
    assert.deepEqual(permissionReads(cy), [[GUILD, CY.id, CHANNELS.general], [GUILD, CY.id, CHANNELS.night]]);
    // Camel grants Bo manager rights without asking Discord.
    const manager = await rig.pageAs("manager", "data", "trivia_board", { view: "rounds" });
    const rounds = answer(manager);
    assert.equal(rounds.total, 5);
    assert.deepEqual(rounds.rows.map((row: Answer) => row.channel_id),
      [CHANNELS.general, CHANNELS.night, CHANNELS.staff, CHANNELS.movies, CHANNELS.offTopic]);
    assert.deepEqual(permissionReads(manager), []);
  });

  test("Guild B sees its own questions, round, scores and daily history even when Flo sends guild A's question numbers, report keys or member ids.", options, async t => {
    const rig = await seeded(t);
    const B = IDS.guildB, beforeA = rowsOf(rig, GUILD);
    const inB = async ([op, short, args]: Call, user?: Person) => {
      const run = await rig.pageAs("otherServer", op, `trivia_${short}`, args, user ? { user } : {});
      assert.deepEqual(rowsOf(rig, GUILD), beforeA, `Guild A after guild B's ${short} ${JSON.stringify(args)}`);
      return run;
    };
    const beforeB = rowsOf(rig, B);
    for (const args of [
      { what: "edit", question_id: 6, question: "Is it ours?", answer: "No" }, { what: "remove", question_id: 6 },
      ...["q:6", "a:1", "b:sci07"].flatMap(key => ["keep", "drop"].map(what => ({ what, key }))),
    ]) {
      refused(await inB(["method", "question", args]), gone);
      assert.deepEqual(rowsOf(rig, B), beforeB);
    }
    const flo = answer(await inB(["data", "me", {}]));
    assert.deepEqual([flo.all_points, flo.right, flo.days, flo.daily_on], [0, 0, [], false]);
    const ada = answer(await inB(["data", "me", {}], ADA));
    assert.deepEqual([ada.week_points, ada.all_points, ada.right, ada.answered], [99999, 99999, 9, 9]);
    assert.deepEqual(ada.days.map((d: Answer) => [d.id, d.question, d.tag, d.answer_line]), [["99", "Guild B daily?", "Right", undefined]]);
    for (const when of ["week", "month", "all", "last"]) {
      const board = answer(await inB(["data", "board", { view: "board", when, limit: 50 }]));
      const hasPoints = when === "week" || when === "all";
      assert.equal(board.total, hasPoints ? 1 : 0);
      assert.deepEqual(board.rows.map((r: Answer) => [r.id, r.name, r.points, r.place]),
        hasPoints ? [[ADA.id, "Guild B Ada", 99999, 1]] : []);
    }
    const rounds = answer(await inB(["data", "board", { view: "rounds" }]));
    assert.equal(rounds.total, 1);
    assert.deepEqual(rounds.rows.map((r: Answer) => [r.channel_id, r.title, r.result_line, r.started_line]),
      [[CHANNELS.night, "Trivia about guild B secrets", "Nobody answered.", "Started by B starter"]]);
    for (const view of ["own", "reported"]) {
      const questions = answer(await inB(["data", "questions", { view }]));
      assert.equal(questions.total, 1);
      assert.deepEqual(questions.rows.map((r: Answer) => [r.id, r.question, r.answer_line]),
        [[view === "own" ? "7" : "q:7", "Guild B question?", "The answer is Guild B answer"]]);
    }
    const admin = answer(await inB(["data", "admin", {}]));
    assert.deepEqual([admin.own, admin.own_benched, admin.benched, admin.reported, admin.ai_today, admin.ai_max, admin.daily_on], [1, 0, 0, 1, 0, 5, false]);
    assert.deepEqual(rowsOf(rig, B), beforeB);

    // Discord's name for Ada in B. For any other lookup the preview still answers as usual.
    const host = RecordingDiscordHost.prototype, fetchMember = host.fetchMember;
    t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
      const member = await fetchMember.call(this, guild, id);
      return guild === B && id === ADA.id ? { ...member, name: "Guild B Ada" } : member;
    });
    const take = await inB(["method", "points", { what: "take", member: ADA.id, amount: 17 }]);
    assert.equal(answer(take).done, "Guild B Ada has 99,982 points now (99,982 this week).");
    assert.deepEqual(take.calls.filter(c => c.method === "fetchMember").map(c => c.args), [[B, ADA.id]]);
    assert.deepEqual(rig.queryIn(B, "select name, points from trivia_scores where guild_id = ? and user_id = ?", B, ADA.id), [{ name: "Guild B Ada", points: 99982 }]);
    assert.deepEqual(rig.queryIn(B, "select points from trivia_periods where guild_id = ? and user_id = ?", B, ADA.id), [{ points: 99982 }]);

    const aReads: Call[] = [...reads, ...["week", "month", "all", "last"].map((when): Call => ["data", "board", { when, limit: 50 }]),
      ...Array.from({ length: 5 }, (_, i): Call => ["data", "questions", { view: "own", page: i + 1 }])];
    for (const [op, short, args] of aReads) {
      const result = answer(await rig.pageAs("owner", op, `trivia_${short}`, args));
      assert.doesNotMatch(JSON.stringify(result), /guild b|B starter/i, `guild A's ${short}`);
    }
  });

  test("Every handler takes its server and caller from camel, and even the owner cannot supply a guild in the arguments.", options, async t => {
    const rig = await seeded(t), ui = rig.version.manifest.ui!, before = rowsOf(rig, GUILD);
    function checkFields(schema: JsonSchema) {
      if (schema.type === "array") checkFields(schema.items);
      if (schema.type !== "object") return;
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        assert.doesNotMatch(key, /^(guild|server|user)(_?id)?$/i);
        checkFields(child);
      }
    }
    for (const spec of [...Object.values(ui.data), ...Object.values(ui.methods)]) {
      assert.ok(spec.input.type === "object");
      assert.equal(spec.input.additionalProperties, false);
      checkFields(spec.input);
    }
    for (const [op, short, args] of [...reads, ...methods]) {
      turnedAway(await rig.pageAs("owner", op, `trivia_${short}`, { ...args, guild: IDS.guildB }), `The ${op}'s args: $.guild: no such field`);
    }
    assert.deepEqual(rowsOf(rig, GUILD), before);
  });

  test("Impossible choices, types, page numbers, member ids and question keys never crash the bot or change its rows.", options, async t => {
    const rig = await seeded(t), before = rowsOf(rig, GUILD);
    const invalid: Array<[Call, string]> = [
      [["data", "board", { view: "people" }], "$.view: choose one of the declared values"],
      [["data", "board", { when: "tomorrow" }], "$.when: choose one of the declared values"],
      [["data", "questions", { view: "all" }], "$.view: choose one of the declared values"],
      [["data", "questions", { view: "own", show: "removed" }], "$.show: choose one of the declared values"],
      [["data", "board", { page: 1001 }], "$.page: use at most 1000"],
      [["data", "questions", { view: "own", page: 1001 }], "$.page: use at most 1000"],
      [["data", "board", { page: 1.5 }], "$.page: expected a finite integer"],
      [["data", "board", { page: "1" }], "$.page: expected a finite integer"],
      [["method", "points", { what: "give", amount: "10", member: ADA.id }], "$.amount: expected a finite integer"],
    ];
    for (const [[op, short, args], problem] of invalid) {
      turnedAway(await rig.pageAs("owner", op, `trivia_${short}`, args), `The ${op}'s args: ${problem}`);
    }
    for (const [op, short, args] of [
      ["method", "points", { what: "give", amount: 3, member: "Ada" }],
      ["method", "points", { what: "give", amount: 3, trivia_member: "18446744073709551616" }],
      ["method", "question", { what: "keep", key: "q:-6" }],
      ["method", "question", { what: "drop", key: "b:no spaces" }],
    ] satisfies Call[]) {
      refused(await rig.pageAs("owner", op, `trivia_${short}`, args), reload);
      assert.deepEqual(rowsOf(rig, GUILD), before);
    }
    const get = async (short: string, args: Args) => answer(await rig.pageAs("owner", "data", `trivia_${short}`, args));
    assert.deepEqual(await get("board", { page: -2 }), await get("board", { page: 1 }));
    assert.deepEqual(await get("questions", { view: "own", page: -2 }), await get("questions", { view: "own", page: 1 }));
    assert.deepEqual(await get("questions", { view: "own", limit: 10000 }), await get("questions", { view: "own", limit: 10 }));
    assert.deepEqual(await get("board", { when: "all", limit: 10000 }), await get("board", { when: "all", limit: 50 }));
    assert.deepEqual(await get("board", { page: 1000 }), { rows: [], total: 38 });
    assert.deepEqual(rowsOf(rig, GUILD), before);
  });
});
