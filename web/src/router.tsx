import { translate as translateText } from "@/i18n";
import { toast } from "sonner";
import { CreatorsPage } from "@/pages/creators";
import { FreeCreditsPage } from "@/pages/free-credits";
import { SettingsPage, SETTINGS_SECTIONS, settingsLink, type SettingsSection } from "@/pages/settings/settings-page";
import { ReferralLanding } from "@/pages/referrals";
import { useReferrals } from "@/api/queries";
import { referralNotice } from "@/lib/referral-notice";
import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, createRoute, createRouter, Link, Navigate, Outlet, redirect, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useRef } from "react";
import { z } from "zod";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DiscordLayout } from "@/components/discord/shell";
import { RequireMe } from "@/pages/require-me";
import { PublicLoading } from "@/pages/public-shell";
import { CreateFlow } from "@/pages/discord/create/create-flow";
import { StartFromTemplate } from "@/pages/discord/create/start-template";
import { StartFromIdea } from "@/pages/discord/create/start-idea";
import { chatUi } from "@/pages/discord/chat/chat-store";
import { BotsFailed } from "@/pages/discord/bots-failed";
import { PageError } from "@/pages/page-error";
import { NotAllowed } from "@/pages/ops/not-allowed";
import { api, type Me } from "@/api";
import { keys, useBots, useMe } from "@/api/queries";
import { tellBooted } from "@/lib/app-start";
import { MAX_START_ADD_LENGTH } from "@shared/create-flow-steps";

// The bot page (its dashboard): it loads when first opened.
const loadDiscordBotPage = () => import("@/pages/discord/bot/bot-page");
const DiscordBotPage = lazy(() => loadDiscordBotPage().then((module) => ({ default: module.DiscordBotPage })));
// Home: the chat with camel-builder.
const ChatPage = lazy(() => import("@/pages/discord/chat/chat-page").then((module) => ({ default: module.ChatPage })));
import { signinErrorText } from "@/lib/errors";
import { useNotice } from "@/lib/use-notice";

import { T } from "@/i18n";

/** Tells the server the app started for someone signed in (lib/app-start.ts): where new accounts stop, for operations. */
function BootBeacon() {
  const user = useMe().data?.id;
  useEffect(() => {
    if (user) tellBooted(user, api.booted);
  }, [user]);
  return null;
}

/** After a sign-in through an invite (`?referred=1`), its toast, once; nothing else asks for the referrals then. */
function ReferralToast() {
  const referrals = useReferrals(new URL(window.location.href).searchParams.get("referred") === "1");
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("referred") !== "1" || !referrals.data) return;
    const message = referralNotice(referrals.data.invitedBy);
    url.searchParams.delete("referred");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    if (message) toast.success(message);
  }, [referrals.data]);
  return null;
}

/** Settings over whatever page is open, while the address has `settings` (settingsLink); after the Terms, when they're asked. */
function SettingsOver() {
  const settings = root.useSearch({ select: (search) => search.settings });
  const me = useMe().data;
  return settings !== undefined && me?.termsAgreed ? <SettingsPage me={me} section={settings || undefined} /> : null;
}

const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  /** `settings`: Settings open over this page, at that section ("" for none), shown as /settings/<section>. */
  validateSearch: z.object({ settings: z.enum(["", ...SETTINGS_SECTIONS]).optional().catch(undefined) }),
  component: () => (
    <TooltipProvider delayDuration={300}>
      <BootBeacon />
      <ReferralToast />
      <DiscordLayout>
        <Outlet />
      </DiscordLayout>
      <SettingsOver />
      {/* A notice at the top (the create flow's "didn't save") sits under the headers, clear of their buttons. */}
      <Toaster position="bottom-right" offset={{ top: 100 }} />
    </TooltipProvider>
  ),
  notFoundComponent: () => (
    <div className="grid min-h-dvh place-items-center p-6 text-center">
      <div>
        <div className="text-5xl">🫥</div>
        <h1 className="mt-4 text-xl font-semibold"><T source={"Nothing here"} /></h1>
        <Link to="/" className="mt-4 inline-block text-brand hover:underline"><T source={"Back to your bots"} /></Link>
      </div>
    </div>
  ),
});

const index = createRoute({
  getParentRoute: () => root,
  path: "/",
  staticData: { shell: true },
  validateSearch: z.object({
    signinError: z.string().optional(),
    installError: z.string().optional(),
    // camel-builder's "Which server is this bot for?" card, Another server: that bot's test channel, its server picker open.
    copyServer: z.string().max(100).optional().catch(undefined),
  }),
  component: function Index() {
    const search = index.useSearch();
    const navigate = useNavigate();
    useNotice(search.installError ? translateText("Adding camel bots to a server didn't finish: {value1}", { value1: String(search.installError) }) : null);
    const notice = search.signinError ? signinErrorText(search.signinError) : undefined;
    // Once the picker is open, the link's ask is gone from the address: a reload doesn't open it again.
    const tookCopyServer = useCallback(() => void navigate({ to: "/", search: (prev) => ({ ...prev, copyServer: undefined }), replace: true }), [navigate]);
    // Signed out, the sign-in page here is the front door: its views and sign-ins are counted (not under /settings).
    return (
      <RequireMe notice={notice} front={search.settings === undefined}>
        {(me) => <DiscordHome me={me} settings={search.settings} copyServer={search.copyServer} onCopyServer={tookCopyServer} />}
      </RequireMe>
    );
  },
});

/**
 * Home is the chat with camel-builder; someone with no bots yet lands in the create flow
 * (without a glimpse of the chat). When the bots didn't load, one steady screen says so, with Try again, until a list
 * comes (while it tries too): not the chat, which asks again each time it mounts, and back to busy, and so on.
 */
function DiscordHome({ me, settings, copyServer, onCopyServer }: { me: Me; settings?: SettingsSection | ""; copyServer?: string; onCopyServer: () => void }) {
  const bots = useBots();
  // Once the chat shows, it stays: deleting your last bot there doesn't send you away mid-conversation.
  const chatting = useRef(false);
  if (!bots.data && bots.errorUpdateCount > 0) return <BotsFailed bots={bots} />;
  if (bots.isPending) return <div className="min-h-dvh" aria-busy="true" />;
  // Nor while a bot just made is on its way into the list (the create flow's Create). Settings open over home (a
  // link to it) stays open over the create flow.
  if (bots.data?.length === 0 && !chatting.current && !chatUi().request) {
    return settings === undefined ? <Navigate to="/new" replace /> : <Navigate {...settingsLink(settings || undefined)} to="/new" replace />;
  }
  chatting.current = true;
  return (
    <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
      <ChatPage me={me} copyServer={copyServer} onCopyServer={onCopyServer} />
    </Suspense>
  );
}

const create = createRoute({
  getParentRoute: () => root,
  path: "/new",
  staticData: { shell: true },
  /**
   * The create flow is stepped: `?step=app|connect|name` (none: the first step). `?idea=<id>`: a bot from an idea's link
   * (`/new?prompt=`, which the server answers with it), made at once: once they've agreed to the Terms. A link's
   * sign-in skips the sign-in page and its line about them, so the dialog asks first, over an empty page, saying the
   * bot is made once they agree, and it is, right after I agree. `?for=<slug>`: the first step's start screen, the
   * page the link came from (lib/start-screens.ts); `&add=<id>,<id>`: its add-ons to start with. Both survive sign-in
   * (the address comes back whole, and the server's /new keeps them when it signs in for a `ref`).
   */
  validateSearch: z.object({
    step: z.enum(["describe", "app", "connect", "name"]).optional().catch(undefined),
    idea: z.string().optional(),
    start: z.string().optional(),
    for: z.string().max(64).optional().catch(undefined),
    add: z.string().max(MAX_START_ADD_LENGTH).optional().catch(undefined),
  }),
  component: function Create() {
    const { idea, start } = create.useSearch();
    return (
      <RequireMe termsNext={idea || start ? "start making your bot" : undefined}>
        {(me) => (!(idea || start) ? <CreateFlow me={me} /> : !me.termsAgreed ? <main className="min-h-dvh" /> : start ? <StartFromTemplate start={start} /> : <StartFromIdea idea={idea!} />)}
      </RequireMe>
    );
  },
});

const botSearch = z.object({
  setup: z.enum(["discord"]).optional().catch(undefined),
  /** Back from installing the app in a server (`installed=1&guildId=…`): "Add to Discord" opens on it, to pick the channel. */
  installed: z.string().optional(),
  /** With `installed`: the server's system channel (Discord's token response), a channel to suggest. */
  suggest: z.string().optional(),
  /** Back from Discord's screen with the bot added to a channel (`added=1&guildId=…&channelId=…`): it says so. */
  added: z.string().optional(),
  guildId: z.string().optional(),
  channelId: z.string().optional(),
  /** Back from Discord's screen with the bot in every channel of that server (`added=1&guildId=…&allChannels=1`). */
  allChannels: z.string().optional(),
  installError: z.string().optional(),
  /** Open Add to Discord's picker (a bot whose own app picks here, sent from the chat or a DM). */
  pick: z.string().optional(),
  /** `token`: its app's token card open, ready for a new token (the offline notices' link, src/ops/owner-notices.ts). */
  fix: z.string().optional(),
  /** A secret camel-builder asked for (request_bot_secret's card: `tab=settings&secret=NAME`): Secrets opens on it. */
  secret: z.string().max(40).optional().catch(undefined),
  hosts: z.string().optional().catch(undefined),
  inBody: z.string().optional().catch(undefined),
  /**
   * The tab it opens on (none: Activity), as the create flow's "its look didn't save" notice opens Settings. "page" is
   * the Dashboard tab's old name, which links made then still use.
   */
  tab: z.enum(["activity", "versions", "dashboard", "page", "channels", "share", "settings", "editors"]).optional().catch(undefined),
  /**
   * Open the chat about it instead, with "@name <ask>" in the box for the person to finish (a hello's DM card: Ask
   * camel-builder, src/api/first-users.ts).
   */
  ask: z.string().max(300).optional().catch(undefined),
  /** With `tab=settings`, `config`: its Configuration window open (a refused copy of test settings' Open Settings). */
  open: z.enum(["config"]).optional().catch(undefined),
  /**
   * Back from Discord's screen, which published it and copied the test settings its link carried (a bot that needs no
   * channel, `added=1`): how many went live, or `failed`. Said once in a toast, then taken out of the address.
   */
  testSettings: z.string().max(10).optional().catch(undefined),
});
export const botRoute = createRoute({
  getParentRoute: () => root,
  path: "/bots/$botId",
  staticData: { shell: true },
  validateSearch: botSearch,
  // Its code and the bot start now, side by side, not one after another as it renders. Not for a preload (a hover).
  loader: ({ params, context, preload }) => {
    void loadDiscordBotPage();
    if (preload) return;
    void context.queryClient.prefetchQuery({ queryKey: keys.bot(params.botId), queryFn: () => api.bot(params.botId) });
  },
  component: function Bot() {
    const { botId } = botRoute.useParams();
    return (
      <RequireMe>
        {() => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <DiscordBotPage botId={botId} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// A bot's dashboard at full size, for its owner: the pages people open, in the whole window (no rail around it).
// `preview`: the unpublished draft with its test data, not what's live. It is "true" in the address and true from a link.
// `as`: who the owner looks at the draft as. Only the draft reads it, and the owner's own view leaves it out.
const BotDashboardPage = lazy(() => import("@/pages/discord/bot/dashboard-view").then((module) => ({ default: module.BotDashboardPage })));
export const botDashboardRoute = createRoute({
  getParentRoute: () => root,
  path: "/bots/$botId/dashboard",
  validateSearch: z.object({
    page: z.string().max(100).optional().catch(undefined),
    preview: z.union([z.boolean(), z.enum(["true", "false"]).transform((value) => value === "true")]).optional().catch(undefined),
    server: z.string().max(40).optional().catch(undefined),
    as: z.enum(["owner", "admin", "member"]).optional().catch(undefined),
  }),
  component: function BotDashboard() {
    const { botId } = botDashboardRoute.useParams();
    return (
      <RequireMe>
        {(me) => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <BotDashboardPage botId={botId} me={me} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// Setting up your own Discord app, step by step, on a page of its own: where camel-builder sends someone for one.
const OwnAppPage = lazy(() => import("@/pages/discord/own-app-page").then((module) => ({ default: module.OwnAppPage })));
const ownApp = createRoute({
  getParentRoute: () => root,
  path: "/apps/new",
  staticData: { shell: true },
  /** `name`: what to call the app on Discord; `app`: an app of theirs connected already, to check and finish. */
  validateSearch: z.object({ name: z.string().max(32).optional().catch(undefined), app: z.string().regex(/^\d{15,21}$/).optional().catch(undefined) }),
  component: function OwnApp() {
    const { name, app } = ownApp.useSearch();
    return (
      <RequireMe>
        {() => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <OwnAppPage name={name} appId={app} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// A client secret camel-builder asked for (request_client_secret), on a page of its own: where a DM's link goes.
const ClientSecretPage = lazy(() => import("@/pages/client-secret-page").then((module) => ({ default: module.ClientSecretPage })));
const clientSecret = createRoute({
  getParentRoute: () => root,
  path: "/client-secret/$requestId",
  component: function ClientSecret() {
    const { requestId } = clientSecret.useParams();
    return (
      <RequireMe>
        {() => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <ClientSecretPage requestId={requestId} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// A bot token camel-builder asked for (request_bot_token), on a page of its own: where a DM's link goes.
const TokenRequestPage = lazy(() => import("@/pages/token-request-page").then((module) => ({ default: module.TokenRequestPage })));
const tokenRequest = createRoute({
  getParentRoute: () => root,
  path: "/connect/$requestId",
  component: function TokenRequest() {
    const { requestId } = tokenRequest.useParams();
    return (
      <RequireMe>
        {() => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <TokenRequestPage requestId={requestId} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// An editor's invite (src/api/sharing.ts): signed in, accept it; signed out, the sign-in page says what it opens.
const JoinBotPage = lazy(() => import("@/pages/join-bot-page").then((module) => ({ default: module.JoinBotPage })));
const joinBot = createRoute({
  getParentRoute: () => root,
  path: "/join/$token",
  component: function JoinBot() {
    const { token } = joinBot.useParams();
    return (
      <RequireMe hint={translateText("Sign in with Discord to open this invite.")}>
        {() => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            <JoinBotPage token={token} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// A bot's link anyone can post (docs/design/public-add-link.md): no sign-in, for whoever follows it.
const PublicBotPage = lazy(() => import("@/pages/public-bot-page").then((module) => ({ default: module.PublicBotPage })));
const publicBot = createRoute({
  getParentRoute: () => root,
  path: "/b/$code",
  component: function PublicBot() {
    const { code } = publicBot.useParams();
    return (
      <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
        <PublicBotPage code={code} />
      </Suspense>
    );
  },
});

// Its Terms of Service and Privacy Policy, for anyone: ready-made, or written by its owner.
const PublicBotTextPage = lazy(() => import("@/pages/public-bot-text-page").then((module) => ({ default: module.PublicBotTextPage })));
const publicTerms = createRoute({
  getParentRoute: () => root,
  path: "/b/$code/terms",
  component: function PublicTerms() {
    const { code } = publicTerms.useParams();
    return (
      <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
        <PublicBotTextPage code={code} kind="terms" />
      </Suspense>
    );
  },
});
const publicPrivacy = createRoute({
  getParentRoute: () => root,
  path: "/b/$code/privacy",
  component: function PublicPrivacy() {
    const { code } = publicPrivacy.useParams();
    return (
      <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
        <PublicBotTextPage code={code} kind="privacy" />
      </Suspense>
    );
  },
});

// Its dashboard, for people in a server with it: signed out, its own card to sign in from; signed in, the servers they
// share with it (`server`) and the page open (`page`). The bot's id is never in the address.
const PublicDashboardPage = lazy(() => import("@/pages/public-dashboard-page").then((module) => ({ default: module.PublicDashboardPage })));
const PublicDashboardSignIn = lazy(() => import("@/pages/public-dashboard-page").then((module) => ({ default: module.PublicDashboardSignIn })));
const publicDashboard = createRoute({
  getParentRoute: () => root,
  path: "/b/$code/dashboard",
  validateSearch: z.object({
    server: z.string().regex(/^\d{15,21}$/).optional().catch(undefined),
    page: z.string().max(100).optional().catch(undefined),
  }),
  component: function PublicDashboard() {
    const { code } = publicDashboard.useParams();
    // Never a blank screen (a sign-in comes back to a whole new page): the strip around the card's shape.
    const waiting = <PublicLoading code={code} />;
    return (
      <RequireMe pending={waiting} signedOut={<Suspense fallback={waiting}><PublicDashboardSignIn code={code} /></Suspense>}>
        {(me) => (
          <Suspense fallback={waiting}>
            <PublicDashboardPage code={code} me={me} />
          </Suspense>
        )}
      </RequireMe>
    );
  },
});

// The team's dashboard (OPS_MCP_USERS only): not in the app's navigation, only its address and the team's account menu.
const OpsPage = lazy(() => import("@/pages/ops/ops-page").then((module) => ({ default: module.OpsPage })));
const ops = createRoute({
  getParentRoute: () => root,
  path: "/ops",
  /** `tab`: usage, money, support, health or triage, so a tab can be linked; growth (the default) has none. Anything else is growth. Other keys stay (mock mode's). */
  validateSearch: z.looseObject({ tab: z.enum(["growth", "usage", "money", "creators", "support", "health", "triage"]).optional().catch(undefined) }),
  component: function Ops() {
    const { tab } = ops.useSearch();
    const navigate = useNavigate({ from: "/ops" });
    return (
      <RequireMe>
        {(me) =>
          me.ops ? (
            <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
              <OpsPage tab={tab ?? "growth"} onTab={(next, replace) => void navigate({ search: (prev) => ({ ...prev, tab: next === "growth" ? undefined : next }), replace })} />
            </Suspense>
          ) : (
            <NotAllowed />
          )
        }
      </RequireMe>
    );
  },
});

// Mock mode only: stands in for Discord's install page.
const MockDiscordInstall =
  import.meta.env.VITE_API === "mock"
    ? lazy(() => import("@/pages/mock-discord-install").then((module) => ({ default: module.MockDiscordInstall })))
    : () => null;
const mockInstall = createRoute({
  getParentRoute: () => root,
  path: "/mock-discord/install",
  validateSearch: z.object({ bot: z.string(), guildId: z.string().optional(), testSettings: z.string().optional() }),
  component: function Install() {
    const search = mockInstall.useSearch();
    return (
      <Suspense>
        <MockDiscordInstall botId={search.bot} guildId={search.guildId} testSettings={search.testSettings?.split(",")} />
      </Suspense>
    );
  },
});

const MockDiscordAppInstall =
  import.meta.env.VITE_API === "mock"
    ? lazy(() => import("@/pages/mock-discord-install").then((module) => ({ default: module.MockDiscordAppInstall })))
    : () => null;
const mockAppInstall = createRoute({
  getParentRoute: () => root,
  path: "/mock-discord/app-install",
  validateSearch: z.object({ app: z.string(), name: z.string(), guildId: z.string().optional() }),
  component: function AppInstall() {
    const search = mockAppInstall.useSearch();
    return (
      <Suspense>
        <MockDiscordAppInstall appId={search.app} name={search.name} guildId={search.guildId} />
      </Suspense>
    );
  },
});

const MockDiscordCamelInstall =
  import.meta.env.VITE_API === "mock"
    ? lazy(() => import("@/pages/mock-discord-install").then((module) => ({ default: module.MockDiscordCamelInstall })))
    : () => null;
const mockCamelInstall = createRoute({
  getParentRoute: () => root,
  path: "/mock-discord/camel-install",
  validateSearch: z.object({ guildId: z.string() }),
  component: function CamelInstall() {
    const search = mockCamelInstall.useSearch();
    return (
      <Suspense>
        <MockDiscordCamelInstall guildId={search.guildId} />
      </Suspense>
    );
  },
});

// Mock mode only: every Discord control in every state (components/discord/controls.tsx), for design reviews.
const MockControls =
  import.meta.env.VITE_API === "mock"
    ? lazy(() => import("@/pages/mock-controls").then((module) => ({ default: module.MockControls })))
    : () => null;
const mockControls = createRoute({
  getParentRoute: () => root,
  path: "/mock-discord/controls",
  component: () => (
    <Suspense>
      <MockControls />
    </Suspense>
  ),
});

const freeCredits = createRoute({
  getParentRoute: () => root, path: "/free-credits", staticData: { shell: true },
  component: () => <RequireMe>{() => <FreeCreditsPage />}</RequireMe>,
});
// Settings (docs/discord-ui.md) opens over the page they were on: settingsLink sets the root's `settings` search param
// and masks the address as /settings/<section>, so one history entry holds both, and Back or a reload keep the page
// under it. Loaded here (a link in a DM, a new tab) it opens over home, the address kept. /settings is My account on a
// wide screen, the list on a phone; an unknown section is /settings.
const openSettings = (section: string | undefined) => {
  const known = SETTINGS_SECTIONS.find((name) => name === section);
  return redirect({ to: "/", search: (prev) => ({ ...prev, settings: known ?? "" }), mask: { to: "/settings/{-$section}", params: { section: known }, search: true }, replace: true });
};
const settings = createRoute({
  getParentRoute: () => root, path: "/settings/{-$section}",
  beforeLoad: ({ params }) => { throw openSettings(params.section); },
});
// Its old address: camelRun's and our own messages link here.
const creditsPage = createRoute({
  getParentRoute: () => root, path: "/credits",
  beforeLoad: () => { throw openSettings("credits"); },
});
const creators = createRoute({
  getParentRoute: () => root, path: "/creators", staticData: { shell: true },
  component: () => <RequireMe>{() => <CreatorsPage />}</RequireMe>,
});
// Its old address: reward DMs and old messages link here.
const referrals = createRoute({
  getParentRoute: () => root, path: "/referrals",
  beforeLoad: () => { throw redirect({ to: "/free-credits", search: true }); },
});
const referralLanding = createRoute({
  getParentRoute: () => root, path: "/r/$code",
  component: function Invite() { return <ReferralLanding code={referralLanding.useParams().code} />; },
});

export const router = createRouter({
  routeTree: root.addChildren(api.mode === "mock" ? [freeCredits, creditsPage, settings, creators, referrals, referralLanding, index, create, botRoute, botDashboardRoute, ownApp, clientSecret, tokenRequest, joinBot, publicBot, publicTerms, publicPrivacy, publicDashboard, ops, mockInstall, mockAppInstall, mockCamelInstall, mockControls] : [freeCredits, creditsPage, settings, creators, referrals, referralLanding, index, create, botRoute, botDashboardRoute, ownApp, clientSecret, tokenRequest, joinBot, publicBot, publicTerms, publicPrivacy, publicDashboard, ops]),
  defaultPreload: "intent",
  // Given by RouterProvider (main.tsx).
  context: { queryClient: undefined! },
  scrollRestoration: true,
  defaultErrorComponent: PageError,
  // Plain query strings: Discord ids are too big for JSON numbers, so every value stays a string.
  parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
  stringifySearch: (search) => {
    const query = new URLSearchParams(Object.entries(search).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])).toString();
    return query ? `?${query}` : "";
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
  interface StaticDataRouteOption {
    /** A signed-in page: with the Discord-style UI on, it shows inside the shell, beside the rail. */
    shell?: boolean;
  }
}
