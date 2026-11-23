import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, LoaderCircle, Lock, Rocket } from "lucide-react";
import { api, ApiError, type Bot, type Me } from "@/api";
import { keys, useBot } from "@/api/queries";
import type { PageAs, PageScope } from "@/api/pages";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { usePending, usePublishDraft } from "../../bot/use-publish";
import { changesQuery } from "./test-settings";
import { buildInChat } from "../chat/chat-store";
import { DashboardFrame } from "./page/frame";
import { LoadError, serversOf } from "./page/page-tab";
import { PageLoading, PageSurface } from "./page/surface";
import { UnsavedGuarded, useUnsavedGuard } from "./page/unsaved-guard";
import { usePageView } from "./page/use-page";
import { hiddenFrom, ViewAs, ViewingAsBar, viewAsPerson } from "./page/view-as";

/**
 * A bot's dashboard at full size, for its owner (/bots/$botId/dashboard): the frame and the open page fill the window.
 * It shows what is live, in one of the bot's servers (`server`), on the page `page`. With `preview` it shows the
 * unpublished draft with its test data instead, under a bar that says so, where the owner can also look at it as a
 * server admin or as the test server's member would ("View as") and publish.
 */
export function BotDashboardPage({ botId, me }: { botId: string; me: Me }) {
  const { t } = useI18n();
  const bot = useBot(botId);
  const navigate = useNavigate();
  if (bot.isError) {
    const missing = bot.error instanceof ApiError && bot.error.status === 404;
    return <div className="grid min-h-dvh place-items-center p-6 text-center">
      <div>
        <h1 className="text-lg font-semibold text-dc-strong">{missing ? t("This bot isn't here anymore") : t("We couldn't load this bot")}</h1>
        <Button className="mt-4" variant="grey" size="sm" onClick={() => (missing ? navigate({ to: "/" }) : bot.refetch())}>
          {missing ? t("Back to camel-builder") : t("Try again")}
        </Button>
      </div>
    </div>;
  }
  if (!bot.data) return <div className="h-dvh" aria-busy="true" />;
  return <View key={bot.data.id} bot={bot.data} me={me} />;
}

function View({ bot, me }: { bot: Bot; me: Me }) {
  const { t } = useI18n();
  const search = useSearch({ from: "/bots/$botId/dashboard" });
  const navigate = useNavigate({ from: "/bots/$botId/dashboard" });
  // A bot with no release has only its draft: it is looked at as the draft, whether or not the address says so.
  const preview = search.preview === true || bot.releasedVersion === null;
  // Who the owner looks at the draft as: in the address, so "Open full size" keeps the view the chat had. What's live
  // is always shown as theirs, whatever the address says.
  const as: PageAs = preview ? search.as ?? "owner" : "owner";

  const face = faceOf(bot);
  const servers = serversOf(bot);
  const liveServer = bot.releasedVersion === null ? null : servers.find(server => server.id === search.server)?.id ?? servers[0]?.id ?? null;
  // The draft is looked at in its test server, which the server knows (it refuses any other): no server is sent.
  const guild = preview ? null : liveServer;
  const scope: PageScope | null = preview || guild !== null ? { guild, preview, ...(as !== "owner" ? { as } : {}) } : null;
  // Its name, where the test channel copies a real server.
  const testServer = useQuery({ queryKey: keys.previewServer(bot.id), queryFn: () => api.previewServer(bot.id), enabled: preview, refetchOnWindowFocus: false, retry: false });
  // The list before stays while the next one loads (another server, another person), so the frame doesn't empty.
  const pages = useQuery({
    queryKey: keys.pages(bot.id, guild, preview, as), queryFn: () => api.botPages(bot.id, scope!),
    enabled: scope !== null, refetchOnWindowFocus: false, retry: false, placeholderData: keepPreviousData,
  });
  const settled = !!pages.data && !pages.isPlaceholderData;
  const shown = pages.data?.find(page => page.id === search.page)?.id ?? pages.data?.[0]?.id ?? null;
  const view = usePageView(bot.id, shown, scope ?? { guild: null, preview }, scope !== null && settled);
  // The draft's pages that no server has yet get the frame's mark. With nothing live to compare with, none do.
  const comparedWith = preview && bot.draftChanged && bot.releasedVersion !== null ? servers[0]?.id ?? null : null;
  const live = useQuery({
    queryKey: keys.pages(bot.id, comparedWith, false), queryFn: () => api.botPages(bot.id, { guild: comparedWith, preview: false }),
    enabled: comparedWith !== null, refetchOnWindowFocus: false, retry: false,
  });

  // The owner's own list, while they look as someone else: it says what that person doesn't get. It is the list read
  // as this opened, kept as it is: it is not asked for again (every read of the draft's pages builds the draft).
  const own = useQuery({
    queryKey: keys.pages(bot.id, null, true), queryFn: () => api.botPages(bot.id, { guild: null, preview: true }),
    enabled: preview && as !== "owner", refetchOnWindowFocus: false, retry: false, staleTime: Infinity,
  });

  // While a Settings block on the page has unsaved changes, a press that would throw them away is held back and the
  // unsaved changes bar asks for attention instead: another page, another server, another person to view as, and the
  // ways back to the chat. Pressing what is already shown throws nothing away.
  const guard = useUnsavedGuard();
  const toChat = () => guard.leave(() => {
    buildInChat({ id: bot.id, name: bot.name });
    void navigate({ to: "/" });
  });
  // The page and the server stay in the address, without a step back for each one looked at.
  const open = (to: { page?: string; server?: string }) => void navigate({ search: prev => ({ ...prev, ...to }), replace: true });
  const toPage = (page: string) => page === shown ? open({ page }) : guard.leave(() => open({ page }));
  const toServer = (server: string) => server === guild ? open({ server }) : guard.leave(() => open({ server }));
  // The same for who it is looked at as. The owner's own view is the address without it.
  const setAs = (next: PageAs) => {
    const go = () => void navigate({ search: prev => ({ ...prev, as: next === "owner" ? undefined : next }), replace: true });
    if (next === as) go();
    else guard.leave(go);
  };

  return <div className="flex h-dvh flex-col bg-background"><UnsavedGuarded guard={guard}>
    {preview ? <PreviewBar bot={bot} me={me} as={as} onAs={setAs} onBack={toChat} /> : null}
    <ViewingAsBar as={as} me={me} hides={hiddenFrom(as, own.data)} onBack={() => setAs("owner")} />
    {/* The frame gets the room that is left and scrolls inside it, whatever stands above. */}
    <div className="min-h-0 flex-1 overflow-auto">
      <DashboardFrame
        bot={{ name: bot.name, avatarUrl: face.picture, face }}
        pages={(pages.data ?? []).map(page => ({
          id: page.id, title: page.generated ? t("Settings") : page.title, access: page.access,
          ...(live.data && !live.data.some(other => other.id === page.id) ? { unpublished: true } : {}),
        }))}
        page={shown}
        onPage={toPage}
        servers={preview ? [{ id: "test", name: testServer.data?.copying?.name ?? t("Test server") }] : servers}
        server={preview ? "test" : guild}
        onServer={preview ? undefined : toServer}
        viewer={viewAsPerson(as, me, t)}
        // Edit is the owner's own: viewing as someone else shows what that person sees, and the bar above is the way back.
        onEdit={as === "owner" ? toChat : undefined}
        note={preview ? <p className="flex items-center gap-1.5 text-xs leading-4 text-muted-foreground"><Lock aria-hidden className="size-3 flex-none" />{t("Test data. Only you see this.")}</p> : undefined}
      >
        {scope === null
          ? <p className="text-sm text-muted-foreground">{t("Add this bot to a server to see its page there.")}</p>
          : pages.isError ? <LoadError onRetry={() => void pages.refetch()} />
          : !settled ? <PageLoading />
          : shown === null ? <p className="text-sm text-muted-foreground">{t("Nothing here yet.")}</p>
          : view.isError ? <LoadError onRetry={() => void view.refetch()} />
          : !view.data ? <PageLoading />
          : <PageSurface key={`${guild}:${preview}:${as}:${shown}:${view.data.version}`} bot={bot} scope={scope} view={view.data} reload={() => void view.refetch()}
            server={preview ? (testServer.data?.copying ? { name: testServer.data.copying.name, iconUrl: testServer.data.copying.iconUrl } : undefined) : servers.find(one => one.id === guild)} />}
      </DashboardFrame>
    </div>
  </UnsavedGuarded></div>;
}

/**
 * The bar over the draft's dashboard: the way back to the chat, what this is, who it is looked at as, and Publish
 * (as the bot's own page offers it: once it has been published and there is something new). On a phone the title
 * moves to a line of its own and is just "Preview", and the row above it sits closer together, so that Back to chat,
 * View as and Publish hold one row at 375 px. Publish ends 16px from the screen's edge there, on the line the page's
 * cards end on: the 8px that takes come out of Back to chat's and Publish's own side padding (a button with an icon
 * gets its sides from `has-[>svg]:`, so that is the form a phone's narrower sides have to take to win).
 */
function PreviewBar({ bot, me, as, onAs, onBack }: { bot: Bot; me: Me; as: PageAs; onAs: (as: PageAs) => void; onBack: () => void }) {
  const { t } = useI18n();
  const pending = usePending(bot);
  const release = usePublishDraft(bot);
  // A banned bot can't be published until the camelBots team lifts the ban.
  const publishes = bot.releasedVersion !== null && pending > 0 && !bot.banned;
  const changes = useQuery({ ...changesQuery(bot), enabled: publishes });
  const next = changes.data?.nextVersion;
  return <header className="z-30 flex flex-none flex-wrap items-center gap-x-3 border-b bg-background pr-3 pl-2 max-sm:gap-x-1 max-sm:py-1 max-sm:pr-4 max-sm:pl-1 sm:grid sm:h-[52px] sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
    <div className="flex items-center">
      <Button type="button" variant="ghost" size="sm" className="pr-3 pl-2 text-foreground max-sm:h-10 max-sm:has-[>svg]:pr-1.5" onClick={onBack}><ArrowLeft aria-hidden />{t("Back to chat")}</Button>
    </div>
    <h1 className="flex min-w-0 items-center gap-2 text-sm leading-5 font-semibold text-dc-strong max-sm:order-last max-sm:basis-full max-sm:px-2 max-sm:pt-1 max-sm:pb-2">
      {/* A phone's width has no room for the bot's name here, and the frame's top bar says it right below. */}
      <span className="sm:hidden">{t("Preview")}</span>
      <span className="truncate max-sm:hidden">{t("Preview of {bot}'s dashboard", { bot: bot.name })}</span>
      {bot.releasedVersion !== null && bot.draftChanged ? <span className="flex-none rounded-full bg-brand/18 px-2 py-px text-xs font-semibold whitespace-nowrap text-dc-blurple-text">{t("Unpublished changes")}</span> : null}
    </h1>
    <div className="flex items-center justify-end gap-2 max-sm:ml-auto max-sm:gap-1">
      <ViewAs value={as} onChange={onAs} me={me} />
      {publishes ? <Button type="button" variant="green" size="sm" className="px-3.5 max-sm:h-10 max-sm:has-[>svg]:px-2" disabled={release.pending} onClick={() => release.publish(next ? t("Publish v{version}", { version: next }) : t("Publish"))}>
        {release.pending ? <LoaderCircle aria-hidden className="animate-spin" /> : <Rocket aria-hidden />}{next ? t("Publish v{version}", { version: next }) : t("Publish")}
      </Button> : null}
      {release.dialog}
    </div>
  </header>;
}
