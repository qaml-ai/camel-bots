// What the install's success screens say to do next (src/shared/next-steps.ts): whether a bot needs a text channel
// picked, and how people use a voice bot in a call, read from its manifest and bundled code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { needsChannel, typedCommand, voiceChecklist, voiceUse } from "../src/shared/next-steps.ts";

const mochi = { name: "mochi", sharedApp: true };
const JOIN = { name: "join", description: "Join your voice channel, or the one you pick", options: [{ name: "channel", type: "channel", channelTypes: ["voice"] }] };
const LEAVE = { name: "leave", description: "Leave the voice channel" };

test("a voice bot whose code reads no channel needs no text channel; any other bot does", () => {
  assert.equal(needsChannel({ listen: true }, ["command", "speech"]), false);
  assert.equal(needsChannel({ listen: true }, ["command", "voice", "schedule"]), false);
  // Reads messages, reactions or edits somewhere: those are its channels', so they're picked.
  for (const handler of ["message", "reaction", "messageEdited", "messageDeleted"]) assert.equal(needsChannel({ listen: true }, ["speech", handler]), true, handler);
  // Not a voice bot, or its handlers unknown (a version from before they were kept): asks, as before.
  assert.equal(needsChannel({}, ["command"]), true);
  assert.equal(needsChannel({ listen: true }, null), true);
  assert.equal(needsChannel(null, ["speech"]), true);
});

test("commands as typed: under the bot's name on the shared app, top-level on its own", () => {
  assert.equal(typedCommand(mochi, { name: "join" }), "/mochi join");
  assert.equal(typedCommand({ name: "Dicey Bot", sharedApp: true }, { name: "roll", group: "dice" }), "/dicey-bot dice roll");
  assert.equal(typedCommand({ name: "Pebble", sharedApp: false }, { name: "join" }), "/join");
});

test("a voice bot's join command, names and how it answers come from its manifest and code", () => {
  const script = "export default { command: async (e, ctx) => { await ctx.voice.join(); } }";
  // The command with a voice channel option, whatever it's called; never a leave.
  const summon = { ...JOIN, name: "summon" };
  assert.deepEqual(voiceUse(mochi, { listen: true, speak: true, autoJoin: true, wakeWords: ["hey mochi"], commands: [LEAVE, summon] }, script, ["command"]), {
    joinCommand: "/mochi summon", joinsByItself: true, names: ["mochi", "hey mochi"], addressedOnly: true, speaks: true,
  });
  // Else one named like it, else one whose description says so.
  assert.equal(voiceUse(mochi, { listen: true, commands: [LEAVE, { name: "call", description: "Come talk" }] }, script, [])!.joinCommand, "/mochi call");
  assert.equal(voiceUse(mochi, { listen: true, commands: [{ name: "here", description: "Joins your voice channel" }] }, script, [])!.joinCommand, "/mochi here");
  // A longer name's first word addresses it too; without speak it only listens.
  const nova = voiceUse({ name: "Nova Scribe", sharedApp: false }, { listen: true, commands: [JOIN] }, script, ["command", "speech"])!;
  assert.deepEqual([nova.joinCommand, nova.names, nova.speaks], ["/join", ["Nova Scribe", "Nova"], false]);
  // Without wake words the model judges who talks to it; with them, in a group it answers only its names.
  assert.equal(voiceUse(mochi, { listen: true, commands: [JOIN] }, "ctx.voice.join(); ctx.db.insert(e.text)", [])!.addressedOnly, false);
  assert.equal(voiceUse(mochi, { listen: true, wakeWords: ["mochi"], commands: [JOIN] }, "ctx.voice.join()", [])!.addressedOnly, true);
  // Joins by itself (its voice handler) with no join command.
  assert.deepEqual([voiceUse(mochi, { listen: true, commands: [] }, "voice: (e, ctx) => ctx.voice.join(e.channel)", ["voice", "speech"])!.joinsByItself], [true]);
  // A bot joins by itself only when its manifest says so (bots made before auto-join don't).
  assert.equal(voiceUse(mochi, { listen: true, speak: true, commands: [JOIN] }, "ctx.voice.join()", [])!.joinsByItself, false);
  assert.equal(voiceUse(mochi, { listen: true, speak: true, autoJoin: false, commands: [JOIN] }, "ctx.voice.join()", [])!.joinsByItself, false);
  assert.match(voiceChecklist({ joinCommand: "/mochi join", joinsByItself: true, names: ["mochi"], addressedOnly: false, speaks: true })[2]!, /^It joins your voice channel by itself once you're in one \(or type \/mochi join\)\.$/);
  // Code that never joins has no join command, whatever the names.
  assert.equal(voiceUse(mochi, { listen: true, commands: [JOIN] }, "ctx.reply('hi')", [])!.joinCommand, null);
  // Not a voice bot: nothing to say.
  assert.equal(voiceUse(mochi, { commands: [JOIN] }, script, []), null);
});

test("the checklist: join a voice channel, unmute, the join command, then its name first", () => {
  const steps = voiceChecklist({ joinCommand: "/mochi join", joinsByItself: false, names: ["mochi", "hey mochi"], addressedOnly: true, speaks: true });
  assert.equal(steps.length, 4);
  assert.match(steps[0]!, /Join a voice channel/);
  assert.match(steps[1]!, /mic isn't muted/);
  assert.match(steps[2]!, /Type \/mochi join .*Nothing joins until you do/);
  assert.equal(steps[3], `Start with its name: "Mochi, …" (or "Hey mochi"). With others in the call it answers what's said to it, aloud.`);
  const companion = voiceChecklist({ joinCommand: null, joinsByItself: true, names: ["scribe"], addressedOnly: false, speaks: true });
  assert.match(companion[2]!, /joins your voice channel by itself/);
  assert.equal(companion[3], "Just talk: it answers aloud when you talk to it, and stays quiet while people talk to each other.");
  assert.equal(voiceChecklist({ joinCommand: "/scribe join", joinsByItself: false, names: ["scribe"], addressedOnly: false, speaks: false })[3], "Just talk: it hears everything said in the call.");
});
