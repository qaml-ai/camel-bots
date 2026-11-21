// Fix round 2 for Voice's page: Forget more shows whenever there is something to forget, a summary is posted only when
// Discord took it, "What it should know" keeps its channels, roles, times, links and line breaks through an edit, days are
// the server's, the idle hint and the call line are true, and the notes channel is checked by core.checkSetting alone.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { ChannelInfo } from "../src/types.ts";
import { PAGE } from "../templates/lib/voice/copy.ts";
import { restoreMarkup } from "../templates/lib/voice/dashboard.ts";
import { IDS, TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => { mock.restoreAll(); pool.close(); });
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, GUILD = IDS.guildA;

const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string) {
  return permissions.call(this, guild, user, null);
});
mock.method(host, "listChannels", async (guild: string) => [[IDS.lounge, "Lounge", "voice"], [IDS.general, "call-notes", "text"]]
  .map(([id, name, type]): ChannelInfo => ({ id: id!, name: name!, guild, type: type as ChannelInfo["type"], topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] })));

async function start(inCall = 0) {
  const { files } = await assembleTemplate(["voice"]);
  const rig = await TemplateRig.start(files, pool);
  rig.ai = async () => ({ text: "", json: { cameUp: ["stuff"], decided: [], toDo: [] } });
  // One speech makes the tables, as the other voice suites do.
  rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: Date.now() - (inCall || 1) * MINUTE });
  assert.equal((await rig.speech("Hello Mochi")).outcome.ok, true);
  if (!inCall) rig.calls.delete(GUILD);
  return rig;
}
const data = async (rig: TemplateRig, name: string, args: Record<string, unknown> = {}) => {
  const run = await rig.pageAs("owner", "data", `voice_${name}`, args);
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`);
  return run.outcome.result as Record<string, any>;
};
const setVoice = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", GUILD, JSON.stringify(values));
const stored = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'voice'", GUILD)[0]?.value ?? "{}");

test("Forget more shows when calls or notes can be forgotten, and the notes button needs notes", options, async () => {
  const rig = await start();
  try {
    // Calls were kept, nobody saved a note: Forget recent calls and Forget everything are still there.
    const kept = await data(rig, "overview");
    assert.deepEqual([kept.has_notes, kept.forget_more], [false, true]);
    // Nothing at all to forget.
    for (const table of ["voice_calls", "voice_chats", "voice_lines", "voice_summaries", "voice_game", "voice_people", "voice_notes"]) rig.exec(`delete from ${table}`);
    assert.equal((await data(rig, "overview")).forget_more, false);
    // A note alone is something to forget.
    rig.exec("insert into voice_notes (guild_id, user_id, id, text, at) values (?, ?, 1, 'likes cats', ?)", GUILD, IDS.cy, Date.now());
    assert.deepEqual([(await data(rig, "overview")).has_notes, (await data(rig, "overview")).forget_more], [true, true]);
    // The page: only the notes button depends on notes.
    const page = readFileSync(new URL("../templates/lib/voice/page.tsx", import.meta.url), "utf8");
    assert.match(page, /when=\{bot\.data\("voice_overview"\)\.has_notes\}>\s*<Text title>Forget everyone's notes\?/);
    assert.doesNotMatch(page, /Forget everything[\s\S]{0,300}has_notes/);
  } finally { rig.close(); }
});

/** A finished call whose notes timer is due: a rig with its summary written once the timer runs. */
async function finishedCall() {
  const rig = await start();
  setVoice(rig, { notes: true, notesChannel: IDS.general });
  rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: Date.now() - 30 * MINUTE });
  assert.equal((await rig.speech("mochi, what do we do on friday")).outcome.ok, true);
  rig.calls.delete(GUILD);
  const [record] = rig.query<{ started: number }>("select started from voice_lines order by at desc limit 1");
  rig.exec("update core_timers set due = ? where module = 'voice' and kind = 'notes' and key = ?", Date.now() - 1, String(record!.started));
  rig.alarms.set("core:timer", Date.now());
  return rig;
}

test("a summary Discord refused is not marked posted, and the page doesn't show it", options, async () => {
  const rig = await finishedCall();
  try {
    rig.refusals.set("send", "Discord refused it: 403 (50001) Missing Access");
    const run = (await rig.alarm())!;
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(rig.query("select posted from voice_summaries where guild_id = ?", GUILD), [{ posted: 0 }]);
    assert.equal((await data(rig, "calls")).total, 0);
  } finally { rig.close(); }
});

test("a summary is marked posted once the post goes through", options, async () => {
  const rig = await finishedCall();
  try {
    const run = (await rig.alarm())!;
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.ok(run.calls.some(call => call.method === "send" && call.args[0] === IDS.general));
    assert.deepEqual(rig.query("select posted from voice_summaries where guild_id = ?", GUILD), [{ posted: 1 }]);
    assert.equal((await data(rig, "calls")).total, 1);
  } finally { rig.close(); }
});

const NOTES = "Meet in <#200000000000000021> every <@&100000000000000011> night at <t:1893456000:t>.\nSee [the rules](https://example.com/rules) first.\nBring snaks and drinks.";

test("editing what it should know keeps its channels, roles, times, links and line breaks", options, async () => {
  const rig = await start();
  try {
    setVoice(rig, { serverNotes: NOTES });
    const shown = (await data(rig, "overview")).server_notes as string;
    assert.equal(shown, "Meet in #channel every @role night at [time].\nSee [the rules] first.\nBring snaks and drinks.");
    const save = async (words: string, idle = 0) => {
      const run = await rig.pageAs("owner", "method", "voice_settings", { key: "form", voice_idle_leave: idle, server_notes: words });
      assert.equal(run.outcome.ok, true, run.outcome.error);
    };
    // Saving only the quiet time leaves the saved words exactly as they were.
    await save(shown, 5 * MINUTE);
    assert.deepEqual([stored(rig).serverNotes, stored(rig).idleLeave], [NOTES, 5 * MINUTE]);
    // One typo fixed: all three tokens, the link and the three lines stay.
    await save(shown.replace("snaks", "snacks"));
    assert.equal(stored(rig).serverNotes, NOTES.replace("snaks", "snacks"));
    assert.equal(stored(rig).serverNotes.split("\n").length, 3);
    // A token left out of the edit is gone.
    await save("Meet in #channel night.\nSee [the rules] first.\nBring snacks and drinks.");
    assert.equal(stored(rig).serverNotes, "Meet in <#200000000000000021> night.\nSee [the rules](https://example.com/rules) first.\nBring snacks and drinks.");
  } finally { rig.close(); }
});

test("restoreMarkup puts each token back in order, and leaves unrelated words alone", () => {
  const stored = "<#200000000000000021> and <#200000000000000022> at <t:1893456000:R> https://example.com/a";
  assert.equal(restoreMarkup(stored, "#channel and #channel at [time] [link]"), stored);
  assert.equal(restoreMarkup(stored, "#channel, #channel, #channel and [time]"), "<#200000000000000021>, <#200000000000000022>, #channel and <t:1893456000:R>");
  assert.equal(restoreMarkup("plain words", "plain  words\r\nhere"), "plain  words\nhere");
  assert.equal(restoreMarkup("", "a #channel"), "a #channel");
});

test("a call is yesterday's by the calendar, not by 24 hours", options, async () => {
  const rig = await start();
  try {
    const midnight = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    // 10 PM yesterday: under a day ago for most of today, and still yesterday.
    const started = midnight - 2 * 60 * MINUTE;
    rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted) values (?, ?, ?, ?, 3, 0, '[\"Notes.\"]', 1)",
      GUILD, started, IDS.lounge, started + 45 * MINUTE);
    rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted) values (?, ?, ?, ?, 3, 0, '[\"Earlier.\"]', 1)",
      GUILD, midnight - DAY - 2 * 60 * MINUTE, IDS.lounge, midnight - DAY - 75 * MINUTE);
    const rows = (await data(rig, "calls")).rows.map((row: any) => row.when_line);
    assert.deepEqual(rows, ["Yesterday, 45 minutes", "2 days ago, 45 minutes"]);
  } finally { rig.close(); }
});

test("the call line says how long it has been in the call and how many have talked to it, and the idle hint is true", options, async () => {
  const rig = await start(12);
  try {
    assert.equal((await data(rig, "overview")).call_line, "In a call for 12 minutes. 1 person has talked to it. It leaves on its own after 15 minutes of quiet.");
    assert.equal(PAGE.call(3, 0, 0), "In a call. 3 people have talked to it. It stays until the call ends or camel's own limits apply.");
    const hint = "0 keeps it until camel's own limits: a silent or empty call, 4 hours, or the day's AI budget.";
    assert.ok(PAGE.fixed.idle.endsWith(hint));
    assert.ok(readFileSync(new URL("../templates/lib/voice/page.tsx", import.meta.url), "utf8").includes(hint));
  } finally { rig.close(); }
});

test("the notes channel is checked by core.checkSettingIn: a listed text channel of this server saves, anything else is refused with core's words", options, async () => {
  const rig = await start();
  try {
    const words = "Where call notes go takes a channel of this server that the bot can see (text or announcement), or none.";
    const run = await rig.pageAs("owner", "method", "voice_settings", { key: "notes", enable: true, voice_notes_channel: IDS.general });
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.ok(run.calls.some(call => call.method === "listChannels"), "the server's channel listing was read");
    assert.equal(stored(rig).notesChannel, IDS.general);
    // Another server's, one nobody lists, a listed voice channel: refused, and the saved channel stays.
    for (const channel of [IDS.otherGeneral, IDS.levels, IDS.lounge]) {
      const bad = await rig.pageAs("owner", "method", "voice_settings", { key: "notes", enable: true, voice_notes_channel: channel });
      assert.equal(bad.outcome.ok, false, `${channel} is refused`);
      assert.equal(bad.outcome.error, words, channel);
      assert.deepEqual([bad.actions, bad.agentSends, bad.voice], [[], [], []], "nothing sent");
      assert.ok(!bad.calls.some(call => call.method === "memberPermissions" && call.args[2] === channel), "no permission read about the channel");
      assert.equal(stored(rig).notesChannel, IDS.general);
    }
    const wrong = await rig.pageAs("owner", "method", "voice_settings", { key: "notes", enable: true, voice_notes_channel: "wrong" });
    assert.equal(wrong.outcome.ok, false);
  } finally { rig.close(); }
});
