// Fix round 5 for Voice's page: one scan puts tokens back, so two short words never overlap; a member read Discord
// refused is told apart from someone who isn't in the server; the Call notes paragraph says each thing once.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
const GUILD = IDS.guildA, CHANNEL = "<#200000000000000021>";

test("restoreMarkup: a link's bracketed word and a channel's word never overlap", () => {
  // The reviewer's case: the channel's "#channel" inside the link's "[#channel]" was swapped too, breaking the text.
  assert.equal(restoreMarkup(`See [#channel](https://x.com) and ${CHANNEL}`, "Read [#channel] first"), "Read [#channel](https://x.com) first");
  assert.equal(restoreMarkup(`See [#channel](https://x.com) and ${CHANNEL}`, "Read [#channel] then #channel"), `Read [#channel](https://x.com) then ${CHANNEL}`);
});

test("restoreMarkup: a short word is whole only if the letters just outside the edit say so too (fix round 6)", () => {
  // The reviewer's cases: the edit's own slice ended or began beside a letter, which the scan couldn't see.
  assert.equal(restoreMarkup(`Talk ${CHANNEL} now`, "Go #channelnow"), "Go #channelnow");
  assert.equal(restoreMarkup(`Ab ${CHANNEL}`, "Ab#channel x"), "Ab#channel x");
  // A whole word still takes its token.
  assert.equal(restoreMarkup(`Talk ${CHANNEL} now`, "Go #channel now"), `Go ${CHANNEL} now`);
});

test("the Call notes paragraph says each thing once, a sentence each", async () => {
  assert.equal(PAGE.fixed.notesOff, "Get a short summary after each call. It says who talked and what was decided. It keeps what's said in calls as text for 7 days. It announces notes when it first hears someone in a call.");
  const { files } = await assembleTemplate(["voice"]);
  assert.ok(files["ui/voice.tsx"]!.includes(`<Text>${PAGE.fixed.notesOff}</Text>`));
});

test("Stop listening tells a refused member read apart from someone who isn't in the server", options, async () => {
  const nobody = "900000000000000001";
  const fetch = RecordingDiscordHost.prototype.fetchMember;
  mock.method(RecordingDiscordHost.prototype, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    return id === nobody ? null as never : fetch.call(this, guild, id);
  });
  const { files } = await assembleTemplate(["voice"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    assert.equal((await rig.command("help")).outcome.ok, true);
    // Discord refused the read: the bot couldn't check, and nothing is saved.
    rig.refusals.set(`fetchMember:${IDS.cy}`, "Discord is having a problem: 500");
    const failed = await rig.pageAs("owner", "method", "voice_listen", { member: IDS.cy, on: false });
    assert.deepEqual([failed.outcome.ok, failed.outcome.reason, failed.outcome.error], [false, "refused", PAGE.memberRead]);
    assert.equal(PAGE.memberRead, "The bot couldn't check that person. Try again in a moment.");
    rig.refusals.delete(`fetchMember:${IDS.cy}`);
    // Discord says there's no such member: they aren't in the server.
    const gone = await rig.pageAs("owner", "method", "voice_listen", { member: nobody, on: false });
    assert.deepEqual([gone.outcome.ok, gone.outcome.reason, gone.outcome.error], [false, "refused", PAGE.theyAreNotHere]);
    assert.deepEqual(rig.query("select * from voice_people where guild_id = ? and user_id in (?, ?)", GUILD, IDS.cy, nobody), []);
    // A member it can read is tuned out.
    const tuned = await rig.pageAs("owner", "method", "voice_listen", { member: IDS.cy, on: false });
    assert.equal(tuned.outcome.ok, true, tuned.outcome.error);
  } finally { rig.close(); }
});

test("a channel listing Discord refuses for the notes channel is words, not a fault; a busy one stays Discord's wait", options, async t => {
  // The server lists one text channel, and the owner may post in it (as tests/templates-voice-fix-round2.test.ts sets up).
  const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
  t.mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string) { return permissions.call(this, guild, user, null); });
  t.mock.method(host, "listChannels", async (guild: string): Promise<ChannelInfo[]> =>
    [{ id: IDS.general, name: "call-notes", guild, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] }]);
  const { files } = await assembleTemplate(["voice"]);
  const rig = await TemplateRig.start(files, pool);
  try {
    assert.equal((await rig.command("help")).outcome.ok, true);
    const notes = () => rig.pageAs("owner", "method", "voice_settings", { key: "notes", enable: true, voice_notes_channel: IDS.general });
    rig.refusals.set("listChannels", "Missing Access (50001)");
    const refused = await notes();
    assert.deepEqual([refused.outcome.ok, refused.outcome.reason, refused.outcome.error], [false, "refused", PAGE.channelRead]);
    rig.refusals.set("listChannels", "slow down: Discord rate limited this request");
    const busy = await notes();
    assert.deepEqual([busy.outcome.ok, busy.outcome.reason === "refused"], [false, false]);
    rig.refusals.delete("listChannels");
    const saved = await notes();
    assert.equal(saved.outcome.ok, true, `${saved.outcome.reason}: ${saved.outcome.error}`);
  } finally { rig.close(); }
});
