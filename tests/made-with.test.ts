// The made-with line every camel bot's About me ends with in Discord (src/discord/made-with.ts): what Discord gets,
// what's left to type, and the person's own text read back without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ABOUT_ME_MAX, DISCORD_ABOUT_ME_MAX, MADE_WITH_LINE, MADE_WITH_SEPARATOR, aboutMeForDiscord, aboutMeLength, aboutMeMax, aboutMeShortened, aboutMeTooLong, ownAboutMe,
} from "../src/discord/index.ts";

test("the line, after a blank line, and the room it leaves: 150 on Camel's app, 360 on an own app", () => {
  assert.equal(MADE_WITH_LINE, "Made with camelBots · bots.camelai.com");
  assert.equal(MADE_WITH_SEPARATOR, "\n\n");
  assert.deepEqual({ ...DISCORD_ABOUT_ME_MAX }, { camelApp: 190, ownApp: 400 });
  assert.deepEqual({ ...ABOUT_ME_MAX }, { camelApp: 150, ownApp: 360 });
  // Off (a later option, per bot): Discord's own limits.
  assert.equal(aboutMeMax("camelApp", { line: false }), 190);
  assert.equal(aboutMeMax("ownApp", { line: false }), 400);
  // Refused (for camel-builder, which shortens it): what fits, who adds the line, and how long it is.
  assert.equal(aboutMeTooLong("camelApp", ` ${"🎲".repeat(151)} `), `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151.`);
  assert.equal(aboutMeTooLong("ownApp", "x".repeat(400)), `About me fits 360 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 400.`);
});

test("composed when sent: the person's text, a blank line and the line; the line alone without text", () => {
  assert.equal(aboutMeForDiscord("Rolls dice.", "camelApp"), "Rolls dice.\n\nMade with camelBots · bots.camelai.com");
  assert.equal(aboutMeForDiscord("  Rolls dice.\n\nAsk me!  ", "ownApp"), "Rolls dice.\n\nAsk me!\n\nMade with camelBots · bots.camelai.com");
  for (const empty of [null, undefined, "", "   "]) assert.equal(aboutMeForDiscord(empty, "camelApp"), MADE_WITH_LINE);
  assert.equal(aboutMeForDiscord("Rolls dice.", "camelApp", { line: false }), "Rolls dice.");
  assert.equal(aboutMeForDiscord("", "ownApp", { line: false }), "");

  // Exactly what fits, whole; Discord's limit, never more.
  for (const app of ["camelApp", "ownApp"] as const) {
    const full = "x".repeat(ABOUT_ME_MAX[app]);
    assert.equal(aboutMeForDiscord(full, app), `${full}\n\n${MADE_WITH_LINE}`);
    assert.equal(aboutMeLength(aboutMeForDiscord(full, app)), DISCORD_ABOUT_ME_MAX[app]);
    assert.equal(aboutMeShortened(full, app), false);
  }
});

test("a text from before the line that no longer fits is shortened with … when sent, and kept whole", () => {
  const long = `${"Rolls dice for the table and keeps everyone's score ".repeat(3)}end`;
  assert.ok(aboutMeLength(long) > 150 && aboutMeLength(long) <= 190);
  assert.equal(aboutMeShortened(long, "camelApp"), true);
  const sent = aboutMeForDiscord(long, "camelApp");
  assert.ok(aboutMeLength(sent) <= 190, "within Discord's limit");
  assert.ok(sent.endsWith(`…\n\n${MADE_WITH_LINE}`));
  // The cut doesn't leave a space before the …, and what's kept is the start of the text.
  const shown = ownAboutMe(sent);
  assert.ok(!/\s…$/.test(shown));
  assert.ok(long.startsWith(shown.slice(0, -1)));
  // By character (code point): an emoji is one.
  const emoji = "🎲".repeat(151);
  assert.equal(aboutMeLength(aboutMeForDiscord(emoji, "camelApp")), 190);
  assert.equal(aboutMeForDiscord(emoji, "camelApp"), `${"🎲".repeat(149)}…\n\n${MADE_WITH_LINE}`);
});

test("read back, the line is taken off: editing never doubles it", () => {
  for (const text of ["Rolls dice.", "Rolls dice.\n\nAsk me!", ""]) {
    for (const app of ["camelApp", "ownApp"] as const) assert.equal(ownAboutMe(aboutMeForDiscord(text, app)), text);
    assert.equal(aboutMeForDiscord(ownAboutMe(aboutMeForDiscord(text, "ownApp")), "ownApp"), aboutMeForDiscord(text, "ownApp"));
  }
  // An About me from before the line, or changed on Discord, as it is.
  assert.equal(ownAboutMe("A cat that talks."), "A cat that talks.");
  assert.equal(ownAboutMe(null), "");
  // The line after a single line break, or with spaces after it, is the line too; text that only ends the same way isn't.
  assert.equal(ownAboutMe(`Rolls dice.\n${MADE_WITH_LINE}  `), "Rolls dice.");
  assert.equal(ownAboutMe(`Not ${MADE_WITH_LINE}`), `Not ${MADE_WITH_LINE}`);
  assert.equal(ownAboutMe(`x${MADE_WITH_LINE}`), `x${MADE_WITH_LINE}`);
  // Never twice, even for a text saved with the line already (as a release before this one read it from Discord).
  assert.equal(aboutMeForDiscord(`Rolls dice.\n\n${MADE_WITH_LINE}`, "ownApp"), `Rolls dice.\n\n${MADE_WITH_LINE}`);
  assert.equal(aboutMeForDiscord(MADE_WITH_LINE, "camelApp"), MADE_WITH_LINE);
});
