// Who may read and act on the economy page, with a bot database and with one database per server. Guild A has
// wallets, jobs, items and requests. A manager of guild B can use their own economy without touching any of A's rows.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/economy/copy.ts";
import { IDS, PAGE_PEOPLE, type PagePerson, type TemplateRig } from "./template-harness.ts";
import { A, SHOUT, ada, answer, bo, cy, economyRig, lastPress, ok, patchHost, pool, seed, skip, timedOut,
  type Args, type Seeded } from "./templates-economy-page-seed.ts";

const options = { skip, timeout: 300_000 };
const managerOnly = "You need Manage Server in this server to do that.";
// What camel itself says to someone it calls a member, before the module's code: its manifest gate (src/runtime/run.ts).
const managersData = "This page data is for server managers only", managersMethod = "This page method is for server managers only";
const notHere = "Only people in Guild A can use this.";
const cantCheck = "The bot can't check your permissions in this server.";
type Call = [string, Args];

function reads(s: Seeded): Call[] {
  return [["me", {}], ["lists", { view: "shop" }], ["lists", { view: "history" }], ["lists", { view: "board" }],
    ["overview", {}], ["overview", { view: "member", member: cy.id }], ["records", { view: "members" }],
    ["records", { view: "history", member: cy.id }], ["records", { view: "requests" }], ["records", { view: "items" }],
    ["records", { view: "item", item: s.items[SHOUT] }], ["records", { view: "job", job: s.jobs.Captain }]];
}
function methods(s: Seeded): Call[] {
  return [["item", { what: "buy", item: s.items[SHOUT], price: 100 }], ["item", { what: "use", item: s.items[SHOUT] }],
    ["change", { what: "give", member: cy.id, amount: 1 }], ["shop", { what: "show", item: s.items.Backstage, on: true }],
    ["staff", { what: "done", request: s.requests.open[0] }], ["settings", { casino: false, was: {} }]];
}
const readAs = async (rig: TemplateRig, who: PagePerson, [short, args]: Call) =>
  answer(rig, "data", short, await rig.pageAs(who, "data", `economy_${short}`, args));
const actAs = async (rig: TemplateRig, who: PagePerson, [short, args]: Call) =>
  answer(rig, "methods", short, await rig.pageAs(who, "method", `economy_${short}`, args));

function state(rig: TemplateRig, guild: string = A) {
  const tables = ["members", "days", "log", "inventory", "roles", "items", "requests", "jobs", "pay", "pending", "counters"];
  return [...tables.map(t => rig.queryIn(guild, `select * from economy_${t} where guild_id=? order by rowid`, guild)),
    rig.queryIn(guild, "select * from core_settings where guild=? order by module", guild)];
}

function stateOfAda(rig: TemplateRig) {
  return ["members", "inventory", "roles", "log"].map(table => rig.query(`select * from economy_${table} where guild_id=? and user_id=? order by rowid`, A, ada.id));
}

/** Register all Economy dashboard permission tests for one storage mode. */
export function registerEconomyPageWhoSuite(storage: "bot" | "server"): void {
  test.after(patchHost());
  test.after(() => pool.close());

  describe(`economy page permissions with ${storage} storage`, () => {
    let rig: TemplateRig, s: Seeded;
    // Each successful caller starts with the same wallets, requests and settings.
    async function fresh() {
      const own = await economyRig(storage);
      try { return { rig: own, s: await seed(own) }; }
      catch (error) { own.close(); throw error; }
    }
    test.before(async () => { if (!skip) ({ rig, s } = await fresh()); });
    test.after(() => rig?.close());

    for (const who of ["owner", "manager"] as const) test(`${who} can read every view and use all five methods`, options, async () => {
      const { rig, s } = await fresh();
      try {
        rig.roles.set(bo.id, new Set([IDS.roleB]));
        for (const read of reads(s)) await readAs(rig, who, read);
        for (const call of methods(s)) {
          if (call[0] === "item") lastPress(rig, PAGE_PEOPLE[who].user.id);
          await actAs(rig, who, call);
        }
        const server = await readAs(rig, who, ["overview", {}]);
        assert.deepEqual([server.settings.casino, server.open_requests], [false, 5]);
        assert.equal((await readAs(rig, who, ["records", { view: "item", item: s.items.Backstage }])).in_shop, true);
        const actor = PAGE_PEOPLE[who].user.id;
        assert.equal(rig.query("select balance from economy_members where guild_id=? and user_id=?", A, cy.id)[0]!.balance, 6251);
        assert.deepEqual(rig.query("select done_by,status from economy_requests where guild_id=? and id=?", A, s.requests.open[0]!),
          [{ done_by: actor, status: "done" }]);
        assert.equal(rig.query("select user_id from economy_requests where guild_id=? order by id desc limit 1", A)[0]!.user_id, actor);
      } finally { rig.close(); }
    });

    for (const who of ["staff", "member"] as const) {
      test(`${who} sees their own balance and history and can buy and use for themselves`, options, async () => {
        const { rig, s } = await fresh();
        const user = PAGE_PEOPLE[who].user;
        try {
          const wallet = await readAs(rig, who, ["me", {}]);
          const history = await readAs(rig, who, ["lists", { view: "history", limit: 25 }]);
          const ids = rig.query("select id from economy_log where guild_id=? and user_id=? order by id desc", A, user.id);
          assert.deepEqual(history.rows.map((r: { id: string }) => r.id), ids.map(r => String(r.id)));
          assert.equal(wallet.balance_line, who === "staff" ? "🪙\u00a00" : "🪙\u00a06,250");
          if (who === "staff") await actAs(rig, "owner", ["change", { what: "give", member: user.id, amount: 100 }]);
          const before = stateOfAda(rig);
          for (const call of methods(s).filter(([short]) => short === "item")) {
            lastPress(rig, user.id);
            await actAs(rig, who, call);
          }
          assert.equal(rig.query("select user_id from economy_requests where guild_id=? order by id desc limit 1", A)[0]!.user_id, user.id);
          assert.deepEqual(stateOfAda(rig), before);
        } finally { rig.close(); }
      });

      test(`${who} needs Manage Server for both staff reads and every staff method`, options, async () => {
        const before = state(rig);
        const replies: Array<[string, string | undefined]> = [], expected: Array<[string, string]> = [];
        for (const op of ["data", "method"] as const) {
          const calls: Call[] = op === "data" ? [["overview", {}], ["records", { view: "members" }]] : methods(s).filter(([name]) => name !== "item");
          for (const [short, args] of calls) {
            const run = await rig.pageAs(who, op, `economy_${short}`, args);
            assert.equal(run.outcome.ok, false);
            assert.deepEqual(run.actions, []);
            replies.push([short, run.outcome.error]);
            expected.push([short, op === "data" ? managersData : managersMethod]);
          }
        }
        // A stale manager grant gets past camel. Discord still knows which permissions the caller holds.
        for (const [short, args] of methods(s).filter(([name]) => name !== "item")) {
          const run = await rig.pageAs(who, "method", `economy_${short}`, args, { rights: "manager" });
          assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error, run.actions, run.sql], [false, "refused", managerOnly, [], []]);
        }
        assert.deepEqual(state(rig), before);
        assert.deepEqual(replies, expected);
      });
    }

    test("an editor outside the server reads with owner rights but every press checks membership", options, async () => {
      const before = state(rig);
      for (const read of reads(s)) await readAs(rig, "editor", read);
      assert.equal((await readAs(rig, "editor", ["overview", {}])).open_requests, 5);
      for (const [short, args] of methods(s)) {
        const run = await rig.pageAs("editor", "method", `economy_${short}`, args);
        assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error, run.actions], [false, "refused", notHere, []], short);
      }
      assert.deepEqual(state(rig), before);
    });

    test("a timed-out manager cannot use staff powers or buy or use their own item", options, async () => {
      const key = `${A}:${bo.id}`;
      // Discord strips a timed-out person's effective permissions, even while camel still calls them a manager.
      await actAs(rig, "manager", methods(s)[0]!);
      lastPress(rig, bo.id);
      const before = state(rig);
      rig.inServer.set(key, ["view", "history"]);
      timedOut.add(bo.id);
      try {
        for (const [short, args] of methods(s)) {
          const run = await rig.pageAs("manager", "method", `economy_${short}`, args);
          assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error, run.actions],
            [false, "refused", short === "item" ? PAGE.timedOut : "You're timed out in this server, so you can't do that until it ends.", []], short);
        }
        assert.deepEqual(state(rig), before);
      } finally { rig.inServer.delete(key); timedOut.delete(bo.id); }
    });

    test("when this server denies the permission read every method explains why it cannot check", options, async () => {
      const before = state(rig);
      try {
        for (const method of ["memberPermissions", "fetchMember"]) rig.refusals.set(method, "This server hasn't allowed Economy to manage roles.");
        for (const [short, args] of methods(s)) {
          const run = await rig.pageAs("manager", "method", `economy_${short}`, args);
          assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error, run.actions, run.sql], [false, "refused", cantCheck, [], []], short);
        }
      } finally { rig.refusals.clear(); }
      assert.deepEqual(state(rig), before);
    });

    test("a manager in guild B reads its own empty lists and foreign row numbers look missing", options, async () => {
      const other = "otherServer", B = IDS.guildB;
      ok(await rig.command("coins richest", {}, { guild: B, channel: IDS.otherGeneral }));
      const before = state(rig);
      assert.equal((await readAs(rig, other, ["me", {}])).balance_line, "🪙\u00a00");
      assert.equal((await readAs(rig, other, ["overview", {}])).open_requests, 0);
      for (const [short, args] of reads(s).filter(([short, args]) => short === "lists" || short === "records" && !["item", "job"].includes(String(args.view)))) {
        assert.deepEqual(await readAs(rig, other, [short, args]), { rows: [], total: 0 });
      }
      const refused = async (op: "data" | "method", short: string, args: Args, words: string) => {
        const run = await rig.pageAs(other, op, `economy_${short}`, args);
        assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error, run.actions], [false, "refused", words, []]);
      };
      for (const n of [s.items[SHOUT]!, 9999]) {
        await refused("data", "records", { view: "item", item: n }, PAGE.itemGone);
        await refused("method", "item", { what: "buy", item: n, price: 100 }, PAGE.itemGone);
        await refused("method", "item", { what: "use", item: n }, PAGE.noItem);
        await refused("method", "shop", { what: "show", item: n, on: false }, PAGE.itemGone);
      }
      for (const n of [s.jobs.Captain!, 9999]) {
        await refused("data", "records", { view: "job", job: n }, PAGE.jobGone);
        await refused("method", "staff", { what: "delete_job", job: n }, PAGE.jobGone);
      }
      for (const n of [s.requests.open[0]!, 9999]) await refused("method", "staff", { what: "done", request: n }, PAGE.requestGone);
      await actAs(rig, other, ["settings", { casino: false, was: {} }]);
      assert.equal((await readAs(rig, other, ["overview", {}])).settings.casino, false);
      assert.deepEqual(state(rig), before);
    });

    test("guild A's member id and an id nobody has are the same to guild B: no wallet, no history, and a staff gift lands in guild B's own ledger", options, async () => {
      const before = state(rig), B = IDS.guildB;
      ok(await rig.command("coins richest", {}, { guild: B, channel: IDS.otherGeneral }));
      const answers: string[] = [];
      for (const member of [cy.id, "310000000000099999"]) {
        rig.inServer.set(`${B}:${member}`, null);
        const wallet = await readAs(rig, "otherServer", ["overview", { view: "member", member }]);
        assert.deepEqual([wallet.balance_line, wallet.place_line, wallet.items_list], ["🪙\u00a00", PAGE.notOnBoard, undefined]);
        const history = await readAs(rig, "otherServer", ["records", { view: "history", member }]);
        assert.deepEqual(history, { rows: [], total: 0 });
        // As /coins change does for someone who left: their coins in this server alone.
        const done = (await actAs(rig, "otherServer", ["change", { what: "give", member, amount: 5 }])).done as string;
        answers.push(done.replace(/^\S+ /, ""));
        assert.equal(rig.queryIn(B, "select balance from economy_members where guild_id = ? and user_id = ?", B, member)[0]?.balance, 5);
      }
      assert.deepEqual(state(rig), before, "nothing in guild A changed");
      assert.equal(answers[0], answers[1]);
    });

    // The member method's proof (MEMBER_METHODS): economy_item acts for its caller alone, in its caller's server alone.
    test("economy_item touches only the caller's rows: a member's buy and use change their own wallet, items, log and request, never anyone else's, it takes no one else's id, and another server's item ids act on nothing", options, async () => {
      const { rig, s } = await fresh();
      try {
        const others = (table: string) => rig.query(`select * from economy_${table} where guild_id = ? and user_id != ? order by rowid`, A, cy.id);
        const people = ["members", "days", "log", "inventory", "roles", "requests"];
        const before = people.map(others), wallet = rig.query<{ balance: number }>("select balance from economy_members where guild_id = ? and user_id = ?", A, cy.id)[0]!.balance;
        lastPress(rig, cy.id);
        await actAs(rig, "member", ["item", { what: "buy", item: s.items[SHOUT], price: 100 }]);
        lastPress(rig, cy.id);
        await actAs(rig, "member", ["item", { what: "use", item: s.items[SHOUT] }]);
        assert.deepEqual(people.map(others), before, "nobody else's rows changed");
        assert.equal(rig.query<{ balance: number }>("select balance from economy_members where guild_id = ? and user_id = ?", A, cy.id)[0]!.balance, wallet - 100);
        const [request] = rig.query<{ user_id: string }>("select user_id from economy_requests where guild_id = ? order by id desc limit 1", A);
        assert.equal(request?.user_id, cy.id);
        // Naming someone else is refused before the module runs: the input has no such field.
        const kept = state(rig);
        for (const field of ["member", "target", "user", "buyer"]) {
          const run = await rig.pageAs("member", "method", "economy_item", { what: "buy", item: s.items[SHOUT], price: 100, [field]: ada.id });
          assert.deepEqual([run.outcome.ok, run.sql, run.actions], [false, [], []], field);
        }
        // Guild B's caller sending guild A's item ids: not found in B, the same as an id nobody has, and A is as it was.
        ok(await rig.command("coins richest", {}, { guild: IDS.guildB, channel: IDS.otherGeneral }));
        const beforeB = state(rig, IDS.guildB);
        for (const item of [s.items[SHOUT]!, s.items.Gold!, 9999]) {
          for (const [args, words] of [[{ what: "buy", item, price: 100 }, PAGE.itemGone], [{ what: "use", item }, PAGE.noItem]] as const) {
            const run = await rig.pageAs("otherServer", "method", "economy_item", args);
            assert.deepEqual([run.outcome.ok, run.outcome.error, run.actions], [false, words, []], JSON.stringify(args));
          }
        }
        assert.deepEqual([state(rig), state(rig, IDS.guildB)], [kept, beforeB]);
      } finally { rig.close(); }
    });

    test("no handler accepts a caller or server and no member handler takes a target member", options, async () => {
      const ui = rig.version.manifest.ui!;
      const own: Record<string, string[]> = { economy_me: [], economy_lists: ["board", "limit", "page", "view"], economy_item: ["item", "price", "what"] };
      const entries = Object.entries({ ...ui.data, ...ui.methods });
      assert.equal(entries.length, 9);
      function checkNames(schema: unknown, path: string) {
        if (!schema || typeof schema !== "object") return;
        const object = schema as { properties?: Record<string, unknown>; items?: unknown };
        for (const [field, child] of Object.entries(object.properties ?? {})) {
          assert.doesNotMatch(field, /^(guild|server|user|actor|caller|viewer)(_?id)?$/i, path);
          checkNames(child, `${path}.${field}`);
        }
        if (object.items) checkNames(object.items, path);
      }
      for (const [name, spec] of entries) {
        const input = spec.input as { properties?: Record<string, unknown>; additionalProperties?: boolean };
        const fields = Object.keys(input?.properties ?? {});
        checkNames(input, name);
        assert.equal(spec.access, own[name] ? "member" : "guildAdmin");
        if (own[name]) assert.deepEqual(fields.sort(), own[name], name);
        if (input) assert.equal(input.additionalProperties, false, name);
      }
      for (const [op, calls] of [["data", reads(s)], ["method", methods(s)]] as const) {
        const seen = new Set<string>();
        for (const [short, args] of calls) {
          if (seen.has(short)) continue;
          seen.add(short);
          const run = await rig.pageAs("owner", op, `economy_${short}`, { ...args, guild: IDS.guildB, actor: ada.id });
          assert.deepEqual([run.outcome.ok, run.outcome.reason, run.sql, run.calls, run.actions], [false, "request", [], [], []]);
          assert.match(run.outcome.error ?? "", /no such field/);
        }
      }
    });
  });
}
