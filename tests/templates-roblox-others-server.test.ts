// Ranking in a server the bot's owner (or an editor) didn't add the bot to (ctx.othersServer): one reached through its
// public link, or a stranger's server on the bot's own app. Every way to change a rank refuses in the module's plain
// line before Roblox is asked anything, the page and setup say ranking isn't allowed there and nothing about the
// owner's key, unless the owner allows that server (RANKING_SERVERS). The rest of the module keeps working there. And a
// rank changes only from that server's own event: never a schedule's, the queue's with one database for every server,
// or another server's (a pending application rank waits). Both storage modes.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { components, IDS, type Run, type TemplateRig } from "./template-harness.ts";
import { PAGE, TEXT } from "../templates/lib/roblox/config.ts";
import { ada, answer, GROUP, ok, pool, RANKS, robloxBot, ROLE, sent, setRoblox, skip, type FakeRoblox } from "./templates-roblox-rig.ts";
import { installPageDiscord, seedRobloxServer, type RobloxSeed } from "./templates-roblox-page-seed.ts";

const options = { skip, timeout: 300_000 };
const restoreDiscord = installPageDiscord();
test.after(async () => { restoreDiscord(); await pool.close(); });
type World = { rig: TemplateRig; roblox: FakeRoblox; seed: RobloxSeed };
const LINE = TEXT.othersServerRank;
/** camel's fact for the next events and page calls: both kinds of server are one fact to bot code, so one rig knob. */
const othersServer = (rig: TemplateRig, on: boolean) => { rig.othersServer = on; };
const labels = (run: Run) => run.actions.flatMap(action => "message" in action ? components(action.message).map(c => c.label) : []);
type Person = { can_rank: boolean; missing_line?: string };
type Ranking = { state: string; text: string; hint: string; line: string; steps_line?: string };

for (const storage of ["bot", "server"] as const) describe(`ranking in others' servers: ${storage} storage`, () => {
  async function start(rankingServers?: readonly string[]): Promise<World> {
    const w = await robloxBot({ storage, ...(rankingServers ? { rankingServers } : {}) });
    try {
      const seed = await seedRobloxServer(w.rig, w.roblox);
      w.rig.secrets.add("ROBLOX_API_KEY");
      return { ...w, seed };
    } catch (error) { w.rig.close(); throw error; }
  }
  const ranks = (rig: TemplateRig) => rig.query("select n from roblox_ranks order by n");
  const overview = async (rig: TemplateRig) => (ok(await rig.pageAs("owner", "data", "roblox_overview")).outcome.result as { ranking: Ranking }).ranking;

  for (const kind of ["a server reached by the public link", "a stranger's server on the bot's own app"]) {
    test(`${kind}: /rank, whois, the rank card, roblox:set-rank and the page's Change rank refuse in the plain line, before Roblox is asked anything`, options, async () => {
      const { rig, roblox, seed } = await start();
      try {
        // A rank card opened while the server was the owner's, pressed after: the press checks again.
        const opened = ok(await rig.command("roblox rank", { member: seed.plain.id, reason: "Training" }));
        const [card] = rig.query<{ id: number }>("select id from roblox_cards order by id desc limit 1");
        othersServer(rig, true);
        const before = ranks(rig), asked = roblox.calls.length;
        assert.equal(answer(await rig.command("roblox rank", { member: seed.plain.id, reason: "Training" })), LINE, "/rank");
        assert.equal(answer(await rig.click(`roblox:who:r:${seed.plain.id}`, { user: ada })), LINE, "whois Change rank");
        assert.equal(answer(await rig.click(`roblox:rk:${card!.id}:s`, { user: ada, values: ["60"], messageId: rig.lastMessageId(opened) })), LINE, "the rank card");
        // The bus answers with each listener's answer: roblox's is the one.
        const [bus] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank: "40" }, { user: ada }))) as Array<{ ok: boolean; text?: string }>;
        assert.deepEqual([bus?.ok, bus?.text], [false, LINE], "roblox:set-rank");
        const press = await rig.pageAs("owner", "method", "roblox_rank", { member: seed.plain.id, rank: 60 });
        assert.deepEqual([press.outcome.ok, press.outcome.reason, press.outcome.error], [false, "refused", PAGE.refuse.othersServer]);
        assert.deepEqual(roblox.calls.slice(asked), [], "Roblox is asked nothing");
        // The window hides Change rank and says why; whois draws none.
        const window = ok(await rig.pageAs("owner", "data", "roblox_members", { member: seed.plain.id }));
        const person = (window.outcome.result as { person: Person }).person;
        assert.equal(person.can_rank, false);
        assert.ok(person.missing_line?.includes(PAGE.cantRank.othersServer), person.missing_line);
        assert.ok(!labels(ok(await rig.command("roblox whois", { member: seed.plain.id }, { user: ada }))).includes(TEXT.changeRank), "whois has no Change rank");
        assert.deepEqual(roblox.changes, [], "no setRank");
        assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), seed.plain.rank);
        assert.deepEqual(ranks(rig), before);
      } finally { rig.close(); }
    });
  }

  test("the Ranking tile, Settings and setup say ranking isn't allowed here and nothing about the key; the applications builder is offered no rank roles", options, async () => {
    const { rig } = await start();
    try {
      setRoblox(rig, { rankFromApplications: true });
      assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), true, "the owner's server");
      othersServer(rig, true);
      assert.deepEqual(await overview(rig), { state: "othersServer", text: PAGE.ranking.othersServer, hint: PAGE.rankingHint.othersServer, line: PAGE.key.othersServer });
      assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), false, "ranksFromDiscord");
      const setup = await rig.command("roblox setup");
      assert.ok(answer(setup).includes(TEXT.stepRankingNotAllowed), answer(setup));
      const page = answer(await rig.click(`roblox:setup:ranking:${IDS.ada}`, { messageId: rig.lastMessageId(setup) }));
      assert.ok(page.includes(LINE) && !page.includes("ROBLOX_API_KEY") && !page.includes("A key is saved"), page);
    } finally { rig.close(); }
  });

  if (storage === "server") test("that server's own hourly sweep doesn't look for the named key", options, async () => {
    const { rig } = await start();
    try {
      const looked = () => rig.query("select name from roblox_counters where name like 'key_seen:%' or name like 'key_missing:%'");
      rig.exec("delete from roblox_counters where name like 'key_%'");
      othersServer(rig, true);
      ok(await rig.schedule("core:server-sweep", IDS.guildA));
      assert.deepEqual(looked(), []);
      othersServer(rig, false);
      ok(await rig.schedule("core:server-sweep", IDS.guildA));
      assert.deepEqual(looked(), [{ name: "key_seen:ROBLOX_API_KEY" }]);
    } finally { rig.close(); }
  });

  test("Rank from accepted applications is skipped there, said once in the rank log, and keeps nothing pending", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      setRoblox(rig, { rankFromApplications: true });
      othersServer(rig, true);
      const first = ok(await rig.command("probe bus", { what: "accepted", who: seed.notIn.id, role: ROLE.sergeant }));
      assert.equal(sent(first, RANKS), TEXT.logAppOthersServer(7, `<@&${ROLE.sergeant}>`, "Ace Military"));
      const second = ok(await rig.command("probe bus", { what: "accepted", who: seed.plain.id, role: ROLE.sergeant }));
      assert.equal(sent(second, RANKS), "", "said once");
      assert.deepEqual(rig.query("select * from roblox_pending"), []);
      assert.deepEqual(roblox.changes, []);
    } finally { rig.close(); }
  });

  test("Update roles, Let in anyway and the page's reads still work there", options, async () => {
    const { rig, seed } = await start();
    try {
      othersServer(rig, true);
      for (const name of ["roblox_overview", "roblox_members", "roblox_binds", "roblox_ranks"]) ok(await rig.pageAs("owner", "data", name));
      ok(await rig.pageAs("owner", "method", "roblox_update", { member: seed.plain.id }));
      const run = ok(await rig.pageAs("owner", "method", "roblox_let_in", { member: seed.young.id }));
      assert.deepEqual(run.outcome.result, { done: PAGE.letInDone(seed.young.name) });
      assert.equal(rig.query<{ allowed_by: string }>("select allowed_by from roblox_people where user_id = ?", seed.young.id)[0]!.allowed_by, IDS.ada);
    } finally { rig.close(); }
  });

  test("a server the owner allows (RANKING_SERVERS) ranks as the owner's own: the page, /rank, the bus and an accepted application", options, async () => {
    const { rig, roblox, seed } = await start([IDS.guildA]);
    try {
      othersServer(rig, true);
      assert.notEqual((await overview(rig)).state, "othersServer");
      const run = ok(await rig.pageAs("owner", "method", "roblox_rank", { member: seed.plain.id, rank: 60 }));
      assert.deepEqual(run.outcome.result, { done: PAGE.rankDone(seed.plain.name, "Staff Sergeant", true) });
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
      assert.notEqual(answer(await rig.command("roblox rank", { member: seed.plain.id })), LINE, "the rank card opens");
      const [bus] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank: "50" }, { user: ada }))) as Array<{ ok: boolean }>;
      assert.equal(bus?.ok, true, "roblox:set-rank");
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 50);
      setRoblox(rig, { rankFromApplications: true });
      assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), true, "ranksFromDiscord");
    } finally { rig.close(); }
  });

  test("in the owner's own server the page's Change rank works as before", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      const run = ok(await rig.pageAs("owner", "method", "roblox_rank", { member: seed.plain.id, rank: 60 }));
      assert.deepEqual(run.outcome.result, { done: PAGE.rankDone(seed.plain.name, "Staff Sergeant", true) });
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
    } finally { rig.close(); }
  });

  // Lens B round 2, L1: the fact is the event's, so only that server's own event ranks in it.
  test("roblox:set-rank from another server's event, or a schedule with no server, ranks nobody", options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      const [elsewhere] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank: "60", server: IDS.guildA }, { user: ada, guild: IDS.guildB }))) as Array<{ ok: boolean; text?: string }>;
      assert.deepEqual([elsewhere?.ok, elsewhere?.text], [false, TEXT.rankNotHere], "another server's event");
      ok(await rig.command("probe bus", { what: "sweep-rank", who: seed.plain.id, rank: "60" }, { user: ada }));
      const sweep = ok(await rig.schedule("core:sweep", null));
      assert.ok(sweep.logs.some(line => line.includes(`probe sweep-rank: ${JSON.stringify([{ ok: false, text: TEXT.rankNotHere }])}`)), sweep.logs.join("\n"));
      assert.deepEqual(roblox.changes, []);
      // From that server's own event, the same ask goes through.
      const [here] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank: "60" }, { user: ada }))) as Array<{ ok: boolean }>;
      assert.equal(here?.ok, true);
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
    } finally { rig.close(); }
  });

  // README item 8: custom's roblox:set-rank, from a listener in that server's events or, with a database per server,
  // its own work (core.eventGuild is the server there too).
  test(`roblox:set-rank from custom ranks from that server's own events${storage === "server" ? " and its own work (its sweep)" : ""} in the owner's server, and never in others' servers`, options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      const ask = async (rank: string) => (JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: seed.plain.id, rank }, { user: ada }))) as Array<{ ok: boolean; text?: string }>)[0];
      const ownWork = async (rank: string) => {
        ok(await rig.command("probe bus", { what: "sweep-rank", who: seed.plain.id, rank }, { user: ada }));
        const run = ok(await rig.schedule("core:server-sweep", IDS.guildA));
        return run.logs.find(line => line.includes("probe sweep-rank: "))?.replace(/^.*probe sweep-rank: /, "");
      };
      assert.equal((await ask("60"))?.ok, true, "a command in the owner's server");
      assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
      if (storage === "server") {
        assert.equal((JSON.parse((await ownWork("50"))!) as Array<{ ok: boolean }>)[0]?.ok, true, "the server's own sweep");
        assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 50);
      }
      othersServer(rig, true);
      const changes = roblox.changes.length;
      assert.deepEqual(await ask("40"), { ok: false, text: LINE });
      if (storage === "server") assert.equal(await ownWork("40"), JSON.stringify([{ ok: false, text: LINE }]));
      assert.equal(roblox.changes.length, changes);
    } finally { rig.close(); }
  });

  test(`a pending application rank waits for an event in that server: ${storage === "bot" ? "the queue's check has no server and changes nothing, the member's own press ranks them" : "that server's own queued check ranks them"}`, options, async () => {
    const { rig, roblox, seed } = await start();
    try {
      setRoblox(rig, { rankFromApplications: true });
      const who = { id: seed.notIn.id, name: seed.notIn.name };
      ok(await rig.command("probe bus", { what: "accepted", who: who.id, role: ROLE.sergeant }));
      assert.equal(rig.query("select * from roblox_pending").length, 1, "they aren't in the group yet: kept");
      roblox.join(seed.notIn.roblox, GROUP, 1);
      // They talk, are due a check, and it is queued; core's timer runs it (with one database, an alarm has no server).
      rig.exec("update roblox_people set checked_at = 0 where user_id = ?", who.id);
      ok(await rig.message("hello", { user: who }));
      ok((await rig.alarm("core:timer", storage === "bot" ? null : IDS.guildA))!);
      if (storage === "bot") {
        assert.deepEqual(roblox.changes, [], "the queue's check ranks nobody");
        assert.equal(rig.query("select * from roblox_pending").length, 1, "the rank waits");
        rig.exec("delete from core_cooldowns");
        ok(await rig.click("roblox:me", { user: who }));
      }
      assert.deepEqual(roblox.changes.map(change => [change.user, change.role]), [[seed.notIn.roblox, 50]]);
      assert.deepEqual(rig.query("select * from roblox_pending"), []);
    } finally { rig.close(); }
  });
});
