// Fix round 1 for Voice's page: only summaries posted to the notes channel show, the settings form shows only where it
// can be saved, and the design round's words (call line, relative times, line breaks in a summary).
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { ChannelInfo } from "../src/types.ts";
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
mock.method(host, "listChannels", async (guild: string) => [[IDS.lounge, "Lounge"], [IDS.general, "call-notes"]]
  .map(([id, name]): ChannelInfo => ({ id: id!, name: name!, guild, type: "voice", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] })));

async function start(listenOnly = false) {
  const { files } = await assembleTemplate(["voice"]);
  if (listenOnly) {
    const path = "lib/voice/config.ts", flag = "export const TALKS: boolean = true;";
    assert.ok(files[path]!.includes(flag));
    files[path] = files[path]!.replace(flag, "export const TALKS: boolean = false;");
  }
  const rig = await TemplateRig.start(files, pool);
  // One speech makes the tables, as the other voice suites do; the call it made is dropped again.
  rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: Date.now() - MINUTE });
  assert.equal((await rig.speech("Hello Mochi")).outcome.ok, true);
  rig.calls.delete(GUILD);
  return rig;
}
const data = async (rig: TemplateRig, name: string, args: Record<string, unknown> = {}) => {
  const run = await rig.pageAs("owner", "data", `voice_${name}`, args);
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`);
  return run.outcome.result as Record<string, any>;
};
const summary = (rig: TemplateRig, started: number, posted: number, sections: string[]) =>
  rig.exec("insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted) values (?, ?, ?, ?, 3, 0, ?, ?)",
    GUILD, started, IDS.lounge, started + 45 * MINUTE, JSON.stringify(sections), posted);

test("only summaries posted to the notes channel show on the page", options, async () => {
  const rig = await start();
  try {
    const now = Date.now();
    summary(rig, now - 2 * DAY, 1, ["Posted summary."]);
    summary(rig, now - 3 * DAY, 0, ["Only the notes command showed this one."]);
    const calls = await data(rig, "calls");
    assert.equal(calls.total, 1);
    assert.deepEqual(calls.rows.map((row: any) => row.summary), ["Posted summary."]);
  } finally { rig.close(); }
});

test("a summary keeps its headings in bold and puts each item on its own line, with no dashes", options, async () => {
  const rig = await start();
  try {
    const now = Date.now();
    summary(rig, Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - 3_600_000, 1, ["**Came up**\n- The raid plan\n- Snacks", "**Decided**\n- Friday at 8"]);
    const row = (await data(rig, "calls")).rows[0];
    assert.equal(row.summary, "**Came up**  \nThe raid plan  \nSnacks\n\n**Decided**  \nFriday at 8");
    assert.equal(row.when_line, "Yesterday, 45 minutes");
  } finally { rig.close(); }
});

test("the settings form shows only where its handler can save it, and a listen-only bot is not blamed on a character", options, async () => {
  const talking = await start();
  try {
    assert.equal((await data(talking, "overview")).shows_form, true);
  } finally { talking.close(); }
  const quiet = await start(true);
  try {
    assert.equal((await data(quiet, "overview")).shows_form, false);
    const run = await quiet.pageAs("owner", "method", "voice_settings", { key: "form", voice_idle_leave: 0, server_notes: "x" });
    assert.equal(run.outcome.ok, false);
    assert.equal(run.outcome.error, "This bot only listens in calls, so this form isn't used here. Reload the page and try again.");
  } finally { quiet.close(); }
});

test("the call line says who and how long, and the empty server's first stat is short", options, async () => {
  const rig = await start();
  try {
    const empty = await data(rig, "overview");
    assert.deepEqual([empty.now, empty.now_hint], ["Not in a call", "Joins on its own."]);
    assert.equal(empty.has_notes, false);
    assert.match(String(empty.join_line), /^It joins when .*\/join\.$/);
    rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: Date.now() - 12 * MINUTE });
    const live = await data(rig, "overview");
    assert.match(live.call_line, /^In a call with \d+ people? for 12 minutes\.|^In a call for 12 minutes\./);
    assert.ok(live.now_hint.length <= 24);
  } finally { rig.close(); }
});
