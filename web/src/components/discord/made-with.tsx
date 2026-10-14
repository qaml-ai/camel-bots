import { ABOUT_ME_MAX, aboutMeFits, aboutMeForDiscord, type AboutMeApp, MADE_WITH_LINE, ownAboutMe } from "@shared/made-with";
import { cn } from "@/lib/utils";

/** The line as a preview shows it: never broken at the "·" (non-breaking spaces around it). */
const PREVIEW_LINE = MADE_WITH_LINE.replace(" · ", "\u00a0·\u00a0");
/** How close to the limit the counter shows. */
const NEAR = 20;

/** Whether a field's About me is longer than it takes (one that loaded longer): its form can't save until it fits. */
export const aboutMeTooLongHere = (text: string, app: AboutMeApp) => text.length > ABOUT_ME_MAX[app];

/**
 * An About me as a Discord profile card shows it (src/shared/made-with.ts): the person's text, a blank line, and the
 * made-with line, greyed. Just the line when there's no text.
 */
export function AboutMeText({ text, app, className }: { text: string | null | undefined; app: AboutMeApp; className?: string }) {
  return (
    <p className={cn("whitespace-pre-line", className)}>
      <AboutMeLines text={text} app={app} />
    </p>
  );
}

/**
 * The same, without its paragraph: for a card that draws its own (ProfileCard's `bio`). An own app's About me too long
 * for the line (written in Discord's developer portal) shows as Discord has it: as it is, without the line (apps.ts).
 */
export function AboutMeLines({ text, app }: { text: string | null | undefined; app: AboutMeApp }) {
  if (app === "ownApp" && !aboutMeFits(text, app)) return <>{ownAboutMe(text)}</>;
  const own = ownAboutMe(aboutMeForDiscord(text, app));
  return (
    <>
      {own ? `${own}\n\n` : null}
      <span className="opacity-60">{PREVIEW_LINE}</span>
    </>
  );
}

/**
 * Under an About me field (whose maxlength is ABOUT_ME_MAX[app]: a hard stop): that Camel adds the made-with line, and
 * near the limit a quiet count. One that loads longer (an own app's, written in Discord's developer portal) can only
 * get shorter: it says by how much, and its form's Save stays off until it fits (aboutMeTooLongHere). `id` goes on the
 * field's aria-describedby.
 */
export function AboutMeNotes({ id, text, app }: { id: string; text: string; app: AboutMeApp }) {
  // As the field's maxlength counts (an emoji is two), so the count stops where typing does.
  const length = text.length;
  const max = ABOUT_ME_MAX[app];
  if (aboutMeTooLongHere(text, app)) {
    return (
      <p id={id} className="text-xs text-warning">
        Too long: {length} of {max} characters. Cut {length - max} to save. Camel adds “{MADE_WITH_LINE}” after your text.
      </p>
    );
  }
  return (
    <div id={id} className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
      <span>Camel adds “{MADE_WITH_LINE}” at the end of every bot's About me.</span>
      {length >= max - NEAR ? (
        <span className="shrink-0 tabular-nums">
          {length}/{max}
        </span>
      ) : null}
    </div>
  );
}
