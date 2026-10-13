import { ABOUT_ME_MAX, aboutMeForDiscord, aboutMeLength, aboutMeShortened, type AboutMeApp, MADE_WITH_LINE, ownAboutMe } from "@made-with";
import { cn } from "@/lib/utils";

/** The line as a preview shows it: never broken at the "·" (non-breaking spaces around it). */
const PREVIEW_LINE = MADE_WITH_LINE.replace(" · ", " · ");

/**
 * An About me as a Discord profile card shows it (src/discord/made-with.ts): the person's text (shortened with "…"
 * when it doesn't fit), a blank line, and the made-with line, greyed. Just the line when there's no text.
 */
export function AboutMeText({ text, app, className }: { text: string | null | undefined; app: AboutMeApp; className?: string }) {
  const own = ownAboutMe(aboutMeForDiscord(text, app));
  return (
    <p className={cn("whitespace-pre-line", className)}>
      {own ? `${own}\n\n` : null}
      <span className="opacity-60">{PREVIEW_LINE}</span>
    </p>
  );
}

/**
 * Under an About me field, one line: that Camel adds the made-with line, or, when the text is longer than fits before
 * it (one saved before the line), that Discord will show it cut off, with its length. `id` goes on the field's
 * aria-describedby.
 */
export function AboutMeNotes({ id, text, app }: { id: string; text: string; app: AboutMeApp }) {
  const long = aboutMeShortened(text, app);
  return (
    <p id={id} className={cn("text-xs", long ? "text-warning" : "text-muted-foreground")}>
      {long
        ? `Too long: Discord will show it cut off with “…”. Keep it to ${ABOUT_ME_MAX[app]} characters (now ${aboutMeLength(text.trim())}).`
        : `Camel adds “${MADE_WITH_LINE}” at the end of every bot's About me.`}
    </p>
  );
}
