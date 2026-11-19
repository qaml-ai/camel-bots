// Counting's page permissions in both storage modes. Reads trust camel's rights; every method asks Discord fresh.
// A channel picker must also check View Channel and Send Messages, and never acts on another server's channels.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo } from "../src/types.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type PagePerson, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 240_000 };
const A = IDS.guildA, B = IDS.guildB;
const host = RecordingDiscordHost.prototype, realPermissions = host.memberPermissions, realChannels = host.listChannels;
// Supply only the recording host's missing channel inventory. Guild permissions still use its own calculation,
// with rig.inServer overriding the named person's permissions exactly as PAGE_PEOPLE does in moderation's tests.
host.memberPermissions = function (guild, user, _channel) { return realPermissions.call(this, guild, user, null); };
host.listChannels = async function (guild) {
  return (guild === B ? [IDS.otherGeneral] : [IDS.general, IDS.levels, IDS.lounge]).map((id, position) => ({
    id, guild, name: "counting", type: id === IDS.lounge ? "voice" : "text", topic: null, category: null, slowmode: 0,
    nsfw: false, position, overwrites: [],
  } as ChannelInfo));
};
test.after(() => { host.memberPermissions = realPermissions; host.listChannels = realChannels; pool.close(); });

const READS: Array<[string, Record<string, unknown>]> = [["overview", {}], ["people", {}], ["people", { order: "mistakes", q: "Only A" }]];
const ACTS: Array<[string, Record<string, unknown>]> = [
  ["set", { number: 123 }], ["rule", { rule: "turns", on: false }], ["rule", { rule: "resets", on: false }],
  ["rule", { rule: "saves", on: false }], ["rule", { rule: "react", on: false }],
  ["channel", { counting_channel: IDS.levels }], ["channel", { off: true }],
];
const WORDS = {
  manage: "You need Manage Server in this server to do that.",
  notIn: "Only people in Guild A can use this.",
  cantCheck: "The bot can't check your permissions in this server.",
  channel: "You can't send messages in that channel, so you can't make the bot count there.",
  permissionRead: "Couldn't check your permissions there. Try again.",
  invalid: "Pick a text channel in this server.",
};
function answered(run: Run): any {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);
  return run.outcome.result;
}
function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
  assert.doesNotMatch(words, /<@|<#|<t:|<\/|\d{15,}/);
}
function gated(run: Run, words: string, calls = ["memberPermissions"]) {
  refused(run, words);
  assert.deepEqual(run.sql, []);
  assert.deepEqual(run.calls.map(call => call.method), calls);
}
const ask = (rig: TemplateRig, who: PagePerson, op: "data" | "method", short: string, args: Record<string, unknown> = {}) => rig.pageAs(who, op, `counting_${short}`, args);
const TABLES = [["counting_channels", "guild_id", "channel_id"], ["counting_members", "guild_id", "user_id"],
  ["core_settings", "guild", "module"], ["core_problems", "guild", "module, purpose"], ["core_timers", "guild", "module, kind, key"]] as const;
const state = (rig: TemplateRig, guild: string) => TABLES.map(([table, column, order]) => rig.queryIn(guild, `select * from ${table} where ${column} = ? order by ${order}`, guild));

for (const storage of ["bot", "server"] as const) describe(`counting page permissions: ${storage} storage`, () => {
  async function seeded() {
    const { files, modules } = await assembleTemplate(["counting"]);
    files["bot.ts"] = botTs(modules, true, storage);
    const rig = await TemplateRig.start(files, pool);
    for (const [guild, channel, current, name] of [[A, IDS.general, 41, "Only A"], [B, IDS.otherGeneral, 7, "Only B"]] as const) {
      const panel = await rig.command("settings", {}, { guild, channel });
      answered(panel);
      answered(await rig.click("core:s:set:counting:channel", { guild, channel, messageId: rig.lastMessageId(panel), values: [channel] }));
      rig.execIn(guild, "update counting_channels set current = ?, best = ?, last_name = ?, last_user_id = ?, last_at = ? where guild_id = ?", current, current, name, IDS.ada, Date.now(), guild);
      // The same member ID in both servers, with different counts and names.
      rig.execIn(guild, "insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, 1)", guild, IDS.ada, name, current);
    }
    if (storage === "server") {
      // Keep guild filters even with separate databases: deliberately misplaced rows must not be counted or read.
      rig.execIn(B, "insert into counting_members (guild_id, user_id, name, counts) values (?, ?, 'Only A misplaced', 999)", A, IDS.bo);
      rig.execIn(A, "insert into counting_members (guild_id, user_id, name, counts) values (?, ?, 'Only B misplaced', 999)", B, IDS.bo);
    }
    return rig;
  }

  test("the owner reads both handlers and uses every method, with a fresh permission read on every press", options, async () => {
    const rig = await seeded();
    try {
      for (const [short, args] of READS) {
        const run = await ask(rig, "owner", "data", short, args);
        answered(run);
        assert.deepEqual([run.calls, run.actions], [[], []]);
      }
      const other = state(rig, B);
      for (const [short, args] of ACTS) {
        const run = await ask(rig, "owner", "method", short, args);
        assert.match(answered(run).done, /\.$/);
        assert.deepEqual(run.calls[0], { method: "memberPermissions", args: [A, PAGE_PEOPLE.owner.user.id, null] });
        assert.deepEqual(state(rig, B), other);
      }
    } finally { rig.close(); }
  });

  test("Manage Server alone reads and changes counts and rules, but cannot make the bot post in a channel they cannot see or send in", options, async () => {
    const rig = await seeded();
    try {
      for (const [short, args] of READS) {
        const run = await ask(rig, "manager", "data", short, args);
        answered(run);
        assert.deepEqual(run.calls, []);
      }
      for (const [short, args] of ACTS.filter(([short]) => short !== "channel")) answered(await ask(rig, "manager", "method", short, args));
      for (const held of [["manageServer"], ["manageServer", "view"], ["manageServer", "send"]] as const) {
        rig.inServer.set(`${A}:${IDS.bo}`, held);
        const before = state(rig, A);
        const run = await ask(rig, "manager", "method", "channel", { counting_channel: IDS.levels });
        refused(run, WORDS.channel);
        // The channel is checked to be this server's (core.checkSettingIn: one listing) before the caller's rights there are read.
        assert.deepEqual(run.calls.map(call => [call.method, ...call.args]), [
          ["memberPermissions", A, IDS.bo, null], ["listChannels", A], ["memberPermissions", A, IDS.bo, IDS.levels],
        ]);
        assert.deepEqual(state(rig, A), before, "neither the channel nor a count was saved");
      }
      // Another server's channel, a channel nobody lists and a voice channel are refused with core's words, before any
      // permission read about the channel, even when the caller could see and send everywhere.
      rig.inServer.set(`${A}:${IDS.bo}`, ["manageServer", "view", "send"]);
      for (const other of [IDS.otherGeneral, "200000000000000077", IDS.lounge]) {
        const before = state(rig, A);
        const run = await ask(rig, "manager", "method", "channel", { counting_channel: other });
        assert.equal(run.outcome.ok, false);
        assert.equal(run.outcome.reason, "refused", run.outcome.error);
        assert.match(String(run.outcome.error), /takes a channel of this server/);
        assert.deepEqual(run.actions, []);
        // Only the gate's read and the server's listing (an unlisted id may also be looked up alone, as a thread): never the caller's rights there.
        assert.deepEqual(run.calls.filter(call => call.method === "memberPermissions").map(call => call.args), [[A, IDS.bo, null]]);
        assert.ok(run.calls.every(call => ["memberPermissions", "listChannels", "getChannel"].includes(call.method)));
        assert.deepEqual(state(rig, A), before, "nothing was saved");
      }
      const allowed = await ask(rig, "manager", "method", "channel", { counting_channel: IDS.levels });
      assert.equal(answered(allowed).done, "Counting is on. The bot posted how it works in the channel.");
      assert.equal(allowed.actions.filter(action => action.type === "send").length, 1);
      assert.equal(answered(await ask(rig, "manager", "method", "channel", { off: true })).done, "Counting is off.");
    } finally { rig.close(); }
  });

  for (const person of ["staff", "member"] as const) test(`${person}: camel turns every read and method away before code runs`, options, async () => {
    const rig = await seeded();
    try {
      const before = state(rig, A);
      for (const [op, list] of [["data", READS], ["method", ACTS]] as const) for (const [short, args] of list) {
        const run = await ask(rig, person, op, short, args);
        assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", `This page ${op} is for server managers only`]);
        assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
      }
      assert.deepEqual(state(rig, A), before);
      // Bot ownership cannot substitute for Manage Server; this time the fresh Discord gate must refuse them.
      for (const [short, args] of ACTS) gated(await rig.pageAs(person, "method", `counting_${short}`, args, { rights: "owner" }), WORDS.manage,
        person === "member" ? ["memberPermissions", "fetchMember"] : ["memberPermissions"]);
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });

  test("an editor outside the server may read, but every method refuses before SQL and never posts", options, async () => {
    const rig = await seeded();
    try {
      const before = state(rig, A);
      for (const [short, args] of READS) {
        const run = await ask(rig, "editor", "data", short, args);
        answered(run);
        assert.deepEqual(run.calls, []);
      }
      for (const [short, args] of ACTS) gated(await ask(rig, "editor", "method", short, args), WORDS.notIn);
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });

  test("a manager's kept rights still allow reads after Manage Server is removed, but every method checks again", options, async () => {
    const rig = await seeded();
    try {
      answered(await ask(rig, "manager", "method", "set", { number: 42 }));
      rig.inServer.set(`${A}:${IDS.bo}`, ["view", "send"]);
      const before = state(rig, A);
      for (const [short, args] of READS) {
        const run = await ask(rig, "manager", "data", short, args);
        answered(run);
        assert.deepEqual(run.calls, []);
      }
      for (const [short, args] of ACTS) gated(await ask(rig, "manager", "method", short, args), WORDS.manage);
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });

  test("a search is cut to 100 characters and a row's place is its real rank", options, async () => {
    const rig = await seeded();
    try {
      for (const [id, name, counts] of [["310000000000000001", "Zed", 9], ["310000000000000002", "Bob A", 5], ["310000000000000003", "Bob B", 3]] as const)
        rig.execIn(A, "insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, 0)", A, id, name, counts);
      const found = answered(await ask(rig, "owner", "data", "people", { q: "Bob" }));
      assert.deepEqual(found.rows.map((row: any) => [row.name, row.place]), [["Bob A", 3], ["Bob B", 4]]);
      // A counter whose name matches the first 100 characters of a longer search, and not the whole search.
      const longName = "Zoe" + "x".repeat(97) + "z";
      rig.execIn(A, "insert into counting_members (guild_id, user_id, name, counts, mistakes) values (?, ?, ?, ?, 0)", A, "310000000000000004", longName, 1);
      const cut = answered(await ask(rig, "owner", "data", "people", { q: "Zoe" + "x".repeat(97) + "y".repeat(50) }));
      assert.equal(cut.total, 1, "the first 100 characters are searched");
      assert.equal(cut.rows[0].user_id, "310000000000000004");
      const long = answered(await ask(rig, "owner", "data", "people", { q: "x".repeat(5000) }));
      assert.equal(long.total, 0);
    } finally { rig.close(); }
  });

  test("the second server reads only its own numbers, even with the first server's names and IDs; its methods cannot change A", options, async () => {
    const rig = await seeded();
    try {
      const before = state(rig, A);
      const overview = answered(await ask(rig, "otherServer", "data", "overview"));
      assert.deepEqual([overview.channel, overview.current, overview.best, overview.people], [IDS.otherGeneral, 7, 7, 1]);
      assert.doesNotMatch(JSON.stringify(overview), /Only A/);
      const people = answered(await ask(rig, "otherServer", "data", "people"));
      assert.deepEqual(people.rows.map((row: any) => [row.user_id, row.name, row.counts, row.mistakes]), [[IDS.ada, "Only B", 7, 1]]);
      assert.equal(people.total, 1);
      for (const q of ["Only A", IDS.ada, IDS.general]) assert.deepEqual(answered(await ask(rig, "otherServer", "data", "people", { q })), { rows: [], total: 0 });
      assert.deepEqual(answered(await ask(rig, "owner", "data", "people", { q: "Only B" })), { rows: [], total: 0 });
      // A hand-made call (no picker) with the first server's channel is refused by core.checkSettingIn, for either
      // server, with nothing saved and nothing sent.
      const beforeB = state(rig, B);
      for (const [who, foreign] of [["otherServer", IDS.general], ["owner", IDS.otherGeneral]] as const) {
        const run = await ask(rig, who, "method", "channel", { counting_channel: foreign });
        assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "refused"], `${who}: ${foreign}`);
        assert.match(String(run.outcome.error), /^Counting channel takes a channel of this server/);
        assert.deepEqual(run.actions, []);
        assert.deepEqual(state(rig, A), before);
        assert.deepEqual(state(rig, B), beforeB);
      }
      for (const [short, args] of ACTS.filter(([short]) => short !== "channel")) {
        answered(await ask(rig, "otherServer", "method", short, args));
        assert.deepEqual(state(rig, A), before, `${short} belongs to B`);
      }
      assert.equal(rig.queryIn<{ current: number }>(B, "select current from counting_channels where guild_id = ?", B)[0]?.current, 123);
      answered(await ask(rig, "otherServer", "method", "channel", { off: true }));
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });

  test("a failed permission read cannot post or save; consent failures at the gate and channel read failures have their own words", options, async () => {
    const rig = await seeded();
    try {
      const before = state(rig, A);
      rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed Counting bot to manage roles. Its link is off.");
      for (const [short, args] of ACTS) gated(await ask(rig, "manager", "method", short, args), WORDS.cantCheck);
      for (const [short, args] of READS) {
        const run = await ask(rig, "manager", "data", short, args);
        answered(run);
        assert.deepEqual(run.calls, [], "a read needs no Discord lookup");
      }
      rig.refusals.set(`memberPermissions:${IDS.bo}`, "Discord is unavailable");
      for (const [short, args] of ACTS) {
        const run = await ask(rig, "manager", "method", short, args);
        assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "code"]);
        assert.match(run.outcome.error ?? "", /Discord is unavailable/);
        assert.deepEqual([run.sql, run.actions], [[], []]);
      }
      rig.refusals.clear();
      rig.inServer.set(`${A}:${IDS.bo}`, ["manageServer", "view", "send"]);
      rig.refusals.set(`memberPermissions:${IDS.levels}`, "Missing Access");
      const run = await ask(rig, "manager", "method", "channel", { counting_channel: IDS.levels });
      refused(run, WORDS.permissionRead);
      assert.equal(run.calls.filter(call => call.method === "memberPermissions").length, 2, "guild check passed; the channel check failed");
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });

  test("every handler needs Manage Server and accepts no caller or server identity from page arguments", options, async () => {
    const rig = await seeded();
    try {
      const ui = rig.version.manifest.ui!;
      assert.deepEqual(Object.keys(ui.data).sort(), ["counting_overview", "counting_people"]);
      assert.deepEqual(Object.keys(ui.methods).sort(), ["counting_channel", "counting_rule", "counting_set"]);
      const fields: Record<string, string[]> = {
        counting_overview: [], counting_people: ["limit", "order", "page", "q"],
        counting_channel: ["counting_channel", "off"], counting_rule: ["on", "rule"], counting_set: ["number"],
      };
      for (const [name, spec] of Object.entries({ ...ui.data, ...ui.methods })) {
        assert.equal(spec.access, "guildAdmin", name);
        assert.equal(spec.input.type, "object");
        if (spec.input.type === "object") {
          assert.deepEqual(Object.keys(spec.input.properties ?? {}).sort(), fields[name]);
          assert.equal(spec.input.additionalProperties, false);
        }
      }
      const before = state(rig, A);
      for (const [op, list] of [["data", READS], ["method", ACTS]] as const) for (const [short, args] of list) {
        for (const extra of [{ guild: B }, { guild_id: B }, { user: IDS.ada }, { user_id: IDS.ada }, { rights: "owner" }]) {
          const run = await ask(rig, "owner", op, short, { ...args, ...extra });
          assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "request"]);
          assert.match(run.outcome.error ?? "", /no such field/);
          assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
        }
      }
      assert.deepEqual(state(rig, A), before);
    } finally { rig.close(); }
  });
});
