// A module's dashboard handlers (templates/lib/core/compose.ts), run through the real runtime with the test-only
// "pagedemo" module (tests/templates-pages-rig.ts) as six people (the harness's PAGE_PEOPLE): the names a bot gets,
// who may run what (Discord's answer, never camel's `rights`), where the server and the person come from, a second
// server, the check on every call, the read-only start of a data handler, the builder's preview, and what compose
// refuses as a bot loads. The copy into a bot and the update rules are in tests/templates-pages-copy.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBot, checkBotClean, IDS, PAGE_PEOPLE, TemplateRig, type Run } from "./template-harness.ts";
import { pagedBot, PAGEDEMO } from "./templates-pages-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 120_000 };

const DEE = PAGE_PEOPLE.staff.user.id, EVE = PAGE_PEOPLE.editor.user.id, FLO = PAGE_PEOPLE.otherServer.user.id;
const NEEDS_MANAGE = /Only people with Manage Server in Guild A can use this\./;
const NEEDS_BAN = /Only people with Ban Members in Guild A can use this\./;
const NOT_IN_SERVER = /Only people in Guild A can use this\./;
/** The one read a data handler starts with: are the module's tables there. */
const READY = "select module, count from core_migrations";

function ok<T = any>(run: Run): T {
  assert.equal(run.outcome.ok, true, run.outcome.error);
  return run.outcome.result as T;
}
/** Whose permissions the bot asked Discord for: [server, person] each. */
const asked = (run: Run) => run.calls.filter(call => call.method === "memberPermissions").map(call => call.args.slice(0, 2));
/** Every Discord call the event made, by method. */
const discord = (run: Run) => run.calls.map(call => call.method);

/** camel-bots turned the call away itself: no bot code ran, so nothing was asked of Discord or the database. */
function turnedAway(run: Run, pattern: RegExp) {
  assert.equal(run.outcome.ok, false);
  assert.equal(run.outcome.reason, "request", run.outcome.error);
  assert.match(run.outcome.error ?? "", pattern);
  assert.deepEqual(run.calls, []);
  assert.deepEqual(run.sql, []);
}

/** The module's gate refused the person, before the module's code: nothing was read from or written to the database. */
function refused(run: Run, pattern: RegExp) {
  assert.equal(run.outcome.ok, false);
  assert.equal(run.outcome.reason, "code", run.outcome.error);
  assert.match(run.outcome.error ?? "", pattern);
  assert.deepEqual(run.sql, []);
}

/** A module of one `ui`, for what compose says of it. */
const probe = (id: string, ui: string, manifest = "{ roles: true }") => `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "${id}", title: "${id}", manifest: ${manifest}, ui: ${ui} });
`;

/** A bot of core and these test modules alone (no pagedemo, whose manifest would lend them its flags). */
async function probeBot(probes: Record<string, string>): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate([]);
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, ...Object.keys(probes)], true) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  return all;
}

test("a module's handlers are the bot's ui under its id, and its page compiles against them", options, async () => {
  const checked = await checkBotClean(await pagedBot(), { pool });
  assert.deepEqual(checked.problems, []);
  const ui = checked.manifest?.ui;
  assert.ok(ui, "bot.ts exports ui");
  assert.deepEqual(Object.keys(ui.data).sort(), ["pagedemo_notes", "pagedemo_seen", "pagedemo_sneak"]);
  assert.deepEqual(Object.keys(ui.methods).sort(), ["pagedemo_add", "pagedemo_flag", "pagedemo_jot", "pagedemo_purge", "pagedemo_remove"]);
  // camel's own first door: a handler that needs Manage Server is "guildAdmin" to camel, the rest "member". The
  // module's gate is the real one (the tests below).
  const access = (items: Record<string, { access?: string }> = {}) => Object.fromEntries(Object.entries(items).map(([name, item]) => [name, item.access]));
  assert.deepEqual(access(ui.data), { pagedemo_notes: "guildAdmin", pagedemo_seen: "member", pagedemo_sneak: "guildAdmin" });
  assert.deepEqual(access(ui.methods), { pagedemo_add: "guildAdmin", pagedemo_remove: "guildAdmin", pagedemo_purge: "guildAdmin", pagedemo_flag: "member", pagedemo_jot: "member" });

  // ui/pagedemo.tsx through the real page compiler, against those handlers.
  assert.deepEqual(checked.pages?.map(page => page.id), ["pagedemo"]);
  const page = checked.pages![0];
  assert.equal(page.access, "guildAdmin");
  assert.deepEqual(page.data.map(fetch => fetch.name), ["pagedemo_notes"]);
  assert.deepEqual([...page.methods].sort(), ["pagedemo_add", "pagedemo_purge"]);
  // The builder is told of each method a plain member can reach, and of nothing else.
  assert.deepEqual(checked.warnings, [
    "ui.methods.pagedemo_flag: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)",
    "ui.methods.pagedemo_jot: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)",
  ]);

  // A bot with no module page has no ui at all, and keeps the Settings page camel makes for it.
  const plain = await checkBotClean((await assembleTemplate([])).files, { pool });
  assert.deepEqual(plain.problems, []);
  assert.equal(plain.manifest?.ui, undefined);
  assert.deepEqual(plain.pages?.map(found => found.id), ["index"]);
});

test("a handler that needs Manage Server runs for those who hold it in the server, whatever camel calls them", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    // The owner (who owns the server) and a manager: Discord is asked about that person in that server, once.
    const owner = await rig.pageAs("owner", "method", "pagedemo_add", { body: "the owner's" });
    assert.deepEqual(ok(owner), { id: 1 });
    assert.deepEqual(asked(owner), [[IDS.guildA, IDS.ada]]);
    const manager = await rig.pageAs("manager", "method", "pagedemo_add", { body: "the manager's" });
    assert.deepEqual(ok(manager), { id: 2 });
    assert.deepEqual(asked(manager), [[IDS.guildA, IDS.bo]]);

    // Staff without Manage Server and a plain member: camel turns them away at its own door.
    for (const who of ["staff", "member"] as const) {
      turnedAway(await rig.pageAs(who, "data", "pagedemo_notes"), /server managers only/);
      turnedAway(await rig.pageAs(who, "method", "pagedemo_add", { body: "no" }), /server managers only/);
    }

    // The same three people when camel calls them "owner" (they own or edit the bot): rights are not permission. The
    // module asks Discord about each, and stops them before its own code.
    const tries: Array<["data" | "method", string, Record<string, unknown>]> = [
      ["data", "pagedemo_notes", {}], ["method", "pagedemo_add", { body: "no" }], ["method", "pagedemo_remove", { id: 1 }],
    ];
    for (const [who, id] of [["staff", DEE], ["member", IDS.cy], ["editor", EVE]] as const) {
      for (const [op, name, args] of tries) {
        const run = await rig.pageAs(who, op, name, args, { rights: "owner" });
        refused(run, NEEDS_MANAGE);
        assert.deepEqual(asked(run), [[IDS.guildA, id]], `${who} ${name}`);
      }
    }
    assert.deepEqual(rig.query("select author_id, body from pagedemo_notes order by id"), [
      { author_id: IDS.ada, body: "the owner's" }, { author_id: IDS.bo, body: "the manager's" },
    ]);
  } finally { rig.close(); }
});

test("a handler names the permission its action takes: staff who can ban may flag, a manager who can't may not", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "one" })), { id: 1 });
    const staff = await rig.pageAs("staff", "method", "pagedemo_flag", { id: 1 });
    assert.deepEqual(ok(staff), { flagged: 1 });
    assert.deepEqual(asked(staff), [[IDS.guildA, DEE]]);
    // Manage Server alone isn't Ban Members; neither is editing the bot.
    refused(await rig.pageAs("manager", "method", "pagedemo_flag", { id: 1 }), NEEDS_BAN);
    refused(await rig.pageAs("member", "method", "pagedemo_flag", { id: 1 }), NEEDS_BAN);
    refused(await rig.pageAs("editor", "method", "pagedemo_flag", { id: 1 }), NEEDS_BAN);
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_flag", { id: 1 })), { flagged: 1 });
    assert.deepEqual(rig.query("select body from pagedemo_notes"), [{ body: "one (flagged) (flagged)" }]);
  } finally { rig.close(); }
});

test("a handler that needs nothing still needs the person to be in the server", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    const member = await rig.pageAs("member", "method", "pagedemo_jot", { body: "hello" });
    assert.deepEqual(ok(member), { id: 1 });
    assert.deepEqual(discord(member), ["fetchMember"], "one read: are they a member");
    // An editor of the bot who isn't in the server.
    const editor = await rig.pageAs("editor", "method", "pagedemo_jot", { body: "hello" });
    refused(editor, NOT_IN_SERVER);
    assert.deepEqual(discord(editor), ["fetchMember"]);
    assert.deepEqual(rig.query("select author_id from pagedemo_notes"), [{ author_id: IDS.cy }]);
  } finally { rig.close(); }
});

test("the server and the person are camel's, never an argument", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "one" })), { id: 1 });
    // What a handler is given: camel's record of the call (no rights on it), and the arguments it declared.
    assert.deepEqual(ok(await rig.pageAs("member", "data", "pagedemo_seen", { note: "hi" })), {
      ready: true, guild: { id: IDS.guildA, name: "Guild A" }, user: { id: IDS.cy, name: "Cy" }, channel: null, preview: false,
      keys: ["can", "channel", "guild", "preview", "user"], args: { note: "hi" },
    });
    // A page that sends a server or a person is turned away by camel-bots: the handler declared no such argument.
    for (const args of [{ guild_id: IDS.guildB }, { user: IDS.ada }, { guild: IDS.guildB }, { note: "hi", user_id: IDS.ada }]) {
      turnedAway(await rig.pageAs("member", "data", "pagedemo_seen", args), /no such field/);
    }
    turnedAway(await rig.pageAs("owner", "method", "pagedemo_add", { body: "two", guild_id: IDS.guildB }), /no such field/);
    assert.deepEqual(rig.query("select guild_id, author_id from pagedemo_notes"), [{ guild_id: IDS.guildA, author_id: IDS.ada }]);
  } finally { rig.close(); }

  // And a module can't declare one: compose refuses it as the bot loads, at any depth of the input.
  const taking = (input: string) => probe("taker", `{ methods: { act: { needs: ["manageServer"], input: ${input}, run() { return {}; } } } }`);
  await assert.rejects(
    TemplateRig.start(await probeBot({ taker: taking('{ type: "object", properties: { guild_id: { type: "string" } } }') }), pool),
    /\[taker\] ui\.methods\.act: its input takes "guild_id" from the page/,
  );
  await assert.rejects(
    TemplateRig.start(await probeBot({ taker: taking('{ type: "object", properties: { people: { type: "array", items: { type: "object", properties: { user: { type: "string" } } } } } }') }), pool),
    /\[taker\] ui\.methods\.act: its input takes "user" from the page/,
  );
  // Someone acted on is named something else, and that is fine.
  const fine = await TemplateRig.start(await probeBot({ taker: taking('{ type: "object", properties: { member: { type: "string" }, target: { type: "string" } } }') }), pool);
  fine.close();
});

test("from a second server, the first server's ids reach nothing", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "A's note" })), { id: 1 });
    assert.deepEqual(ok(await rig.pageAs("otherServer", "method", "pagedemo_add", { body: "B's note" })), { id: 2 });

    // Flo manages server B. A's note id, sent from B, removes nothing: the server is the call's.
    const remove = await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1 });
    assert.deepEqual(ok(remove), { removed: 0 });
    assert.deepEqual(asked(remove), [[IDS.guildB, FLO]]);
    assert.deepEqual(ok(await rig.pageAs("otherServer", "data", "pagedemo_notes")), { rows: [{ id: 2, author: FLO, body: "B's note" }] });
    assert.deepEqual(ok(await rig.pageAs("owner", "data", "pagedemo_notes")), { rows: [{ id: 1, author: IDS.ada, body: "A's note" }] });

    // Naming server A in what the page sends is turned away.
    turnedAway(await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1, guild_id: IDS.guildA }), /no such field/);
    turnedAway(await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1, guild: IDS.guildA }), /no such field/);
    turnedAway(await rig.pageAs("otherServer", "data", "pagedemo_notes", { guild_id: IDS.guildA }), /no such field/);

    // And were camel ever to call her a manager of server A, where she isn't a member, Discord's answer stops her.
    rig.inServer.set(`${IDS.guildA}:${FLO}`, null);
    const reach = await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1 }, { guild: IDS.guildA });
    refused(reach, NEEDS_MANAGE);
    assert.deepEqual(asked(reach), [[IDS.guildA, FLO]]);
    refused(await rig.pageAs("otherServer", "data", "pagedemo_notes", {}, { guild: IDS.guildA }), NEEDS_MANAGE);
    assert.deepEqual(rig.query("select id, guild_id from pagedemo_notes order by id"), [{ id: 1, guild_id: IDS.guildA }, { id: 2, guild_id: IDS.guildB }]);
  } finally { rig.close(); }
});

test("the check is made on every call, once per call, and a failed read lets nobody in", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  const key = `${IDS.guildA}:${IDS.bo}`;
  try {
    const first = await rig.pageAs("manager", "method", "pagedemo_add", { body: "one" });
    assert.deepEqual(ok(first), { id: 1 });
    assert.deepEqual(asked(first), [[IDS.guildA, IDS.bo]]);

    // The role is taken away: the very next call is refused. Nothing was kept from the call before.
    rig.inServer.set(key, []);
    const after = await rig.pageAs("manager", "method", "pagedemo_add", { body: "no" });
    refused(after, NEEDS_MANAGE);
    assert.deepEqual(asked(after), [[IDS.guildA, IDS.bo]]);
    const reading = await rig.pageAs("manager", "data", "pagedemo_notes");
    refused(reading, NEEDS_MANAGE);
    assert.deepEqual(asked(reading), [[IDS.guildA, IDS.bo]]);
    // They leave the server.
    rig.inServer.set(key, null);
    refused(await rig.pageAs("manager", "method", "pagedemo_add", { body: "no" }), NEEDS_MANAGE);
    // The role is given back.
    rig.inServer.set(key, ["manageServer"]);
    assert.deepEqual(ok(await rig.pageAs("manager", "method", "pagedemo_add", { body: "two" })), { id: 2 });
    // Both of two permissions are needed.
    refused(await rig.pageAs("manager", "method", "pagedemo_purge"), /Only people with Manage Server and Ban Members in Guild A can use this\./);

    // Within one call Discord is asked once, however often the handler asks `who.can`.
    rig.inServer.set(key, ["manageServer", "ban"]);
    const purge = await rig.pageAs("manager", "method", "pagedemo_purge");
    assert.deepEqual(ok(purge), { removed: 2, again: [true, true, false] });
    assert.deepEqual(asked(purge), [[IDS.guildA, IDS.bo]]);
    assert.deepEqual(discord(purge), ["memberPermissions"]);
    const owner = await rig.pageAs("owner", "method", "pagedemo_purge");
    assert.deepEqual(ok(owner), { removed: 0, again: [true, true, true] });
    assert.deepEqual(asked(owner), [[IDS.guildA, IDS.ada]]);

    // Discord can't be read: the call fails, for the owner too, and the module's code doesn't run.
    rig.refusals.set("memberPermissions", "Discord is unavailable");
    for (const run of [await rig.pageAs("owner", "method", "pagedemo_add", { body: "no" }), await rig.pageAs("owner", "data", "pagedemo_notes")]) {
      assert.equal(run.outcome.ok, false);
      assert.match(run.outcome.error ?? "", /Discord is unavailable/);
      assert.deepEqual(run.sql, []);
    }
    rig.refusals.delete("memberPermissions");
    assert.deepEqual(rig.query("select count(*) as n from pagedemo_notes"), [{ n: 0 }]);
  } finally { rig.close(); }
});

test("a data handler starts read-only: empty until the module's tables are there, and it can't write", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  const tables = () => rig.query<{ name: string }>("select name from sqlite_schema where type = 'table' and (name like 'core%' or name like 'pagedemo%') order by name").map(row => row.name);
  try {
    // A bot that has had no event yet: no table of core's or the module's. The page gets the handler's `empty`
    // answer after one read, nothing is created, and nothing throws.
    const fresh = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(fresh), { rows: [] });
    assert.deepEqual(fresh.sql, [READY]);
    assert.deepEqual(ok(await rig.pageAs("member", "data", "pagedemo_seen")), { ready: false });
    assert.deepEqual(tables(), []);
    // The gate still comes first, on a bot with no tables too.
    refused(await rig.pageAs("editor", "data", "pagedemo_notes"), NEEDS_MANAGE);

    // A method brings the tables up, as any event of the bot does.
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "first" })), { id: 1 });
    assert.ok(tables().includes("core_migrations") && tables().includes("pagedemo_notes"), tables().join(", "));
    const ready = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(ready), { rows: [{ id: 1, author: IDS.ada, body: "first" }] });
    assert.deepEqual(ready.sql, [READY, "select id, author_id as author, body from pagedemo_notes where guild_id = ? order by id"]);

    // A data handler that writes is refused: do it in a method.
    const sneak = await rig.pageAs("owner", "data", "pagedemo_sneak");
    assert.equal(sneak.outcome.ok, false);
    assert.match(sneak.outcome.error ?? "", /data handlers only read; do this in a method/);
    assert.deepEqual(rig.query("select count(*) as n from pagedemo_notes"), [{ n: 1 }]);

    // The module's code moves on (a template update with a new migration) on a bot that has had no event since: its
    // tables are behind, so data gives `empty` again and the handler's query, written for the new table, isn't run.
    const behind = PAGEDEMO.replace('body text not null)"]', 'body text not null)", "alter table pagedemo_notes add column pinned integer not null default 0"]');
    assert.notEqual(behind, PAGEDEMO);
    await rig.update(await pagedBot([], { module: behind }));
    const waiting = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(waiting), { rows: [] });
    assert.deepEqual(waiting.sql, [READY]);
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "second" })), { id: 2 });
    assert.deepEqual(ok<{ rows: Array<{ body: string }> }>(await rig.pageAs("owner", "data", "pagedemo_notes")).rows.map(row => row.body), ["first", "second"]);
  } finally { rig.close(); }
});

test("in the builder's preview the dashboard works without Discord: it follows who the builder views as", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  const preview = { preview: true };
  try {
    // The owner, in the chat's test server: a Manage Server method and a staff-only one both run, and Discord is
    // never asked (the test server's people are stand-ins).
    const add = await rig.pageAs("owner", "method", "pagedemo_add", { body: "one" }, preview);
    assert.deepEqual(ok(add), { id: 1 });
    assert.deepEqual(add.calls, []);
    const flag = await rig.pageAs("owner", "method", "pagedemo_flag", { id: 1 }, preview);
    assert.deepEqual(ok(flag), { flagged: 1 });
    assert.deepEqual(flag.calls, []);
    const notes = await rig.pageAs("owner", "data", "pagedemo_notes", {}, preview);
    assert.deepEqual(ok(notes), { rows: [{ id: 1, author: IDS.ada, body: "one (flagged)" }] });
    assert.deepEqual(notes.calls, []);
    assert.equal(ok<{ preview: boolean }>(await rig.pageAs("owner", "data", "pagedemo_seen", {}, preview)).preview, true);
    // An editor of the bot previews it the same way, though they are in no server.
    const editor = await rig.pageAs("editor", "method", "pagedemo_flag", { id: 1 }, preview);
    assert.deepEqual(ok(editor), { flagged: 1 });
    assert.deepEqual(editor.calls, []);
    // Viewing as a manager works too.
    assert.deepEqual(ok(await rig.page("method", "pagedemo_add", { body: "two" }, { preview: true, rights: "manager" })), { id: 2 });

    // Viewing as a member: what needs a permission is refused, what anyone may do runs. Still no Discord.
    const member = await rig.pageAs("member", "method", "pagedemo_flag", { id: 1 }, preview);
    refused(member, NEEDS_BAN);
    assert.deepEqual(member.calls, []);
    const jot = await rig.pageAs("member", "method", "pagedemo_jot", { body: "three" }, preview);
    assert.deepEqual(ok(jot), { id: 3 });
    assert.deepEqual(jot.calls, []);

    const purge = await rig.pageAs("owner", "method", "pagedemo_purge", {}, preview);
    assert.deepEqual(ok(purge), { removed: 3, again: [true, true, true] });
    assert.deepEqual(purge.calls, []);
  } finally { rig.close(); }
});

test("compose refuses a module's page handlers it can't stand behind, as the bot loads", options, async () => {
  const data = (extra = "") => `{ needs: ["manageServer"], empty: { rows: [] }, ${extra}run() { return { rows: [] }; } }`;
  const loads = async (probes: Record<string, string>) => TemplateRig.start(await probeBot(probes), pool);

  // Two modules whose names come out the same: the error names both.
  const twins = { "a-b": probe("a-b", `{ data: { c: ${data()} } }`), a: probe("a", `{ data: { b_c: ${data()} } }`) };
  await assert.rejects(loads(twins), /a-b and a both have a page data that comes out as "a_b_c": rename one/);
  const checked = await checkBot(await probeBot(twins), { pool });
  assert.ok(checked.problems.some(problem => /a-b and a both have a page data that comes out as "a_b_c": rename one/.test(problem)), checked.problems.join("\n"));
  const method = '{ needs: ["manageServer"], run() { return {}; } }';
  await assert.rejects(
    loads({ "a-b": probe("a-b", `{ methods: { c: ${method} } }`), a: probe("a", `{ methods: { b_c: ${method} } }`) }),
    /a-b and a both have a page method that comes out as "a_b_c": rename one/,
  );
  // The same short name in two modules is two names: each carries its module's id.
  const both = await loads({ one: probe("one", `{ data: { list: ${data()} } }`), two: probe("two", `{ data: { list: ${data()} } }`) });
  try {
    assert.deepEqual(Object.keys(both.version.manifest.ui?.data ?? {}).sort(), ["one_list", "two_list"]);
  } finally { both.close(); }

  // A handler that doesn't say who may run it.
  await assert.rejects(loads({ lax: probe("lax", "{ data: { c: { empty: { rows: [] }, run() { return { rows: [] }; } } } }") }), /\[lax\] ui\.data\.c: say who may run it/);
  await assert.rejects(loads({ lax: probe("lax", '{ methods: { c: { needs: "manageServer", run() { return {}; } } } }') }), /\[lax\] ui\.methods\.c: say who may run it/);
  // A data handler with no answer for a bot whose tables aren't there yet.
  await assert.rejects(loads({ lax: probe("lax", '{ data: { c: { needs: ["manageServer"], run() { return { rows: [] }; } } } }') }), /\[lax\] ui\.data\.c: needs `empty`/);
  // A permission check takes the flag that lets a bot read permissions, in the module's own manifest (another
  // module's flag doesn't count: a module must work in a bot without it).
  const unflagged = probe("lax", `{ data: { c: ${data()} } }`, "{}");
  await assert.rejects(loads({ lax: unflagged }), /\[lax\] ui\.data\.c: reading someone's Discord permissions takes roles: true or moderation: true/);
  await assert.rejects(
    loads({ flagged: probe("flagged", `{ data: { c: ${data()} } }`), lax: unflagged }),
    /\[lax\] ui\.data\.c: reading someone's Discord permissions takes roles: true or moderation: true/,
  );
  // A name camel-bots wouldn't take.
  await assert.rejects(loads({ lax: probe("lax", `{ data: { "my-list": ${data()} } }`) }), /\[lax\] ui\.data\.my-list: a name is letters, digits and _/);
  await assert.rejects(loads({ lax: probe("lax", `{ data: { ${"x".repeat(61)}: ${data()} } }`) }), /is longer than 64 characters: shorten the name/);

  // A handler for anyone in the server needs no flag: the one read is whether they are a member.
  const open = await loads({ open: probe("open", "{ methods: { ping: { needs: [], run() { return { pong: true }; } } } }", "{}") });
  try {
    const ping = await open.pageAs("member", "method", "open_ping");
    assert.deepEqual(ok(ping), { pong: true });
    assert.deepEqual(discord(ping), ["fetchMember"]);
    refused(await open.pageAs("editor", "method", "open_ping"), NOT_IN_SERVER);
  } finally { open.close(); }
});
