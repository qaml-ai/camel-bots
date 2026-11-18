// Page access is camel's decision for reads, and Discord's permission read for every method. The caller's server
// supplies every scope: a Twitch login can be shared by two servers without sharing their settings or history.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBotClean } from "./template-harness.ts";
import { logPrefix } from "../templates/lib/streams/history.ts";
import { dashboardUi } from "../templates/lib/streams/dashboard.ts";
import {
  addRow, ALERTS, call, DATA, DAY, FakeFeeds, FakeTwitch, IDS, kv, logEntry, logs, MEMBERS, ok, OTHER_ALERTS, OTHER_MEMBERS,
  OTHER_PING, PAGE, PAGE_PEOPLE, pageBot, PING, pool, read, refused, rows, seedServer, sends, setStreams, skip,
  streamsSettings, TemplateRig, type Args, type Run,
} from "./templates-streams-page-rig.ts";

const options = { skip, timeout: 300_000 }, opened: TemplateRig[] = [];
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });
const METHODS: Array<[string, Args]> = [["add", { links: "new_stream" }], ["edit", { id: "twitch:sam_plays", message: "{name} is live" }],
  ["remove", { id: "twitch:kimcooks" }], ["run", { action: "test" }], ["settings", { part: "members", memberAdds: false }]];
const ALL: Array<["data" | "method", string, Args]> = [...DATA.map(([name, args]) => ["data", name, args] as ["data", string, Args]),
  ...METHODS.map(([name, args]) => ["method", name, args] as ["method", string, Args])];
function said(run: Run, words: string) {
  assert.equal(run.outcome.ok, false); assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words); assert.deepEqual(run.actions, []);
}
function gated(run: Run, words: string, reads = ["memberPermissions"]) {
  said(run, words); assert.deepEqual(run.sql, []); assert.deepEqual(run.calls.map(call => call.method), reads);
}
function turnedAway(run: Run, pattern: RegExp) {
  assert.equal(run.outcome.ok, false); assert.equal(run.outcome.reason, "request", run.outcome.error);
  assert.match(run.outcome.error ?? "", pattern); assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
}
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}
const touches = (run: Run, marks: readonly string[]) => strings(run.calls.map(call => call.args)).filter(arg => marks.includes(arg));
function stateOf(rig: TemplateRig, guild: string = IDS.guildA) {
  return JSON.stringify({ rows: rows(rig, guild), settings: streamsSettings(rig, guild),
    kv: rig.queryIn(null, "select key, value from kv where key like ? or key in (?, ?) or key like 'streams:yt:%' order by key", `${logPrefix(guild)}%`, `streams:join:${guild}`, `streams:tested:${guild}`),
    core: [guild, null].map(store => ({ settings: rig.queryIn(store, "select * from core_settings where guild = ? order by module", guild),
      problems: rig.queryIn(store, "select * from core_problems where guild = ? order by module, purpose", guild) })) });
}

for (const storage of ["bot", "server"] as const) describe(`streams page permissions with ${storage} storage`, () => {
  const start = async () => { const bot = await pageBot(storage); opened.push(bot.rig); return bot; };

  test("the owner and manager can read every handler and run every method, with a fresh Discord permission check for each action", options, async () => {
    for (const who of ["owner", "manager"] as const) {
      const { rig, twitch } = await start(); await seedServer(rig);
      rig.execIn(null, "delete from streams_channels where guild_id = ? and key = 'sage_stories'", IDS.guildA);
      twitch.know("new_stream", { name: "New Stream" });
      for (const [name, args] of DATA) { await read(rig, name, args, who); assert.deepEqual(rig.runs.at(-1)!.calls, []); }
      for (const [name, args] of METHODS) {
        const result = await call(rig, name, args, who); assert.ok(result.done);
        const run = rig.runs.at(-1)!;
        assert.equal(run.calls.filter(call => call.method === "memberPermissions").length, 1, name);
        assert.ok(run.sql.length > 0, `${name} reached the module after admission`);
      }
      assert.equal(await refused(rig, "run", { action: "make_role" }, who), PAGE.roleThere("Moderator"));
    }
  });

  test("staff without Manage Server and ordinary members reach no bot code, while an editor outside the server can only read", options, async () => {
    const { rig } = await start(); await seedServer(rig);
    for (const who of ["staff", "member"] as const) for (const [op, name, args] of ALL) {
      const before = stateOf(rig);
      turnedAway(await rig.pageAs(who, op, `streams_${name}`, args), /^This page (data|method) is for server managers only$/);
      assert.equal(stateOf(rig), before);
    }
    for (const [name, args] of DATA) await read(rig, name, args, "editor");
    for (const [name, args] of METHODS) {
      const before = stateOf(rig);
      gated(await rig.pageAs("editor", "method", `streams_${name}`, args), "Only people in Guild A can use this.");
      assert.equal(stateOf(rig), before);
    }
  });

  test("a refused permission read gives every method the same plain consent explanation before any SQL", options, async () => {
    const { rig } = await start(); await seedServer(rig);
    rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed the bot to check member permissions.");
    for (const [name, args] of METHODS) gated(await rig.pageAs("manager", "method", `streams_${name}`, args), "The bot can't check your permissions in this server.");
  });

  test("every handler needs exactly Manage Server and no input can choose its server or person", options, async () => {
    const { rig } = await start(), ui = rig.version.manifest.ui!;
    for (const group of [dashboardUi.data!, dashboardUi.methods!]) for (const entry of Object.values(group)) assert.deepEqual(entry.needs, ["manageServer"]);
    for (const group of [ui.data, ui.methods]) for (const [name, handler] of Object.entries(group)) {
      assert.equal(handler.access, "guildAdmin", name);
      const input = handler.input as { properties: Record<string, unknown>; additionalProperties: boolean };
      assert.equal(input.additionalProperties, false);
      for (const forbidden of ["guild", "guild_id", "server", "server_id", "person", "user", "user_id"]) assert.equal(input.properties[forbidden], undefined, name);
    }
    for (const [op, name, args] of ALL) for (const identity of [{ guild: IDS.guildB }, { user: IDS.cy }]) {
      turnedAway(await rig.pageAs("owner", op, `streams_${name}`, { ...args, ...identity }), /argument|input|property|field|unexpected|allowed/i);
    }
  });

  test("the same Twitch login has separate alerts, history, problems and settings in two servers, and a live event posts to both", options, async () => {
    const { rig, twitch } = await start(), now = Date.now();
    const a = await seedServer(rig, IDS.guildA, { now, namePrefix: "Guild A " });
    await seedServer(rig, IDS.guildB, { now: now - DAY / 2, namePrefix: "Guild B ", channel: OTHER_ALERTS, memberChannel: OTHER_MEMBERS, pingRole: OTHER_PING });
    setStreams(rig, { liveMessage: "A {ping} {name}", memberAdds: false }, IDS.guildA);
    setStreams(rig, { liveMessage: "B {ping} {name}", memberAdds: false }, IDS.guildB);
    await logEntry(rig, IDS.guildB, { at: now - 1_000, kind: "failed", platform: "twitch", key: "nova_speedruns", name: "Guild B Nova Speedruns", why: "no_access", channel: OTHER_ALERTS });
    for (const [guild, channel, error] of [[IDS.guildA, ALERTS, "Missing Permissions"], [IDS.guildB, OTHER_ALERTS, "Missing Access"]] as const) {
      rig.refuse.set(channel, error); ok(await rig.click("streams:test", { guild })); rig.refuse.clear();
    }
    const aMarks = [ALERTS, MEMBERS, PING, "A {ping} {name}", ...logs(rig).flatMap(entry => [entry.id, ...(entry.alert ? [entry.alert] : [])])];
    const bMarks = [OTHER_ALERTS, OTHER_MEMBERS, OTHER_PING, "B {ping} {name}", ...logs(rig, IDS.guildB).flatMap(entry => [entry.id, ...(entry.alert ? [entry.alert] : [])])];
    // The two real problems have different failure kinds, so each notice can be attributed to its server.
    for (const [who, forbidden, prefix, otherProblem] of [["owner", bMarks, "Guild B ", PAGE.postProblem("test", "no_access", "", { test: true, pick: "alerts" })],
      ["otherServer", aMarks, "Guild A ", PAGE.postProblem("test", "no_permission", "", { test: true, pick: "alerts" })]] as const) {
      for (const [name, args] of [...DATA, ["preview", { id: a.ids.sam }], ["channels", { scope: "server", limit: 50 }],
        ["channels", { scope: "members", limit: 50 }], ["history", { limit: 50 }]] as Array<[string, Args]>) {
        const result = await read(rig, name, args, who), json = JSON.stringify(result);
        for (const marker of forbidden) assert.ok(!json.includes(marker), `${who} ${name} leaked ${marker}`);
        assert.ok(!json.includes(`\"${prefix}`), `${who} ${name} leaked the other server's names`);
        assert.ok(!json.includes(otherProblem));
      }
      const overview = await read(rig, "overview", {}, who);
      assert.equal(overview.settings.channel, who === "owner" ? ALERTS : OTHER_ALERTS);
      assert.ok((overview.notices as Array<{ line: string }>).some(notice => notice.line === PAGE.postProblem("test", who === "owner" ? "no_permission" : "no_access", "", { test: true, pick: "alerts" })));
    }
    rig.execIn(null, "update streams_channels set live = 0, alert_id = null, alert_channel = null, ended_at = null, last_ping_at = null where key = 'sam_plays'");
    twitch.know("sam_plays", { name: "Sam Plays" }).goLive("sam_plays", { title: "Both servers" });
    const beforeA = new Set(logs(rig).map(entry => entry.id)), beforeB = new Set(logs(rig, IDS.guildB).map(entry => entry.id));
    const live = ok(await rig.twitch("online", "sam_plays", { name: "Sam Plays", title: "Both servers" }));
    assert.deepEqual(sends(live).map(post => post.channel), [ALERTS, OTHER_ALERTS]);
    const aNew = logs(rig).filter(entry => !beforeA.has(entry.id)), bNew = logs(rig, IDS.guildB).filter(entry => !beforeB.has(entry.id));
    assert.equal(aNew.length, 1); assert.equal(bNew.length, 1);
    assert.deepEqual([aNew[0]!.kind, aNew[0]!.channel, bNew[0]!.kind, bNew[0]!.channel], ["live", ALERTS, "live", OTHER_ALERTS]);
    for (const [who, post, foreign] of [["owner", aNew[0]!, bNew[0]!], ["otherServer", bNew[0]!, aNew[0]!]] as const) {
      const history = await read(rig, "history", {}, who);
      assert.equal(history.rows[0].alert_id, post.alert);
      assert.ok(!JSON.stringify(history).includes(foreign.alert!));
    }
  });

  test("a test in B leaves A's failed alerts alone", options, async () => {
    const { rig } = await start();
    await seedServer(rig);
    await seedServer(rig, IDS.guildB, { channel: OTHER_ALERTS, memberChannel: OTHER_MEMBERS, pingRole: OTHER_PING });
    const before = await read(rig, "overview");
    const key = (guild: string) => `streams:tested:${guild}`;
    assert.equal(kv(rig, key(IDS.guildA)), undefined);
    await call(rig, "run", { action: "test" }, "otherServer");
    assert.deepEqual(Object.keys(kv<Record<string, number>>(rig, key(IDS.guildB))!).sort(), [OTHER_ALERTS, OTHER_MEMBERS]);
    assert.equal(kv(rig, key(IDS.guildA)), undefined);
    const after = await read(rig, "overview");
    assert.deepEqual([after.notices, after.own_trouble], [before.notices, 5]);
    assert.equal((await read(rig, "overview", {}, "otherServer")).own_trouble, 3);
  });

  test("grouped notices name only this server's channels", options, async () => {
    const { rig } = await start();
    await seedServer(rig, IDS.guildA, { namePrefix: "A " });
    await seedServer(rig, IDS.guildB, { namePrefix: "B ", channel: OTHER_ALERTS, memberChannel: OTHER_MEMBERS, pingRole: OTHER_PING });
    for (const [who, prefix, channel] of [["owner", "A", ALERTS], ["otherServer", "B", OTHER_ALERTS]] as const) {
      const overview = await read(rig, "overview", {}, who);
      assert.deepEqual(overview.notices.filter((line: { can_test?: boolean }) => line.can_test), [{
        id: `failed:${channel}:no_permission`, channel_id: channel, can_test: true,
        line: PAGE.failed([`${prefix} Ari After Hours`, `${prefix} Nova Speedruns`], 0, "no_permission", { test: true, pick: "alerts" }),
      }]);
      assert.equal(overview.trouble, 4);
    }
  });

  test("Flo cannot reach A-only ids or supply A's scope, and a shared login changes only the row in Flo's own server", options, async () => {
    const { rig } = await start(); await seedServer(rig); await seedServer(rig, IDS.guildB, { namePrefix: "B ", channel: OTHER_ALERTS, pingRole: OTHER_PING });
    addRow(rig, { platform: "twitch", key: "only_in_a", name: "Only in A" });
    const before = stateOf(rig), id = "twitch:only_in_a";
    for (const name of ["edit", "remove"]) {
      assert.equal(await refused(rig, name, { id }, "otherServer"), PAGE.notListed);
      assert.deepEqual(rig.runs.at(-1)!.actions, []);
      assert.deepEqual(touches(rig.runs.at(-1)!, [IDS.guildA, ALERTS, PING]), []);
    }
    assert.deepEqual(await read(rig, "preview", { id }, "otherServer"), { found: false });
    // add, run and settings have no row id. Their closed schema rejects an injected one before bot code.
    for (const [name, args] of METHODS.filter(([name]) => ["add", "run", "settings"].includes(name))) {
      turnedAway(await rig.pageAs("otherServer", "method", `streams_${name}`, { ...args, id }), /argument|input|property|field|unexpected|allowed/i);
    }
    assert.equal(stateOf(rig), before);
    await call(rig, "edit", { id: "twitch:sam_plays", message: "Only B's next alert" }, "otherServer");
    await call(rig, "remove", { id: "twitch:sam_plays" }, "otherServer");
    assert.equal(stateOf(rig), before, "identical login ids are resolved within the caller's server");
    assert.deepEqual(touches(rig.runs.at(-1)!, [IDS.guildA, ALERTS, PING]), []);
  });

  test("impossible filters, paging, searches and ids are rejected without changes or crashes", options, async () => {
    const { rig } = await start(); await seedServer(rig);
    const invalid: Array<["data" | "method", string, Args]> = [
      ["data", "channels", { scope: "server", show: "unknown" }], ["data", "channels", { scope: "members", show: "twitch" }],
      ["data", "channels", { scope: "server", page: 1.5 }], ["data", "history", { page: 0 }], ["data", "history", { page: 1_001 }],
      ["data", "history", { limit: 100_000 }], ["data", "channels", { scope: "server", q: 7 }], ["data", "history", { q: "x".repeat(101) }],
      ["data", "history", { show: "shorts" }], ["method", "edit", { id: "not-an-id" }], ["method", "remove", { id: "twitch:../sam" }],
      ["method", "remove", { id: "youtube:invalid" }], ["method", "run", { action: "delete_everything" }], ["method", "settings", { part: "elsewhere" }],
    ];
    for (const [op, name, args] of invalid) {
      const before = stateOf(rig), run = await rig.pageAs("owner", op, `streams_${name}`, args);
      assert.equal(run.outcome.ok, false, `${name} ${JSON.stringify(args)}`);
      assert.ok(["request", "refused"].includes(run.outcome.reason!), run.outcome.error);
      if (run.outcome.reason === "request") assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
      else { assert.ok([PAGE.reload, PAGE.notListed].includes(run.outcome.error!)); assert.deepEqual(run.actions, []); }
      assert.equal(stateOf(rig), before);
    }
    for (const id of ["wrong", "twitch:../sam", "youtube:invalid"]) assert.deepEqual(await read(rig, "preview", { id }), { found: false });
  });
});

test("with Notify me disabled the page needs no role capability, and managers can read everything and add a ping without listing roles", options, async () => {
  const { files, modules } = await assembleTemplate(["streams"]), before = files["lib/streams/config.ts"]!;
  files["lib/streams/config.ts"] = before.replace("export const NOTIFY_ME = true;", "export const NOTIFY_ME = false;");
  assert.notEqual(files["lib/streams/config.ts"], before); assert.ok(files["lib/streams/config.ts"]!.includes("export const NOTIFY_ME = false;"));
  files["bot.ts"] = botTs(modules, true, "server");
  const checked = await checkBotClean(files, { pool }); assert.deepEqual(checked.problems, []);
  assert.equal(checked.manifest!.roles, undefined); assert.equal(checked.manifest!.moderation, undefined);
  const rig = await TemplateRig.start(files, pool); opened.push(rig);
  const twitch = new FakeTwitch(); rig.twitchApi = twitch; rig.feedsApi = new FakeFeeds(); ok(await rig.command("help"));
  await seedServer(rig); rig.execIn(null, "delete from streams_channels where guild_id = ? and key = 'sage_stories'", IDS.guildA);
  for (const [name, args] of DATA) { await read(rig, name, args, "manager"); assert.ok(!rig.runs.at(-1)!.calls.some(call => call.method === "listRoles")); }
  twitch.know("new_stream", { name: "New Stream" });
  await call(rig, "add", { links: "new_stream", streams_ping: PING }, "manager");
  assert.ok(!rig.runs.at(-1)!.calls.some(call => call.method === "listRoles"));
  assert.equal(rows(rig).find(row => row.key === "new_stream")!.ping_role, PING);
  assert.equal(await refused(rig, "run", { action: "make_role" }, "manager"), PAGE.noMakeRole);
  const overview = await read(rig, "overview", {}, "manager"); assert.equal(overview.can_make_role, false); assert.equal(overview.role_line, undefined);
  assert.ok(PAGE_PEOPLE.manager.holds.includes("manageServer"));
});
