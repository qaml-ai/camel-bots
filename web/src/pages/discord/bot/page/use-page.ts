import { useCallback, useMemo, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { resolveValue, type PageTree } from "@shared/pages";
import { api } from "@/api";
import { keys } from "@/api/queries";
import { pageErrorOf, type BotPageView, type PageError, type PageScope } from "@/api/pages";
import { useI18n } from "@/i18n";
import { errorHeadline, type DataState, type PageHost } from "./host";

/** A fetch the server answered with an error (not a failed request): its error as the page shows it. */
class PageFailure extends Error {
  constructor(readonly error: PageError) { super(error.message); }
}
const errorOf = (error: unknown): PageError => (error instanceof PageFailure ? error.error : pageErrorOf(error));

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
 */
export function usePageSource(botId: string, view: BotPageView, scope: PageScope, extra: {
  isOwner: boolean; renderSettings: (fields?: readonly string[]) => ReactNode; reload?: () => void; reportMissing?: (message: string) => void;
}): PageHost {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const { tree, version, config } = view;
  const { guild, preview } = scope;
  // The owner looking at their preview as its admin or member: sent with every request, and kept apart in the cache.
  const as = scope.as && scope.as !== "owner" ? scope.as : undefined;
  const { isOwner, renderSettings, reload, reportMissing } = extra;

  const useData = useCallback((indexes: readonly number[]) => {
    const fetches = indexes.map(index => {
      const fetch = tree.data[index];
      const args: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(fetch?.args ?? {})) args[name] = resolveValue(value, { config });
      return { index, name: fetch?.name ?? "", args };
    });
    const results = useQueries({
      queries: fetches.map(({ name, args }) => ({
        queryKey: [...keys.pageData(botId), guild, preview, version, name, JSON.stringify(args), ...(as ? [as] : [])],
        queryFn: async () => {
          const [result] = await api.botPageData(botId, { guild, preview, ...(as ? { as } : {}), version, fetches: [{ name, args }] });
          if (!result) throw new PageFailure({ status: 500, code: "no_result", message: "" });
          if (!result.ok) throw new PageFailure(result.error);
          return result.value;
        },
        retry: false,
        staleTime: 5_000,
        refetchOnWindowFocus: false,
      })),
    });
    const states = new Map<number, DataState>();
    results.forEach((result, i) => {
      const index = fetches[i]!.index;
      states.set(index, result.data !== undefined || result.isSuccess ? { status: "ready", value: result.data }
        : result.isError ? { status: "error", error: errorOf(result.error) } : { status: "loading" });
    });
    const retry = () => { for (const result of results) if (result.isError) void result.refetch(); };
    return { states, retry };
  }, [botId, tree, config, guild, preview, as, version]);

  const call = useCallback<PageHost["call"]>(async (method, args, id) => {
    try {
      await api.botPageCall(botId, { guild, preview, ...(as ? { as } : {}), version, id, method, args });
      await client.invalidateQueries({ queryKey: keys.pageData(botId) });
      return "ok";
    } catch (error) {
      const failure = errorOf(error);
      toast.error(errorHeadline(failure, t, "do"), { description: isOwner && failure.message ? failure.message : undefined });
      return failure.status === 0 || failure.code === "outcome_unknown" ? "unknown" : "failed";
    }
  }, [botId, guild, preview, as, version, client, t, isOwner]);

  return useMemo(() => ({ tree: tree as PageTree, config, imageHost: view.imageHost, locale, t, useData, call, renderSettings, isOwner, preview, reload, reportMissing }),
    [tree, config, view.imageHost, locale, t, useData, call, renderSettings, isOwner, preview, reload, reportMissing]);
}
