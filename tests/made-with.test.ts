// The made-with line every camel bot's About me ends with in Discord (src/shared/made-with.ts): what Discord gets,
// what's left to type, and the person's own text read back without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ABOUT_ME_MAX, BIO_TEST_LINE, DISCORD_ABOUT_ME_MAX, LEGACY_MADE_WITH_LINES, MADE_WITH_LINE, MADE_WITH_ROOM, MADE_WITH_SEPARATOR, aboutMeForDiscord, aboutMeLength, aboutMeFits, aboutMeMax, aboutMeTooLong, fitAboutMe,
  ownAboutMe,
} from "../src/discord/index.ts";

/** The line releases before 2026-10-14 added. */
const OLD_LINE = LEGACY_MADE_WITH_LINES[0]!;

test("the module has no imports: the web app builds it too (web/vite.config.ts, the Dockerfile's web stage)", () => {
  const source = readFileSync(new URL("../src/shared/made-with.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*(import|export\s+\*|export\s+\{[^}]*\}\s+from)\b/m);
  assert.doesNotMatch(source, /\brequire\(|\bimport\(/);
});

test("the line, after a blank line, and the room it leaves: 150 on Camel's app, 360 on an own app", () => {
  assert.equal(MADE_WITH_LINE, "Made with camelAI · bots.camelai.com");
  assert.equal(MADE_WITH_SEPARATOR, "\n\n");
  // The line before it, still taken off when read back.
  assert.deepEqual(LEGACY_MADE_WITH_LINES, ["Made with camelBots · bots.camelai.com"]);
  assert.ok(Object.isFrozen(LEGACY_MADE_WITH_LINES));
  // The room stays what the first line took (38 and the blank line), so a text that fit then still fits; every line fits it.
  assert.equal(MADE_WITH_ROOM, 40);
  for (const line of [MADE_WITH_LINE, ...LEGACY_MADE_WITH_LINES]) assert.ok(aboutMeLength(MADE_WITH_SEPARATOR + line) <= MADE_WITH_ROOM, line);
  assert.deepEqual({ ...DISCORD_ABOUT_ME_MAX }, { camelApp: 190, ownApp: 400 });
  assert.deepEqual({ ...ABOUT_ME_MAX }, { camelApp: 150, ownApp: 360 });
  // Off (a later option, per bot): Discord's own limits.
  assert.equal(aboutMeMax("camelApp", { line: false }), 190);
  assert.equal(aboutMeMax("ownApp", { line: false }), 400);
  // Refused (for camel-builder, which shortens it): what fits, who adds the line, and how long it is.
  assert.equal(aboutMeTooLong("camelApp", ` ${"🎲".repeat(151)} `), `About me fits 150 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 151: cut 1.`);
  assert.equal(aboutMeTooLong("ownApp", "x".repeat(400)), `About me fits 360 characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has 400: cut 40.`);
});

test("composed when sent: the person's text, a blank line and the line; the line alone without text", () => {
  assert.equal(aboutMeForDiscord("Rolls dice.", "camelApp"), "Rolls dice.\n\nMade with camelAI · bots.camelai.com");
  assert.equal(aboutMeForDiscord("  Rolls dice.\n\nAsk me!  ", "ownApp"), "Rolls dice.\n\nAsk me!\n\nMade with camelAI · bots.camelai.com");
  for (const empty of [null, undefined, "", "   "]) assert.equal(aboutMeForDiscord(empty, "camelApp"), MADE_WITH_LINE);
  // The line before, while a node of a release from before still runs (apps.ts): in the same place, the same room.
  assert.equal(aboutMeForDiscord("Rolls dice.", "ownApp", { madeWith: OLD_LINE }), `Rolls dice.\n\n${OLD_LINE}`);
  assert.equal(aboutMeForDiscord("", "ownApp", { madeWith: OLD_LINE }), OLD_LINE);
  assert.equal(aboutMeForDiscord(`Rolls dice.\n\n${MADE_WITH_LINE}`, "ownApp", { madeWith: OLD_LINE }), `Rolls dice.\n\n${OLD_LINE}`);
  assert.equal(aboutMeForDiscord("Rolls dice.", "camelApp", { line: false }), "Rolls dice.");
  assert.equal(aboutMeForDiscord("", "ownApp", { line: false }), "");

  // Exactly what fits, whole; within Discord's limit, with either line (the old one exactly at it).
  for (const app of ["camelApp", "ownApp"] as const) {
    const full = "x".repeat(ABOUT_ME_MAX[app]);
    assert.equal(aboutMeForDiscord(full, app), `${full}\n\n${MADE_WITH_LINE}`);
    assert.equal(aboutMeLength(aboutMeForDiscord(full, app)), DISCORD_ABOUT_ME_MAX[app] - 2);
    assert.equal(aboutMeLength(aboutMeForDiscord(full, app, { madeWith: OLD_LINE })), DISCORD_ABOUT_ME_MAX[app]);
    assert.equal(fitAboutMe(full, app), full);
  }
});

test("a text from before the line that no longer fits is cut to fit, ending in …, as kept and as sent", () => {
  const long = `${"Rolls dice for the table and keeps everyone's score ".repeat(3)}end`;
  assert.ok(aboutMeLength(long) > 150 && aboutMeLength(long) <= 190);
  const fitted = fitAboutMe(long, "camelApp");
  assert.ok(aboutMeLength(fitted) <= 150 && aboutMeLength(fitted) >= 140);
  // The cut doesn't leave a space before the …, and what's kept is the start of the text.
  assert.ok(fitted.endsWith("…") && !/\s…$/.test(fitted));
  assert.ok(long.startsWith(fitted.slice(0, -1)));
  // Once fitted it stays as it is; Discord gets it with the line, within its limit.
  assert.equal(fitAboutMe(fitted, "camelApp"), fitted);
  assert.equal(aboutMeForDiscord(long, "camelApp"), `${fitted}\n\n${MADE_WITH_LINE}`);
  assert.ok(aboutMeLength(aboutMeForDiscord(long, "camelApp")) <= 190, "within Discord's limit");
  // By character (code point): an emoji is one.
  const emoji = "🎲".repeat(151);
  assert.equal(aboutMeLength(aboutMeForDiscord(emoji, "camelApp")), 188);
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
  // Never twice, even for a text saved with the line already (as a release before this one read it from Discord), or
  // typed by the person, as often as they typed it.
  assert.equal(aboutMeForDiscord(`Rolls dice.\n\n${MADE_WITH_LINE}`, "ownApp"), `Rolls dice.\n\n${MADE_WITH_LINE}`);
  assert.equal(aboutMeForDiscord(MADE_WITH_LINE, "camelApp"), MADE_WITH_LINE);
  assert.equal(ownAboutMe(`Rolls dice.\n\n${MADE_WITH_LINE}\n${MADE_WITH_LINE}\n\n${MADE_WITH_LINE}`), "Rolls dice.");
  // So a typed line doesn't count toward the limit.
  assert.equal(aboutMeFits(`${"x".repeat(150)}\n\n${MADE_WITH_LINE}`, "camelApp"), true);
  assert.equal(aboutMeFits("x".repeat(151), "camelApp"), false);
});

test("the line before (camelBots) is taken off too: an About me from before the change never shows it in the text, nor gets a second line", () => {
  // As Discord has it from a release before: the text alone, and sent again, the new line instead of the old.
  for (const text of ["Rolls dice.", "Rolls dice.\n\nAsk me!", ""]) {
    for (const app of ["camelApp", "ownApp"] as const) {
      const before = aboutMeForDiscord(text, app, { madeWith: OLD_LINE });
      assert.equal(ownAboutMe(before), text);
      assert.equal(aboutMeForDiscord(before, app), aboutMeForDiscord(text, app));
      assert.ok(!aboutMeForDiscord(before, app).includes("camelBots"));
    }
  }
  assert.equal(ownAboutMe(OLD_LINE), "");
  assert.equal(aboutMeForDiscord(OLD_LINE, "camelApp"), MADE_WITH_LINE);
  // Both, in either order (an old release's line added after the new one, or the reverse), and copies the person
  // typed or pasted, as often as they typed them; after a single line break, or with spaces after it, too.
  assert.equal(ownAboutMe(`Rolls dice.\n\n${MADE_WITH_LINE}\n\n${OLD_LINE}`), "Rolls dice.");
  assert.equal(ownAboutMe(`Rolls dice.\n\n${OLD_LINE}\n\n${MADE_WITH_LINE}`), "Rolls dice.");
  assert.equal(ownAboutMe(`Rolls dice.\n${OLD_LINE}  \n${MADE_WITH_LINE}\n\n${OLD_LINE}\n${OLD_LINE}`), "Rolls dice.");
  assert.equal(aboutMeForDiscord(`Rolls dice.\n\n${OLD_LINE}\n\n${MADE_WITH_LINE}`, "ownApp"), `Rolls dice.\n\n${MADE_WITH_LINE}`);
  // Only on a line of its own: text that only ends the same way stays, and a line in the middle is the person's.
  assert.equal(ownAboutMe(`Not ${OLD_LINE}`), `Not ${OLD_LINE}`);
  assert.equal(ownAboutMe(`x${OLD_LINE}`), `x${OLD_LINE}`);
  assert.equal(ownAboutMe(`${OLD_LINE}\n\nRolls dice.`), `${OLD_LINE}\n\nRolls dice.`);
  // A typed old line doesn't count toward the limit either.
  assert.equal(aboutMeFits(`${"x".repeat(150)}\n\n${OLD_LINE}`, "camelApp"), true);
  assert.equal(fitAboutMe(`${"x".repeat(360)}\n\n${OLD_LINE}`, "ownApp"), "x".repeat(360));
});

test("a line copied with other spaces than plain ones (a preview's non-breaking ones around its \"·\") is the line too", () => {
  // As a preview shows it (web/src/components/discord/made-with.tsx), and with the other Unicode spaces.
  const spaced = (line: string, space: string) => line.replaceAll(" ", space);
  const preview = (line: string) => line.replace(" · ", "\u00a0·\u00a0");
  for (const line of [MADE_WITH_LINE, ...LEGACY_MADE_WITH_LINES]) {
    for (const copy of [preview(line), ...["\u00a0", "\u202f", "\u2007", "\u2009", "\u3000"].map(space => spaced(line, space))]) {
      assert.equal(ownAboutMe(`Rolls dice.\n\n${copy}`), "Rolls dice.", JSON.stringify(copy));
      assert.equal(ownAboutMe(copy), "");
      // Sent once, as the current line with plain spaces; and it doesn't count toward the limit.
      assert.equal(aboutMeForDiscord(`Rolls dice.\n\n${copy}`, "ownApp"), `Rolls dice.\n\n${MADE_WITH_LINE}`);
      assert.equal(aboutMeForDiscord(copy, "camelApp"), MADE_WITH_LINE);
      assert.equal(aboutMeFits(`${"x".repeat(150)}\n\n${copy}`, "camelApp"), true);
    }
  }
  // Mixed with plain ones, after the line from before, as often as it's pasted.
  assert.equal(ownAboutMe(`Rolls dice.\n\n${OLD_LINE}\n\n${preview(MADE_WITH_LINE)}\n${preview(MADE_WITH_LINE)}`), "Rolls dice.");
  // The person's own text keeps its spaces, and text that only ends the same way stays.
  assert.equal(ownAboutMe(`Rolls\u00a0dice.\n\n${preview(MADE_WITH_LINE)}`), "Rolls\u00a0dice.");
  assert.equal(ownAboutMe(`Not\u00a0${preview(MADE_WITH_LINE)}`), `Not\u00a0${preview(MADE_WITH_LINE)}`);
  // Only spaces count: a bullet in place of its "·" is the person's text.
  assert.equal(ownAboutMe(`Hi\n\n${MADE_WITH_LINE.replace("·", "•")}`), `Hi\n\n${MADE_WITH_LINE.replace("·", "•")}`);
});

test("the About me line test's line (src/discord/bio-test.ts): it fits the same room, is taken off when read back, and is no earlier line", () => {
  assert.equal(BIO_TEST_LINE, "Made with camelAI. Try /camel create");
  assert.equal(aboutMeLength(BIO_TEST_LINE), 36);
  assert.ok(aboutMeLength(MADE_WITH_SEPARATOR + BIO_TEST_LINE) <= MADE_WITH_ROOM);
  // Not among the earlier lines: those are what an own app falls back to in a deploy's overlap (apps.ts).
  assert.ok(!LEGACY_MADE_WITH_LINES.includes(BIO_TEST_LINE));
  // Composed as the usual line is, in its place; a full About me with it stays within Discord's 190.
  assert.equal(aboutMeForDiscord("Rolls dice.", "camelApp", { madeWith: BIO_TEST_LINE }), `Rolls dice.\n\n${BIO_TEST_LINE}`);
  assert.equal(aboutMeForDiscord("", "camelApp", { madeWith: BIO_TEST_LINE }), BIO_TEST_LINE);
  assert.ok(aboutMeLength(aboutMeForDiscord("x".repeat(ABOUT_ME_MAX.camelApp), "camelApp", { madeWith: BIO_TEST_LINE })) <= DISCORD_ABOUT_ME_MAX.camelApp);
  // Read back, the person's text alone; sent again (the test off), the usual line, never both.
  for (const text of ["Rolls dice.", "Rolls dice.\n\nAsk me!", ""]) {
    const shown = aboutMeForDiscord(text, "camelApp", { madeWith: BIO_TEST_LINE });
    assert.equal(ownAboutMe(shown), text);
    assert.equal(aboutMeForDiscord(shown, "camelApp"), aboutMeForDiscord(text, "camelApp"));
    assert.equal(aboutMeForDiscord(aboutMeForDiscord(text, "camelApp"), "camelApp", { madeWith: BIO_TEST_LINE }), shown);
  }
  // Typed or pasted, with the other lines, in any order, and with a preview's spaces: taken off, and not counted.
  assert.equal(ownAboutMe(`Rolls dice.\n\n${BIO_TEST_LINE}\n${MADE_WITH_LINE}\n\n${OLD_LINE}`), "Rolls dice.");
  assert.equal(ownAboutMe(`Rolls dice.\n\n${BIO_TEST_LINE.replaceAll(" ", " ")}`), "Rolls dice.");
  assert.equal(aboutMeFits(`${"x".repeat(150)}\n\n${BIO_TEST_LINE}`, "camelApp"), true);
  // Only on a line of its own.
  assert.equal(ownAboutMe(`Not ${BIO_TEST_LINE}`), `Not ${BIO_TEST_LINE}`);
});

test("a cut never splits an emoji or an accented letter", () => {
  // A family emoji is 5 code points, a flag 2, an é written as e and an accent 2: none of them is cut in two.
  const family = "👨‍👩‍👧";
  const text = `${"x".repeat(146)}${family}${"y".repeat(10)}`;
  const fitted = fitAboutMe(text, "camelApp");
  assert.equal(fitted, `${"x".repeat(146)}…`, "the emoji doesn't fit whole: it goes whole");
  const flags = "🇫🇷".repeat(80);
  assert.equal(fitAboutMe(flags, "camelApp"), `${"🇫🇷".repeat(74)}…`);
  const accents = "e\u0301".repeat(80);
  assert.equal(fitAboutMe(accents, "camelApp"), `${"e\u0301".repeat(74)}…`);
  for (const cut of [fitted, fitAboutMe(flags, "camelApp"), fitAboutMe(accents, "camelApp")]) assert.ok(aboutMeLength(cut) <= 150);
});
