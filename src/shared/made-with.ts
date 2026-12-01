/**
 * The line every camel bot's About me ends with in Discord, on either app: a server's member bio on Camel's app
 * (server-profiles.ts) and an own app's description (apps.ts). It says where the bot was made, and it tells a camel
 * bot apart from the real bot someone might be imitating.
 *
 * It is added when the About me is sent to Discord, never stored: what the person wrote is kept as they wrote it, and
 * reading a profile back gives only that. The person's text and the line together fit Discord's limit, so they can
 * type that much less (ABOUT_ME_MAX), a hard stop like Discord's own. A text from before the line that's now too long:
 * on Camel's app, our copy is cut to fit once, ending in "…" (fitAboutMe, ServerProfiles.backfill), so camel shows
 * what Discord shows; on an own app, it's the owner's app: it stays as it is, without the line, until they save an
 * About me that fits.
 *
 * Paid credits take it off a bot switched off in its Settings (docs/paid-credits.md, decided 2026-10-28): free on up
 * to 5 of the person's bots with camelBot Plus, and all of them with camelBot Pro. Other bots cost 100 credits every
 * 30 days (src/app/made-with-off.ts keeps who, src/discord/made-with-off.ts is the rule both apps read).
 * Each function takes `{ line }` (on by default). The room for the line stays kept while it's off (ABOUT_ME_MAX is
 * the same either way), so the person's text still fits when it comes back (the plan ended, or the credits ran short)
 * and is never cut then.
 *
 * It names the company, camelAI, since 2026-10-14 (it said camelBots before: LEGACY_MADE_WITH_LINES). Reading an About
 * me back takes off any of the lines, so one sent before the change never shows inside the person's text and never
 * gets a second line. Camel's app's servers get the new line once after that deploy (ServerProfiles.backfill); an own
 * app gets it at its next save, never in a batch (apps.ts).
 *
 * A test since 2026-10-20 (src/discord/bio-test.ts): 1 in 5 of Camel's app's servers get BIO_TEST_LINE in place of
 * MADE_WITH_LINE on every camel bot's look there, so people already in the server can start building with
 * /camel create. Every other server, and every own app, keeps MADE_WITH_LINE word for word. Reading back takes it off
 * too, and it fits the same room. BIO_TEST=off ends it (docs/operations/README.md, "The About me line test").
 *
 * No imports: the web app imports this file too, as `@shared/made-with` (web/vite.config.ts; the Dockerfile copies
 * src/shared into the web stage).
 */

export const MADE_WITH_LINE = "Made with camelAI · bots.camelai.com";

/** The lines earlier releases added, newest first: still taken off when an About me is read back (ownAboutMe). */
export const LEGACY_MADE_WITH_LINES: readonly string[] = Object.freeze(["Made with camelBots · bots.camelai.com"]);

/**
 * The test's line, on Camel's app only, in 1 in 5 servers while the test is on (src/discord/bio-test.ts). Not an
 * earlier line: LEGACY_MADE_WITH_LINES is what own apps fall back to in a deploy's overlap (apps.ts), and this one
 * never goes to an own app.
 */
export const BIO_TEST_LINE = "Made with camelAI. Try /camel create";

/** Every line an About me may end with: the current one, the test's, then the earlier ones. */
const LINES: readonly string[] = [MADE_WITH_LINE, BIO_TEST_LINE, ...LEGACY_MADE_WITH_LINES];

/** Between the person's text and the line: a blank line, which Discord's profile shows as one. */
export const MADE_WITH_SEPARATOR = "\n\n";

/**
 * The room kept for the separator and the line: 40 characters, as when the line came in (its first wording was 38
 * long). The line is 2 shorter now, and the room stays, so a text that fit then still fits, whichever line goes out.
 */
export const MADE_WITH_ROOM = 40;

/** Discord's own limits: a server member's bio (Camel's app) and an application's description (an own app). */
export const DISCORD_ABOUT_ME_MAX = Object.freeze({ camelApp: 190, ownApp: 400 });

export type AboutMeApp = keyof typeof DISCORD_ABOUT_ME_MAX;

/** Whether the line is added: on unless the bot goes without it (paid credits). */
export interface MadeWithOptions {
  line?: boolean;
  /**
   * Which line: MADE_WITH_LINE, an earlier one (LEGACY_MADE_WITH_LINES) while a node of a release that knows only
   * that one still runs (apps.ts), or the test's (BIO_TEST_LINE) in a test server on Camel's app (server-profiles.ts).
   * Each fits the same room.
   */
  madeWith?: string;
}

/** A text's length, by code point (an emoji is one), as the bio's check has always counted it. */
export const aboutMeLength = (text: string): number => [...text].length;

/** How much the person can type: Discord's limit, less the room for the line and the separator before it. */
export function aboutMeMax(app: AboutMeApp, { line = true }: MadeWithOptions = {}): number {
  return DISCORD_ABOUT_ME_MAX[app] - (line ? MADE_WITH_ROOM : 0);
}

/** How much the person can type on each app with the line: 150 on Camel's app, 360 on an own app. */
export const ABOUT_ME_MAX = Object.freeze({ camelApp: aboutMeMax("camelApp"), ownApp: aboutMeMax("ownApp") });

/** Why an About me was refused (to camel-builder, and in Settings): longer than fits before the line. */
export function aboutMeTooLong(app: AboutMeApp, text: string): string {
  const max = aboutMeMax(app);
  const length = aboutMeLength(ownAboutMe(text).trim());
  return `About me fits ${max} characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has ${length}: cut ${length - max}.`;
}

/** Whether a text (the line taken off) fits before the line. */
export function aboutMeFits(text: string | null | undefined, app: AboutMeApp, options: MadeWithOptions = {}): boolean {
  return aboutMeLength(ownAboutMe(text).trim()) <= aboutMeMax(app, options);
}

/** The first characters of a text, at most `max` of them, never cutting an emoji or an accented letter in two. */
function cut(text: string, max: number): string {
  const graphemes = typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment)
    : [...text];
  let out = "";
  let length = 0;
  for (const grapheme of graphemes) {
    length += aboutMeLength(grapheme);
    if (length > max) break;
    out += grapheme;
  }
  return out;
}

/**
 * The person's text as it fits before the line: trimmed, and one longer than fits cut to fit, ending in "…". Never
 * with the line (ownAboutMe). Only Camel's app cuts one (a bio saved before the line, ServerProfiles.backfill): an own
 * app's that doesn't fit is left as it is, without the line (apps.ts).
 */
export function fitAboutMe(text: string | null | undefined, app: AboutMeApp, options: MadeWithOptions = {}): string {
  const own = ownAboutMe(text).trim();
  const max = aboutMeMax(app, options);
  return aboutMeLength(own) > max ? `${cut(own, max - 1).trimEnd()}…` : own;
}

/** The About me as Discord gets it: the person's text (fitAboutMe), a blank line and the line; the line alone without text. */
export function aboutMeForDiscord(text: string | null | undefined, app: AboutMeApp, options: MadeWithOptions = {}): string {
  const fitted = fitAboutMe(text, app, options);
  if (options.line === false) return fitted;
  const line = options.madeWith ?? MADE_WITH_LINE;
  return fitted ? fitted + MADE_WITH_SEPARATOR + line : line;
}

/**
 * Spaces a copied line may have in place of plain ones: the non-breaking ones a preview puts around its "·"
 * (web/src/components/discord/made-with.tsx), and the other Unicode spaces. Each is one character, as a plain space
 * is, so a text with them plain keeps its length and its places.
 */
const OTHER_SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;

/**
 * The person's own text from an About me: every copy of a line at its end taken off (the current one or an earlier
 * one, in any order), with the line breaks before each. Discord's has one; one the person typed (or pasted from
 * Discord, or from a preview, with other spaces than plain ones: OTHER_SPACES) may add more.
 */
export function ownAboutMe(text: string | null | undefined): string {
  let shown = text?.trimEnd() ?? "";
  for (;;) {
    // Only a line on a line of its own, not text that happens to end the same way.
    const plain = shown.replace(OTHER_SPACES, " ");
    const before = LINES.filter(line => plain.endsWith(line)).map(line => shown.slice(0, -line.length))
      .find(rest => rest === "" || /\n\s*$/.test(rest));
    if (before === undefined) return shown;
    shown = before.trimEnd();
  }
}
