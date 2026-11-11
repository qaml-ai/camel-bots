import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PageTree } from "@shared/pages";
import { api } from "@/api";
import { keys } from "@/api/queries";
import { pageErrorOf, viewedAs, type BotPageView, type PageDataRequest, type PageError, type PageScope } from "@/api/pages";
import { useI18n } from "@/i18n";
import { fetchArgs, listStore, refusalOf, type DataState, type FetchOptions, type PageHost } from "./host";

/** A fetch the server answered with an error (not a failed request): its error as the page shows it. */
class PageFailure extends Error {
  constructor(readonly error: PageError) { super(error.message); }
}
const errorOf = (error: unknown): PageError => (error instanceof PageFailure ? error.error : pageErrorOf(error));

/** One of a page's fetches, asked alone: its value, or what the server answered instead, thrown (as the query's error). */
export async function fetchPageData(botId: string, request: PageDataRequest): Promise<unknown> {
  const [result] = await api.botPageData(botId, request);
  if (!result) throw new PageFailure({ status: 500, code: "no_result", message: "" });
  if (!result.ok) throw new PageFailure(result.error);
  return result.value;
}
/** "Too many updates": a data query tries once more by itself, and only then (use-page.test.ts). */
export const pageDataRetry = (count: number, error: unknown) => count < 1 && errorOf(error).status === 429;
/** It waits as long as the server says, at most a minute. */
export const pageDataRetryDelay = (_count: number, error: unknown) => Math.min(60_000, errorOf(error).retryAfterMs ?? 1000);

/** One page of a bot, in a server or the preview. */
export function usePageView(botId: string, page: string | null, scope: PageScope, enabled: boolean) {
  return useQuery({
    queryKey: keys.page(botId, page ?? "", scope.guild, scope.preview, scope.as),
    queryFn: () => api.botPage(botId, page!, scope),
    enabled: enabled && page !== null,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * The renderer's host for a loaded page: its data one fetch at a time (so each component shows when its own data is
 * in), and its method calls, which refetch every data of the bot when they work.
 *
 * Each fetch is cached by its args as sent, so a list's every search, filter and page is an answer of its own, fresh
 * for 5 seconds (docs/design/pages.md 5.4). The first state's args are the compiled ones: a list nobody touched asks
 * as it always did. A list's answers nothing shows are dropped after a minute, so walking its pages keeps none of
 * them. All of it is in memory only.
 */
export function usePageSource(botId: string, view: BotPageView, scope: PageScope, extra: {
  isOwner: boolean; renderSettings: (fields?: readonly string[]) => ReactNode; reload?: () => void; reportMissing?: (message: string) => void;
  /** The bot's name (`PageHost.botName`). */
  botName: string;
}): PageHost {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const { tree, version, config } = view;
  // `code`: a public bot's pages, asked for by its code (`botId` is then only its name in the cache).
  const { guild, preview, code } = scope;
  // The owner looking at their preview as its admin or member: sent with every request, and kept apart in the cache.
  const as = viewedAs(scope.as);
  const { isOwner, renderSettings, reload, reportMissing, botName } = extra;
  // The lists' searches, filters and pages: this page's, until its version changes (its surface is keyed by it).
  const lists = useMemo(listStore, []);

  const useData = useCallback((indexes: readonly number[], options: FetchOptions = {}) => {
    const fetches = indexes.map(index => {
      const fetch = tree.data[index];
      return { index, name: fetch?.name ?? "", args: fetchArgs(fetch, { config, row: options.row }, options.args?.get(index)) };
    });
    const results = useQueries({
      queries: fetches.map(({ name, args }) => ({
        queryKey: [...keys.pageData(botId), guild, preview, version, name, JSON.stringify(args), ...(as ? [as] : [])],
        queryFn: () => fetchPageData(botId, { guild, preview, ...(as ? { as } : {}), ...(code ? { code } : {}), version, fetches: [{ name, args: args ?? {} }] }),
        // A row field the fetch needs is missing: it is not sent, and what reads it shows "—".
        enabled: args !== null,
        // "Too many updates": wait as long as the server says, then try once more by itself.
        retry: pageDataRetry,
        retryDelay: pageDataRetryDelay,
        staleTime: 5_000,
        refetchOnWindowFocus: false,
        ...(options.keep ? { gcTime: 60_000 } : {}),
      })),
    });
    // A list's last answer, kept here: a new search, filter or page is a new query (useQueries gives it an observer of
    // its own, with nothing kept), and until it answers the rows on screen stay, marked stale.
    const kept = useRef(new Map<number, unknown>());
    const states = new Map<number, DataState>();
    results.forEach((result, i) => {
      const { index, args } = fetches[i]!;
      const answered = result.data !== undefined || result.isSuccess;
      if (options.keep && answered) kept.current.set(index, result.data);
      states.set(index, args === null ? { status: "ready", value: undefined }
        : answered ? { status: "ready", value: result.data, ...(options.keep && result.isFetching ? { stale: true } : {}) }
          : result.isError ? { status: "error", error: errorOf(result.error) }
            : options.keep && kept.current.has(index) ? { status: "ready", value: kept.current.get(index), stale: true } : { status: "loading" });
    });
    const retry = () => { for (const result of results) if (result.isError) void result.refetch(); };
    return { states, retry };
  }, [botId, tree, config, guild, preview, as, code, version]);

  const call = useCallback<PageHost["call"]>(async (method, args, id) => {
    try {
      await api.botPageCall(botId, { guild, preview, ...(as ? { as } : {}), ...(code ? { code } : {}), version, id, method, args });
      await client.invalidateQueries({ queryKey: keys.pageData(botId) });
      return { outcome: "ok" };
    } catch (error) {
      const failure = errorOf(error);
      const words = refusalOf(failure);
      // The bot's own no changed nothing: there is nothing to fetch again.
      if (words !== null) return { outcome: "refused", words };
      return { outcome: failure.status === 0 || failure.code === "outcome_unknown" ? "unknown" : "failed", error: failure };
    }
  }, [botId, guild, preview, as, code, version, client]);

  // Links into Discord go to the server the page is open in. The preview's test server is not one.
  const server = preview ? null : guild;
  return useMemo(() => ({ tree: tree as PageTree, config, guild: server, imageHost: view.imageHost, locale, t, useData, call, lists, renderSettings, botName, isOwner, preview, reload, reportMissing }),
    [tree, config, server, view.imageHost, locale, t, useData, call, lists, renderSettings, botName, isOwner, preview, reload, reportMissing]);
}
