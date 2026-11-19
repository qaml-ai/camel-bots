// Voice page methods against the commands and /settings buttons on twin rigs. Compare kept rows and external
// effects, not just success words. Every page response also passes the privacy and plain-words sweep.
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { BOT, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => { mock.restoreAll(); pool.close(); });
const GUILD = IDS.guildA, MINUTE = 60_000, SELF = "300000000000000007";
const PRIVATE = ["amethystPrivateNote", "vermilionPrivateLine", "SelfTuneOutCanary"];
const RELOAD = "That choice couldn't be used. Reload the page and try again.";
type Args = Record<string, unknown>;
const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
// Supply valid fixture channels; the harness's channel inventory is empty. Server checks still use the real host.
mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string) {
  return permissions.call(this, guild, user, null);
});

// A page call's host lists none of the rig's channels, so core.checkSettingIn would refuse them: list the text ones used.
mock.method(host, "listChannels", async function (guild: string | null) {
  const server = String(guild ?? GUILD);
  return server !== GUILD ? [] : [IDS.general, IDS.levels, IDS.spam].map((id, position) => ({ id, guild: server, name: `c${position}`, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
});

// The preview host names everyone "user <id>". A page method asks Discord for the member's name where the command is
// handed it, so give the host the people's real names, as Discord does.
const fetched = host.fetchMember, NAMES: Record<string, string> = { [IDS.ada]: "Ada", [IDS.bo]: "Bo", [IDS.cy]: "Cy" };
mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, user: string) {
  const member = await fetched.call(this, guild, user);
  return NAMES[user] ? { ...member, name: NAMES[user] } : member;
});

function words(value: unknown, key = "") {
  if (typeof value === "string") {
    // These are typed values for links/pictures and row identity, not prose shown on the page.
    if (["id", "user_id", "call_channel", "avatar"].includes(key)) return;
    assert.doesNotMatch(value, /<@|<#|<@&|<t:|<\/|\d{15,}/, `${key}: Discord markup or a bare id`);
    for (const sentence of value.trim().split(/(?<=[.!?])\s+/).filter(Boolean)) {
      assert.match(sentence, /[\p{L}\p{N}]/u, `${key}: an empty sentence`);
    }
    if (key === "done" || key === "refusal") assert.match(value, /\S.*[.!?]$/, "an answer needs words and a full stop");
  } else if (Array.isArray(value)) value.forEach(item => words(item));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) words(item, key);
}
function checked(run: Run, rig: TemplateRig, op: "data" | "method", name: string): Run {
  const output = run.outcome.ok ? run.outcome.result : run.outcome.error;
  for (const secret of PRIVATE) assert.ok(!JSON.stringify(output).includes(secret), `${name} revealed ${secret}`);
  words(output, run.outcome.ok ? "" : "refusal");
  if (run.outcome.ok) {
    const spec = op === "data" ? rig.version.manifest.ui!.data[`voice_${name}`]! : rig.version.manifest.ui!.methods[`voice_${name}`]!;
    assert.equal(jsonValueProblem(spec.output!, run.outcome.result), null, name);
  }
  assert.deepEqual(run.actions, [], "the page never posts its answer to Discord");
  return run;
}
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`);
const done = (run: Run) => { ok(run); return (run.outcome.result as { done: string }).done; };
function refused(run: Run, expected: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", expected]);
}
const plain = (text: string) => text.replace(/(?:^|\n)-#\s*/g, " ").replace(/\n/g, " ").replace(/\*\*/g, "");
// Wall clocks differ between twins. Keep ids, counts, setting durations and timer kinds; normalize only timestamps.
function steady(value: unknown): unknown {
  if (typeof value === "number" && value > 1e12) return "<time>";
  if (typeof value === "string" && /^[\[{]/.test(value)) { try { return steady(JSON.parse(value)); } catch { /* ordinary text */ } }
  if (Array.isArray(value)) return value.map(steady);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, steady(value)]));
  return value;
}
const TABLES = ["voice_people", "voice_notes", "voice_lines", "voice_summaries", "voice_calls", "voice_chats", "voice_game"];
function state(rig: TemplateRig) {
  return {
    tables: Object.fromEntries(TABLES.map(table => [table, rig.query(`select * from ${table} where guild_id = ? order by 1, 2`, GUILD)])),
    settings: rig.query("select value from core_settings where guild = ? and module = 'voice'", GUILD),
    timers: rig.query("select kind, key, due, data from core_timers where guild = ? and module = 'voice' order by kind, key", GUILD),
    calls: [...rig.calls],
  };
}
const effects = (runs: Run[]) => ({
  voice: runs.flatMap(run => run.voice).filter(call => ["join", "leave", "stop", "say", "prompt"].includes(call.method)),
  sends: runs.flatMap(run => run.calls).filter(call => ["send", "dm", "edit", "deleteMessage"].includes(call.method)),
  resets: runs.flatMap(run => run.logs).filter(line => line.includes("forgot call memory:")),
});

for (const storage of ["bot", "server"] as const) describe(`voice page actions: ${storage} storage`, () => {
  const opened: TemplateRig[] = [];
  test.after(() => { for (const rig of opened) rig.close(); });
  let source: Promise<Record<string, string>> | undefined;
  const files = () => source ??= (async () => {
    const { files, modules } = await assembleTemplate(["voice"]);
    return { ...files, "bot.ts": botTs(modules, true, storage) };
  })();
  async function seed(now: number) {
    const rig = await TemplateRig.start(await files(), pool);
    opened.push(rig);
    ok(await rig.command("help"));
    rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: now - MINUTE });
    rig.inVoice.set(IDS.ada, IDS.lounge);
    ok(await rig.speech("Hello Mochi"));
    rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?)", GUILD, JSON.stringify({ notes: true, notesChannel: IDS.general }));
    for (const [id, name, ignored] of [[IDS.bo, "Bo", 0], [IDS.cy, "Cy", 2], [SELF, PRIVATE[2]!, 1]] as const) {
      rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, ?, ?, ?)", GUILD, id, name, ignored, now - 1000);
    }
    for (const user of [IDS.ada, IDS.bo, IDS.cy]) {
      rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, 1, ?, ?)", GUILD, user, PRIVATE[0]!, now);
      rig.exec("insert into voice_lines (guild_id, at, user_id, started, name, channel_id, text) values (?, ?, ?, ?, 'Speaker', ?, ?)", GUILD, now, user, now - 2 * MINUTE, IDS.lounge, PRIVATE[1]!);
    }
    for (const posted of [0, 1]) rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, sections, posted) values (?, ?, ?, ?, 3, '[\"Public summary.\"]', ?)", GUILD, now - (posted + 2) * MINUTE, IDS.lounge, now, posted);
    rig.exec("insert into voice_game (guild_id, name, channel_id, started_at, scores) values (?, 'Trivia', ?, ?, '{}')", GUILD, IDS.lounge, now);
    for (const channel of [IDS.general, IDS.spam]) rig.exec("insert into voice_chats (guild_id, channel_id, at) values (?, ?, ?)", GUILD, channel, now);
    return rig;
  }
  const method = async (rig: TemplateRig, name: string, args: Args = {}) => checked(await rig.page("method", `voice_${name}`, args), rig, "method", name);
  async function twins(command: (rig: TemplateRig) => Promise<Run | Run[]>, action: (rig: TemplateRig) => Promise<Run>) {
    const now = Date.now(), card = await seed(now), page = await seed(now);
    const commands = await command(card), runs = Array.isArray(commands) ? commands : [commands];
    runs.forEach(ok);
    const acted = await action(page);
    ok(acted);
    assert.deepEqual(steady(state(page)), steady(state(card)), "same rows, settings, timers and live calls");
    assert.deepEqual(steady(effects([acted])), steady(effects(runs)), "same voice operations, sends and conversation resets");
    return { card, page, acted, runs };
  }

  for (const what of ["calls", "notes", "all"] as const) test(`forget ${what} matches /voice forget`, options, async () => {
    const { page, acted, runs } = await twins(rig => rig.command("voice forget", { what }), rig => method(rig, "forget", { what }));
    assert.equal(done(acted), plain(textOf(lastMessage(runs[0]!))));
    assert.equal(page.query("select * from voice_notes").length, what === "calls" ? 3 : 0);
    assert.equal(page.query("select * from voice_lines").length, what === "all" ? 0 : 3);
    assert.equal(page.query("select * from voice_summaries").length, what === "all" ? 0 : 2);
    assert.equal(page.query("select * from voice_game").length, what === "all" ? 0 : 1);
    assert.equal(page.query("select * from voice_chats").length, what === "notes" ? 2 : 0);
    assert.equal(page.calls.has(GUILD), what === "notes");
  });

  test("forget a member matches that member's forget-me, including unposted summaries but keeping others' notes", options, async () => {
    const { page, acted, runs } = await twins(rig => rig.command("voice forget-me", {}, { user: { id: IDS.bo, name: "Bo" } }), rig => method(rig, "forget", { member: IDS.bo }));
    assert.equal(done(acted), plain(textOf(lastMessage(runs[0]!))).replace(/\byou said\b/g, "they said").replace(/\byou asked\b/g, "they asked").replace(/\babout you\b/g, "about them"));
    assert.deepEqual(page.query<{ user_id: string }>("select user_id from voice_notes order by user_id").map(row => row.user_id), [IDS.ada, IDS.cy]);
    assert.equal(page.query("select * from voice_lines where user_id = ?", IDS.bo).length, 0);
    assert.deepEqual(page.query("select posted from voice_summaries"), [{ posted: 1 }]);
  });

  test("listen sets the command's toggle both ways, repeated page requests are idempotent", options, async () => {
    const { card, page, acted, runs } = await twins(rig => rig.command("voice ignore", { member: IDS.bo }), rig => method(rig, "listen", { voice_member: IDS.bo, on: false }));
    assert.equal(done(acted), plain(textOf(lastMessage(runs[0]!))));
    assert.deepEqual(acted.voice.filter(call => call.method === "join").map(call => call.args), [[IDS.lounge, { ignore: [IDS.cy, SELF, IDS.bo] }]]);
    const before = state(page);
    assert.equal(done(await method(page, "listen", { member: IDS.bo, on: false })), "Bo is already tuned out.");
    assert.deepEqual(state(page), before);
    const off = await card.command("voice ignore", { member: IDS.bo }), on = await method(page, "listen", { member: IDS.bo, on: true });
    ok(off);
    assert.equal(done(on), plain(textOf(lastMessage(off))));
    assert.deepEqual(steady(state(page)), steady(state(card)));
    assert.deepEqual(effects([on]), effects([off]));
    assert.equal(done(await method(page, "listen", { member: IDS.bo, on: true })), "It already hears Bo.");
  });

  test("listen shares the command's next-call and full-list words when the running call cannot take the tune-out", options, async t => {
    for (const full of [false, true]) {
      const now = Date.now(), card = await seed(now), page = await seed(now);
      for (const rig of [card, page]) {
        if (full) for (let i = 0; i < 38; i++) rig.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, 'Earlier member', 2, ?)", GUILD, String(320000000000000000n + BigInt(i)), now - 2000 - i);
        else t.mock.method(rig.calls, "set", () => { throw new Error("camel said wait: voice busy"); });
      }
      const command = await card.command("voice ignore", { member: IDS.bo }), action = await method(page, "listen", { member: IDS.bo, on: false });
      ok(command);
      assert.equal(done(action), plain(textOf(lastMessage(command))));
      assert.match(done(action), full ? /I can tune out 40 people in a call.*Theirs applies when there's room\.$/ : /That starts the next time I join a call\.$/);
      assert.deepEqual(steady(state(page)), steady(state(card)));
      assert.deepEqual(effects([action]), effects([command]));
    }
  });

  for (const key of ["textReplies", "memory", "hint"] as const) test(`${key} matches /settings off and on`, options, async () => {
    const { page, card } = await twins(rig => rig.click(`core:s:flip:voice:${key}`), rig => method(rig, "settings", { key, on: false }));
    ok(await card.click(`core:s:flip:voice:${key}`));
    done(await method(page, "settings", { key, on: true }));
    assert.deepEqual(steady(state(page)), steady(state(card)));
  });

  test("the form matches /settings durations and trimmed text, including 0 and 240 minutes", options, async () => {
    for (const [idle, typed] of [[0, "0"], [30 * MINUTE, "30m"], [240 * MINUTE, "4h"]] as const) {
      const { page, acted } = await twins(async rig => [
        await rig.click("core:s:ask:voice:idleLeave", { modal: "core-value", fields: { value: typed } }),
        await rig.click("core:s:ask:voice:serverNotes", { modal: "core-text", fields: { value: "  We meet on Sundays.  " } }),
      ], rig => method(rig, "settings", { key: "form", voice_idle_leave: idle, server_notes: "  We meet on Sundays.  " }));
      assert.equal(done(acted), "Saved the quiet-call time and what it should know about this server.");
      const settings = JSON.parse(page.query<{ value: string }>("select value from core_settings where guild = ? and module = 'voice'", GUILD)[0]!.value);
      assert.deepEqual([settings.idleLeave, settings.serverNotes], [idle, "We meet on Sundays."]);
    }
  });

  test("notes off matches /settings and drops lines and summaries; notes on picks the channel before enabling", options, async () => {
    const { page, card, acted } = await twins(rig => rig.click("core:s:flip:voice:notes"), rig => method(rig, "settings", { key: "notes", enable: false }));
    assert.equal(done(acted), "Call notes are off. What it kept for call notes and every summary here are deleted.");
    assert.deepEqual([page.query("select * from voice_lines"), page.query("select * from voice_summaries")], [[], []]);
    assert.equal(page.query("select * from voice_notes").length, 3);
    const selected = await card.click("core:s:set:voice:notesChannel", { values: [IDS.levels] });
    const enabled = await card.click("core:s:flip:voice:notes");
    ok(selected); ok(enabled);
    const on = await method(page, "settings", { key: "notes", enable: true, voice_notes_channel: IDS.levels });
    assert.equal(done(on), "Call notes are on. Summaries go to the channel you picked. It announces notes when it first hears someone in a call.");
    assert.deepEqual(steady(state(page)), steady(state(card)));
    assert.deepEqual(effects([on]), effects([selected, enabled]));
    assert.ok(on.calls.some(call => call.method === "memberPermissions" && call.args[0] === GUILD && call.args[1] === IDS.ada && call.args[2] === IDS.levels));
  });

  test("notes turn on with no channel: the summaries then come only from its notes command", options, async () => {
    const rig = await seed(Date.now());
    rig.exec("update core_settings set value = ? where guild = ? and module = 'voice'", JSON.stringify({ notes: false, notesChannel: IDS.levels }), GUILD);
    const on = await method(rig, "settings", { key: "notes", enable: true });
    assert.equal(done(on), "Call notes are on. Only its notes command shows summaries. It announces notes when it first hears someone in a call.");
    assert.deepEqual(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'voice'", GUILD).map(row => JSON.parse(row.value)), [{ notesChannel: null, notes: true }]);
    assert.equal(on.calls.some(call => call.method === "memberPermissions" && call.args[2] !== null && call.args[2] !== undefined), false, "no channel, no channel to check");
    const overview = await rig.page("data", "voice_overview", {});
    assert.equal((overview.outcome.result as { notes_line: string }).notes_line, "Call notes are on. Use its notes command to make a summary. Summaries are kept for 7 days.");
  });

  test("leave uses leaveCall like the command; absent calls and camel saying wait have their own refusals", options, async t => {
    const { page, acted } = await twins(rig => rig.command("voice leave"), rig => method(rig, "leave"));
    assert.equal(done(acted), "It left the call. Someone can ask it to join again.");
    assert.equal(page.query<{ since: number }>("select since from voice_calls")[0]!.since, 0);
    refused(await method(page, "leave"), "It isn't in a call.");
    const busy = await seed(Date.now()), before = state(busy);
    t.mock.method(busy.calls, "delete", () => { throw new Error("camel said wait: voice busy"); });
    const run = await method(busy, "leave");
    refused(run, "It couldn't leave just now. Try again in a moment.");
    assert.deepEqual(state(busy), before);
    assert.deepEqual(run.voice.filter(call => call.method === "leave").map(call => call.args), [[GUILD]]);
  });

  test("forget while camel says wait to the call leaving: refused in the page's words, nothing half forgotten", options, async t => {
    for (const what of ["calls", "all"] as const) {
      const busy = await seed(Date.now()), before = state(busy);
      t.mock.method(busy.calls, "delete", () => { throw new Error("camel said wait: voice busy"); });
      refused(await method(busy, "forget", { what }), "It couldn't forget just now. Nothing was changed. Try again in a moment.");
      assert.deepEqual(state(busy), before, what);
    }
  });

  test("all handler refusals use plain words and leave the seeded server untouched", options, async t => {
    const rig = await seed(Date.now()), before = state(rig);
    const cases: Array<[string, Args, string]> = [
      ["forget", {}, "Choose recent calls, saved notes, everything, or one member, then try again."],
      ["forget", { what: "all", member: IDS.bo }, "Choose recent calls, saved notes, everything, or one member, then try again."],
      ["forget", { member: "invalid" }, "Pick a member, then try again."],
      ["forget", { member: "18446744073709551616" }, "Pick a member, then try again."],
      ["listen", { on: false }, "Pick a member, then try again."],
      ["listen", { member: IDS.ada, on: false }, "Use ignore-me in Discord to change whether it hears you."],
      ["listen", { member: SELF, on: false }, "That member asked me not to hear them. Only they can undo that."],
      ["listen", { member: SELF, on: true }, "That member asked me not to hear them. Only they can undo that."],
      ["listen", { member: IDS.bo, voice_member: IDS.bo, on: false }, RELOAD],
      ["settings", { key: "memory" }, RELOAD],
      ["settings", { key: "notes", on: true }, RELOAD],
      ["settings", { key: "notes", enable: true, voice_notes_channel: "wrong" }, "Where call notes go takes a channel, or none."],
      ["settings", { key: "notes", enable: true, notes_channel: IDS.general, voice_notes_channel: IDS.general }, RELOAD],
      ["settings", { key: "form", idle_leave: -1, server_notes: "" }, "Leaves a quiet call after takes a time like 30s, 5m, 2h or 1d (0s to 4h)."],
      ["settings", { key: "form", idle_leave: 240 * MINUTE + 1, server_notes: "" }, "Leaves a quiet call after takes a time like 30s, 5m, 2h or 1d (0s to 4h)."],
      ["settings", { key: "form", idle_leave: 0 }, RELOAD],
      ["settings", { key: "form", idle_leave: 0, server_notes: "x".repeat(1001) }, "What it should know takes text, 1000 characters at most."],
      ["settings", { key: "form", idle_leave: 0, voice_idle_leave: 0, server_notes: "" }, RELOAD],
    ];
    for (const [name, args, expected] of cases) {
      refused(await method(rig, name, args), expected);
      assert.deepEqual(state(rig), before, `${name} ${JSON.stringify(args)}`);
    }
    const self = await rig.command("voice ignore", { member: SELF });
    ok(self);
    assert.equal(plain(textOf(lastMessage(self))), "That member asked me not to hear them. Only they can undo that.");
    const member = host.fetchMember;
    t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, user: string) {
      return { ...await member.call(this, guild, user), bot: user === IDS.bo };
    });
    for (const on of [true, false]) refused(await method(rig, "listen", { member: IDS.bo, on }), "Other bots are never heard in calls.");
    // rig.command resolves its three people as humans; supply Discord's resolved bot flag for this command twin.
    const bot = await (rig as unknown as { run(event: unknown): Promise<Run> }).run({
      kind: "command", bot: BOT, at: Date.now(), guild: GUILD, channel: IDS.general, user: { id: IDS.ada, name: "Ada" },
      name: "ignore", options: { member: IDS.bo }, interaction: { id: "900000000000000099", token: "rig" },
      resolved: { users: { [IDS.bo]: { id: IDS.bo, name: "Bo", bot: true } } },
    });
    ok(bot);
    assert.equal(textOf(lastMessage(bot)), "Other bots are never heard in calls.");
    assert.deepEqual(state(rig), before);
    for (const [name, args] of [["overview", {}], ["calls", {}], ["people", { view: "memory" }], ["people", { view: "tuned" }]] as Array<[string, Args]>) {
      ok(checked(await rig.page("data", `voice_${name}`, args), rig, "data", name));
    }
  });
});
