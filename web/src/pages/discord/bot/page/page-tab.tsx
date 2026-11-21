import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, Lightbulb, Lock, Pencil, Plus, Shield, Users } from "lucide-react";
import { api, ApiError, type Bot } from "@/api";
import { collaborates } from "@/api/types";
import { keys } from "@/api/queries";
import type { BotPageSummary } from "@/api/pages";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { buildInChat } from "../../chat/chat-store";
import { GREY } from "./actions";
import { ActivityCard } from "./activity-card";
import { PublicPageCard, publicPageQuery } from "./link-card";

/**
 * The servers whose pages the bot's owner can open, once each: the servers the bot is in, without the ones someone
 * else added it to with its public link (`other`). There the owner is anyone, and its pages refuse them ("You no
 * longer have access"), so a dashboard that read the first server of all could fail for good.
 */
export function serversOf(bot: Pick<Bot, "bindings">): Array<{ id: string; name: string }> {
  const seen = new Map<string, string>();
  for (const binding of bot.bindings) if (!binding.other && !seen.has(binding.guildId)) seen.set(binding.guildId, binding.guildName);
  return [...seen].map(([id, name]) => ({ id, name }));
}

/** A list or a page that didn't load, with a way to ask again. */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return <div role="alert" className="grid justify-items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
    <p>{t("Couldn't load this. Try again.")}</p>
    <Button type="button" size="sm" variant="grey" className={GREY} onClick={onRetry}>{t("Retry")}</Button>
  </div>;
}

type Row = BotPageSummary & { notLive: boolean };

const tag = "inline-flex h-[22px] flex-none items-center gap-[5px] rounded text-xs font-medium whitespace-nowrap";
const card = "overflow-hidden rounded-xl border bg-card";
/** "Edit": grey words, a tile behind them on hover. 40px tall on a phone, as every button inside the tab. */
const quiet = "gap-1.5 text-dc-subtle hover:bg-dc-tile hover:text-dc-strong has-[>svg]:px-2 dark:hover:bg-dc-tile max-sm:h-10 max-sm:min-w-10 [&>svg]:text-muted-foreground hover:[&>svg]:text-current";
/** A start-card button: its icon sits closer to the edge than its words. */
const idea = "has-[>svg]:pr-4 max-sm:h-10";

/**
 * The owner's Dashboard tab: the pages people can open today, each with who it is for. It lists what is LIVE. A page
 * that is only in the unpublished draft is listed too, marked "Not live yet", and opens as the draft. A row opens the
 * page at full size (/bots/$botId/dashboard); changing a page happens in the chat with camel-builder.
 *
 * Live means released and in a server of the owner's: the list is the first one's (pages are the same in every
 * server; only their data differs). A bot that isn't there yet has only its draft, so all of its pages are "Not live
 * yet". A released bot that is only in other people's servers (`serversOf`) lists its draft too, and each row opens
 * as the draft, but without the tag: those servers may well have the page, and we cannot tell from here.
 *
 * First, the bot's page on the web (`PublicPageCard`); last, on its own app, how to show it inside Discord (`ActivityCard`).
 * `onUse`: open Share at "Let people use {name}". `onSecret`: open Settings, where its client secret goes in.
 */
export function PageTab({ bot, onUse, onSecret }: { bot: Bot; onUse?: () => void; onSecret?: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const liveGuild = bot.releasedVersion === null ? null : serversOf(bot)[0]?.id ?? null;
  // Live somewhere the owner cannot look: "Not live yet" could be false, so the rows say nothing.
  const liveElsewhere = bot.releasedVersion !== null && liveGuild === null && bot.bindings.some(binding => binding.other);
  const live = useQuery({
    queryKey: keys.pages(bot.id, liveGuild, false), queryFn: () => api.botPages(bot.id, { guild: liveGuild, preview: false }),
    enabled: liveGuild !== null, refetchOnWindowFocus: false, retry: false,
  });
  // The draft is read only when it can hold a page that isn't live: it has changes, or nothing is live.
  const wantDraft = bot.draftChanged || liveGuild === null;
  // No server: the draft is looked at in its test server, which the server knows (it refuses any other).
  const draft = useQuery({
    queryKey: keys.pages(bot.id, null, true), queryFn: () => api.botPages(bot.id, { guild: null, preview: true }),
    enabled: wantDraft, refetchOnWindowFocus: false, retry: false,
  });
  // The link card's read (the same query): the first time, the rows wait for it, so the card never comes after them and
  // pushes them down. A read that failed never holds the tab, and neither does reading it again (`errorUpdateCount`).
  const owner = !collaborates(bot);
  const link = useQuery(publicPageQuery(bot, owner));
  const linkFirst = link.isLoading && link.errorUpdateCount === 0;
  const ask = (text: string) => {
    buildInChat({ id: bot.id, name: bot.name }, text);
    void navigate({ to: "/" });
  };
  const addPage = () => ask(t("Add a page to {bot}'s dashboard that ", { bot: bot.name }));

  // What's live must load. The draft only adds to it, so a draft that doesn't load leaves the live rows as they are.
  // With nothing live, a draft that doesn't build yet (400) simply has no pages to list.
  const unbuilt = draft.error instanceof ApiError && draft.error.status === 400;
  const failed = liveGuild !== null ? live.isError : draft.isError && !unbuilt;
  const loading = !failed && (linkFirst || (liveGuild !== null && !live.data) || (wantDraft && !draft.data && !draft.isError));
  const rows: Row[] = [
    ...(live.data ?? []).map(page => ({ ...page, notLive: false })),
    ...(draft.data ?? []).filter(page => !live.data?.some(other => other.id === page.id)).map(page => ({ ...page, notLive: true })),
  ];
  // The Settings page made from the bot's settings is not a page of its own.
  const hasOwn = rows.some(row => !row.generated);

  const linkCard = <PublicPageCard bot={bot} owner={owner} onUse={onUse} />;
  if (failed) return <section aria-label={t("Dashboard")} className="grid gap-6">{linkCard}<LoadError onRetry={() => { void live.refetch(); if (wantDraft) void draft.refetch(); }} /></section>;
  if (loading) return <section aria-label={t("Dashboard")} aria-busy="true" className="grid gap-6">{linkCard}<div className="grid gap-2">
    <span className="sr-only">{t("Loading…")}</span><Skeleton className="h-4 w-16" /><Skeleton className="h-[72px] w-full rounded-xl" /><Skeleton className="h-[72px] w-full rounded-xl" />
  </div></section>;
  return <section aria-label={t("Dashboard")} className="grid gap-6">
    {linkCard}
    {hasOwn ? null : <div className={`${card} p-4`}>
      <h3 className="text-base leading-5 font-semibold text-dc-strong">{t("Add pages to {bot}'s dashboard", { bot: bot.name })}</h3>
      <p className="mt-1 text-[13px] leading-[18px] text-pretty text-muted-foreground">{t("Pages your members and admins open on the web.")}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" variant="grey" className={idea} onClick={() => ask(t("Suggest three pages for {bot}'s dashboard.", { bot: bot.name }))}>
          <Lightbulb aria-hidden className="text-dc-subtle" />{t("Suggest some pages")}
        </Button>
        <Button type="button" variant="grey" className={idea} onClick={addPage}><Pencil aria-hidden className="text-dc-subtle" />{t("Something else")}</Button>
      </div>
    </div>}
    {rows.length || hasOwn ? <div className="grid gap-2">
      <h3 className="text-xs leading-4 font-bold tracking-[0.02em] text-muted-foreground uppercase">{t("Pages")}</h3>
      <ul className={`${card} [&>li+li]:border-t`}>
        {rows.map(row => {
          const title = row.generated ? t("Settings") : row.title;
          const notLive = row.notLive && !liveElsewhere;
          return <li key={`${row.notLive}:${row.id}`} className="grid min-h-[72px] grid-cols-[minmax(0,1fr)_auto] items-center pr-2 transition-colors has-[>a:hover]:bg-white/4">
            {/* The arrow says it, as in Discord: the dashboard opens in a new tab, and this tab stays behind as the way back. */}
            <Link to="/bots/$botId/dashboard" params={{ botId: bot.id }} search={{ page: row.id, ...(row.notLive ? { preview: true } : {}) }} target="_blank" rel="noreferrer"
              className="group/row grid min-w-0 content-center gap-1.5 self-stretch py-3 pr-3 pl-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-sm:min-h-12">
              <span className="flex items-center gap-0.5 text-sm leading-5 font-medium text-dc-strong">
                <span className="truncate">{title}</span>
                <ArrowUpRight aria-hidden className="size-3.5 flex-none text-muted-foreground transition-colors group-hover/row:text-dc-strong" />
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground max-sm:flex-wrap max-sm:gap-y-1">
                {row.access ? <Audience access={row.access} /> : null}
                {notLive ? <span className={`${tag} px-[7px] text-muted-foreground shadow-[inset_0_0_0_1px_rgb(255_255_255/0.14)]`}>{t("Not live yet")}</span> : null}
                {row.generated ? <>
                  {row.access || notLive ? <span aria-hidden className="max-sm:hidden">·</span> : null}
                  <span className="min-w-0 text-pretty max-sm:basis-full sm:truncate">{t("Made for you from {bot}'s settings.", { bot: bot.name })}</span>
                </> : null}
              </span>
            </Link>
            {/* The Settings page is made from the bot's settings, which its Settings tab changes: nothing to edit here. */}
            {row.generated ? null : <Button type="button" variant="ghost" size="sm" className={quiet} aria-label={t("Edit {page}", { page: title })}
              onClick={() => ask(t("On {bot}'s {page} page, ", { bot: bot.name, page: title }))}>
              <Pencil aria-hidden className="size-3.5" />{t("Edit")}
            </Button>}
          </li>;
        })}
        {/* The start card above already asks for a first page. */}
        {hasOwn ? <li>
          <button type="button" className="grid min-h-[72px] w-full grid-cols-[20px_minmax(0,1fr)] items-center gap-x-3 px-4 py-3 text-left outline-none transition-colors hover:bg-white/4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" onClick={addPage}>
            <Plus aria-hidden className="size-[18px] justify-self-center text-dc-subtle" />
            <span className="grid gap-0.5">
              <span className="text-sm leading-5 font-medium text-dc-strong">{t("Add a page")}</span>
              <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{t("Tell camel-builder what you want on it.")}</span>
            </span>
          </button>
        </li> : null}
      </ul>
    </div> : null}
    <ActivityCard bot={bot} owner={owner} hasPage={rows.length > 0} onSecret={onSecret} />
  </section>;
}

/** Who a page is for, as a small tag. */
function Audience({ access }: { access: NonNullable<BotPageSummary["access"]> }) {
  const { t } = useI18n();
  const Icon = access === "member" ? Users : access === "guildAdmin" ? Shield : Lock;
  return <span className={`${tag} bg-dc-tile pr-[7px] pl-1.5 text-dc-subtle`}>
    <Icon aria-hidden className="size-3" />
    {access === "member" ? t("Server members") : access === "guildAdmin" ? t("Server admins") : t("Only you")}
  </span>;
}
