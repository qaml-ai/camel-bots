// What a bot's reply sounds like in a voice call (src/app/spoken.ts): the words without the markup, mentions as names,
// the first sentences only; and ctx.reply to a speech event spoken, written, or both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SPOKEN_LIMITS, mentionedIds, messageWords, speakingReplies, spokenText, type VoiceReplies } from "../src/app/spoken.ts";

const ANA = "300000000000000001", GENERAL = "200000000000000002", MODS = "400000000000000003";
const names = new Map([[ANA, "Ana"], [GENERAL, "general"], [MODS, "Mods"]]);

test("spoken text drops markup, links, code, custom emoji, spoilers and timestamps, and says mentions as names", () => {
  assert.equal(spokenText(`**Hey** <@${ANA}>! See [the docs](https://example.com/docs), and ask in <#${GENERAL}> <:wave:123456789012345678>`, names),
    "Hey Ana! See the docs, and ask in general");
  assert.equal(spokenText("# Steps\n- first _one_\n- second\n```js\nconst x = 1;\n```\nRun `npm test` ~~now~~ ||the twist||", names),
    "Steps. first one. second. Run npm test now");
  assert.equal(spokenText(`<@&${MODS}> and <@!${ANA}>, see https://example.com/a?b=c. Ends <t:1790000000:R>.`, names), "Mods and Ana, see. Ends.");
  assert.equal(spokenText(`<@999999999999999999> pinged <@&888888888888888888> in <#777777777777777777> @here`), "someone pinged a role in a channel everyone");
  assert.deepEqual(mentionedIds(`<@${ANA}> <@!${ANA}> <#${GENERAL}> <@&${MODS}>`), { users: [ANA], channels: [GENERAL], roles: [MODS] });
});

test("spoken text is the first sentences up to the limit; one longer sentence is cut at a word", () => {
  const sentence = "This is a sentence of about fifty characters long. ";
  const said = spokenText(sentence.repeat(20));
  assert.ok(said.length <= SPOKEN_LIMITS.characters, `${said.length}`);
  assert.ok(said.endsWith("long."), said);
  assert.equal(said, sentence.repeat(Math.floor(SPOKEN_LIMITS.characters / sentence.length)).trim());
  const long = spokenText(`${"word ".repeat(200)}end.`);
  assert.ok(long.length <= SPOKEN_LIMITS.characters + 1 && long.endsWith("word…"), long);
});

test("a message's words: its content, an embed's title and description (not its fields), a layout's text", () => {
  assert.equal(messageWords({ content: "Here:", embeds: [{ title: "Weather", description: "Sunny, 21°.", fields: [{ name: "Wind", value: "5 km/h" }] }] }), "Here:\nWeather\nSunny, 21°.");
  assert.equal(messageWords({ layout: [{ type: "container", components: [{ type: "text", content: "Ticket open" }, { type: "section", text: ["By Ana", "Now"], accessory: { type: "button", customId: "x", label: "Close" } }] }] }),
    "Ticket open\nBy Ana\nNow");
});

/** A host's reply recorded, and what was said, under one voiceReplies mode. */
function replying(mode: VoiceReplies, options: { sayFails?: boolean } = {}) {
  const written: unknown[] = [], said: string[] = [], warnings: string[] = [];
  const discord = { reply: async (_event: unknown, message: unknown) => (written.push(message), { id: "m1" }), send: async () => ({ id: "s1" }) };
  const host = speakingReplies(discord, {
    mode, names: async () => names, warn: message => { warnings.push(message); },
    say: async text => { if (options.sayFails) throw new Error("the call ended"); said.push(text); },
  });
  return { host, written, said, warnings };
}

test("a reply to a speech event is spoken and written by default, spoken only, or written only", async () => {
  const both = replying("both");
  assert.deepEqual(await both.host.reply({}, `**Hi** <@${ANA}>, it's [noon](https://time.is).`), { id: "m1" });
  assert.deepEqual([both.written, both.said], [[`**Hi** <@${ANA}>, it's [noon](https://time.is).`], ["Hi Ana, it's noon."]]);
  assert.deepEqual(await both.host.send(), { id: "s1" }, "the rest of the host is its own");

  const speak = replying("speak");
  assert.deepEqual(await speak.host.reply({}, { embeds: [{ title: "Timer", description: "Done!" }] }), { id: null });
  assert.deepEqual([speak.written, speak.said], [[], ["Timer. Done!"]]);

  const text = replying("text");
  await text.host.reply({}, "only written");
  assert.deepEqual([text.written, text.said], [["only written"], []]);

  // Private replies and ones with nothing to say aren't spoken; a failed say leaves the written reply and a warning.
  const quiet = replying("both");
  await quiet.host.reply({}, { content: "just you", ephemeral: true });
  await quiet.host.reply({}, "https://example.com/only-a-link");
  assert.deepEqual(quiet.said, []);
  assert.equal(quiet.written.length, 2);
  const failing = replying("both", { sayFails: true });
  assert.deepEqual(await failing.host.reply({}, "hello"), { id: "m1" });
  assert.match(failing.warnings[0]!, /written in the voice channel's chat but not spoken: the call ended/);
});
