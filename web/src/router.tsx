import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, createRoute, createRouter, Link, Navigate, Outlet } from "@tanstack/react-router";
import { lazy, Suspense, useRef, type ReactNode } from "react";
import { z } from "zod";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DiscordLayout } from "@/components/discord/shell";
import { RequireMe } from "@/pages/require-me";
import { Home } from "@/pages/home/home";
import { Describe } from "@/pages/describe";
import { CreateFlow } from "@/pages/discord/create/create-flow";
import { chatUi } from "@/pages/discord/chat/chat-store";
import { BotsFailed } from "@/pages/discord/bots-failed";
import { api, type Me } from "@/api";
import { startBuilderChat } from "@/api/builder-start";
import { keys, useBots } from "@/api/queries";

// The bot page (builder, preview, dashboard) is most of the app: it loads when first opened.
const loadBotPage = () => import("@/pages/bot/bot-page");
const BotPage = lazy(() => loadBotPage().then((module) => ({ default: module.BotPage })));
// The Discord-style UI's bot page (its dashboard); its builder is still the page above, at ?tab=build.
const loadDiscordBotPage = () => import("@/pages/discord/bot/bot-page");
const DiscordBotPage = lazy(() => loadDiscordBotPage().then((module) => ({ default: module.DiscordBotPage })));
// The Discord-style UI's home: the chat with camel-builder.
const ChatPage = lazy(() => import("@/pages/discord/chat/chat-page").then((module) => ({ default: module.ChatPage })));
/** Whether this bot page is the Discord-style UI's own, rather than a builder. */
const discordBotPage = (tab: string | undefined) => pageUi() === "discord" && tab !== "build";
import { signinErrorText } from "@/lib/errors";
import { pageUi } from "@/lib/ui-flag";
import { useNotice } from "@/lib/use-notice";

/** With the Discord-style UI on, signed-in pages show inside its shell (components/discord/shell.tsx). */
const Layout = ({ children }: { children: ReactNode }) => (pageUi() === "discord" ? <DiscordLayout>{children}</DiscordLayout> : children);

const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: () => (
    <TooltipProvider delayDuration={300}>
      <Layout>
        <Outlet />
      </Layout>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  ),
  notFoundComponent: () => (
    <div className="grid min-h-dvh place-items-center p-6 text-center">
      <div>
        <div className="text-5xl">🫥</div>
        <h1 className="mt-4 text-xl font-semibold">Nothing here</h1>
        <Link to="/" className="mt-4 inline-block text-brand hover:underline">Back to your bots</Link>
      </div>
    </div>
  ),
});

const index = createRoute({
  getParentRoute: () => root,
  path: "/",
  staticData: { shell: true },
  validateSearch: z.object({ signinError: z.string().optional(), installError: z.string().optional() }),
  component: function Index() {
    const search = index.useSearch();
    useNotice(search.installError ? `Adding camel bots to a server didn't finish: ${search.installError}` : null);
    const notice = search.signinError ? signinErrorText(search.signinError) : undefined;
    return <RequireMe notice={notice}>{(me) => (pageUi() === "discord" ? <DiscordHome me={me} /> : <Home me={me} />)}</RequireMe>;
  },
});

/**
 * In the Discord-style UI, home is the chat with camel-builder; someone with no bots yet lands in the create flow
 * (without a glimpse of the chat). When the bots didn't load, one steady screen says so, with Try again, until a list
 * comes (while it tries too): not the chat, which asks again each time it mounts, and back to busy, and so on.
 */
function DiscordHome({ me }: { me: Me }) {
  const bots = useBots();
  // Once the chat shows, it stays: deleting your last bot there doesn't send you away mid-conversation.
  const chatting = useRef(false);
  if (!bots.data && bots.errorUpdateCount > 0) return <BotsFailed bots={bots} />;
  if (bots.isPending) return <div className="min-h-dvh" aria-busy="true" />;
  // Nor while a bot just made is on its way into the list (the create flow's Create).
  if (bots.data?.length === 0 && !chatting.current && !chatUi().request) return <Navigate to="/new" replace />;
  chatting.current = true;
  return (
    <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
      <ChatPage me={me} />
    </Suspense>
  );
}

const create = createRoute({
  getParentRoute: () => root,
  path: "/new",
  staticData: { shell: true },
  /** The Discord-style UI's create flow is stepped: `?step=app|connect|name` (none: the first step). */
  validateSearch: z.object({ step: z.enum(["describe", "app", "connect", "name"]).optional().catch(undefined) }),
  component: () => <RequireMe>{(me) => (pageUi() === "discord" ? <CreateFlow me={me} /> : <Describe me={me} />)}</RequireMe>,
});

const botSearch = z.object({
  tab: z.enum(["build", "dashboard"]).optional().catch(undefined),
  /** Back from installing the app in a server (`installed=1&guildId=…`): "Add to Discord" opens on it. */
  installed: z.string().optional(),
  guildId: z.string().optional(),
  installError: z.string().optional(),
});
export const botRoute = createRoute({
  getParentRoute: () => root,
  path: "/bots/$botId",
  staticData: { shell: true },
  validateSearch: botSearch,
  // Everything the page needs starts now, side by side, not one after another as it renders: its code, the bot, and
  // the builder's chat (whose conversation then loads while the rest does). Not for a preload (a hover). The
  // Discord-style UI's own bot page has no builder chat.
  loader: ({ params, context, preload, location }) => {
    const dashboard = discordBotPage((location.search as { tab?: string }).tab);
    void (dashboard ? loadDiscordBotPage() : loadBotPage());
    if (preload) return;
    void context.queryClient.prefetchQuery({ queryKey: keys.bot(params.botId), queryFn: () => api.bot(params.botId) });
    if (!dashboard) startBuilderChat(params.botId);
  },
  component: function Bot() {
    const { botId } = botRoute.useParams();
    const { tab } = botRoute.useSearch();
    return (
      <RequireMe>
        {(me) => (
          <Suspense fallback={<div className="h-dvh" aria-busy="true" />}>
            {discordBotPage(tab) ? <DiscordBotPage botId={botId} /> : <BotPage me={me} botId={botId} />}
          </Suspense>
        )}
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
  validateSearch: z.object({ bot: z.string(), guildId: z.string() }),
  component: function Install() {
    const search = mockInstall.useSearch();
    return (
      <Suspense>
        <MockDiscordInstall botId={search.bot} guildId={search.guildId} />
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

export const router = createRouter({
  routeTree: root.addChildren(api.mode === "mock" ? [index, create, botRoute, mockInstall, mockAppInstall] : [index, create, botRoute]),
  defaultPreload: "intent",
  // Given by RouterProvider (main.tsx).
  context: { queryClient: undefined! },
  scrollRestoration: true,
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
