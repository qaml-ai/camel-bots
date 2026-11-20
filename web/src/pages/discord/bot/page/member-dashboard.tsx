import { useCallback, useMemo, type CSSProperties, type ReactNode } from "react";
import { Inbox } from "lucide-react";
import { isPageNode } from "@shared/pages";
import type { BotPageSummary, BotPageView, PageScope } from "@/api/pages";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { ServerSettingsForm } from "@/pages/settings/server-pages";
import { DashboardFrame, type DashboardFrameProps } from "./frame";
import { LoadError } from "./page-tab";
import { PageView } from "./render";
import { PageLoading } from "./surface";
import { UnsavedGuarded, type UnsavedGuard } from "./unsaved-guard";
import { usePageSource, usePageView } from "./use-page";

/** The page list as its caller reads it: a query of its own (the members' routes, or the Activity's session). */
export interface MemberPages {
  data: readonly BotPageSummary[] | undefined;
  isError: boolean;
  /** The list before stays while another server's loads, so the frame doesn't empty. */
  isPlaceholderData: boolean;
  refetch: () => unknown;
}

export interface MemberDashboardProps extends Pick<DashboardFrameProps, "bot" | "viewer" | "servers" | "serverSlot" | "tabsEnd"> {
  /** The bot's name in the cache and the page hooks (`publicPagesId`, or the Activity's bot id). */
  pagesId: string;
  /** Live, in `guild`: a public bot's code, or the Activity's session. */
  scope: PageScope;
  pages: MemberPages;
  /** The open page: the caller's choice among `pages`, null when there is none to open. */
  shown: string | null;
  onPage: (page: string) => void;
  /** The server menu, with more than one server. */
  onServer?: (server: string) => void;
  onSignOut?: () => void;
  /** Made by the caller, whose own presses (its `tabsEnd`) it holds back too. */
  guard: UnsavedGuard;
  /** The bot's id for a Settings block: the server's managers' only, else null. */
  manages: string | null;
  /**
   * What a manager's Settings block draws in place of the server's settings form: the Activity's card that opens them
   * on the web. `alone`: the block is all there is on a page titled Settings (the one a bot is given), so the card
   * leaves out its own title rather than say it twice. Keep it the same function across draws.
   */
  settingsCard?: (alone: boolean) => ReactNode;
  /** The bot's own errors, in full: its owner's (the Activity, where its owner has no other view). */
  isOwner?: boolean;
  /** A live page fetches its data again while it is shown (the Activity, D11). */
  live?: boolean;
  /** On the box that fills the screen: the Activity's safe areas. */
  className?: string;
  style?: CSSProperties;
}

/**
 * A bot's pages for someone in its server, as its owner's frame draws them (Dash-Member): no Edit, Settings blocks for
 * the server's managers only. The members' dashboard (`/b/<code>/dashboard`) and the Discord Activity both draw this,
 * so the two look the same; where the open page and server are kept (the address, or React state) is the caller's.
 * A press that would throw unsaved settings away (another page, another server, Sign out) is held back by `guard`.
 */
export function MemberDashboard({ pagesId, scope, bot, pages, shown, onPage, servers, onServer, serverSlot, viewer, onSignOut, tabsEnd, guard, manages, settingsCard, isOwner = false, live, className, style }: MemberDashboardProps) {
  const { t } = useI18n();
  const guild = scope.guild;
  const settled = !!pages.data && !pages.isPlaceholderData;
  const view = usePageView(pagesId, shown, scope, settled);
  const toPage = (page: string) => (page === shown ? onPage(page) : guard.leave(() => onPage(page)));
  const toServer = onServer ? (server: string) => (server === guild ? onServer(server) : guard.leave(() => onServer(server))) : undefined;
  const open = pages.data?.find(page => page.id === shown);
  const settingsTitle = !!open && (open.generated === true || [t("Settings"), "Settings"].some(words => words.toLowerCase() === open.title.trim().toLowerCase()));

  let body: ReactNode;
  if (pages.isError) body = <LoadError onRetry={() => void pages.refetch()} />;
  else if (!settled) body = <PageLoading />;
  // No page for them in this server (every page is the admins', say): the pages' own empty card.
  else if (shown === null) {
    body = <div className="dash-card"><div className="dash-empty">
      <span className="dash-empty-icon"><Inbox aria-hidden="true" /></span>
      <p className="dash-empty-title">{t("{name} has nothing for you here yet.", { name: bot.name })}</p>
    </div></div>;
  } else if (view.isError) body = <LoadError onRetry={() => void view.refetch()} />;
  else if (!view.data) body = <PageLoading />;
  else body = <Surface key={`${guild}:${shown}:${view.data.version}`} pagesId={pagesId} scope={scope} botName={bot.name} manages={manages} settingsCard={settingsCard} settingsTitle={settingsTitle} isOwner={isOwner} live={live} view={view.data} reload={() => void view.refetch()} />;

  return <div className={cn("flex h-dvh flex-col bg-background", className)} style={style}><UnsavedGuarded guard={guard}>
    <div className="min-h-0 flex-1 overflow-auto">
      <DashboardFrame
        bot={bot}
        pages={(pages.data ?? []).map(page => ({ id: page.id, title: page.generated ? t("Settings") : page.title, access: page.access }))}
        page={shown}
        onPage={toPage}
        servers={servers}
        server={guild}
        onServer={toServer}
        serverSlot={serverSlot}
        viewer={viewer}
        onSignOut={onSignOut ? () => guard.leave(onSignOut) : undefined}
        tabsEnd={tabsEnd}
      >
        {body}
      </DashboardFrame>
    </div>
  </UnsavedGuarded></div>;
}

/**
 * A loaded page, drawn for someone in its server: never with the owner's tools, and Settings only for the server's
 * manager. `settingsTitle`: the page is titled Settings, so a Settings block that is its only block is `alone`.
 */
function Surface({ pagesId, scope, botName, manages, settingsCard, settingsTitle, isOwner, live, view, reload }: { pagesId: string; scope: PageScope; botName: string; manages: string | null; settingsCard?: (alone: boolean) => ReactNode; settingsTitle: boolean; isOwner: boolean; live?: boolean; view: BotPageView; reload: () => void }) {
  const { guild, code, activity } = scope;
  // Kept by its parts, so a new scope object from the caller doesn't make a new host.
  const kept = useMemo<PageScope>(() => ({ guild, preview: false, ...(code ? { code } : {}), ...(activity ? { activity } : {}) }), [guild, code, activity]);
  const blocks = view.tree.root.c ?? [];
  const alone = settingsTitle && blocks.length === 1 && isPageNode(blocks[0]) && blocks[0].t === "Settings";
  const renderSettings = useCallback((fields?: readonly string[]) => {
    if (!manages || !guild) return null;
    return settingsCard ? settingsCard(alone) : <ServerSettingsForm guild={guild} bot={manages} fields={fields} onSaved={reload} />;
  }, [guild, manages, settingsCard, alone, reload]);
  const host = usePageSource(pagesId, view, kept, { isOwner, renderSettings, reload, botName, live });
  return <PageView host={host} />;
}
