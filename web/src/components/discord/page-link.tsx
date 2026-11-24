import { Lock } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import type { MouseEvent, ReactNode } from "react";
import { BOT_PAGE_PLACES, botPagePlaceOf, chatSiteLink, type BotPagePlace } from "@shared/bot-page-places";
import type { Bot } from "@/api";
import { markdownLinkClass } from "@/components/markdown";
import { Tip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { BotPicture } from "./bot-picture";

/**
 * A link camel-builder wrote to this site, as the chat shows it. Discord shows its own channel and message links as
 * mention-style pills (`#general › 💬`) and opens them in the app; a link to a place on one of the person's bots'
 * pages is the same here: `🎲 mochi › Safety limits`, opened in the app. Only when the link's words name that place (or
 * the bot): "Turn it on [here](…)" keeps its words, as a link that still opens in the app, so a sentence never breaks.
 * A link to a bot that isn't theirs any more is a grey pill that says so. Other site routes use ordinary browser links after
 * removing form prefills. Elsewhere the Markdown renders its own new-tab link.
 */
export type PageLinkView =
  | { kind: "pill"; href: string; bot: Bot; place: BotPagePlace | null }
  | { kind: "browser"; href: string; words: string }
  | { kind: "gone"; words: string }
  | { kind: "app"; href: string; words: string };

/** The words a place goes by on this bot's page: its own app calls Picture "Picture and banner". */
export const placeLabel = (place: BotPagePlace, bot: Pick<Bot, "app">) =>
  place === "picture" && bot.app ? "Picture and banner" : BOT_PAGE_PLACES[place].label;

/** Words compared loosely: case, spaces, punctuation and "mochi ›" or "mochi's" in front don't matter. */
const loose = (words: string, bot?: string) => {
  let text = words.toLowerCase().replace(/[\s"'“”‘’`*_.:!?()[\]]+/g, " ").trim();
  if (bot) text = text.replace(new RegExp(`^@?${bot.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( ?s)?\\s*(›|>|-)?\\s*`), "");
  return text.replace(/\s+/g, " ").trim();
};

/**
 * What a Markdown link becomes (pure, for the tests). `translate` gives a label in the person's language, so words
 * camel-builder wrote in it match too. `bots`: the person's bots, empty while they load (then nothing is "gone").
 */
export function pageLinkView(href: string, words: string, bots: readonly Bot[], origin: string, translate: (label: string) => string = (label) => label): PageLinkView | null {
  const site = chatSiteLink(href, origin);
  if (!site) return null;
  const kept = site.href;
  if (!site.bot) return kept === href ? null : { kind: "browser", href: kept, words };
  let id: string;
  try { id = decodeURIComponent(site.bot); } catch { return { kind: "app", href: kept, words }; }
  const bot = bots.find((candidate) => candidate.id === id);
  if (!bot) return bots.length ? { kind: "gone", words } : { kind: "app", href: kept, words };
  const said = loose(words, bot.name);
  // Its dashboard at full size, one of its pages too: the pill says Dashboard (never the link's own words, which
  // would read as the page's), and other words stay a plain link.
  const place = site.dashboard ? "dashboard" : botPagePlaceOf(Object.fromEntries(new URL(kept).searchParams)) ?? null;
  const names = place ? [placeLabel(place, bot), BOT_PAGE_PLACES[place].label].flatMap((label) => [loose(label), loose(translate(label))]) : [];
  if (!said || names.includes(said)) return { kind: "pill", href: kept, bot, place };
  return { kind: "app", href: kept, words };
}

/** Opens a link of this site in the app (the router, same tab), as Discord opens its own; other clicks are the browser's. */
function useInApp(url: string) {
  const navigate = useNavigate();
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const at = new URL(url, window.location.origin);
    void navigate({ to: at.pathname, search: Object.fromEntries(at.searchParams), hash: at.hash.slice(1) });
  };
}

const pillShape = "inline-block max-w-full truncate whitespace-nowrap align-bottom rounded-[3px] px-1 font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";
export const pillClass = `${pillShape} bg-dc-mention text-dc-mention-text no-underline transition-colors hover:bg-brand hover:text-white active:bg-brand/80 active:text-white`;

export function PagePill({ bot, href, place }: { bot: Bot | null; href: string; place: BotPagePlace | null }) {
  const { t } = useI18n();
  const open = useInApp(href);
  const label = place ? t(bot ? placeLabel(place, bot) : BOT_PAGE_PLACES[place].label) : null;
  if (!bot) return <a href={href} onClick={open} className={pillClass} aria-label={label ?? undefined}>{label}</a>;
  return (
    <a href={href} onClick={open} className={pillClass} aria-label={label ? t("{bot}'s {place}", { bot: bot.name, place: label }) : bot.name}>
      <span className="whitespace-nowrap">
        <BotPicture {...faceOf(bot)} className="mr-1 inline-flex size-4 align-middle -translate-y-px text-[24px]" />
        {bot.name}
      </span>
      {label ? <><span aria-hidden="true"> › </span>{label}</> : null}
    </a>
  );
}

function AppLink({ href, words }: { href: string; words: string }) {
  const open = useInApp(href);
  return <a href={href} onClick={open} className={markdownLinkClass}>{words}</a>;
}

/** A bot that isn't the person's any more (deleted, or no longer shared with them): nothing to open. */
function Gone({ words }: { words: string }) {
  const { t } = useI18n();
  return (
    <Tip text={t("You can't open this bot anymore.")}>
      <span role="link" aria-disabled="true" tabIndex={0} aria-label={words} className={`${pillShape} cursor-default bg-dc-grey-hover text-muted-foreground`}>
        <Lock aria-hidden className="mr-1 inline size-3 align-baseline" />{words}
      </span>
    </Tip>
  );
}

/** The chat's Markdown `link`: camel-builder's links to this site, drawn as above. */
export function usePageLinks(bots: readonly Bot[]) {
  const { t } = useI18n();
  return (href: string, words: string, key: string): ReactNode | null => {
    if (typeof window === "undefined") return null;
    const view = pageLinkView(href, words, bots, window.location.origin, (label) => t(label));
    if (!view) return null;
    if (view.kind === "pill") return <PagePill key={key} {...view} />;
    if (view.kind === "gone") return <Gone key={key} words={view.words} />;
    if (view.kind === "browser") return <a key={key} href={view.href} target="_blank" rel="noreferrer" className={markdownLinkClass}>{words}</a>;
    return <AppLink key={key} href={view.href} words={view.words} />;
  };
}
