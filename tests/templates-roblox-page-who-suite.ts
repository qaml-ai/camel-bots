// Every dashboard gate and server boundary, with the same checks against bot and per-server storage.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { Permissions } from "../src/discord/api.ts";
import { memberPermissions } from "../src/discord/manage.ts";
import { IDS, PAGE_PEOPLE, type Run, type TemplateRig } from "./template-harness.ts";
import { PAGE } from "../templates/lib/roblox/config.ts";
import { DAY, GROUP, held, ok, pool, robloxBot, ROLE, skip } from "./templates-roblox-rig.ts";
import { GAME_LINK, GAME_CHANNEL, installPageDiscord, MODERATOR, seedRobloxServer, type RobloxSeed } from "./templates-roblox-page-seed.ts";

const options = { skip, timeout: 300_000 };
type Args = Record<string, unknown>;
type Call = [string, Args];
const reads = (seed: RobloxSeed): Call[] => [
  ["overview", {}], ["binds", {}], ...["all", "held", "allowed", "notin", "kept"].map(show => ["members", { show }] as Call),
  ...["all", "up", "down", "staff", "apps", "roblox"].map(show => ["ranks", { show }] as Call), ["members", { member: seed.young.id }],
];
const methods = (seed: RobloxSeed): Call[] => [
  ["update", { member: seed.plain.id }], ["let_in", { member: seed.young.id }], ["rank", { member: seed.plain.id, rank: 60, reason: "Training" }],
  ["update_everyone", {}], ["settings", { action: "linked", roblox_linkedRole: ROLE.linked }],
  ["settings", { action: "roles", roblox_minAge: 30 * DAY, roblox_mustBeInGroup: true, roblox_oneAccount: true }],
  ["settings", { action: "checks", roblox_checkEvery: DAY, roblox_takeRoles: true, roblox_onUnlink: "keep" }],
  ["settings", { action: "logs" }], ["settings", { action: "ranking", roblox_rankRoles: [], roblox_rankFromApplications: false }],
  ["settings", { action: "game", roblox_game: GAME_LINK, roblox_gameChannel: GAME_CHANNEL }], ["settings", { action: "post_game" }],
];
function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
}
function turnedAway(run: Run) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql, run.actions], [false, "request", [], [], []]);
}
function state(rig: TemplateRig, guild: string) {
  return JSON.stringify([
    ...["roblox_people", "roblox_ranks", "roblox_binds", "roblox_servers", "roblox_counters"].map(table => rig.queryIn(guild, `select * from ${table} where guild_id = ? order by 1, 2`, guild)),
    ...["core_settings", "core_queue", "core_problems"].map(table => rig.queryIn(guild, `select * from ${table} where guild = ? order by 1, 2`, guild)),
  ]);
}

/** Register all Roblox dashboard permission tests for one storage mode. */
export function registerRobloxPageWhoSuite(storage: "bot" | "server"): void {
  const restoreDiscord = installPageDiscord();
  test.after(async () => { restoreDiscord(); await pool.close(); });

  describe(`Roblox page permissions: ${storage} storage`, () => {
    async function start(two = false) {
      const w = await robloxBot({ storage });
      try {
        const seed = await seedRobloxServer(w.rig, w.roblox);
        const other = two ? await seedRobloxServer(w.rig, w.roblox, { guild: IDS.guildB }) : undefined;
        w.rig.secrets.add("ROBLOX_API_KEY");
        assert.equal(w.rig.version.manifest.storage ?? "bot", storage);
        return { ...w, seed, other };
      } catch (e) { w.rig.close(); throw e; }
    }

    test("PAGE_PEOPLE's owner reads all handlers and uses every kind of method", options, async () => {
      const { rig, roblox, seed } = await start();
      try {
        for (const [name, args] of reads(seed)) ok(await rig.pageAs("owner", "data", `roblox_${name}`, args));
        // All saves except post_game are no-op or ordinary saves. The last call needs a missing message and a live game.
        Object.defineProperty(roblox, "game", { configurable: true, value: async () => ({
          id: 1204, rootPlaceId: 5678, name: "Ace Military: Fort Hood RP", description: "", creator: { id: GROUP, name: "Ace Military", type: "Group" },
          playing: 1204, visits: 2318442, favorites: 18442, maxPlayers: 50, created: "2024-01-01T00:00:00Z", updated: "2026-11-01T00:00:00Z",
        }) });
        for (const [name, args] of methods(seed)) {
          if (args.action === "post_game") rig.execIn(IDS.guildA, "update roblox_servers set game_message = '' where guild_id = ?", IDS.guildA);
          const run = ok(await rig.pageAs("owner", "method", `roblox_${name}`, args));
          assert.equal(typeof (run.outcome.result as { done: string }).done, "string", name);
        }
        assert.equal(roblox.rankOf(seed.plain.roblox, GROUP), 60);
        assert.equal(rig.query<{ allowed_by: string }>("select allowed_by from roblox_people where user_id = ?", seed.young.id)[0]!.allowed_by, IDS.ada);
      } finally { rig.close(); }
    });

    test("a Manage Server manager reads everything, updates and lets in below him, but cannot rank without a staff role", options, async () => {
      const { rig, roblox, seed } = await start();
      try {
        assert.deepEqual(PAGE_PEOPLE.manager.holds, ["manageServer"]);
        for (const [name, args] of reads(seed)) {
          const run = ok(await rig.pageAs("manager", "data", `roblox_${name}`, args));
          if (["overview", "members", "ranks"].includes(name) && !args.member) assert.deepEqual(run.calls, [], name);
          if (args.member) {
            const person = (run.outcome.result as { person: { can_rank: boolean; missing_line: string } }).person;
            assert.deepEqual([person.can_rank, person.missing_line], [false, PAGE.cantRank.staff]);
          }
        }
        roblox.join(seed.plain.roblox, GROUP, 60);
        ok(await rig.pageAs("manager", "method", "roblox_update", { member: seed.plain.id }));
        assert.ok(held(rig, seed.plain.id).includes(ROLE.staffSergeant));
        ok(await rig.pageAs("manager", "method", "roblox_let_in", { member: seed.young.id }));
        assert.equal(rig.query<{ allowed_by: string }>("select allowed_by from roblox_people where user_id = ?", seed.young.id)[0]!.allowed_by, IDS.bo);
        const before = state(rig, IDS.guildA), changes = [...roblox.changes];
        refused(await rig.pageAs("manager", "method", "roblox_rank", { member: seed.plain.id, rank: 10 }), PAGE.refuse.staff);
        assert.equal(state(rig, IDS.guildA), before); assert.deepEqual(roblox.changes, changes);
      } finally { rig.close(); }
    });

    for (const who of ["staff", "member"] as const) test(`${who} without Manage Server reaches no data or method`, options, async () => {
      const { rig, roblox, seed } = await start();
      try {
        const before = state(rig, IDS.guildA), calls = [...roblox.calls];
        for (const [op, asks] of [["data", reads(seed)], ["method", methods(seed)]] as const) {
          for (const [name, args] of asks) turnedAway(await rig.pageAs(who, op, `roblox_${name}`, args));
        }
        assert.equal(state(rig, IDS.guildA), before); assert.deepEqual(roblox.calls, calls);
      } finally { rig.close(); }
    });

    test("the bot editor outside the server reads every handler but every method checks server membership", options, async () => {
      const { rig, seed, roblox } = await start();
      try {
        for (const [name, args] of reads(seed)) ok(await rig.pageAs("editor", "data", `roblox_${name}`, args));
        const before = state(rig, IDS.guildA), changes = [...roblox.changes];
        for (const [name, args] of methods(seed)) {
          const run = await rig.pageAs("editor", "method", `roblox_${name}`, args);
          refused(run, "Only people in Guild A can use this.");
          assert.deepEqual(run.sql, []); assert.deepEqual(run.calls.map(c => c.method), ["memberPermissions"]);
        }
        assert.equal(state(rig, IDS.guildA), before); assert.deepEqual(roblox.changes, changes);
      } finally { rig.close(); }
    });

    test("a timed-out manager is refused every method, even with manager rights from camel", options, async () => {
      const { rig, seed } = await start();
      const host = RecordingDiscordHost.prototype, real = host.fetchMember;
      const moderator = { id: "300000000000000090", name: "Mo" }, until = Date.now() + DAY;
      const roles = [
        { id: IDS.guildA, permissions: String(Permissions.VIEW_CHANNEL | Permissions.READ_MESSAGE_HISTORY | Permissions.SEND_MESSAGES) },
        { id: MODERATOR, permissions: String(Permissions.MANAGE_GUILD | Permissions.KICK_MEMBERS | Permissions.BAN_MEMBERS | Permissions.MODERATE_MEMBERS) },
      ];
      host.fetchMember = async function (guild, user) { const p = await real.call(this, guild, user); return user === moderator.id ? { ...p, timedOutUntil: until } : p; };
      try {
        rig.roles.set(moderator.id, new Set([MODERATOR]));
        const now = memberPermissions({ id: IDS.guildA, owner: IDS.ada }, roles, { id: moderator.id, roles: [MODERATOR], timedOutUntil: until }, null);
        assert.deepEqual(now, ["view", "history"]);
        rig.inServer.set(`${IDS.guildA}:${moderator.id}`, now);
        const before = state(rig, IDS.guildA);
        for (const [name, args] of methods(seed)) {
          const run = await rig.page("method", `roblox_${name}`, args, { user: moderator, rights: "manager" });
          refused(run, "You're timed out in this server, so you can't do that until it ends.");
          assert.deepEqual(run.calls.map(c => c.method), ["memberPermissions", "fetchMember"]); assert.deepEqual(run.sql, []);
        }
        assert.equal(state(rig, IDS.guildA), before);
      } finally { host.fetchMember = real; rig.close(); }
    });

    test("Flo's server cannot read or act on A's people, even when ids and searches come from A", options, async () => {
      const { rig, roblox, seed, other } = await start(true);
      try {
        assert.ok(other);
        const before = state(rig, IDS.guildA), roles = seed.people.map(p => held(rig, p.id)), changes = [...roblox.changes];
        const calls: Run["calls"] = [];
        for (const id of [seed.plain.id, seed.young.id, seed.missing]) {
          const run = await rig.pageAs("otherServer", "data", "roblox_members", { member: id });
          refused(run, PAGE.notFound); calls.push(...run.calls);
          for (const name of ["update", "let_in", "rank"]) {
            const run = await rig.pageAs("otherServer", "method", `roblox_${name}`, { member: id, ...(name === "rank" ? { rank: 60 } : {}) });
            refused(run, PAGE.notFound); calls.push(...run.calls);
          }
        }
        for (const [name, args] of reads(other).filter(([name, args]) => name !== "members" || !args.member)) {
          const run = ok(await rig.pageAs("otherServer", "data", `roblox_${name}`, { ...args, ...(["members", "ranks"].includes(name) ? { limit: 50 } : {}) }));
          calls.push(...run.calls);
          const answer = run.outcome.result as { rows?: Array<{ id: string | number; name?: string }> };
          if (name === "members") for (const row of answer.rows!) assert.ok(other.people.some(p => p.id === row.id));
          if (name === "ranks") for (const row of answer.rows!) assert.ok(!row.name || /^(Bravo |Ada$|Bo$)/.test(row.name) || row.name === PAGE.notHere);
        }
        // Discord display names have B's prefix; search A's unique account id and A's display name in full.
        for (const [name, q] of [["members", seed.plain.id], ["members", seed.plain.username], ["members", seed.plain.name], ["ranks", seed.plain.id], ["ranks", seed.plain.name]]) {
          const run = ok(await rig.pageAs("otherServer", "data", `roblox_${name}`, { q }));
          assert.deepEqual(run.outcome.result, { rows: [], total: 0 }); calls.push(...run.calls);
        }
        // These two methods take no member at all: injecting A's id is a schema error, not a notFound refusal.
        for (const [name, args] of [["update_everyone", {}], ["settings", { action: "checks" }]] as const) {
          turnedAway(await rig.pageAs("otherServer", "method", `roblox_${name}`, { ...args, member: seed.plain.id }));
        }
        const targets = new Set(seed.people.slice(2).map(p => p.id));
        assert.equal(calls.filter(c => c.args.some(arg => typeof arg === "string" && targets.has(arg))).length, 0, "no Discord lookup of A's people");
        assert.equal(state(rig, IDS.guildA), before); assert.deepEqual(seed.people.map(p => held(rig, p.id)), roles); assert.deepEqual(roblox.changes, changes);
      } finally { rig.close(); }
    });

    test("server-wide methods in B change B alone", options, async () => {
      const { rig, seed } = await start(true);
      try {
        const before = state(rig, IDS.guildA), roles = seed.people.map(p => held(rig, p.id));
        ok(await rig.pageAs("otherServer", "method", "roblox_update_everyone"));
        ok(await rig.pageAs("otherServer", "method", "roblox_settings", { action: "checks", roblox_checkEvery: DAY }));
        assert.equal(state(rig, IDS.guildA), before); assert.deepEqual(seed.people.map(p => held(rig, p.id)), roles);
        assert.equal(rig.queryIn(IDS.guildB, "select * from core_queue where guild = ? and module = 'roblox'", IDS.guildB).length, 30);
      } finally { rig.close(); }
    });

    test("a server reached by a public link that hasn't allowed roles: the member window says the bot can't read roles, and Update roles and Let in anyway refuse in those words with nothing done", options, async () => {
      const { rig, seed } = await start();
      try {
        rig.refusals.set("listRoles", "This server hasn't allowed Roblox bot to manage roles. Its link is off, so nobody can allow it there for now.");
        const before = state(rig, IDS.guildA);
        const window = ok(await rig.pageAs("manager", "data", "roblox_members", { member: seed.young.id }));
        const person = (window.outcome.result as { person: { can_update: boolean; can_let_in: boolean; missing_line?: string } }).person;
        assert.deepEqual([person.can_update, person.can_let_in], [false, false]);
        assert.ok(person.missing_line?.includes(PAGE.rolesNotAllowed), person.missing_line);
        refused(await rig.pageAs("manager", "method", "roblox_update", { member: seed.plain.id }), PAGE.rolesNotAllowed);
        refused(await rig.pageAs("manager", "method", "roblox_let_in", { member: seed.young.id }), PAGE.rolesNotAllowed);
        assert.equal(state(rig, IDS.guildA), before);
      } finally { rig.close(); }
    });

    test("closed input schemas reject caller/server fields; every handler needs exactly Manage Server", options, async () => {
      const { rig, seed } = await start();
      try {
        const ui = rig.version.manifest.ui!;
        assert.deepEqual(Object.keys(ui.data!).sort(), ["roblox_binds", "roblox_members", "roblox_overview", "roblox_ranks"]);
        assert.deepEqual(Object.keys(ui.methods!).sort(), ["roblox_let_in", "roblox_rank", "roblox_settings", "roblox_update", "roblox_update_everyone"]);
        for (const [name, spec] of Object.entries({ ...ui.data, ...ui.methods })) {
          assert.equal(spec.access, "guildAdmin", name);
          const input = spec.input as { additionalProperties?: boolean; properties?: object };
          assert.equal(input.additionalProperties, false);
          assert.deepEqual(Object.keys(input.properties ?? {}).filter(k => /^(guild|guild_id|server|server_id|user|user_id|actor|rights|permissions)$/.test(k)), []);
        }
        const { files } = await assembleTemplate(["roblox"]);
        // The manifest reduces needs to access. Pin the declaration too, then prove the gate with a caller who lacks it.
        assert.match(files["lib/roblox/dashboard.ts"]!, /const needs = \["manageServer"\] as const;/);
        for (const [op, asks] of [["data", reads(seed)], ["method", methods(seed)]] as const) for (const [name, args] of asks) {
          for (const extra of [{ guild: IDS.guildB }, { guild_id: IDS.guildB }, { user: IDS.ada }, { user_id: IDS.ada }, { rights: "owner" }]) {
            turnedAway(await rig.pageAs("owner", op, `roblox_${name}`, { ...args, ...extra }));
          }
        }
        for (const [name, args] of methods(seed)) refused(await rig.pageAs("member", "method", `roblox_${name}`, args, { rights: "owner" }), "You need Manage Server in this server to do that.");
        rig.inServer.set(`${IDS.guildA}:${IDS.bo}`, []);
        for (const [name, args] of reads(seed)) ok(await rig.pageAs("manager", "data", `roblox_${name}`, args));
      } finally { rig.close(); }
    });
  });
}
