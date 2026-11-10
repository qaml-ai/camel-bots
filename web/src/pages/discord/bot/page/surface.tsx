import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type Bot } from "@/api";
import { keys } from "@/api/queries";
import type { BotPageView, PageScope } from "@/api/pages";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { LoadError } from "./page-tab";
import { PageView } from "./render";
import { narrowedTo } from "./settings-edits";
import { SettingsRows } from "./settings-rows";
import { useUnsavedReport } from "./unsaved-guard";
import { usePageSource } from "./use-page";

/** A page on its way. */
export function PageLoading() {
  const { t } = useI18n();
  return <div aria-busy="true" className="grid gap-3">
    <span className="sr-only">{t("Loading…")}</span>
    <Skeleton className="h-8 w-48" /><Skeleton className="h-24 w-full" /><Skeleton className="h-40 w-full" />
  </div>;
}

/**
 * A loaded page of the owner's bot, drawn: its data, its buttons, and the bot's Settings form where the page has one.
 * `scope.as` (the preview only) draws it as the test server's admin or member sees it. Give it a `key` that changes
 * with the server, the page and its version, so nothing of one page stays on the next.
 */
export function PageSurface({ bot, scope, view, reload, reportMissing }: {
  bot: Bot; scope: PageScope; view: BotPageView; reload: () => void;
  /** Preview: a field the page reads isn't in its data (the chat's preview window lists these for the builder). */
  reportMissing?: (path: string) => void;
}) {
  const renderSettings = useCallback((fields?: readonly string[]) => <PageSettings bot={bot} scope={scope} fields={fields} onSaved={reload} />, [bot, scope, reload]);
  // Looking as someone else, errors say what that person would read, not what the bot told its owner.
  const isOwner = !scope.as || scope.as === "owner";
  const host = usePageSource(bot.id, view, scope, { isOwner, renderSettings, reload, reportMissing });
  return <PageView host={host} />;
}

/**
 * `<Settings/>`: the bot's settings for the page's server and build as rows, narrowed to `fields` when it has them.
 * The rows bring their own cards, so nothing is drawn around them. `onSaved`: the surface reads its page again after
 * a save, so what the page shows of a setting elsewhere (`{config.x}`) follows.
 */
export function PageSettings({ bot, scope, fields, onSaved }: { bot: Bot; scope: PageScope; fields?: readonly string[]; onSaved?: () => void }) {
  const { t } = useI18n();
  // The preview's test server has no id here (the page routes pick it), so the bot's settings say which one it is.
  const unnamed = scope.guild === null;
  const named = useQuery({ queryKey: keys.config(bot.id, scope.preview), queryFn: () => api.botConfig(bot.id, scope.preview), enabled: unnamed, refetchOnWindowFocus: false });
  const guild = scope.guild ?? named.data?.guilds[0]?.id ?? null;
  const query = useQuery({ queryKey: keys.config(bot.id, scope.preview, guild), queryFn: () => api.botConfig(bot.id, scope.preview, guild), enabled: guild !== null, refetchOnWindowFocus: false });
  // What the block has unsaved holds back the presses that would throw it away (unsaved-guard.tsx).
  const report = useUnsavedReport();
  const failed = unnamed && named.isError ? named : query.isError ? query : null;
  if (failed) return <LoadError onRetry={() => void failed.refetch()} />;
  if (guild === null || !query.data) return <div aria-busy="true"><span className="sr-only">{t("Loading…")}</span><Skeleton className="h-24 w-full" /></div>;
  const data = fields ? narrowedTo(query.data, fields) : query.data;
  return <SettingsRows key={`${scope.preview}:${guild}`} bot={bot.id} preview={scope.preview} data={data} onStateChange={report} onSaved={onSaved} botName={bot.name} />;
}
