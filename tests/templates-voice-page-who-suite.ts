// Voice's page boundary: camel's PAGE_PEOPLE, Discord's fresh permissions, channel privacy and server isolation.
// Owners/editors may read the bot's records; only server members with the required permissions can change them.
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { compilePages } from "../src/api/pages.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { isPageNode, type PageNode } from "../src/shared/pages/tree.ts";
import type { CommandPermission } from "../src/types.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA, OTHER = IDS.guildB, GAMES = "200000000000000022", SELF = "300000000000000007";
const PRIVATE = ["obsidianPrivateNote", "turquoisePrivateSpeech", "SelfTuneOutCanary", "characterPrivateCanary"];
const HIDDEN = "Some summaries are of channels you can't see.";
const CHARACTER = "The character keeps people's memories. Each person manages theirs with its memories command.";
type Args = Record<string, unknown>;
const DATA: Array<[string, Args]> = [["overview", {}], ["calls", {}], ["people", { view: "memory" }], ["people", { view: "tuned" }]];
const ACTS: Array<[string, Args]> = [
  ["settings", { key: "hint", on: false }], ["settings", { key: "form", voice_idle_leave: 0, server_notes: "Public facts." }],
  ["settings", { key: "notes", enable: true, voice_notes_channel: IDS.general }], ["settings", { key: "notes", enable: false }],
  ["leave", {}], ["forget", { member: IDS.bo }], ["forget", { what: "calls" }], ["forget", { what: "notes" }], ["forget", { what: "all" }],
  ["listen", { member: IDS.bo, on: false }], ["listen", { member: IDS.bo, on: true }],
];

function pageWords(value: unknown, key = "") {
  if (typeof value === "string" && !["id", "user_id", "call_channel", "avatar"].includes(key)) {
    assert.doesNotMatch(value, /<@|<#|<@&|<t:|<\/|\d{15,}/);
    for (const sentence of value.trim().split(/(?<=[.!?])\s+/).filter(Boolean)) assert.match(sentence, /[\p{L}\p{N}]/u);
    if (key === "done" || key === "refusal") assert.match(value, /\S.*[.!?]$/);
  } else if (Array.isArray(value)) value.forEach(item => pageWords(item));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) pageWords(item, key);
}
function safe(run: Run) {
  const answer = run.outcome.ok ? run.outcome.result : run.outcome.error;
  for (const secret of PRIVATE) assert.ok(!JSON.stringify(answer).includes(secret), `page revealed ${secret}`);
  // Host-level request errors describe a schema, rather than a sentence from the module.
  if (run.outcome.reason !== "request") pageWords(answer, run.outcome.ok ? "" : "refusal");
  assert.deepEqual(run.actions, []);
  return run;
}
function answered(run: Run): any { assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`); return run.outcome.result; }
function refused(run: Run, words: string) { assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]); }
function gated(run: Run, words: string) {
  refused(run, words);
  assert.deepEqual([run.sql, run.voice, run.agentSends], [[], [], []]);
  assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
}
const TABLES = ["voice_people", "voice_notes", "voice_lines", "voice_summaries", "voice_calls", "voice_game", "voice_chats"];
const state = (rig: TemplateRig, guild: string = GUILD) => JSON.stringify([
  ...TABLES.map(table => rig.queryIn(guild, `select * from ${table} where guild_id = ? order by 1, 2`, guild)),
  rig.queryIn(guild, "select * from core_settings where guild = ? order by module", guild),
  rig.queryIn(guild, "select * from core_timers where guild = ? order by module, kind, key", guild),
  rig.calls.get(guild),
]);
function* nodes(node: PageNode): Generator<PageNode> {
  yield node;
  for (const child of node.c ?? []) if (isPageNode(child)) yield* nodes(child);
  if (node.row) yield* nodes(node.row);
}

/** Register all Voice dashboard permission tests for one storage mode. */
export function registerVoicePageWhoSuite(storage: "bot" | "server"): void {
  const pool = new LocalWorkerdExec();
  const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
  // The rig has no channel inventory. Known fixture channels use its real server permission answers by default.
  mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string) {
    return permissions.call(this, guild, user, null);
  });

  // ...and no channels either, so core.checkSettingIn would refuse every channel: each server lists its own text channels.
  mock.method(host, "listChannels", async function (this: RecordingDiscordHost, guild: string | null) {
    const server = String(guild ?? GUILD);
    return (server === GUILD ? [IDS.general, IDS.levels, IDS.spam] : server === OTHER ? [IDS.otherGeneral] : []).map((id, position) => ({ id, guild: server, name: `c${position}`, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  });
  test.after(() => { mock.restoreAll(); pool.close(); });

  describe(`voice page permissions: ${storage} storage`, () => {
    const opened: TemplateRig[] = [];
    test.after(() => { for (const rig of opened) rig.close(); });
    async function seeded(ids = ["voice"]) {
      const { files, modules } = await assembleTemplate(ids);
      files["bot.ts"] = botTs(modules, true, storage);
      const rig = await TemplateRig.start(files, pool), now = Date.now();
      opened.push(rig);
      assert.equal((await rig.command("help")).outcome.ok, true);
      rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: now - 60_000 });
      assert.equal((await rig.speech("Hello Mochi")).outcome.ok, true);
      rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?)", GUILD, JSON.stringify({ notes: true, notesChannel: IDS.general }));
      for (const [user, name, ignored] of [[IDS.bo, "Bo", 2], [SELF, PRIVATE[2]!, 1]] as const) rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, ?, ?, ?)", GUILD, user, name, ignored, now);
      for (const user of [IDS.ada, IDS.bo]) {
        rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, 1, ?, ?)", GUILD, user, PRIVATE[0]!, now);
        rig.exec("insert into voice_lines (guild_id, at, user_id, started, name, channel_id, text) values (?, ?, ?, ?, 'Speaker', ?, ?)", GUILD, now, user, now - 60_000, IDS.lounge, PRIVATE[1]!);
      }
      for (const [i, channel] of [IDS.lounge, GAMES, GAMES].entries()) rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, sections, posted) values (?, ?, ?, ?, 2, ?, 1)",
        GUILD, now - (i + 2) * 60_000, channel, now, JSON.stringify([channel === GAMES ? "HiddenChannelCanary." : "Public summary."]));
      return { rig, files, now };
    }
    async function call(rig: TemplateRig, who: PagePerson, op: "data" | "method", name: string, args: Args = {}, as: PageAs = {}) {
      const run = safe(await rig.pageAs(who, op, `voice_${name}`, args, as));
      if (run.outcome.ok) {
        const spec = op === "data" ? rig.version.manifest.ui!.data[`voice_${name}`]! : rig.version.manifest.ui!.methods[`voice_${name}`]!;
        assert.equal(jsonValueProblem(spec.output!, run.outcome.result), null, name);
      }
      return run;
    }

    test("the owner reads every handler and can use every method", options, async () => {
      const { rig } = await seeded();
      for (const [name, args] of DATA) answered(await call(rig, "owner", "data", name, args));
      // Listen before clearing the other state, so both moderator tune-out directions are exercised.
      for (const [name, args] of [...ACTS.slice(-2).reverse(), ...ACTS.slice(0, -2)]) answered(await call(rig, "owner", "method", name, args));
    });

    test("a manager reads but cannot listen without Timeout Members; a fresh role change takes effect at once", options, async () => {
      const { rig } = await seeded();
      for (const [name, args] of DATA) answered(await call(rig, "manager", "data", name, args));
      const before = state(rig);
      for (const on of [false, true]) gated(await call(rig, "manager", "method", "listen", { member: IDS.cy, on }), "You need Timeout Members in this server to do that.");
      assert.equal(state(rig), before);
      answered(await call(rig, "manager", "method", "settings", { key: "hint", on: false }));
      const key = `${GUILD}:${PAGE_PEOPLE.manager.user.id}`;
      rig.inServer.set(key, ["manageServer", "timeout"]);
      answered(await call(rig, "manager", "method", "listen", { member: IDS.cy, on: false }));
      rig.inServer.set(key, ["manageServer"]);
      gated(await call(rig, "manager", "method", "listen", { member: IDS.cy, on: true }), "You need Timeout Members in this server to do that.");
      assert.equal(rig.query<{ ignored: number }>("select ignored from voice_people where user_id = ?", IDS.cy)[0]!.ignored, 2);
    });

    for (const who of ["staff", "member"] as const) test(`${who} gets no admin page or handler; claiming owner rights cannot grant an action`, options, async () => {
      const { rig } = await seeded(), before = state(rig);
      for (const [op, entries] of [["data", DATA], ["method", ACTS]] as const) for (const [name, args] of entries) {
        const run = await call(rig, who, op, name, args);
        assert.deepEqual([run.outcome.ok, run.outcome.reason, run.sql, run.calls, run.voice], [false, "request", [], [], []]);
      }
      for (const [name, args] of ACTS) {
        const run = await call(rig, who, "method", name, args, { rights: "owner" });
        refused(run, who === "member" && name === "listen" ? "You need Manage Server and Timeout Members in this server to do that." : "You need Manage Server in this server to do that.");
        assert.deepEqual([run.sql, run.voice], [[], []]);
      }
      assert.equal(state(rig), before);
    });

    test("an editor outside the server can read records, cannot see call summaries, and cannot use any method", options, async () => {
      const { rig } = await seeded(), before = state(rig);
      for (const [name, args] of DATA) {
        const answer = answered(await call(rig, "editor", "data", name, args));
        if (name === "calls") assert.deepEqual(answer, { rows: [], total: 0, hidden_line: HIDDEN });
        if (name === "overview") assert.equal(answer.call_channel, undefined);
      }
      for (const [name, args] of ACTS) gated(await call(rig, "editor", "method", name, args), "Only people in Guild A can use this.");
      assert.equal(state(rig), before);
    });

    test("the second server cannot read or act on the first server's rows, even with its ids", options, async () => {
      const { rig } = await seeded();
      assert.equal((await rig.command("help", {}, { guild: OTHER })).outcome.ok, true);
      const before = state(rig);
      for (const [name, args] of DATA) {
        const run = await call(rig, "otherServer", "data", name, args), result = answered(run);
        if (name === "overview") assert.deepEqual([result.in_call, result.remembered, result.speakers, result.tuned_out], [false, 0, 0, 0]);
        else assert.deepEqual(result, { rows: [], total: 0 });
        assert.ok(!JSON.stringify(run.calls).includes(GUILD));
      }
      for (const [name, args] of ACTS) {
        const run = await call(rig, "otherServer", "method", name, args);
        if (name === "listen") refused(run, "You need Timeout Members in this server to do that.");
        else if (name === "leave") refused(run, "It isn't in a call.");
        else if (name === "settings" && args.enable === true) refused(run, "Where call notes go takes a channel of this server that the bot can see (text or announcement), or none."); // core.checkSettingIn: A's channel is not in B's listing, refused before any permission read about it
        else answered(run);
        assert.equal(state(rig), before, `${name} changed server A`);
        assert.ok(!JSON.stringify(run.calls).includes(GUILD), `${name} asked Discord about A`);
        assert.ok(!JSON.stringify(run.voice).includes(GUILD), `${name} acted on A's call`);
      }
    });

    test("a summary without View Channel, or with a failed permission read, is omitted with the hidden line", options, async t => {
      const { rig } = await seeded();
      let fails = false;
      t.mock.method(host, "memberPermissions", async function (this: RecordingDiscordHost, guild: string, user: string, channel: string | null): Promise<CommandPermission[]> {
        if (channel === GAMES) { if (fails) throw new Error("Discord is unavailable"); return ["send"]; }
        return permissions.call(this, guild, user, null);
      });
      for (const failed of [false, true]) {
        fails = failed;
        const run = await call(rig, "owner", "data", "calls"), result = answered(run);
        assert.deepEqual([result.total, result.rows.length, result.hidden_line], [1, 1, HIDDEN]);
        assert.ok(!JSON.stringify(result).includes("HiddenChannelCanary"));
        assert.deepEqual(run.calls.filter(call => call.method === "memberPermissions").map(call => call.args), [[GUILD, IDS.ada, IDS.lounge], [GUILD, IDS.ada, GAMES]]);
      }
    });

    test("a notes channel needs both View Channel and Send Messages; a failed check writes and sends nothing", options, async t => {
      const { rig } = await seeded(), before = state(rig);
      let held: CommandPermission[] | null = [];
      t.mock.method(host, "memberPermissions", async function (this: RecordingDiscordHost, guild: string, user: string, channel: string | null) {
        if (channel === IDS.levels) { if (held === null) throw new Error("permission read failed"); return held; }
        return permissions.call(this, guild, user, null);
      });
      const choices: Array<CommandPermission[] | null> = [[], ["view"], ["send"], null];
      for (const next of choices) {
        held = next;
        const run = await call(rig, "owner", "method", "settings", { key: "notes", enable: true, voice_notes_channel: IDS.levels });
        refused(run, "Choose a channel where you have View Channel and Send Messages, then try again.");
        assert.equal(state(rig), before);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions", "listChannels", "memberPermissions"], "the caller's rights, the server's channel listing (core.checkSettingIn), then the channel's permissions");
        assert.deepEqual([run.voice, run.agentSends], [[], []]);
        assert.ok(!run.sql.some(sql => /^\s*(insert|update|delete)/i.test(sql)), "nothing is written");
      }
    });

    test("permission consent failures refuse every method before SQL; unrelated failures stay faults", options, async () => {
      const { rig } = await seeded(), before = state(rig);
      rig.refusals.set("memberPermissions", "This server hasn't allowed the bot to read roles.");
      for (const [name, args] of ACTS) gated(await call(rig, "owner", "method", name, args), "The bot can't check your permissions in this server.");
      rig.refusals.set("memberPermissions", "Discord is unavailable");
      const fault = await rig.pageAs("owner", "method", "voice_leave");
      assert.equal(fault.outcome.ok, false);
      assert.equal(fault.outcome.reason, "code");
      assert.deepEqual(fault.sql, []);
      assert.equal(state(rig), before);
    });

    test("with ai-character, voice exposes no memory rows or memory switch, and cannot forget someone else's character notes", options, async () => {
      const { rig, files, now } = await seeded(["voice", "character"]);
      rig.exec("insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, 1, ?, ?)", GUILD, IDS.bo, PRIVATE[3]!, now);
      for (const who of ["owner", "manager", "editor"] as const) {
        const overview = answered(await call(rig, who, "data", "overview"));
        assert.deepEqual([overview.memory_here, overview.shows_memory, overview.shows_text_replies, overview.remembered, overview.server_notes, overview.character_line], [false, false, false, 0, "", CHARACTER]);
        assert.deepEqual(answered(await call(rig, who, "data", "people", { view: "memory" })), { rows: [], total: 0 });
      }
      const compiled = compilePages(files, rig.version.manifest);
      assert.deepEqual([compiled.problems, compiled.warnings], [[], []]);
      const tree = compiled.pages.find(page => page.id === "voice")!;
      const memory = [...nodes(tree.root)].find(node => node.t === "Switch" && node.p?.label && "lit" in node.p.label && node.p.label.lit === "Remembers when asked");
      assert.ok(memory?.p?.when && "data" in memory.p.when);
      assert.deepEqual(memory.p.when.path, ["shows_memory"]);
      const before = state(rig);
      refused(await call(rig, "owner", "method", "forget", { member: IDS.bo }), CHARACTER);
      for (const key of ["memory", "textReplies", "form"]) refused(await call(rig, "owner", "method", "settings", { key, on: false, voice_idle_leave: 0, server_notes: "" }), "That setting belongs to the character here.");
      assert.equal(state(rig), before);
      for (const what of ["notes", "all"] as const) answered(await call(rig, "owner", "method", "forget", { what }));
      assert.equal(rig.query("select * from character_notes where guild_id = ? and user_id = ?", GUILD, IDS.bo).length, 1);
    });

    test("with ai-character, the quiet-call time keeps a form of its own: shown on its own, saved alone, and the server's notes stay the character's", options, async () => {
      const { rig, files } = await seeded(["voice", "character"]);
      const overview = answered(await call(rig, "owner", "data", "overview"));
      assert.deepEqual([overview.shows_form, overview.shows_idle_form], [false, true]);
      const plain = answered(await call((await seeded()).rig, "owner", "data", "overview"));
      assert.deepEqual([plain.shows_form, plain.shows_idle_form], [true, false]);
      const tree = compilePages(files, rig.version.manifest).pages.find(page => page.id === "voice")!;
      const idleFields = [...nodes(tree.root)].filter(node => node.t === "Field" && node.p?.name && "lit" in node.p.name && node.p.name.lit === "voice_idle_leave");
      assert.deepEqual(idleFields.length, 2, "one in the full form, one in the form of its own");
      const gates = [...nodes(tree.root)].filter(node => node.t === "Section" && node.p?.when && "data" in node.p.when).map(node => (node.p!.when as unknown as { path: string[] }).path[0]);
      assert.ok(gates.includes("shows_form") && gates.includes("shows_idle_form"));
      assert.match(answered(await call(rig, "owner", "method", "settings", { key: "idle", voice_idle_leave: 5 * 60_000 })).done, /quiet-call time/);
      assert.equal(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'voice'", GUILD).map(row => JSON.parse(row.value).idleLeave)[0], 5 * 60_000);
      // The notes stay the character's: sending them is refused, and the quiet time stays as saved.
      const saved = state(rig);
      refused(await call(rig, "owner", "method", "settings", { key: "form", voice_idle_leave: 0, server_notes: "x" }), "That setting belongs to the character here.");
      assert.equal(state(rig), saved);
    });
  });
}
