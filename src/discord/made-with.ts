/**
 * The line every camel bot's About me ends with in Discord, on either app: a server's member bio on Camel's app
 * (server-profiles.ts) and an own app's description (apps.ts). It says where the bot was made, and it tells a camel
 * bot apart from the real bot someone might be imitating.
 *
 * It is added when the About me is sent to Discord, never stored: what the person wrote is kept as they wrote it, and
 * reading a profile back gives only that. The person's text and the line together fit Discord's limit, so they can
 * type that much less (ABOUT_ME_MAX). A text from before the line that is now too long is kept whole for them and
 * shortened with "…" in what Discord gets.
 *
 * It can't be turned off for now. Each function takes `{ line }` (on by default), so that it can be later, per bot.
 *
 * No imports: the web app imports this file too, as `@made-with` (web/vite.config.ts; the Dockerfile copies it into
 * the web stage).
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

/**
 * Why an About me was refused (to camel-builder, and in Settings): longer than fits before the line. Says "fits", not
 * "at most": one saved before the line may stay longer.
 */
export function aboutMeTooLong(app: AboutMeApp, text: string): string {
  return `About me fits ${aboutMeMax(app)} characters, plus the line Camel adds at the end: "${MADE_WITH_LINE}". This one has ${aboutMeLength(text.trim())}.`;
}

/** Whether a text is longer than fits before the line, so Discord gets it shortened with "…". */
export function aboutMeShortened(text: string | null | undefined, app: AboutMeApp, options: MadeWithOptions = {}): boolean {
  return aboutMeLength(text?.trim() ?? "") > aboutMeMax(app, options);
}

/**
 * The About me as Discord gets it: the person's text, a blank line and the line; the line alone when they wrote
 * nothing. A text longer than fits is cut to fit, ending in "…".
 */
export function aboutMeForDiscord(text: string | null | undefined, app: AboutMeApp, options: MadeWithOptions = {}): string {
  // Never twice: a text that ends with the line already (saved with it by mistake, or by a release before this one
  // reading it back from Discord) has it taken off first.
  const own = ownAboutMe(text).trim();
  const max = aboutMeMax(app, options);
  const fitted = aboutMeLength(own) > max ? `${[...own].slice(0, max - 1).join("").trimEnd()}…` : own;
  if (options.line === false) return fitted;
  return fitted ? fitted + SUFFIX : MADE_WITH_LINE;
}

/** The person's own text from an About me Discord has: the line, and the line breaks before it, taken off its end. */
export function ownAboutMe(text: string | null | undefined): string {
  const shown = text?.trimEnd() ?? "";
  if (!shown.endsWith(MADE_WITH_LINE)) return shown;
  const before = shown.slice(0, -MADE_WITH_LINE.length);
  // Only the line on a line of its own, not text that happens to end the same way.
  return before === "" || /\n\s*$/.test(before) ? before.trimEnd() : shown;
}
