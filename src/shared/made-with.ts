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
 * It can't be turned off for now. Each function takes `{ line }` (on by default), so that it can be later, per bot.
 *
 * No imports: the web app imports this file too, as `@shared/made-with` (web/vite.config.ts; the Dockerfile copies
 * src/shared into the web stage).
 */

export const MADE_WITH_LINE = "Made with camelBots · bots.camelai.com";

/** Between the person's text and the line: a blank line, which Discord's profile shows as one. */
export const MADE_WITH_SEPARATOR = "\n\n";

/** Discord's own limits: a server member's bio (Camel's app) and an application's description (an own app). */
export const DISCORD_ABOUT_ME_MAX = Object.freeze({ camelApp: 190, ownApp: 400 });

export type AboutMeApp = keyof typeof DISCORD_ABOUT_ME_MAX;

/** Whether the line is added; on for every bot for now. */
export interface MadeWithOptions {
  line?: boolean;
}

/** A text's length, by code point (an emoji is one), as the bio's check has always counted it. */
export const aboutMeLength = (text: string): number => [...text].length;

const SUFFIX = MADE_WITH_SEPARATOR + MADE_WITH_LINE;

/** How much the person can type: Discord's limit, less the line and the separator before it. */
export function aboutMeMax(app: AboutMeApp, { line = true }: MadeWithOptions = {}): number {
  return DISCORD_ABOUT_ME_MAX[app] - (line ? aboutMeLength(SUFFIX) : 0);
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
  return fitted ? fitted + SUFFIX : MADE_WITH_LINE;
}

/**
 * The person's own text from an About me: every copy of the line at its end taken off, with the line breaks before
 * each. Discord's has one; one the person typed (or pasted from Discord) may add more.
 */
export function ownAboutMe(text: string | null | undefined): string {
  let shown = text?.trimEnd() ?? "";
  while (shown.endsWith(MADE_WITH_LINE)) {
    const before = shown.slice(0, -MADE_WITH_LINE.length);
    // Only the line on a line of its own, not text that happens to end the same way.
    if (before !== "" && !/\n\s*$/.test(before)) break;
    shown = before.trimEnd();
  }
  return shown;
}
