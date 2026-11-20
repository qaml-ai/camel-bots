import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeftRight, Check, ChevronRight, CircleAlert, ExternalLink, Hash, Inbox, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { toast } from "sonner";
import type { ActivityBot, ActivitySessionResponse } from "@shared/activity";
import type { PageScope } from "@/api/pages";
import { errorText } from "@/api/queries";
import { Dots } from "@/components/discord/dots";
import { Button } from "@/components/ui/button";
import { useI18n, validLocale } from "@/i18n";
import { pictureColor } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { BTN, GREY } from "@/pages/discord/bot/page/actions";
import { MemberDashboard } from "@/pages/discord/bot/page/member-dashboard";
import { useUnsavedGuard } from "@/pages/discord/bot/page/unsaved-guard";
import { activityBotsKey, activityPagesKey, firstPage, settingsUrl } from "./pages";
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
  if (state.step === "error") return <Failed onRetry={() => void session.start()} />;
  if (state.empty === "dm" || !state.guild) return <Notice icon={<Hash aria-hidden="true" />} title={t("Open this in a server")} note={t("Bot screens only open in servers. Open it from a server channel.")} />;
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

function Failed({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return <Notice error icon={<CircleAlert aria-hidden="true" />} title={t("Couldn't open this")} note={t("Something went wrong. Try again in a moment.")}>
    {/* The one thing to do here, so the primary button. */}
    <Button type="button" variant="blurple" className={BTN} onClick={onRetry}>{t("Try again")}</Button>
  </Notice>;
}

function NoBots() {
  const { t } = useI18n();
  return <Notice icon={<Inbox aria-hidden="true" />} title={t("Nothing to open here")} note={t("No bot in this server has a screen you can open yet.")} />;
}

/** The bots in this server with a page for this person, as GET /api/bots lists them; one query for the picker and Switch bot. */
const useBots = (session: ActivitySession) => useQuery({ queryKey: activityBotsKey, queryFn: session.bots, retry: false, refetchOnWindowFocus: false });

/** Show `bot`: POST /api/bot, after which the shell draws that bot's pages. A press while one is under way does nothing. */
function usePick(session: ActivitySession) {
  const [busy, setBusy] = useState<string | null>(null);
  const pick = (bot: string) => {
    if (busy) return;
    setBusy(bot);
    session.choose(bot).catch((error: unknown) => {
      setBusy(null);
      toast.error(errorText(error));
    });
  };
  return { busy, pick };
}

/**
 * No bot is the Activity's yet and more than one could be: the bots in this server with a page for them, as a list
 * of rows that open, the way a dashboard's own lists do. The one picked is the Activity's for whoever joins later.
 */
function Picker({ session }: { session: ActivitySession }) {
  const bots = useBots(session);
  const { busy, pick } = usePick(session);
  if (bots.isError) return <Failed onRetry={() => void bots.refetch()} />;
  if (!bots.data) return <Loading />;
  if (!bots.data.length) return <NoBots />;
  return <main className={SCREEN}>
    <div className="act-center">
      <div className="dash-page act-card"><BotList bots={bots.data} busy={busy} onPick={pick} /></div>
    </div>
  </main>;
}

/**
 * "Pick a bot": each bot's picture and name, the whole row its button. `current`, in Switch bot: the bot on screen,
 * with a check where the others have their chevron. `close`: the X at the end of the head, in Switch bot.
 */
function BotList({ bots, current, busy, onPick, title, close }: {
  bots: readonly ActivityBot[]; current?: string; busy: string | null; onPick: (bot: string) => void; title?: ReactNode; close?: ReactNode;
}) {
  const { t } = useI18n();
  return <section className="dash-card" aria-label={t("Pick a bot")} aria-busy={busy ? true : undefined}>
    <div className="dash-card-head">
      {title ?? <h1 className="dash-card-title">{t("Pick a bot")}</h1>}
      {close ? <span className="dash-head-act">{close}</span> : null}
    </div>
    <ul className="dash-list act-picks">
      {bots.map(bot => <li key={bot.id} className="dash-item is-opens">
        <BotPicture bot={bot} />
        <button type="button" className="dash-open act-pick-name" disabled={busy !== null} aria-current={bot.id === current ? "true" : undefined} onClick={() => onPick(bot.id)}>{bot.name}</button>
        <span className="dash-msg-go" aria-hidden="true">{busy === bot.id ? <Dots /> : bot.id === current ? <Check className="act-pick-current" /> : <ChevronRight />}</span>
      </li>)}
    </ul>
  </section>;
}

/** A bot with no picture: its emoji on its colour, as the app draws one; with neither, its first letter. */
const faceOf = (bot: ActivityBot) => (bot.avatarEmoji ? { emoji: bot.avatarEmoji, color: pictureColor(bot.avatarEmoji, bot.avatarColor) } : undefined);

/** A bot's round picture, else its face (one that doesn't load counts as none), as the dashboard draws one. */
function BotPicture({ bot }: { bot: ActivityBot }) {
  const [broken, setBroken] = useState<string | null>(null);
  const url = bot.avatarUrl && broken !== bot.avatarUrl ? bot.avatarUrl : null;
  const face = faceOf(bot);
  if (url) return <span className="dash-pic" aria-hidden="true"><img src={url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(url)} /></span>;
  if (face) return <span className="dash-pic dash-pic-emoji" style={face.color ? ({ background: face.color } as CSSProperties) : undefined} aria-hidden="true">{face.emoji}</span>;
  return <span className="dash-pic" aria-hidden="true">{Array.from(bot.name.trim())[0] ?? ""}</span>;
}

/**
 * The bot's pages for this person in this server: the members' dashboard with no server menu (an Activity is in one
 * server) and no owner's tools. Where the server menu would be, Switch bot, when this server has more than one bot
 * for them. A manager's Settings block is a card that opens them on the web. The open page is kept here: first a
 * button's page, then the one the bot marked to open in Discord, then the first.
 */
function BotScreen({ session, bot, user, guild, page }: { session: ActivitySession; bot: ActivityBot; user: ActivitySessionResponse["user"]; guild: string; page: string | null }) {
  const { t } = useI18n();
  // The bot's own id names its pages: the server's picker routes take it (/activity/api/servers/:guild/bots/:bot/...).
  const id = bot.id;
  const scope = useMemo<PageScope>(() => ({ guild, preview: false, activity: true }), [guild]);
  const pages = useQuery({ queryKey: activityPagesKey(bot.id, guild), queryFn: () => session.pages(guild, bot.id), retry: false, refetchOnWindowFocus: false });
  const bots = useBots(session);
  const [picked, setPicked] = useState<string | null>(null);
  const guard = useUnsavedGuard();
  const settingsCard = useCallback((alone: boolean) => <SettingsCard untitled={alone} onOpen={() => session.openLink(settingsUrl(bot, guild))} />, [session, bot, guild]);
  return <MemberDashboard
    className="act-screen"
    pagesId={id}
    scope={scope}
    pages={pages}
    shown={firstPage(pages.data, picked, page)}
    onPage={setPicked}
    guard={guard}
    manages={bot.rights === "member" ? null : bot.id}
    settingsCard={settingsCard}
    isOwner={bot.rights === "owner"}
    live
    bot={{ name: bot.name, avatarUrl: bot.avatarUrl, face: faceOf(bot) }}
    serverSlot={bots.data && bots.data.length > 1 ? <SwitchBot session={session} bots={bots.data} current={bot.id} /> : undefined}
    viewer={{ name: user.name, avatarUrl: user.avatarUrl, role: bot.rights === "owner" ? t("Owner") : bot.rights === "manager" ? t("Admin") : t("Member") }}
  />;
}

/**
 * A manager's `<Settings/>` (and the Settings page a bot is given): no settings in an Activity yet, so a card, in a
 * page's own card look, that opens them on the web through Discord's "leaving Discord" step. `untitled`: it is alone
 * on a page titled Settings, whose tab already says so.
 */
function SettingsCard({ onOpen, untitled }: { onOpen: () => void; untitled: boolean }) {
  const { t } = useI18n();
  return <section className="dash-card" aria-label={t("Settings")}>
    <div className="dash-card-head"><div className="dash-card-words">
      {untitled ? null : <h3 className="dash-card-title">{t("Settings")}</h3>}
      <p className="dash-card-note">{t("Change this bot's settings on the web.")}</p>
    </div></div>
    <div className="dash-card-body"><div className="dash-btns">
      <Button type="button" variant="grey" className={cn(BTN, GREY)} onClick={onOpen}>{t("Open settings")}<ExternalLink aria-hidden="true" /></Button>
    </div></div>
  </section>;
}

/** A phone, as the page's windows count one (window.tsx, PHONE): Switch bot is a sheet from the bottom there. */
const PHONE = "(max-width: 559.98px)";

function usePhone() {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const change = () => setPhone(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return phone;
}

/**
 * Where the server menu sits, in its look: Switch bot, which opens the picker: a card over the page on a computer, the
 * frame's own sheet from the bottom on a phone (the viewer's, frame.tsx). Picking another bot makes it this session's
 * (POST /api/bot) and draws its pages; picking the one on screen only closes it.
 */
function SwitchBot({ session, bots, current }: { session: ActivitySession; bots: readonly ActivityBot[]; current: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { busy, pick } = usePick(session);
  const phone = usePhone();
  const onPick = (bot: string) => (bot === current ? setOpen(false) : pick(bot));
  return <div className="dash-server act-switch">
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger className="dash-server-pick dash-focus-in">
        <ArrowLeftRight className="act-switch-icon" aria-hidden="true" />
        <span className="dash-server-name">{t("Switch bot")}</span>
      </Dialog.Trigger>
      <Dialog.Portal>
        {phone ? <>
          <Dialog.Overlay className="dash-sheet-dim act-sheet-dim" />
          <Dialog.Content className="dash-sheet act-sheet" aria-describedby={undefined} aria-busy={busy ? true : undefined}>
            <div className="dash-sheet-grab" aria-hidden="true" />
            <div className="dash-sheet-head"><Dialog.Title className="dash-sheet-name">{t("Pick a bot")}</Dialog.Title></div>
            <div className="dash-sheet-list">
              {bots.map(bot => <button key={bot.id} type="button" className="dash-sheet-row dash-focus-in" disabled={busy !== null} aria-current={bot.id === current ? "true" : undefined} onClick={() => onPick(bot.id)}>
                <BotPicture bot={bot} />
                <span className="min-w-0 truncate">{bot.name}</span>
                <span className="act-sheet-end" aria-hidden="true">{busy === bot.id ? <Dots /> : bot.id === current ? <Check /> : null}</span>
              </button>)}
            </div>
          </Dialog.Content>
        </> : (
          // The dim is the box that scrolls, so a short frame reaches every row; a press on it closes.
          <Dialog.Overlay className="act-dim">
            <Dialog.Content className="dash-page act-card act-dialog" aria-describedby={undefined}>
              <BotList
                bots={bots}
                current={current}
                busy={busy}
                onPick={onPick}
                title={<Dialog.Title className="dash-card-title">{t("Pick a bot")}</Dialog.Title>}
                close={<Dialog.Close className="act-close dash-focus" aria-label={t("Close")}><X aria-hidden="true" /></Dialog.Close>}
              />
            </Dialog.Content>
          </Dialog.Overlay>
        )}
      </Dialog.Portal>
    </Dialog.Root>
  </div>;
}
