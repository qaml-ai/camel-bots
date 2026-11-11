import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useSearch } from "@tanstack/react-router";
import { Inbox, Link2Off, LogIn, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, type ReactNode, type Ref } from "react";
import { toast } from "sonner";
import { api, ApiError, type Me } from "@/api";
import { publicPagesId, type BotPageView, type PageScope } from "@/api/pages";
import type { PublicBot, PublicDashboard } from "@/api/types";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { pictureColor } from "@/lib/create-flow";
import { TERMS_VERSION } from "@/lib/legal";
import { DashboardFrame, type FrameServer } from "@/pages/discord/bot/page/frame";
import { LoadError } from "@/pages/discord/bot/page/page-tab";
import { PageView } from "@/pages/discord/bot/page/render";
import { PageLoading } from "@/pages/discord/bot/page/surface";
import { UnsavedGuarded, useUnsavedGuard } from "@/pages/discord/bot/page/unsaved-guard";
import { usePageSource, usePageView } from "@/pages/discord/bot/page/use-page";
import { DiscordSignIn, focusSignInNext, takeSignInFocus } from "@/pages/discord/signed-out";
import { ServerSettingsForm } from "@/pages/settings/server-pages";
import { Gate, gateCta, MAKE_OFF } from "./public-bot-page";
import { GateLoading, PublicLoading, PublicShell } from "./public-shell";

/**
 * A bot's dashboard for the people in its servers (`/b/<code>/dashboard`, from its public page). Signed out: the bot's
 * card (About-Private's look) and Sign in with Discord. Signed in: the pages of a server where they have one to open, as its
 * owner's frame draws them (Dash-Member), with their own rights there ("Member" or "Admin"): no Edit, Settings for a
 * server's managers only, Sign out after their name, and the way back to its page ("{name}'s page"). Its owner and editors go to
 * their own full view. Someone in no server with it is told so, and how to sign in as the account that is.
 *
 * The bot's id is never in the address, and a plain member never gets it: the pages are asked for by the code
 * (PageScope.code), and kept in the cache as `public:<code>`.
 */
export function PublicDashboardPage({ code, me }: { code: string; me: Me }) {
  const { t } = useI18n();
  const search = useSearch({ from: "/b/$code/dashboard" });
  // The bot's look: the About page's own read, so coming from it shows at once.
  const found = useQuery({ queryKey: ["public-bots", code], queryFn: () => api.publicBot(code), retry: false });
  const shared = useQuery({ queryKey: ["public-bots", code, "dashboard", me.id], queryFn: () => api.publicDashboard(code), retry: false, refetchOnWindowFocus: false });
  const title = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  const settled = found.status !== "pending" && shared.status !== "pending";
  useEffect(() => {
    if (!settled || !retried.current) return;
    retried.current = false;
    title.current?.focus();
  }, [settled]);
  const name = found.data?.bot.name;
  useEffect(() => {
    if (name) document.title = t("{name}'s dashboard", { name });
  }, [name, t]);
  const signOut = useSignOutHere(code);

  const failed = found.error ?? shared.error;
  // Every card below is the bot's own, in About-Private's shape, once the bot is known.
  const known = found.data?.bot;
  // Discord refused their sign-in (an account that signed in without Discord; a 401, taken back in Discord, also ends
  // the session here, main.tsx, and the signed-out card says the same): the sign-in card again, with Sign in again.
  // Never a card that loads for good.
  if (!found.error && refusedSignIn(shared.error)) {
    return <PublicShell code={code}>{known ? <SignInCard code={code} bot={known} titleRef={title} again /> : <GateLoading />}</PublicShell>;
  }
  if (failed) {
    const status = failed instanceof ApiError ? failed.status : 0;
    const why = failed instanceof ApiError ? failed.code : "";
    if (status === 404 && why === "pages_off" && known) {
      return <PublicShell code={code}>
        <Gate titleRef={title} bot={known} icon={<Inbox aria-hidden />} title={t("{name} has nothing for you here yet.", { name: known.name })}>
          <BackTo code={code} name={known.name} />
        </Gate>
      </PublicShell>;
    }
    if (status === 404) return <PublicShell code={code}><LinkOff titleRef={title} /></PublicShell>;
    const retry = () => {
      retried.current = true;
      if (found.isError) void found.refetch();
      if (shared.isError) void shared.refetch();
    };
    const again = <Button variant="grey" className={gateCta} onClick={retry}>{t("Try again")}</Button>;
    if (!known) {
      return <PublicShell code={code}>
        <Gate titleRef={title} icon={<TriangleAlert aria-hidden className="size-8" />} title={t("Couldn't load this bot")} note={<span role="alert">{errorText(failed)}</span>}>{again}</Gate>
      </PublicShell>;
    }
    // Their servers weren't checked (Discord didn't answer, most often): nothing is shown until they are.
    const discord = status === 503 || status === 429;
    return <PublicShell code={code}>
      <Gate
        titleRef={title}
        bot={known}
        icon={<TriangleAlert aria-hidden />}
        title={t("Couldn't check your servers")}
        note={<span role="alert">{discord ? t("Discord didn't answer. Try again in a moment.") : errorText(failed)}</span>}
      >
        {again}
        <Button asChild variant="text-link" className={quiet}><Link to="/b/$code" params={{ code }} activeOptions={{ exact: true }}>{t("Back to {name}", { name: known.name })}</Link></Button>
      </Gate>
    </PublicShell>;
  }
  if (!known || !shared.data) return <PublicLoading code={code} />;
  // Its owner and editors have their own full view, with everything in it.
  if (shared.data.owner && shared.data.botId) {
    return <Navigate to="/bots/$botId/dashboard" params={{ botId: shared.data.botId }} search={{ server: search.server, page: search.page }} replace />;
  }
  if (!shared.data.servers.length) {
    return <PublicShell code={code}>
      <Gate
        titleRef={title}
        bot={known}
        icon={<Inbox aria-hidden />}
        title={t("No pages for you here yet")}
        note={t("You're signed in as {user}. If you have another Discord account, sign out and try that one.", { user: me.name })}
      >
        <BackTo code={code} name={known.name} />
        <Button variant="text-link" className={quiet} disabled={signOut.isPending} onClick={() => signOut.mutate()}>{t("Sign out")}</Button>
      </Gate>
    </PublicShell>;
  }
  return <Member code={code} me={me} bot={known} shared={shared.data} onSignOut={() => signOut.mutate()} />;
}

/** Discord refused the person's sign-in when this page checked their servers: taken back (401), or not Discord's. */
const refusedSignIn = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.code === "discord_required");

/** A card's quiet second button, under its grey one: 36px, 44px to tap on a phone. */
const quiet = "ab-gate-quiet h-9 text-muted-foreground hover:text-dc-strong max-[600px]:h-11";

/**
 * Signed out: the bot's card, what signing in opens, and Sign in with Discord with the Terms line under it. The sign-in
 * comes back here (this address) and says where it came from (`dash-<code>`).
 */
export function PublicDashboardSignIn({ code }: { code: string }) {
  const { t } = useI18n();
  const found = useQuery({ queryKey: ["public-bots", code], queryFn: () => api.publicBot(code), retry: false });
  const title = useRef<HTMLHeadingElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const retried = useRef(false);
  const settled = found.status !== "pending";
  useEffect(() => {
    if (!settled) return;
    // Just signed out from the dashboard: Sign in takes the focus, as the menu's Sign out does elsewhere.
    if (takeSignInFocus()) button.current?.focus();
    else if (retried.current) title.current?.focus();
    retried.current = false;
  }, [settled]);
  const name = found.data?.bot.name;
  useEffect(() => {
    if (name) document.title = t("{name}'s dashboard", { name });
  }, [name, t]);
  // Signed out because Discord refused this page's check of their servers (main.tsx ends the session on a 401): the
  // same sign-in, as "Sign in again". Signing out here forgets that check (useSignOutHere), so it says the usual.
  const client = useQueryClient();
  const again = client.getQueryCache().findAll({ queryKey: ["public-bots", code, "dashboard"] }).some(query => refusedSignIn(query.state.error));

  let body: ReactNode;
  if (found.isError) {
    body = found.error instanceof ApiError && found.error.status === 404 ? <LinkOff titleRef={title} /> : (
      <Gate titleRef={title} icon={<TriangleAlert aria-hidden className="size-8" />} title={t("Couldn't load this bot")} note={<span role="alert">{errorText(found.error)}</span>}>
        <Button
          variant="grey"
          className={gateCta}
          onClick={() => {
            retried.current = true;
            void found.refetch();
          }}
        >
          {t("Try again")}
        </Button>
      </Gate>
    );
  } else if (!found.data) {
    body = <GateLoading />;
  } else {
    body = <SignInCard code={code} bot={found.data.bot} titleRef={title} buttonRef={button} again={again} />;
  }
  return <PublicShell code={code}>{body}</PublicShell>;
}

/**
 * The bot's card to sign in from: what signing in opens, then what we see of them, above the button and its Terms
 * line. The sign-in comes back to this address and says where it came from (`dash-<code>`). `again`: they are signed
 * in, but Discord refused it, so the same sign-in says "Sign in again".
 */
function SignInCard({ code, bot, titleRef, buttonRef, again }: { code: string; bot: PublicBot["bot"]; titleRef: Ref<HTMLHeadingElement>; buttonRef?: Ref<HTMLButtonElement>; again?: boolean }) {
  const { t } = useI18n();
  return (
    <Gate
      titleRef={titleRef}
      bot={bot}
      icon={<LogIn aria-hidden />}
      title={t("Sign in to see {name}'s pages for your server.", { name: bot.name })}
      note={t("We see your Discord name, picture, email and which servers you're in. We can't read your messages or post as you.")}
    >
      <DiscordSignIn
        buttonRef={buttonRef}
        buttonClassName={gateCta}
        termsClassName="ab-gate-terms"
        label={again ? t("Sign in again") : undefined}
        onClick={() => api.signIn({ agree: TERMS_VERSION, ref: `dash-${code}` })}
      />
    </Gate>
  );
}

/**
 * The dashboard itself, in one of the servers they share with the bot (`server` in the address; the first one, by
 * name, when it names none of them). The page and the server stay in the address without a step back for each.
 */
function Member({ code, me, bot, shared, onSignOut }: { code: string; me: Me; bot: PublicBot["bot"]; shared: PublicDashboard; onSignOut: () => void }) {
  const { t } = useI18n();
  const search = useSearch({ from: "/b/$code/dashboard" });
  const navigate = useNavigate({ from: "/b/$code/dashboard" });
  const current = shared.servers.find(server => server.id === search.server) ?? shared.servers[0]!;
  const guild = current.id;
  const id = publicPagesId(code);
  const scope = useMemo<PageScope>(() => ({ guild, preview: false, code }), [guild, code]);
  // The list before stays while another server's loads, so the frame doesn't empty.
  const pages = useQuery({
    queryKey: keys.pages(id, guild, false), queryFn: () => api.botPages(id, scope),
    refetchOnWindowFocus: false, retry: false, placeholderData: keepPreviousData,
  });
  const settled = !!pages.data && !pages.isPlaceholderData;
  const shown = pages.data?.find(page => page.id === search.page)?.id ?? pages.data?.[0]?.id ?? null;
  const view = usePageView(id, shown, scope, settled);

  // While a Settings block (a manager's) has unsaved changes, a press that would throw them away is held back, as on
  // the owner's dashboard: another page, another server, About and Sign out.
  const guard = useUnsavedGuard();
  const open = (to: { page?: string; server?: string }) => void navigate({ search: prev => ({ ...prev, ...to }), replace: true });
  const toPage = (page: string) => (page === shown ? open({ page }) : guard.leave(() => open({ page })));
  const toServer = (server: string) => (server === guild ? open({ server }) : guard.leave(() => open({ server })));
  const servers: FrameServer[] = shared.servers.map(({ id: serverId, name, iconUrl }) => ({ id: serverId, name, iconUrl }));
  const emoji = bot.avatarEmoji ?? "🤖";
  // Settings blocks are a manager's, in the server they manage.
  const manages = current.rights === "manager" ? shared.botId : null;

  return <div className="flex h-dvh flex-col bg-background"><UnsavedGuarded guard={guard}>
    <div className="min-h-0 flex-1 overflow-auto">
      <DashboardFrame
        bot={{ name: bot.name, avatarUrl: bot.picture, face: { emoji, color: pictureColor(emoji, bot.avatarColor) } }}
        pages={(pages.data ?? []).map(page => ({ id: page.id, title: page.generated ? t("Settings") : page.title, access: page.access }))}
        page={shown}
        onPage={toPage}
        servers={servers}
        server={guild}
        onServer={toServer}
        viewer={{ name: me.name, avatarUrl: me.avatarUrl ?? null, role: current.rights === "manager" ? t("Admin") : t("Member") }}
        onSignOut={() => guard.leave(onSignOut)}
        // Exact: this address is under its About page's, which would otherwise count it as the page open.
        tabsEnd={<Link
          to="/b/$code"
          params={{ code }}
          activeOptions={{ exact: true }}
          className="dash-nav-item dash-focus-in"
          onClick={(event) => {
            if (!guard.unsaved()) return;
            event.preventDefault();
            guard.leave(() => {});
          }}
        ><span className="dash-nav-title">{t("{name}'s page", { name: bot.name })}</span></Link>}
      >
        {pages.isError ? <LoadError onRetry={() => void pages.refetch()} />
          : !settled ? <PageLoading />
          // No page for them in this server (every page is the admins', say): the pages' own empty card.
          : shown === null ? <div className="dash-card"><div className="dash-empty">
            <span className="dash-empty-icon"><Inbox aria-hidden="true" /></span>
            <p className="dash-empty-title">{t("{name} has nothing for you here yet.", { name: bot.name })}</p>
          </div></div>
          : view.isError ? <LoadError onRetry={() => void view.refetch()} />
          : !view.data ? <PageLoading />
          : <Surface key={`${guild}:${shown}:${view.data.version}`} code={code} botName={bot.name} guild={guild} manages={manages} view={view.data} reload={() => void view.refetch()} />}
      </DashboardFrame>
    </div>
  </UnsavedGuarded></div>;
}

/** A loaded page, drawn for someone in its server: never as its owner, and Settings only for the server's manager. */
function Surface({ code, botName, guild, manages, view, reload }: { code: string; botName: string; guild: string; manages: string | null; view: BotPageView; reload: () => void }) {
  const scope = useMemo<PageScope>(() => ({ guild, preview: false, code }), [guild, code]);
  const renderSettings = useCallback((fields?: readonly string[]) => (manages ? <ServerSettingsForm guild={guild} bot={manages} fields={fields} onSaved={reload} /> : null), [guild, manages, reload]);
  const host = usePageSource(publicPagesId(code), view, scope, { isOwner: false, renderSettings, reload, botName });
  return <PageView host={host} />;
}

/** Sign out and stay: the sign-in card shows here, and signing in again comes back to this address. */
function useSignOutHere(code: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: () => {
      focusSignInNext();
      client.removeQueries({ queryKey: ["public-bots", code, "dashboard"] });
      client.removeQueries({ queryKey: ["bots", publicPagesId(code)] });
      client.removeQueries({ queryKey: keys.bots });
      client.setQueryData(keys.me, null);
    },
    onError: (error) => void toast.error(errorText(error)),
  });
}

function BackTo({ code, name }: { code: string; name: string }) {
  const { t } = useI18n();
  return <Button asChild variant="grey" className={gateCta}><Link to="/b/$code" params={{ code }} activeOptions={{ exact: true }}>{t("Back to {name}", { name })}</Link></Button>;
}

/** As on its About page: the link stopped working (off, replaced, or the team's block). */
function LinkOff({ titleRef }: { titleRef: Ref<HTMLHeadingElement> }) {
  const { t } = useI18n();
  return (
    <Gate titleRef={titleRef} icon={<Link2Off aria-hidden className="size-8" />} title={t("This link doesn't work anymore")} note={t("Ask whoever posted it for a new one.")}>
      <Button asChild variant="blurple" className={gateCta}><a href={MAKE_OFF}>{t("Make your own bot")}</a></Button>
    </Gate>
  );
}
