// A module's dashboard handlers (templates/lib/core/compose.ts), run through the real runtime with the test-only
// "pagedemo" module (tests/templates-pages-rig.ts) as six people (the harness's PAGE_PEOPLE): the names a bot gets,
// who may run what (an action by Discord's answer, always; a read by camel's `rights` where they are enough) and what
// each check asks of Discord, where the server and the person come from, a second server, the check on every action,
// the read-only start of a data handler, tables that are behind, the builder's preview, what compose refuses as a bot
// loads, and a bot whose lib/core is from before pages. The copy into a bot and the update rules are in
// tests/templates-pages-copy.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { addModules, assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBot, checkBotClean, IDS, PAGE_PEOPLE, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import { onRelease19, pagedBot, PAGEDEMO, PAGEDEMO_PAGE, pagedTemplates } from "./templates-pages-rig.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 120_000 };

const DEE = PAGE_PEOPLE.staff.user.id, EVE = PAGE_PEOPLE.editor.user.id, FLO = PAGE_PEOPLE.otherServer.user.id;
const NEEDS_MANAGE = /Only people with Manage Server in Guild A can use this\./;
const NEEDS_BAN = /Only people with Ban Members in Guild A can use this\./;
const DO_MANAGE = /You need Manage Server in this server to do that\./;
const DO_BAN = /You need Ban Members in this server to do that\./;
const DO_BOTH = /You need Manage Server and Ban Members in this server to do that\./;
const CANT_CHECK = /The bot can't check your permissions in this server\./;
const NOT_IN_SERVER = /Only people in Guild A can use this\./;
/** What the host throws for a server reached by a public link that hasn't allowed the bot (src/discord/public-consent.ts). */
const CONSENT = "This server hasn't allowed Gate bot to manage roles. Its link is off, so nobody can allow it there for now.";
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
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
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

test("a handler that needs Manage Server: its action runs for those who hold it in the server, whatever camel calls them, and its read for those camel calls owner or manager", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    // An action, by the owner (who owns the server) and by a manager: Discord is asked about that person in that
    // server, once. The owner is asked about too.
    const owner = await rig.pageAs("owner", "method", "pagedemo_add", { body: "the owner's" });
    assert.deepEqual(ok(owner), { id: 1 });
    assert.deepEqual(asked(owner), [[IDS.guildA, IDS.ada]]);
    const manager = await rig.pageAs("manager", "method", "pagedemo_add", { body: "the manager's" });
    assert.deepEqual(ok(manager), { id: 2 });
    assert.deepEqual(asked(manager), [[IDS.guildA, IDS.bo]]);
    // The read costs them nothing: camel's word for who they are is enough, and Discord is not asked.
    const notes = [{ id: 1, author: IDS.ada, body: "the owner's" }, { id: 2, author: IDS.bo, body: "the manager's" }];
    for (const who of ["owner", "manager"] as const) {
      const read = await rig.pageAs(who, "data", "pagedemo_notes");
      assert.deepEqual(ok(read), { rows: notes }, who);
      assert.deepEqual(read.calls, [], who);
    }

    // Staff without Manage Server and a plain member: camel turns them away at its own door.
    for (const who of ["staff", "member"] as const) {
      turnedAway(await rig.pageAs(who, "data", "pagedemo_notes"), /server managers only/);
      turnedAway(await rig.pageAs(who, "method", "pagedemo_add", { body: "no" }), /server managers only/);
    }

    // The same three people when camel calls them "owner" (they own or edit the bot). They may read: they can read the
    // bot's rows anyway. They may not act: rights are not a Discord permission, so the module asks Discord about each
    // and stops them before its own code.
    for (const [who, id] of [["staff", DEE], ["member", IDS.cy], ["editor", EVE]] as const) {
      const read = await rig.pageAs(who, "data", "pagedemo_notes", {}, { rights: "owner" });
      assert.deepEqual(ok(read), { rows: notes }, who);
      assert.deepEqual(read.calls, [], who);
      for (const [name, args] of [["pagedemo_add", { body: "no" }], ["pagedemo_remove", { id: 1 }]] as const) {
        const run = await rig.pageAs(who, "method", name, args, { rights: "owner" });
        refused(run, who === "editor" ? NOT_IN_SERVER : DO_MANAGE);
        assert.deepEqual(asked(run), [[IDS.guildA, id]], `${who} ${name}`);
      }
    }
    assert.deepEqual(rig.query("select author_id, body from pagedemo_notes order by id"), [
      { author_id: IDS.ada, body: "the owner's" }, { author_id: IDS.bo, body: "the manager's" },
    ]);
  } finally { rig.close(); }
});

// A module of handlers that do nothing but run, one for each `needs` the rule tells apart, each as data and as a
// method. Every one declares the arguments a page might send to pass for someone else, so they reach the bot's code.
const GATE = { open: [], manage: ["manageServer"], bans: ["manageServer", "ban"], staff: ["ban"] } as const;
type Gate = keyof typeof GATE;
const CLAIMS = '{ type: "object", additionalProperties: false, properties: { rights: { type: "string" }, preview: { type: "boolean" }, owner: { type: "boolean" }, manager: { type: "boolean" }, permissions: { type: "array", items: { type: "string" } } } }';
const gate = probe("gate", `{
  data: { ${Object.entries(GATE).map(([name, needs]) => `${name}: { needs: ${JSON.stringify(needs)}, input: ${CLAIMS}, empty: { ran: false }, run() { return { ran: true }; } }`).join(", ")} },
  methods: { ${Object.entries(GATE).map(([name, needs]) => `${name}: { needs: ${JSON.stringify(needs)}, input: ${CLAIMS}, run() { return { ran: true }; } }`).join(", ")} },
}`);
const GATE_WORDS: Record<Gate, RegExp> = {
  open: NOT_IN_SERVER, manage: NEEDS_MANAGE, staff: NEEDS_BAN,
  bans: /Only people with Manage Server and Ban Members in Guild A can use this\./,
};
const METHOD_WORDS: Record<"server" | "preview", Record<Exclude<PagePerson, "otherServer">, Record<Gate, RegExp>>> = {
  server: {
    owner: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
    editor: { open: NOT_IN_SERVER, manage: NOT_IN_SERVER, bans: NOT_IN_SERVER, staff: NOT_IN_SERVER },
    manager: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BAN, staff: DO_BAN },
    staff: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_MANAGE, staff: DO_BAN },
    member: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
  },
  preview: {
    owner: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
    editor: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
    manager: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BAN, staff: DO_BAN },
    staff: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
    member: { open: NOT_IN_SERVER, manage: DO_MANAGE, bans: DO_BOTH, staff: DO_BAN },
  },
};
/**
 * What becomes of a call, and what it asked of Discord: "runs" (the module's code ran), "refused" (the module's gate
 * said no, with the words for that handler, before any read of the database) or "camel" (camel-bots' own first door:
 * no bot code ran). One `memberPermissions` is the fresh check: Discord's member, server and roles.
 */
type Became = [what: string, discord: string[]];
type GateTable = Record<Exclude<PagePerson, "otherServer">, Record<Gate, Became>>;
const P = ["memberPermissions"], M = ["fetchMember"], NONE: string[] = [];
function became(run: Run, name: Gate, words = GATE_WORDS[name]): Became {
  const error = run.outcome.error ?? "";
  if (run.outcome.ok) return [JSON.stringify(run.outcome.result) === '{"ran":true}' ? "runs" : `answered ${JSON.stringify(run.outcome.result)}`, discord(run)];
  if (run.outcome.reason === "request") return [/server managers only/.test(error) && !run.sql.length ? "camel" : `camel: ${error}`, discord(run)];
  return [run.outcome.reason === "refused" && words.test(error) && !run.sql.length ? "refused" : `failed: ${error}`, discord(run)];
}
async function gateTable(rig: TemplateRig, op: "data" | "method", args: Record<string, unknown>, as: PageAs = {}): Promise<GateTable> {
  const table: Record<string, Record<string, Became>> = {};
  const methodWords = METHOD_WORDS[as.preview ? "preview" : "server"];
  for (const who of ["owner", "editor", "manager", "staff", "member"] as const) {
    const row: Record<string, Became> = table[who] = {};
    for (const name of Object.keys(GATE) as Gate[]) {
      const words = op === "data" ? GATE_WORDS[name] : methodWords[who][name];
      row[name] = became(await rig.pageAs(who, op, `gate_${name}`, args, as), name, words);
    }
  }
  return table as GateTable;
}

test("who may read and who may act, and what each check asks of Discord", options, async () => {
  const rig = await TemplateRig.start(await probeBot({ gate }), pool);
  try {
    // The gate comes before the tables, on a bot that has had no event yet too: a read that passes gets `empty` after
    // the one read of the database, a read that is refused never reaches it.
    const fresh = await rig.pageAs("owner", "data", "gate_manage");
    assert.deepEqual(ok(fresh), { ran: false });
    assert.deepEqual([fresh.sql, fresh.calls], [[READY], []]);
    refused(await rig.pageAs("manager", "data", "gate_bans"), GATE_WORDS.bans);
    ok(await rig.command("help"));

    // A read. camel's word for who is calling (the call's rights) settles it wherever it can: the owner and editors
    // read everything (they can read the bot's rows anyway), a manager reads what needs nothing more than Manage
    // Server, anyone reads what needs nothing. Only a read that needs more is asked from Discord.
    const reads: GateTable = {
      owner: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["runs", NONE], staff: ["runs", NONE] },
      editor: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["runs", NONE], staff: ["runs", NONE] },
      manager: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["refused", P], staff: ["refused", P] },
      staff: { open: ["runs", NONE], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["runs", P] },
      member: { open: ["runs", NONE], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["refused", P] },
    };
    // An action. Always asked from Discord, fresh, about the person's own permissions: the owner too, and an editor
    // who isn't in the server can do nothing.
    const actions: GateTable = {
      owner: { open: ["runs", M], manage: ["runs", P], bans: ["runs", P], staff: ["runs", P] },
      editor: { open: ["refused", M], manage: ["refused", P], bans: ["refused", P], staff: ["refused", P] },
      manager: { open: ["runs", M], manage: ["runs", P], bans: ["refused", P], staff: ["refused", P] },
      staff: { open: ["runs", M], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["runs", P] },
      // Someone who holds nothing at all is also read as a member: a timed-out member may hold that little (L7).
      member: { open: ["runs", M], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["refused", [...P, ...M]] },
    };
    assert.deepEqual(await gateTable(rig, "data", {}), reads);
    assert.deepEqual(await gateTable(rig, "method", {}), actions);

    // Rights come from camel's call alone. A page that says it is the owner, a manager or a preview, in arguments
    // the handler really takes, changes nothing: every answer and every Discord read is the same.
    const claims = { rights: "owner", preview: true, owner: true, manager: true, permissions: ["manageServer", "ban", "administrator"] };
    assert.deepEqual(await gateTable(rig, "data", claims), reads);
    assert.deepEqual(await gateTable(rig, "method", claims), actions);

    // A manager who can ban reads what needs both: Discord was asked, and said yes.
    rig.inServer.set(`${IDS.guildA}:${IDS.bo}`, ["manageServer", "ban"]);
    const both = await rig.pageAs("manager", "data", "gate_bans");
    assert.deepEqual([became(both, "bans"), asked(both)], [["runs", P], [[IDS.guildA, IDS.bo]]]);

    // Discord can't be read. The reads camel's word settles go on working, the owner's page among them; a read that
    // must ask fails, and so does every action, the owner's too.
    rig.refusals.set("memberPermissions", "Discord is unavailable");
    for (const name of Object.keys(GATE) as Gate[]) assert.deepEqual(became(await rig.pageAs("owner", "data", `gate_${name}`), name), ["runs", NONE], name);
    assert.deepEqual(became(await rig.pageAs("manager", "data", "gate_manage"), "manage"), ["runs", NONE]);
    for (const run of [await rig.pageAs("manager", "data", "gate_bans"), await rig.pageAs("owner", "method", "gate_manage"), await rig.pageAs("manager", "method", "gate_manage")]) {
      assert.equal(run.outcome.ok, false);
      assert.equal(run.outcome.reason, "code", "a fault, not a no");
      assert.match(run.outcome.error ?? "", /Discord is unavailable/);
      assert.deepEqual(run.sql, []);
    }
    rig.refusals.delete("memberPermissions");

    // A server reached by a public link that hasn't allowed the bot to read roles: the host's read throws its own
    // words. The read that must ask, and every action, are refused because the bot can't check; nothing runs.
    rig.refusals.set("memberPermissions", CONSENT);
    for (const [who, op, name] of [["manager", "data", "gate_bans"], ["owner", "method", "gate_manage"], ["manager", "method", "gate_manage"], ["manager", "method", "gate_staff"]] as const) {
      const run = await rig.pageAs(who, op, name);
      refused(run, CANT_CHECK);
      assert.deepEqual(discord(run), P, `${who} ${op} ${name}`);
    }
    assert.deepEqual(became(await rig.pageAs("owner", "data", "gate_bans"), "bans"), ["runs", NONE], "a read camel's word settles");
    rig.refusals.delete("memberPermissions");

    // The builder's preview, where there is no real Discord to ask: nothing is asked of it. Reads go by rights as
    // above; an action, and a read that would have asked, pass for the owner and a manager and for a member only when
    // nothing is needed.
    const previewed: GateTable = {
      owner: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["runs", NONE], staff: ["runs", NONE] },
      editor: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["runs", NONE], staff: ["runs", NONE] },
      manager: { open: ["runs", NONE], manage: ["runs", NONE], bans: ["runs", NONE], staff: ["runs", NONE] },
      staff: { open: ["runs", NONE], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["refused", NONE] },
      member: { open: ["runs", NONE], manage: ["camel", NONE], bans: ["camel", NONE], staff: ["refused", NONE] },
    };
    assert.deepEqual(await gateTable(rig, "data", {}, { preview: true }), previewed);
    assert.deepEqual(await gateTable(rig, "method", {}, { preview: true }), previewed);
  } finally { rig.close(); }
});

// Security round one, ruling 14: a live page refetches every viewer's open tab on every write, so a read's own
// `who.can("manageServer")` takes camel's manager at its word, as the gate does (camel read it in the same request).
const asks = probe("asks", `{
  data: {
    staff: { needs: ["manageServer"], empty: { staff: false }, async run(_args, who) { return { staff: await who.can("manageServer") }; } },
    bans: { needs: ["manageServer"], empty: { bans: false }, async run(_args, who) { return { bans: await who.can("manageServer", "ban") }; } },
  },
  methods: { staff: { needs: ["manageServer"], async run(_args, who) { return { staff: await who.can("manageServer") }; } } },
}`);

test("in a read, who.can(\"manageServer\") for someone camel calls a manager is yes with no call to Discord; asking more, an owner's or an editor's read, and every action still ask", options, async () => {
  const rig = await TemplateRig.start(await probeBot({ asks }), pool);
  try {
    ok(await rig.command("help"));
    const answer = async (who: PagePerson, op: "data" | "method", name: string) => { const run = await rig.pageAs(who, op, `asks_${name}`); return [ok(run), discord(run)]; };
    assert.deepEqual(await answer("manager", "data", "staff"), [{ staff: true }, NONE]);
    assert.deepEqual(await answer("manager", "data", "bans"), [{ bans: false }, P], "Ban Members is asked of Discord");
    assert.deepEqual(await answer("owner", "data", "staff"), [{ staff: true }, P], "camel's owner owns the bot, not the server: Discord is asked");
    assert.deepEqual(await answer("editor", "data", "staff"), [{ staff: false }, P]);
    assert.deepEqual(await answer("manager", "method", "staff"), [{ staff: true }, P], "an action asks Discord, once");
    // Were Discord to say otherwise, a read goes by camel's word (a flag only hides a button) and an action by Discord's.
    rig.inServer.set(`${IDS.guildA}:${IDS.bo}`, []);
    assert.deepEqual(await answer("manager", "data", "staff"), [{ staff: true }, NONE]);
    refused(await rig.pageAs("manager", "method", "asks_staff"), DO_MANAGE);
  } finally { rig.close(); }
});

// The other way: camel's member is the same reading of the person in the server, with no Manage Server found, so a
// read that anyone may make (a list whose staff flags need Manage Server) asks nothing for it either.
const reads = probe("reads", `{
  data: {
    staff: { needs: [], empty: { staff: false }, async run(_args, who) { return { staff: await who.can("manageServer") }; } },
    bans: { needs: [], empty: { bans: false }, async run(_args, who) { return { bans: await who.can("manageServer", "ban") }; } },
    here: { needs: [], empty: { here: false }, async run(_args, who) { return { here: await who.can() }; } },
  },
  methods: { staff: { needs: [], async run(_args, who) { return { staff: await who.can("manageServer") }; } } },
}`);

test("in a read, who.can(\"manageServer\") for someone camel calls a member is no with no call to Discord; asking more, asking whether they're in the server, an action and an owner's read still ask", options, async () => {
  const rig = await TemplateRig.start(await probeBot({ reads }), pool);
  try {
    ok(await rig.command("help"));
    const answer = async (who: PagePerson, op: "data" | "method", name: string) => { const run = await rig.pageAs(who, op, `reads_${name}`); return [ok(run), discord(run)]; };
    assert.deepEqual(await answer("member", "data", "staff"), [{ staff: false }, NONE]);
    assert.deepEqual(await answer("staff", "data", "staff"), [{ staff: false }, NONE], "kick, ban and time out aren't Manage Server");
    assert.deepEqual(await answer("member", "data", "bans"), [{ bans: false }, P], "Ban Members is asked of Discord");
    assert.deepEqual(await answer("member", "data", "here"), [{ here: true }, M], "whether they're in the server is asked");
    assert.deepEqual(await answer("member", "method", "staff"), [{ staff: false }, [...M, ...P]], "an action asks Discord");
    assert.deepEqual(await answer("owner", "data", "staff"), [{ staff: true }, P], "camel's owner owns the bot, not the server: Discord is asked");
    assert.deepEqual(await answer("manager", "data", "staff"), [{ staff: true }, NONE]);
    // Made a manager since camel read them: a read goes by camel's word until it reads them again, an action by Discord's.
    rig.inServer.set(`${IDS.guildA}:${IDS.cy}`, ["manageServer"]);
    assert.deepEqual(await answer("member", "data", "staff"), [{ staff: false }, NONE]);
    assert.deepEqual(await answer("member", "method", "staff"), [{ staff: true }, [...M, ...P]]);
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
    refused(await rig.pageAs("manager", "method", "pagedemo_flag", { id: 1 }), DO_BAN);
    refused(await rig.pageAs("member", "method", "pagedemo_flag", { id: 1 }), DO_BAN);
    refused(await rig.pageAs("editor", "method", "pagedemo_flag", { id: 1 }), NOT_IN_SERVER);
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_flag", { id: 1 })), { flagged: 1 });
    assert.deepEqual(rig.query("select body from pagedemo_notes"), [{ body: "one (flagged) (flagged)" }]);
  } finally { rig.close(); }
});

test("an action that needs nothing still needs the person to be in the server", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  try {
    // (A read that needs nothing goes by camel's word, at no call to Discord: the table above.)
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
      keys: ["can", "channel", "guild", "preview", "refuse", "user"], args: { note: "hi" },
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
    ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "A's earlier note" }));
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "A's note" })), { id: 2 });
    assert.deepEqual(ok(await rig.pageAs("otherServer", "method", "pagedemo_add", { body: "B's note" })), { id: 1 });

    // Flo manages server B. A's note id, sent from B, removes nothing: the server is the call's.
    const remove = await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 2 });
    assert.deepEqual(ok(remove), { removed: 0 });
    assert.deepEqual(asked(remove), [[IDS.guildB, FLO]]);
    assert.deepEqual(ok(await rig.pageAs("otherServer", "data", "pagedemo_notes")), { rows: [{ id: 1, author: FLO, body: "B's note" }] });
    assert.deepEqual(ok(await rig.pageAs("owner", "data", "pagedemo_notes")), { rows: [{ id: 1, author: IDS.ada, body: "A's earlier note" }, { id: 2, author: IDS.ada, body: "A's note" }] });

    // Naming server A in what the page sends is turned away.
    turnedAway(await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1, guild_id: IDS.guildA }), /no such field/);
    turnedAway(await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1, guild: IDS.guildA }), /no such field/);
    turnedAway(await rig.pageAs("otherServer", "data", "pagedemo_notes", { guild_id: IDS.guildA }), /no such field/);

    // And were camel ever to call her a manager of server A, where she isn't a member: Discord's answer stops what
    // she does there. A read goes by camel's word alone (in life that word is Discord's own answer, read in the same
    // request), so only camel's call can open server A to her, never what her page sends.
    rig.inServer.set(`${IDS.guildA}:${FLO}`, null);
    const reach = await rig.pageAs("otherServer", "method", "pagedemo_remove", { id: 1 }, { guild: IDS.guildA });
    refused(reach, NOT_IN_SERVER);
    assert.deepEqual(asked(reach), [[IDS.guildA, FLO]]);
    const read = await rig.pageAs("otherServer", "data", "pagedemo_notes", {}, { guild: IDS.guildA });
    assert.deepEqual(ok(read), { rows: [{ id: 1, author: IDS.ada, body: "A's earlier note" }, { id: 2, author: IDS.ada, body: "A's note" }] });
    assert.deepEqual(read.calls, []);
    assert.deepEqual(rig.query("select id, guild_id from pagedemo_notes order by id"), [{ id: 1, guild_id: IDS.guildA }, { id: 2, guild_id: IDS.guildA }]);
    assert.deepEqual(rig.queryIn(IDS.guildB, "select id, guild_id from pagedemo_notes"), [{ id: 1, guild_id: IDS.guildB }]);
  } finally { rig.close(); }
});

test("an action is checked on every call, once per call, and a failed read of Discord lets nobody act", options, async () => {
  const rig = await TemplateRig.start(await pagedBot(), pool);
  const key = `${IDS.guildA}:${IDS.bo}`;
  try {
    const first = await rig.pageAs("manager", "method", "pagedemo_add", { body: "one" });
    assert.deepEqual(ok(first), { id: 1 });
    assert.deepEqual(asked(first), [[IDS.guildA, IDS.bo]]);

    // The role is taken away: the very next action is refused. Nothing was kept from the call before.
    rig.inServer.set(key, []);
    const after = await rig.pageAs("manager", "method", "pagedemo_add", { body: "no" });
    refused(after, DO_MANAGE);
    assert.deepEqual(asked(after), [[IDS.guildA, IDS.bo]]);
    // A read goes by what camel says of them, and Discord is not asked: while camel still calls them a manager (in
    // life it reads that from Discord in the same request, so it would not), they read.
    const reading = await rig.pageAs("manager", "data", "pagedemo_notes");
    assert.deepEqual(ok(reading), { rows: [{ id: 1, author: IDS.bo, body: "one" }] });
    assert.deepEqual(reading.calls, []);
    turnedAway(await rig.pageAs("manager", "data", "pagedemo_notes", {}, { rights: "member" }), /server managers only/);
    // They leave the server.
    rig.inServer.set(key, null);
    refused(await rig.pageAs("manager", "method", "pagedemo_add", { body: "no" }), NOT_IN_SERVER);
    // The role is given back.
    rig.inServer.set(key, ["manageServer"]);
    assert.deepEqual(ok(await rig.pageAs("manager", "method", "pagedemo_add", { body: "two" })), { id: 2 });
    // Both of two permissions are needed.
    refused(await rig.pageAs("manager", "method", "pagedemo_purge"), DO_BAN);

    // Within one call Discord is asked once, however often the handler asks `who.can`.
    rig.inServer.set(key, ["manageServer", "ban"]);
    const purge = await rig.pageAs("manager", "method", "pagedemo_purge");
    assert.deepEqual(ok(purge), { removed: 2, again: [true, true, false] });
    assert.deepEqual(asked(purge), [[IDS.guildA, IDS.bo]]);
    assert.deepEqual(discord(purge), ["memberPermissions"]);
    const owner = await rig.pageAs("owner", "method", "pagedemo_purge");
    assert.deepEqual(ok(owner), { removed: 0, again: [true, true, true] });
    assert.deepEqual(asked(owner), [[IDS.guildA, IDS.ada]]);

    // Discord can't be read: the action fails, for the owner too, and the module's code doesn't run. The owner's page
    // still reads.
    rig.refusals.set("memberPermissions", "Discord is unavailable");
    const down = await rig.pageAs("owner", "method", "pagedemo_add", { body: "no" });
    assert.equal(down.outcome.ok, false);
    assert.match(down.outcome.error ?? "", /Discord is unavailable/);
    assert.deepEqual(down.sql, []);
    const still = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(still), { rows: [] });
    assert.deepEqual(still.calls, []);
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
  } finally { rig.close(); }
});

test("a page never says nothing when there is something: tables that are behind fail the read with words, and only tables that aren't there answer empty", options, async () => {
  const NOTES = "select id, author_id as author, body from pagedemo_notes where guild_id = ? order by id";
  // A bot that has run for a while without the module: core's tables are there.
  const rig = await TemplateRig.start((await assembleTemplate([])).files, pool);
  try {
    ok(await rig.command("help"));
    // The module is added. Its tables don't exist yet, so nothing has happened in it: `empty` is the true answer.
    await rig.update(await pagedBot());
    const added = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(added), { rows: [] });
    assert.deepEqual(added.sql, [READY]);
    // The bot's next event, whatever it is, brings them up: from then on the handler's own query answers.
    ok(await rig.command("help"));
    const first = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok(first), { rows: [] });
    assert.deepEqual(first.sql, [READY, NOTES]);
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "first" })), { id: 1 });

    // The module's code moves on (a template update with a new migration) and the bot has had no event since. Its
    // tables exist, hold a note, and are behind: the handler's query, written for the new table, can't run. No read
    // answers `empty` over a server that has notes. Each fails with words the page can show, for anyone, after the one
    // read and without a call to Discord.
    const behind = PAGEDEMO.replace('body text not null)"]', 'body text not null)", "alter table pagedemo_notes add column pinned integer not null default 0"]');
    assert.notEqual(behind, PAGEDEMO);
    await rig.update(await pagedBot([], { module: behind }));
    const waiting = [
      await rig.pageAs("owner", "data", "pagedemo_notes"), await rig.pageAs("manager", "data", "pagedemo_notes"),
      await rig.pageAs("member", "data", "pagedemo_seen"), await rig.pageAs("owner", "data", "pagedemo_notes", {}, { preview: true }),
    ];
    for (const run of waiting) {
      assert.equal(run.outcome.ok, false);
      assert.equal(run.outcome.reason, "refused", run.outcome.error);
      assert.match(run.outcome.error ?? "", /Getting this ready\. Try again in a moment\./);
      assert.deepEqual([run.sql, run.calls], [[READY], []]);
    }
    // Someone the gate stops is told so, not this: the gate comes first.
    refused(await rig.pageAs("member", "method", "pagedemo_flag", { id: 1 }), DO_BAN);

    // The bot's next event brings the tables up (here a press on the page; a message or a command does the same),
    // and the read answers what is there.
    assert.deepEqual(ok(await rig.pageAs("owner", "method", "pagedemo_add", { body: "second" })), { id: 2 });
    const ready = await rig.pageAs("owner", "data", "pagedemo_notes");
    assert.deepEqual(ok<{ rows: Array<{ body: string }> }>(ready).rows.map(row => row.body), ["first", "second"]);
    assert.deepEqual(ready.sql, [READY, NOTES]);
  } finally { rig.close(); }
});

test("release 19's lib/core can't hold a module's page: a bot left with one beside it doesn't pass its check", options, async t => {
  const from = pagedTemplates();
  t.after(from.close);
  // A bot made before module pages. Adding a module with a page to it is refused before anything is written
  // (tests/templates-pages-copy.test.ts). This is why. What the add wrote before that rule (the module, its page and a
  // bot.ts that exports `ui`, beside the bot's own lib/core, which an add never writes over) fails the bot's check:
  // the older compose has no `ui`, the older Module no `ui` field, and the page finds no handlers to call.
  const today = (await assembleTemplate(["plain"], from)).files;
  const old = onRelease19(today);
  assert.match((await addModules(old, ["pagedemo"], from)).problems.join("\n"), /ready-made parts are behind/);
  const added = { "bot.ts": botTs(["plain", "pagedemo"], true), "lib/pagedemo/index.ts": PAGEDEMO, "ui/pagedemo.tsx": PAGEDEMO_PAGE };
  const left = await checkBot({ ...old, ...added }, { pool });
  const problems = left.problems.join("\n");
  assert.match(problems, /^bot\.ts:\d+ Property 'ui' does not exist on type 'Composed'\.$/m);
  assert.match(problems, /^lib\/pagedemo\/index\.ts:\d+ Object literal may only specify known properties, and 'ui' does not exist in type 'Module</m);
  assert.match(problems, /^ui\/pagedemo\.tsx:\d+ bot\.data\("pagedemo_notes"\) isn't in ui\.data \(have none\)\. /m);
  // The same module, page and bot.ts beside today's lib/core (what the update leaves the bot with) pass.
  assert.deepEqual((await checkBotClean({ ...today, ...added }, { pool })).problems, []);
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
    refused(member, DO_BAN);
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

// A page-only module: handlers with `needs` and no roles or moderation in its manifest. `peek` reads someone else's
// permissions, or the caller's in another server, from a page call: that still takes the flag.
const LEAN = probe("lean", `{
  data: { list: { needs: ["manageServer"], empty: { rows: [] }, run() { return { rows: [] }; } } },
  methods: {
    save: { needs: ["manageServer"], async run(args, who) { return { saved: true, ban: await who.can("ban") }; } },
    flag: { needs: ["ban"], async run(args, who) { return { flagged: true, kick: await who.can("kick") }; } },
    peek: {
      needs: [],
      input: { type: "object", properties: { member: { type: "string" }, elsewhere: { type: "boolean" } }, additionalProperties: false },
      async run(args, who, ctx) {
        return { held: await ctx.discord.memberPermissions(args.elsewhere ? "${IDS.guildB}" : who.guild.id, args.member ?? who.user.id) };
      },
    },
  },
}`, "{}");

test("a module with needs and no roles or moderation loads, and its page works: the gate and who.can read the caller; naming anyone else still takes the flag", options, async () => {
  const rig = await TemplateRig.start(await probeBot({ lean: LEAN }), pool);
  try {
    assert.equal(rig.version.manifest.roles, undefined);
    assert.equal(rig.version.manifest.moderation, undefined);
    // Reads: camel's word for the owner and a manager, no Discord call; anyone else is turned away by camel itself.
    for (const who of ["owner", "manager"] as const) {
      const read = await rig.pageAs(who, "data", "lean_list");
      assert.deepEqual(ok(read), { rows: [] }, who);
      assert.deepEqual(discord(read), [], who);
    }
    turnedAway(await rig.pageAs("staff", "data", "lean_list"), /server managers only/);
    // Actions: asked of Discord for the person, every time, the owner too; who.can asks no more.
    const owner = await rig.pageAs("owner", "method", "lean_save");
    assert.deepEqual(ok(owner), { saved: true, ban: true });
    assert.deepEqual(asked(owner), [[IDS.guildA, IDS.ada]]);
    const manager = await rig.pageAs("manager", "method", "lean_save");
    assert.deepEqual(ok(manager), { saved: true, ban: false });
    assert.deepEqual(asked(manager), [[IDS.guildA, IDS.bo]]);
    for (const who of ["staff", "member"] as const) turnedAway(await rig.pageAs(who, "method", "lean_save"), /server managers only/);
    refused(await rig.pageAs("editor", "method", "lean_save"), NOT_IN_SERVER);
    // Past camel's own door (a method for members), the gate asks Discord about the person, with no flag either.
    const staff = await rig.pageAs("staff", "method", "lean_flag");
    assert.deepEqual(ok(staff), { flagged: true, kick: true });
    assert.deepEqual(asked(staff), [[IDS.guildA, DEE]]);
    const member = await rig.pageAs("member", "method", "lean_flag");
    refused(member, DO_BAN);
    assert.deepEqual(asked(member), [[IDS.guildA, IDS.cy]]);

    // The bot's own code in a page call: the caller's own permissions with no flag, nobody else's and nowhere else.
    const mine = await rig.pageAs("staff", "method", "lean_peek");
    assert.deepEqual(ok(mine), { held: ["kick", "ban", "timeout", "manageMessages"] });
    const flag = /memberPermissions needs `roles: true` or `moderation: true`/;
    for (const args of [{ member: IDS.bo }, { member: IDS.ada }, { elsewhere: true }]) {
      const run = await rig.pageAs("staff", "method", "lean_peek", args);
      assert.equal(run.outcome.ok, false, JSON.stringify(args));
      assert.match(run.outcome.error ?? "", flag, JSON.stringify(args));
    }
  } finally { rig.close(); }
});
