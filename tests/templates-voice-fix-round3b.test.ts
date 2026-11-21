// Fix round 3b for Voice's page: restoring markup on edit puts tokens back only where they were left alone or where their
// short word stands as a whole word, restored words over the limit are refused in plain words, and tuning someone out
// takes a real member.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { PAGE } from "../templates/lib/voice/copy.ts";
import { restoreMarkup } from "../templates/lib/voice/dashboard.ts";
import { IDS, TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 180_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => { mock.restoreAll(); pool.close(); });
const GUILD = IDS.guildA, TIME = "<t:1700000000:R>", CHANNEL = "<#200000000000000021>", ROLE = "<@&100000000000000011>";

test("restoreMarkup: ordinary words never pull tokens to the wrong place", () => {
  // The reviewer's cases: a word edited, a word that contains another's short word, a short word nowhere near its token.
  assert.equal(restoreMarkup(`It's time to vote! Polls close ${TIME}.`, "It's time to vote now! Polls close [time]."), `It's time to vote now! Polls close ${TIME}.`);
  assert.equal(restoreMarkup(`Sometimes we stream at ${TIME}.`, "Sometimes we play at [time]."), `Sometimes we play at ${TIME}.`);
  // A token the person took out is gone: its short word typed as ordinary words is never turned back into markup elsewhere.
  assert.equal(restoreMarkup(`Join us ${TIME}. Free [time] after.`, "Join us soon. Free [time] after."), "Join us soon. Free [time] after.");
  assert.equal(restoreMarkup(`Bring an ID. Server 123456789012345678 only.`, "Bring an ID. Server [an ID] only!"), "Bring an ID. Server 123456789012345678 only!");
  // A reworded line keeps both tokens, wherever their words went.
  assert.equal(restoreMarkup(`Ping ${ROLE} then read ${CHANNEL}.`, "Read #channel first, then ping @role."), `Read ${CHANNEL} first, then ping ${ROLE}.`);
});

test("restoreMarkup: a link comes back only by its bracketed text, never beside the same letters in another word", () => {
  const stored = "Ask staff where to post. Rules are [here](https://x.com/rules).";
  assert.equal(restoreMarkup(stored, "Ask a mod where to post. Rules are [here]."), "Ask a mod where to post. Rules are [here](https://x.com/rules).");
  // Plain "here" and "where" stay words.
  assert.equal(restoreMarkup(stored, "Ask a mod where to post. Rules are here."), "Ask a mod where to post. Rules are here.");
  const rules = "See the [rules](https://x.com/r). Breaking rules gets a timeout.";
  assert.equal(restoreMarkup(rules, "Breaking rules gets a timeout."), "Breaking rules gets a timeout.");
});

test("restoreMarkup: words left alone keep their tokens exactly, the middle only where its words stand, and nothing is invented", () => {
  const stored = `Rules in ${CHANNEL}, chat in <#200000000000000022>. Ends ${TIME}`;
  // Editing the middle only: the start and end keep theirs.
  assert.equal(restoreMarkup(stored, "Rules in #channel, talk in #channel. Ends [time]"), `Rules in ${CHANNEL}, talk in <#200000000000000022>. Ends ${TIME}`);
  // A word that isn't a whole word never becomes a token.
  assert.equal(restoreMarkup(`Look ${ROLE} now`, "Look @roles now"), "Look @roles now");
  assert.equal(restoreMarkup(`Look ${ROLE} now`, "Look @role now"), `Look ${ROLE} now`);
  // As many tokens as there were, no more.
  assert.equal(restoreMarkup(`A ${CHANNEL}`, "A #channel and #channel"), `A ${CHANNEL} and #channel`);
});

async function start() {
  const { files } = await assembleTemplate(["voice"]);
  const rig = await TemplateRig.start(files, pool);
  rig.ai = async () => ({ text: "", json: { cameUp: ["stuff"], decided: [], toDo: [] } });
  rig.calls.set(GUILD, { channel: IDS.lounge, speaks: true, since: Date.now() - 60_000 });
  assert.equal((await rig.speech("Hello Mochi")).outcome.ok, true);
  rig.calls.delete(GUILD);
  return rig;
}
const setVoice = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'voice', ?) on conflict (guild, module) do update set value = excluded.value", GUILD, JSON.stringify(values));
const stored = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'voice'", GUILD)[0]?.value ?? "{}");

test("restored words over 1,000 characters are refused in plain words, never cut", options, async () => {
  const rig = await start();
  try {
    const notes = Array.from({ length: 45 }, () => CHANNEL).join(" ");
    assert.ok(notes.length <= 1_000);
    setVoice(rig, { serverNotes: notes });
    const shown = Array.from({ length: 45 }, () => "#channel").join(" ");
    const run = await rig.pageAs("owner", "method", "voice_settings", { key: "form", voice_idle_leave: 0, server_notes: `${shown} ${"x".repeat(300)}` });
    assert.equal(run.outcome.ok, false);
    assert.equal(run.outcome.error, PAGE.notesTooLong);
    assert.equal(stored(rig).serverNotes, notes);
  } finally { rig.close(); }
});

test("tuning someone out takes a member of the server, listening again still works", options, async () => {
  const nobody = "900000000000000001";
  // The live host answers null for someone who isn't in the server.
  const fetch = RecordingDiscordHost.prototype.fetchMember;
  mock.method(RecordingDiscordHost.prototype, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    return id === nobody ? null as never : fetch.call(this, guild, id);
  });
  const rig = await start();
  try {
    const run = await rig.pageAs("owner", "method", "voice_listen", { member: nobody, on: false });
    assert.equal(run.outcome.ok, false);
    assert.equal(run.outcome.error, "They aren't in the server.");
    assert.deepEqual(rig.query("select * from voice_people where guild_id = ? and user_id = ?", GUILD, nobody), []);
    const again = await rig.pageAs("owner", "method", "voice_listen", { member: nobody, on: true });
    assert.equal(again.outcome.ok, true, again.outcome.error);
  } finally { rig.close(); }
});
