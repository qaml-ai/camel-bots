import { queryOptions, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Copy, Pencil } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import type { PublicLink, PublicTextKind } from "@/api/types";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { codeOf } from "@/pages/public-bot-text";
import { LinkField } from "../invite-link";
import { publicLinkKey } from "../public-link";
import { GREY } from "./actions";
import { TextEditDialog } from "./text-edit";

/** "Open": grey words with the arrow, a tile behind them on hover, as the rows' Edit. */
const quiet = "gap-[3px] text-dc-subtle hover:bg-dc-tile hover:text-dc-strong has-[>svg]:px-2 dark:hover:bg-dc-tile max-sm:h-10 [&>svg]:text-muted-foreground hover:[&>svg]:text-current";
/** A text's Edit and Copy link, as the Pages rows' Edit: 40px tall on a phone. */
const rowAction = "gap-1.5 text-dc-subtle hover:bg-dc-tile hover:text-dc-strong has-[>svg]:px-2 dark:hover:bg-dc-tile max-sm:h-10 [&>svg]:size-3.5 [&>svg]:text-muted-foreground hover:[&>svg]:text-current";

/**
 * The card's read of the page: the query Settings' row reads, only for the bot's owner (on Camel's app or its own).
 * PageTab reads it too, so its rows wait for the card the first time (page-tab.tsx).
 */
export const publicPageQuery = (bot: Pick<Bot, "id">, owner: boolean) =>
  queryOptions({ queryKey: publicLinkKey(bot.id), queryFn: () => api.publicLink(bot.id), retry: false, enabled: owner });

/**
 * The bot's page on the web (`/b/<code>`, pages/public-bot-page.tsx), first on its Dashboard tab, with its Terms of
 * Service and Privacy Policy (pages/public-bot-text-page.tsx). On Camel's app it is the link Settings' "Anyone can add
 * {name}" turns on, read from the same query, so turning it on or off there shows here at once; off, for its owner,
 * what turning it on gives and the way to Settings. On its own app the page is always there and its address never
 * changes, so its owner can paste the two texts' links in Discord's Developer Portal; when it can't have one, the card
 * says why. Nothing when it can't be on yet (Settings says why), or when the server doesn't offer links, and nothing
 * for an editor.
 */
export function PublicPageCard({ bot, owner, onUse }: { bot: Pick<Bot, "id" | "name" | "app">; owner: boolean; onUse?: () => void }) {
  const { t } = useI18n();
  const link = useQuery(publicPageQuery(bot, owner));
  const found = link.data;
  // A read that failed shows nothing, as Settings' row does: never a link that may have been turned off or replaced since.
  if (!owner || link.isError || !found?.available) return null;
  const page = found.page;
  // A read from before a move between apps: it would offer an address that changed or stopped working. Wait for the next.
  if (page && page.ownApp !== !!bot.app) return null;
  // A server from before pages (no `page`): the link of Camel's app, as before.
  const url = page ? page.url : page === undefined && !bot.app && found.on ? found.url : null;
  if (url) return <PageCard bot={bot} url={url} page={page ?? null} />;
  if (page?.why) {
    const why = page.why === "not_live" ? t("Once {name} is live, it gets a page on the web with its Terms of Service and Privacy Policy.", { name: bot.name })
      // The server's words (OWN_APP_PUBLIC_NAME_RESERVED, src/shared/known-names.ts) after the state, in the owner's language.
      : page.why === "name_reserved" ? t("{name}'s page is off. Pick a name that doesn't look like camelBot's, Discord's or another bot's.", { name: bot.name })
      : page.why === "team_blocked" ? t("The camelBots team turned off {name}'s page, and its Terms of Service and Privacy Policy with it. Ask in the camelAI server if you think that's wrong.", { name: bot.name })
      : t("{name} has no page on the web right now.", { name: bot.name });
    return (
      <div className="grid gap-1 rounded-xl border bg-card p-4">
        <h3 className="min-w-0 text-base leading-5 font-semibold wrap-anywhere text-dc-strong">{t("{name}'s page", { name: bot.name })}</h3>
        <p className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{why}</p>
      </div>
    );
  }
  if (bot.app || !found.canTurnOn || !onUse) return null;
  return (
    <div className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid gap-1">
        <h3 className="text-base leading-5 font-semibold text-dc-strong">{t("A page anyone can open")}</h3>
        <p className="text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {t("Turn on “Anyone can add {name}” in Settings to get a link you can post anywhere. Anyone who opens it can add {name} to their server.", { name: bot.name })}
        </p>
      </div>
      <Button type="button" variant="grey" size="sm" className={`${GREY} max-sm:h-10 max-sm:w-full`} onClick={onUse}>{t("Open Settings")}</Button>
    </div>
  );
}

/** The page's address, then its two texts, then (on its own app) where they go in Discord. */
function PageCard({ bot, url, page }: { bot: Pick<Bot, "id" | "name">; url: string; page: NonNullable<PublicLink["page"]> | null }) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<PublicTextKind | null>(null);
  const ownApp = !!page?.ownApp;
  const code = codeOf(url);
  const texts = page?.terms && page.privacy && code ? ([["terms", page.terms], ["privacy", page.privacy]] as const) : [];
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="px-4 pt-2.5 pb-4">
        <div className="-mr-[11px] flex min-h-8 items-center justify-between gap-3">
          <h3 className="min-w-0 truncate text-base leading-5 font-semibold text-dc-strong">{t("{name}'s link", { name: bot.name })}</h3>
          <Button asChild variant="ghost" size="sm" className={quiet}>
            <a href={url} target="_blank" rel="noreferrer" aria-label={t("Open {name}'s page", { name: bot.name })}>
              {t("Open")}<ArrowUpRight aria-hidden className="size-3.5" />
            </a>
          </Button>
        </div>
        <div className="mt-1.5">
          <LinkField url={url} label={t("{name}'s link", { name: bot.name })} copyText={t("Copy")} copyLabel={t("Copy {name}'s link", { name: bot.name })} onCopied={() => toast.success(t("Link copied"))} />
        </div>
        <p className="mt-2 text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {/* Its own app: no Replace link, so the addresses pasted in Discord keep working. */}
          {ownApp ? t("{name}'s page on the web. Its address stays the same while it's on its own app.", { name: bot.name })
            : t("{name}'s page on the web. Post the link anywhere. Anyone who opens it can add {name} to their server.", { name: bot.name })}
        </p>
      </div>
      {texts.length ? (
        <ul className="border-t [&>li+li]:border-t">
          {texts.map(([kind, text]) => (
            <TextRow key={kind} bot={bot} kind={kind} url={text.url} edited={text.edited} updatedAt={text.updatedAt} ownApp={ownApp} onEdit={() => setEditing(kind)} />
          ))}
        </ul>
      ) : null}
      {ownApp && page?.portalUrl && texts.length ? (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-4 py-3">
          <p className="min-w-0 flex-[1_1_240px] text-[13px] leading-[18px] text-pretty text-muted-foreground">{t("In the Developer Portal, under General Information, paste the Terms link into “Terms of Service URL” and the Privacy link into “Privacy Policy URL”.")}</p>
          <Button asChild variant="grey" size="sm" className={`${GREY} gap-1 max-sm:h-10 max-sm:w-full`}>
            <a href={page.portalUrl} target="_blank" rel="noreferrer">{t("Open Developer Portal")}<ArrowUpRight aria-hidden className="size-3.5 text-dc-subtle" /></a>
          </Button>
        </div>
      ) : null}
      {code && page && editing ? (
        <TextEditDialog bot={bot} code={code} kind={editing} edited={(editing === "terms" ? page.terms : page.privacy)?.edited ?? false} open onClose={() => setEditing(null)} />
      ) : null}
    </div>
  );
}

/** Terms of Service or Privacy Policy: the row opens it; Edit and Copy link beside it, under it on a phone. */
function TextRow({ bot, kind, url, edited, updatedAt, ownApp, onEdit }: {
  bot: Pick<Bot, "name">; kind: PublicTextKind; url: string; edited: boolean; updatedAt: string; ownApp: boolean; onEdit: () => void;
}) {
  const { t, date } = useI18n();
  const title = kind === "terms" ? t("Terms of Service") : t("Privacy Policy");
  const note = edited
    ? t("Written by you. Updated {date}.", { date: date(`${updatedAt.slice(0, 10)}T00:00:00Z`, { dateStyle: "medium", timeZone: "UTC" }) })
    : kind === "terms"
      ? ownApp ? t("Ready-made terms. Discord asks for a link to these when you get {name} verified.", { name: bot.name }) : t("Ready-made terms, linked from {name}'s page.", { name: bot.name })
      : ownApp ? t("Ready-made policy. Discord asks for a link to this too.") : t("Ready-made policy, linked from {name}'s page.", { name: bot.name });
  const copy = () =>
    void navigator.clipboard.writeText(url).then(
      () => toast.success(t("Link copied")),
      () => toast.error(t("Couldn't copy the link. Open the page and copy its address.")),
    );
  return (
    <li className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center pr-2 transition-colors has-[>a:hover]:bg-white/4 max-sm:grid-cols-[minmax(0,1fr)] max-sm:pb-2">
      {/* The arrow says it: it opens in a new tab, as the Pages rows do. */}
      <a href={url} target="_blank" rel="noreferrer" className="group/row grid min-w-0 content-center gap-0.5 self-stretch py-3 pr-3 pl-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-sm:min-h-12">
        <span className="flex items-center gap-0.5 text-sm leading-5 font-medium text-dc-strong">
          <span className="truncate">{title}</span>
          <ArrowUpRight aria-hidden className="size-3.5 flex-none text-muted-foreground transition-colors group-hover/row:text-dc-strong" />
        </span>
        <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{note}</span>
      </a>
      <div className="flex items-center gap-1 max-sm:pl-2">
        <Button type="button" variant="ghost" size="sm" className={rowAction} aria-label={t("Edit {page}", { page: title })} onClick={onEdit}>
          <Pencil aria-hidden />{t("Edit")}
        </Button>
        <Button type="button" variant="ghost" size="sm" className={rowAction} aria-label={t("Copy link to {page}", { page: title })} onClick={copy}>
          <Copy aria-hidden />{t("Copy link")}
        </Button>
      </div>
    </li>
  );
}
