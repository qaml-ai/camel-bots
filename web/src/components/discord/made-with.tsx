import { ABOUT_ME_MAX, aboutMeForDiscord, aboutMeShortened, type AboutMeApp, MADE_WITH_LINE, ownAboutMe } from "@made-with";
import { cn } from "@/lib/utils";

/**
 * An About me as a Discord profile card shows it (src/discord/made-with.ts): the person's text (shortened with "…"
 * when it doesn't fit), a blank line, and the made-with line, greyed. Just the line when there's no text.
 */
export function AboutMeText({ text, app, className }: { text: string | null | undefined; app: AboutMeApp; className?: string }) {
  const own = ownAboutMe(aboutMeForDiscord(text, app));
  return (
    <p className={cn("whitespace-pre-line", className)}>
      {own ? `${own}\n\n` : null}
      <span className="opacity-60">{MADE_WITH_LINE}</span>
    </p>
  );
}

/**
 * Under an About me field: what Discord adds after it, and, when the text is longer than fits before that (one saved
 * before the line), that Discord shows it shortened. `id` goes on the field's aria-describedby.
 */
export function AboutMeNotes({ id, text, app }: { id: string; text: string; app: AboutMeApp }) {
  return (
    <div id={id} className="grid gap-1 text-xs text-muted-foreground">
      <span>Discord shows “{MADE_WITH_LINE}” after it.</span>
      {aboutMeShortened(text, app) ? (
        <span className="text-warning">
          Discord shows this cut short, ending in “…”: the camelBots line needs the room. Shorten it to {ABOUT_ME_MAX[app]} characters to show it all.
        </span>
      ) : null}
    </div>
  );
}
