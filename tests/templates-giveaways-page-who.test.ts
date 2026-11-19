// Who can see and change giveaways in two servers, with a shared bot database or one database per server.
// Page calls go through the host and core's gate. Check the stored rows as well as the words a person sees.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type PagePerson, type Run } from "./template-harness.ts";
import { BO, CHANNELS, CY, DAY, P, seed, type Person } from "./templates-giveaways-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 180_000 };
type Storage = "bot" | "server";
type Args = Record<string, unknown>;
const A = IDS.guildA, B = IDS.guildB;
const noSuch = "There's no giveaway with that number.";
const gone = "That giveaway isn't open to join.";
const notIn = "You're not in that giveaway.";
const notWinner = "Only this giveaway's winners can claim it.";
const notInServer = "Only people in Guild A can use this.";
const manage = "You need Manage Server in this server to do that.";
const already = "You're already in. Good luck!";

function answered<T = { done: string }>(run: Run): T {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);
  return run.outcome.result as T;
}

function refused(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, JSON.stringify(run.outcome.result));
  assert.equal(run.outcome.error, words);
  assert.equal(run.outcome.reason, "refused");
  assert.deepEqual(run.actions, []);
}

/** The host or the template can give the permission refusal. Neither should reach the module's SQL. */
function deniedAtGate(run: Run, words: string) {
  assert.equal(run.outcome.ok, false);
  assert.deepEqual([run.sql, run.actions], [[], []]);
  if (run.outcome.reason === "request") assert.deepEqual(run.calls, []);
  else assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words);
}

async function seeded(storage: Storage) {
  const { files, modules } = await assembleTemplate(["giveaways"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const rig = await TemplateRig.start(files, pool);
  try {
    await seed(rig);
    answered(await rig.command("giveaway list", {}, { guild: B }));
    const started = await rig.command("giveaway start", { prize: "Guild B prize", duration: "1d", channel: IDS.otherGeneral }, { guild: B });
    answered(started);
    assert.ok(started.actions.some(action => action.type === "send" && action.channel === IDS.otherGeneral));
    return rig;
  } catch (error) {
    rig.close();
    throw error;
  }
}

function tables(rig: TemplateRig, guild: string | null) {
  return rig.queryIn<{ name: string }>(guild, "select name from sqlite_schema where type = 'table' order by name").map(row => row.name);
}

function giveawaysInA(rig: TemplateRig) {
  return JSON.stringify(tables(rig, A).filter(name => name.startsWith("giveaways_")).map(name =>
    [name, rig.queryIn(A, `select * from "${name}" where guild_id = ? order by rowid`, A)]));
}

function tableCounts(rig: TemplateRig) {
  const stores = rig.version.manifest.storage === "server" ? [A, B, null] : [A];
  return stores.map(guild => tables(rig, guild).map(name =>
    [name, rig.queryIn<{ n: number }>(guild, `select count(*) as n from "${name}"`)[0]!.n]));
}

const settingsInA = (rig: TemplateRig) => rig.query("select * from core_settings where guild = ? order by module", A);
const entry = (rig: TemplateRig, action: string, giveaway: number, user: Person = CY) =>
  rig.page("method", "giveaways_entry", { action, giveaway }, { user, rights: "member" });
const twoDayOldAccount = (now: number) => ({
  id: ((BigInt(now - 2 * DAY) - 1_420_070_400_000n) << 22n).toString(), name: "Newbie",
});

type Card = { number: number; prize: string; in?: boolean; closed_line?: string; ends_at?: number; can_join?: boolean; cant_line?: string };
type Home = { running_count: number; running: Card[] };
type List = { total: number; rows: Card[] };
const numbers = (rows: Card[]) => rows.map(row => row.number).sort((a, b) => a - b);
const allRunning = [13, 14, 15, 16, 17];
/**
 * A member's lists ask Discord about 2 channels a call, those of the newest giveaways first: Running checks #events
 * (#17) and #staff-room (#16), so #13 and #15 in #giveaways are left out; Results checks #events (#19, which ended
 * last) and #giveaways, the only channels with ended giveaways. Managers see every channel's giveaways.
 */
const shownRunning = [14, 16, 17];
const allEnded = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 18, 19];
const cyMine = [4, 10, 13, 14, 18, 19];

/**
 * Check the rows, totals and permission reads for each caller. Only Ada and Eve need a server-wide check. Running
 * reads the caller's member once more when a card they could join has a rule that needs it (the seed's server has a
 * role that can't enter, so each such card does): at most 3 Discord reads for a member.
 */
async function board(read: (args: Args) => Promise<Run>, who: PagePerson, running: number[], mine: number[], ended: number[]) {
  const { user, guild, rights } = PAGE_PEOPLE[who];
  const homeRun = await read({ view: "home" }), mineRun = await read({ view: "mine" }), endedRun = await read({ view: "ended", limit: 25 });
  const home = answered<Home>(homeRun), yours = answered<List>(mineRun), results = answered<List>(endedRun);
  assert.deepEqual([home.running_count, numbers(home.running)], [running.length, running], who);
  assert.deepEqual([yours.total, numbers(yours.rows)], [mine.length, mine], who);
  assert.deepEqual([results.total, numbers(results.rows)], [ended.length, ended], who);
  assert.deepEqual(mineRun.calls, []);
  const joinable = guild === A && home.running.some(card => !card.in && card.ends_at !== undefined);
  for (const run of [homeRun, endedRun]) {
    const members = run.calls.filter(call => call.method === "fetchMember");
    for (const call of members) assert.deepEqual(call.args.slice(0, 2), [guild, user.id], who);
    assert.equal(members.length, run === homeRun && joinable ? 1 : 0, who);
    const channels = run.calls.filter(call => call.method !== "fetchMember").map(call => {
      assert.equal(call.method, "memberPermissions");
      assert.deepEqual(call.args.slice(0, 2), [guild, user.id]);
      return call.args[2];
    });
    if (rights === "manager") assert.deepEqual(channels, [], who);
    else if (who === "owner") assert.deepEqual(channels, [null], who);
    else {
      if (who === "editor") assert.equal(channels.shift(), null, who);
      const asked = run === homeRun ? [CHANNELS.events, CHANNELS.staff] : [CHANNELS.events, CHANNELS.giveaways];
      assert.deepEqual(channels.sort(), asked.sort(), who);
    }
  }
  return home;
}

const methods = (run: Run) => run.calls.map(call => call.method);
const memberRead = ["fetchMember"];
const channelRead = ["fetchMember", "memberPermissions"];

for (const storage of ["bot", "server"] as const) describe(`giveaway page permissions with ${storage} storage`, () => {
  let shared: Promise<TemplateRig> | undefined;
  const world = () => shared ??= seeded(storage);
  test.after(async () => { if (shared) (await shared).close(); });

  test("Running and Results follow channel visibility, a manager sees every channel's, Yours follows the person, and Flo sees only Guild B", options, async () => {
    const rig = await world();
    const readAs = (who: PagePerson) => (args: Args) => rig.pageAs(who, "data", "giveaways_board", args);
    // Ada's server-wide permissions include Manage Server, so she sees #13 and #15 in #giveaways too.
    await board(readAs("owner"), "owner", allRunning, [], allEnded);
    await board(readAs("editor"), "editor", [], [], []);
    for (const [who, yours] of [["manager", [2, 12, 13, 18]], ["staff", [16]], ["member", cyMine]] as const) {
      const { user, holds } = PAGE_PEOPLE[who], key = `${A}:${user.id}`;
      // Camel grants Bo manager rights, so he sees every channel's giveaways without asking Discord.
      const manages = who === "manager";
      try {
        rig.inServer.set(key, holds);
        await board(readAs(who), who, manages ? allRunning : [], [...yours], manages ? allEnded : []);
        rig.inServer.set(key, [...holds, "view", "send"]);
        await board(readAs(who), who, manages ? allRunning : shownRunning, [...yours], allEnded);
        if (!manages) {
          rig.inServer.set(key, [...holds, "view", "send", "manageServer"]);
          await board(readAs(who), who, shownRunning, [...yours], allEnded);
        }
      } finally { rig.inServer.delete(key); }
    }
    // Flo manages Guild B and sees its prize without a Discord read.
    const flo = PAGE_PEOPLE.otherServer, key = `${B}:${flo.user.id}`;
    try {
      rig.inServer.set(key, [...flo.holds, "view"]);
      const home = await board(readAs("otherServer"), "otherServer", [1], [], []);
      assert.equal(home.running[0]!.prize, "Guild B prize");
    } finally { rig.inServer.delete(key); }
  });

  test("the owner, an editor and a manager can read Manage and the post preview without asking Discord", options, async () => {
    const rig = await world();
    for (const who of ["owner", "manager", "editor"] as const) {
      const admin = await rig.pageAs(who, "data", "giveaways_admin");
      // Manage counts every running giveaway, whatever channel it is in.
      assert.equal(answered<{ running: number }>(admin).running, allRunning.length);
      const preview = await rig.pageAs(who, "data", "giveaways_preview", { prize: "Test prize" });
      assert.ok(answered<{ layout: unknown[] }>(preview).layout.length > 0);
      assert.deepEqual([admin.calls, preview.calls], [[], []]);
    }
  });

  for (const who of ["staff", "member"] as const) {
    for (const handler of ["giveaways_admin", "giveaways_preview"]) {
      test(`${who} is refused ${handler} with the gate's words`, options, async () => {
        const rig = await world();
        const run = await rig.pageAs(who, "data", handler);
        // camel turns a member away from managers' data before any bot code.
        deniedAtGate(run, "This page data is for server managers only");
      });
    }

    test(`${who} cannot end a giveaway or change settings`, options, async () => {
      const rig = await world();
      const before = giveawaysInA(rig), settings = settingsInA(rig);
      const attempts = [["giveaways_run", { action: "end", giveaway: 15 }], ["giveaways_settings", { message: "A changed message" }]] as const;
      const runs = [];
      for (const [name, args] of attempts) {
        // Even a stale manager label must be checked against the person's actual Discord permissions.
        const stale = await rig.pageAs(who, "method", name, args, { rights: "manager" });
        refused(stale, manage);
        assert.deepEqual(stale.sql, []);
        runs.push(await rig.pageAs(who, "method", name, args));
      }
      assert.equal(giveawaysInA(rig), before);
      assert.deepEqual(settingsInA(rig), settings);
      // camel turns a member away from managers' methods before any bot code (with a stale "manager" label, core asks Discord).
      for (const run of runs) deniedAtGate(run, "This page method is for server managers only");
    });
  }

  for (const who of ["owner", "manager"] as const) {
    test(`${who} can end #15, and saving the settings as they are changes nothing`, options, async t => {
      const rig = await seeded(storage);
      t.after(() => rig.close());
      rig.exec("update giveaways_giveaways set seed = ? where guild_id = ? and number = 15", "0123456789abcdef0123456789abcdef", A);
      const end = answered(await rig.pageAs(who, "method", "giveaways_run", { action: "end", giveaway: 15 }));
      assert.match(end.done, /^Giveaway #15 ended\. Won by (mika|noor|tov)\.$/);
      assert.deepEqual(rig.query("select status, ended_by from giveaways_giveaways where guild_id = ? and number = 15", A),
        [{ status: "ended", ended_by: PAGE_PEOPLE[who].user.name }]);
      const before = settingsInA(rig);
      const { settings: was } = answered<{ settings: Args }>(await rig.pageAs(who, "data", "giveaways_admin"));
      const sameChannels = { giveaways_channel: CHANNELS.giveaways, giveaways_log_channel: CHANNELS.log, was };
      assert.deepEqual(answered(await rig.pageAs(who, "method", "giveaways_settings", sameChannels)), { done: "Nothing changed." });
      assert.deepEqual(settingsInA(rig), before);
    });
  }

  test("an editor outside Guild A cannot run, change settings, or enter", options, async () => {
    const rig = await world(), before = giveawaysInA(rig), settings = settingsInA(rig);
    for (const [handler, args] of [
      ["giveaways_run", { action: "end", giveaway: 15 }], ["giveaways_settings", { message: "New message" }],
      ["giveaways_entry", { action: "join", giveaway: 17 }],
    ] as const) {
      const run = await rig.pageAs("editor", "method", handler, args);
      refused(run, notInServer);
      assert.deepEqual(run.sql, []);
    }
    assert.equal(giveawaysInA(rig), before);
    assert.deepEqual(settingsInA(rig), settings);
  });

  test("Guild B's manager lists its own prize and cannot read, end, reroll, cancel or enter Guild A's #13", options, async () => {
    const rig = await world(), before = giveawaysInA(rig);
    const admin = (args: Args) => rig.pageAs("otherServer", "data", "giveaways_admin", args);
    assert.equal(answered<{ running: number }>(await admin({})).running, 1);
    const preview = await rig.pageAs("otherServer", "data", "giveaways_preview");
    assert.ok(answered<{ layout: unknown[] }>(preview).layout.length > 0);
    assert.deepEqual(preview.calls, []);
    const list = answered<List>(await admin({ view: "list" }));
    assert.deepEqual([list.total, list.rows.map(row => [row.number, row.prize])], [1, [[1, "Guild B prize"]]]);
    refused(await admin({ view: "one", giveaway: 13 }), noSuch);
    for (const view of ["drawn", "entries"]) assert.deepEqual(answered(await admin({ view, giveaway: 13 })), { rows: [], total: 0 });
    for (const action of ["end", "reroll", "cancel"]) refused(await rig.pageAs("otherServer", "method", "giveaways_run", { action, giveaway: 13 }), noSuch);
    refused(await rig.pageAs("otherServer", "method", "giveaways_entry", { action: "join", giveaway: 13 }), gone);
    assert.equal(giveawaysInA(rig), before);
  });

  test("Cy cannot see or join the staff-room giveaway, Dee sees it, and entry rules reuse the gate's member read", options, async () => {
    const rig = await world(), before = giveawaysInA(rig);
    for (const [user, visible] of [[CY, [14, 17]], [PAGE_PEOPLE.staff.user, shownRunning]] as const) {
      rig.inServer.delete(`${A}:${user.id}`); // Use the seed's per-channel permissions.
      const home = answered<Home>(await rig.page("data", "giveaways_board", {}, { user, rights: "member" }));
      assert.deepEqual([numbers(home.running), home.running_count], [visible, visible.length]);
    }
    for (const [user, number, channel, words] of [
      [CY, 16, CHANNELS.staff, "That giveaway isn't open to join."],
      [CY, 15, CHANNELS.giveaways, "You don't have this giveaway's role, so you can't enter."],
      [P.wren, 13, CHANNELS.giveaways, "You can't enter giveaways in this server."],
    ] as const) {
      const run = await entry(rig, "join", number, user);
      refused(run, words);
      assert.deepEqual(methods(run), channelRead);
      assert.deepEqual(run.calls[1]!.args, [A, user.id, channel]);
    }
    refused(await entry(rig, "claim", 12), notWinner);
    assert.equal(giveawaysInA(rig), before);
  });

  test("Join works once, costs one channel check, and refuses duplicate, ended, cancelled and missing giveaways before that check", options, async t => {
    const rig = await seeded(storage);
    t.after(() => rig.close());
    // A fresh post count puts the next edit on the refresh timer, as during a rush of Joins.
    rig.exec("update giveaways_giveaways set shown_at = ? where guild_id = ? and number = 17", Date.now(), A);
    const first = await entry(rig, "join", 17);
    assert.deepEqual(answered(first), { done: "You're in! Good luck." });
    assert.deepEqual(methods(first), channelRead);
    assert.deepEqual(first.calls[1]!.args, [A, CY.id, CHANNELS.events]);
    const before = giveawaysInA(rig);
    for (const [number, words] of [[17, already], [18, gone], [20, gone], [999, gone]] as const) {
      const run = await entry(rig, "join", number);
      refused(run, words);
      assert.deepEqual(methods(run), memberRead);
    }
    assert.equal(giveawaysInA(rig), before);
    assert.deepEqual(rig.query("select user_id from giveaways_entries where guild_id = ? and number = 17 and user_id = ?", A, CY.id), [{ user_id: CY.id }]);
    answered(await entry(rig, "leave", 17));
    const readHome = async () => answered<Home>(await rig.page("data", "giveaways_board", {}, { user: CY, rights: "member" }));
    assert.equal((await readHome()).running.find(row => row.number === 17)?.can_join, true);
    rig.exec("update giveaways_giveaways set ends_at = ? where guild_id = ? and number = 17", Date.now() - 1_000, A);
    const shut = (await readHome()).running.find(row => row.number === 17);
    assert.ok(shut);
    assert.deepEqual([shut.closed_line, Object.hasOwn(shut, "ends_at"), shut.can_join], ["It has ended. The winners are being drawn.", false, false]);
    const drawing = await entry(rig, "join", 17);
    refused(drawing, gone);
    assert.deepEqual(methods(drawing), memberRead);
    // A Leave left on a card past its end: someone in it hears it ended; anyone else only that they aren't in it,
    // whether it is being drawn, ended, cancelled or not there at all.
    rig.exec("update giveaways_giveaways set ends_at = ? where guild_id = ? and number = 14", Date.now() - 1_000, A);
    const ended = "That giveaway has ended, so you can't leave it now.";
    for (const [number, words] of [[14, ended], [18, ended], [17, notIn], [12, notIn], [20, notIn], [999, notIn]] as const) {
      const run = await entry(rig, "leave", number);
      refused(run, words);
      assert.deepEqual(methods(run), memberRead);
    }
    assert.deepEqual(rig.query("select count(*) as n from giveaways_entries where guild_id = ? and user_id = ? and number in (14, 18)", A, CY.id), [{ n: 2 }]);
  });

  test("a two-day-old account sees when it may join and pays only the gate read when it tries", options, async t => {
    const rig = await seeded(storage);
    t.after(() => rig.close());
    const now = Date.now();
    const user = twoDayOldAccount(now);
    rig.inServer.set(`${A}:${user.id}`, ["view", "send"]);
    // Keep #17 open beyond their seventh day. All the other giveaways end before it.
    rig.exec("update giveaways_giveaways set ends_at = ? where guild_id = ? and number = 17", now + 6 * DAY, A);
    const before = giveawaysInA(rig);
    const home = answered<Home>(await rig.page("data", "giveaways_board", {}, { user, rights: "member" }));
    assert.deepEqual(numbers(home.running), shownRunning);
    const wait = "Your Discord account is too new to enter yet. You can enter in 5 days.";
    const tooSoon = "Your Discord account is too new to enter this one. Accounts must be at least 7 days old.";
    for (const card of home.running) assert.deepEqual([card.cant_line, card.can_join], [card.number === 17 ? wait : tooSoon, false]);
    const run = await entry(rig, "join", 17, user);
    refused(run, wait);
    assert.deepEqual(methods(run), memberRead);
    assert.equal(giveawaysInA(rig), before);
  });

  test("50 refused Joins cost 50 member reads and leave every table's row count alone", options, async () => {
    const rig = await world(), before = tableCounts(rig), giveaways = giveawaysInA(rig);
    const user = twoDayOldAccount(Date.now());
    let calls = 0;
    for (let i = 0; i < 50; i++) {
      const run = await entry(rig, "join", 13, user);
      refused(run, "Your Discord account is too new to enter this one. Accounts must be at least 7 days old.");
      assert.deepEqual(methods(run), memberRead);
      calls += run.calls.length;
    }
    assert.equal(calls, 50);
    assert.deepEqual(rig.query("select number from giveaways_entries where guild_id = ? and user_id = ?", A, user.id), []);
    assert.deepEqual(tableCounts(rig), before);
    assert.equal(giveawaysInA(rig), giveaways);
  });

  test("without public-link role consent only Yours is visible, joining points to Discord, and a manager cannot end a giveaway", options, async () => {
    const rig = await world(), before = giveawaysInA(rig);
    rig.inServer.delete(`${A}:${CY.id}`);
    rig.refusals.set("memberPermissions", "This server hasn't allowed Giveaways bot to manage roles. Its link is off, so nobody can allow it there for now.");
    try {
      await board(args => rig.page("data", "giveaways_board", args, { user: CY, rights: "member" }), "member", [], cyMine, []);
      refused(await entry(rig, "join", 13, P.juno), "The bot can't check which channels you can see in this server, so join this one in Discord.");
      refused(await rig.pageAs("manager", "method", "giveaways_run", { action: "end", giveaway: 13 }), "The bot can't check your permissions in this server.");
      assert.equal(giveawaysInA(rig), before);
    } finally { rig.refusals.delete("memberPermissions"); }
  });
});

test("giveaways_entry acts only for the person pressing: Join, Leave and Claim change only their own rows, and another server's numbers act on nothing", options, async () => {
  for (const storage of ["bot", "server"] as const) {
    const rig = await seeded(storage);
    try {
      const input = rig.version.manifest.ui!.methods.giveaways_entry!.input;
      assert.ok(input.type === "object");
      assert.equal(input.additionalProperties, false);
      assert.deepEqual(Object.keys(input.properties ?? {}).sort(), ["action", "giveaway"]);
      const rows = (table: "entries" | "winners") => rig.query(`select * from giveaways_${table} where guild_id = ? order by number, user_id`, A);
      const isCy = (number: number) => (row: { number?: unknown; user_id?: unknown }) => row.number === number && row.user_id === CY.id;
      const joined = isCy(17), left = isCy(13), win = isCy(18);
      const beforeJoin = rows("entries"), beforeWins = rows("winners");
      answered(await entry(rig, "join", 17));
      const afterJoin = rows("entries"), added = afterJoin.filter(joined);
      assert.equal(beforeJoin.some(joined), false);
      assert.equal(added.length, 1);
      assert.deepEqual([added[0]!.guild_id, added[0]!.name, added[0]!.tickets], [A, CY.name, 1]);
      assert.deepEqual(afterJoin.filter(row => !joined(row)), beforeJoin);

      assert.equal(afterJoin.filter(left).length, 1);
      answered(await entry(rig, "leave", 13));
      const afterLeave = rows("entries");
      assert.deepEqual(afterLeave, afterJoin.filter(row => !left(row)));
      assert.deepEqual(rows("winners"), beforeWins);
      const won = beforeWins.find(win);
      assert.ok(won);
      assert.equal(won.status, "won");
      assert.equal(beforeWins.find(row => row.number === 18 && row.user_id === BO.id)?.status, "won");
      answered(await entry(rig, "claim", 18));
      const afterWins = rows("winners"), claimed = afterWins.find(win);
      assert.ok(claimed && typeof claimed.claimed_at === "number");
      assert.deepEqual(afterWins, beforeWins.map(row => win(row) ? { ...row, status: "claimed", claimed_at: claimed.claimed_at } : row));
      assert.deepEqual(rows("entries"), afterLeave);

      const before = giveawaysInA(rig);
      assert.equal(beforeWins.find(row => row.number === 12 && row.user_id === BO.id)?.status, "won");
      for (const extra of [{ member: BO.id }, { user: BO.id }]) {
        const run = await rig.page("method", "giveaways_entry", { action: "claim", giveaway: 12, ...extra }, { user: CY, rights: "member" });
        assert.equal(run.outcome.ok, false);
        assert.equal(run.outcome.reason, "request", run.outcome.error);
        assert.match(run.outcome.error ?? "", /no such field/);
        assert.deepEqual([run.sql, run.calls, run.actions], [[], [], []]);
      }
      refused(await entry(rig, "claim", 12), notWinner);
      assert.equal(giveawaysInA(rig), before);
      const flo = PAGE_PEOPLE.otherServer.user;
      rig.inServer.set(`${B}:${flo.id}`, ["view", "send"]);
      for (const giveaway of [13, 18, 12]) {
        for (const action of ["join", "leave", "claim"]) {
          const run = await rig.page("method", "giveaways_entry", { action, giveaway }, { guild: B, user: flo, rights: "member" });
          refused(run, action === "claim" ? notWinner : action === "leave" ? notIn : gone);
          assert.equal(giveawaysInA(rig), before, `${storage}: Flo's ${action} on #${giveaway}`);
        }
      }
    } finally { rig.close(); }
  }
});
