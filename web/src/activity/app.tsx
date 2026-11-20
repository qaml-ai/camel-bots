import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, Hash, Inbox } from "lucide-react";
import { toast } from "sonner";
import type { ActivityBot, ActivitySessionResponse } from "@shared/activity";
import { activityPagesId, type PageScope } from "@/api/pages";
import { errorText } from "@/api/queries";
import { Dots } from "@/components/discord/dots";
import { Button } from "@/components/ui/button";
import { useI18n, validLocale } from "@/i18n";
import { cn } from "@/lib/utils";
import { BTN, GREY } from "@/pages/discord/bot/page/actions";
import { MemberDashboard } from "@/pages/discord/bot/page/member-dashboard";
import { useUnsavedGuard } from "@/pages/discord/bot/page/unsaved-guard";
import { activityPagesKey, firstPage } from "./pages";
import type { ActivitySession } from "./session";

/**
 * The Discord Activity: a bot's pages inside Discord, as the members' dashboard draws them (docs/design/pages.md §5).
 * Three dots while the session starts, then the bot, the bots to pick from, or why there is nothing to show.
 */
export function ActivityApp({ session }: { session: ActivitySession }) {
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const { t, locale, accountLocale } = useI18n();
  // The person's Discord language. Until its words are in, the dots stay, so nothing shows in two languages.
  const wanted = state.step === "ready" ? validLocale(state.user.locale) : undefined;
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!wanted || wanted === locale || asked.current === wanted) return;
    asked.current = wanted;
    accountLocale(wanted);
  }, [wanted, locale, accountLocale]);

  if (state.step === "loading" || (wanted && wanted !== locale)) return <Loading />;
  if (state.step === "error") {
    return <Notice error icon={<CircleAlert aria-hidden="true" />} title={t("Couldn't open this")} note={t("Something went wrong. Try again in a moment.")}>
      <Button type="button" variant="grey" className={cn(BTN, GREY)} onClick={() => void session.start()}>{t("Try again")}</Button>
    </Notice>;
  }
  if (state.empty === "dm" || !state.guild) return <Notice icon={<Hash aria-hidden="true" />} title={t("Open this in a server")} note={t("Bots' screens open in servers, not in DMs.")} />;
  if (state.empty === "no_bots") return <NoBots />;
  if (!state.bot) return <Picker session={session} />;
  return <BotScreen key={state.bot.id} session={session} bot={state.bot} user={state.user} guild={state.guild.id} page={state.page} />;
}

/** Discord's safe areas on a phone (activity.css), around every screen. */
const SCREEN = "act-screen flex h-dvh flex-col bg-background";

function Loading() {
  const { t } = useI18n();
  return <main className={SCREEN} aria-busy="true">
    <div role="status" className="act-dots m-auto text-muted-foreground"><Dots /><span className="sr-only">{t("Loading…")}</span></div>
  </main>;
}

/** One card in the middle, in the dashboard's own empty look: an icon, a title, a line, and a button when there is one. */
function Notice({ icon, title, note, error, children }: { icon: ReactNode; title: string; note: string; error?: boolean; children?: ReactNode }) {
  return <main className={SCREEN}>
    <div className="act-center">
      <div className="dash-page act-card"><div className="dash-card"><div role={error ? "alert" : undefined} className={cn("dash-empty", error && "is-error")}>
        <span className="dash-empty-icon">{icon}</span>
        <h1 className="dash-empty-title">{title}</h1>
        <p className="dash-empty-note">{note}</p>
        {children}
      </div></div></div>
    </div>
  </main>;
}

function NoBots() {
  const { t } = useI18n();
  return <Notice icon={<Inbox aria-hidden="true" />} title={t("Nothing to open here")} note={t("No bot in this server has a screen you can open yet.")} />;
}

/**
 * No bot is the Activity's yet and more than one could be: the bots in this server with a page for them, as a list
 * of rows that open, the way a dashboard's own lists do. The one picked is the Activity's for whoever joins later.
 */
function Picker({ session }: { session: ActivitySession }) {
  const { t } = useI18n();
  const bots = useQuery({ queryKey: ["activity", "bots"], queryFn: session.bots, retry: false, refetchOnWindowFocus: false });
  const [busy, setBusy] = useState<string | null>(null);
  if (bots.isError) {
    return <Notice error icon={<CircleAlert aria-hidden="true" />} title={t("Couldn't open this")} note={t("Something went wrong. Try again in a moment.")}>
      <Button type="button" variant="grey" className={cn(BTN, GREY)} onClick={() => void bots.refetch()}>{t("Try again")}</Button>
    </Notice>;
  }
  if (!bots.data) return <Loading />;
  if (!bots.data.length) return <NoBots />;
  const pick = (bot: ActivityBot) => {
    if (busy) return;
    setBusy(bot.id);
    session.choose(bot.id).catch((error: unknown) => {
      setBusy(null);
      toast.error(errorText(error));
    });
  };
  return <main className={SCREEN}>
    <div className="act-center">
      <div className="dash-page act-card"><section className="dash-card" aria-labelledby="act-pick-title" aria-busy={busy ? true : undefined}>
        <div className="dash-card-head"><h1 id="act-pick-title" className="dash-card-title">{t("Pick a bot")}</h1></div>
        <ul className="dash-list act-picks">
          {bots.data.map(bot => <li key={bot.id} className="dash-item is-opens">
            <BotPicture bot={bot} />
            <button type="button" className="dash-open act-pick-name" disabled={busy !== null} onClick={() => pick(bot)}>{bot.name}</button>
            <span className="dash-msg-go" aria-hidden="true">{busy === bot.id ? <Dots /> : <ChevronRight />}</span>
          </li>)}
        </ul>
      </section></div>
    </div>
  </main>;
}

/** A bot's round picture, or its first letter while it has none (or it doesn't load), as the dashboard draws one. */
function BotPicture({ bot }: { bot: ActivityBot }) {
  const [broken, setBroken] = useState<string | null>(null);
  const url = bot.avatarUrl && broken !== bot.avatarUrl ? bot.avatarUrl : null;
  return <span className="dash-pic" aria-hidden="true">
    {url ? <img src={url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(url)} /> : Array.from(bot.name.trim())[0] ?? ""}
  </span>;
}

/**
 * The bot's pages for this person in this server: the members' dashboard with no server menu (an Activity is in one
 * server) and no owner's tools. The open page is kept here: first a button's page, then the one the bot marked to
 * open in Discord, then the first.
 */
function BotScreen({ session, bot, user, guild, page }: { session: ActivitySession; bot: ActivityBot; user: ActivitySessionResponse["user"]; guild: string; page: string | null }) {
  const { t } = useI18n();
  const id = activityPagesId(bot.id);
  const scope = useMemo<PageScope>(() => ({ guild, preview: false, activity: true }), [guild]);
  const pages = useQuery({ queryKey: activityPagesKey(bot.id, guild), queryFn: () => session.pages(guild, bot.id), retry: false, refetchOnWindowFocus: false });
  const [picked, setPicked] = useState<string | null>(null);
  const guard = useUnsavedGuard();
  return <MemberDashboard
    className="act-screen"
    pagesId={id}
    scope={scope}
    pages={pages}
    shown={firstPage(pages.data, picked, page)}
    onPage={setPicked}
    guard={guard}
    manages={bot.rights === "member" ? null : bot.id}
    isOwner={bot.rights === "owner"}
    live
    bot={{ name: bot.name, avatarUrl: bot.avatarUrl }}
    viewer={{ name: user.name, avatarUrl: user.avatarUrl, role: bot.rights === "owner" ? t("Owner") : bot.rights === "manager" ? t("Admin") : t("Member") }}
  />;
}
