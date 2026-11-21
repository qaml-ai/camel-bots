import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PageTree } from "@shared/pages";
import { api } from "@/api";
import { keys } from "@/api/queries";
import { pageErrorOf, viewedAs, type BotPageView, type PageDataRequest, type PageError, type PageMentions, type PagePictureLinks, type PageScope } from "@/api/pages";
import { useI18n } from "@/i18n";
import { doneWords, fetchArgs, listStore, refusalOf, type DataState, type FetchOptions, type PageHost, type PickKind, type PickList, type PictureList, type PictureSource, type ServerEmojiList } from "./host";

/** A fetch the server answered with an error (not a failed request): its error as the page shows it. */
class PageFailure extends Error {
  constructor(readonly error: PageError) { super(error.message); }
}
const errorOf = (error: unknown): PageError => (error instanceof PageFailure ? error.error : pageErrorOf(error));

/**
 * One of a page's fetches, asked alone: its value and (kit 3) the names the server sent for the ids in it, or what the
 * server answered instead, thrown (as the query's error).
 */
export async function fetchPageAnswer(botId: string, request: PageDataRequest): Promise<PageAnswer> {
  const [result] = await api.botPageData(botId, request);
  if (!result) throw new PageFailure({ status: 500, code: "no_result", message: "" });
  if (!result.ok) throw new PageFailure(result.error);
  // Kit 5: the signed links of the picture ids in it (pictures.tsx).
  return { value: result.value, ...(result.mentions ? { mentions: result.mentions } : {}), ...(result.pictures ? { pictures: result.pictures } : {}) };
}
/** A fetch's answer as the page keeps it. */
export interface PageAnswer { value: unknown; mentions?: PageMentions; pictures?: PagePictureLinks }
/** One of a page's fetches, asked alone: its value (fetchPageAnswer without the names). */
export async function fetchPageData(botId: string, request: PageDataRequest): Promise<unknown> {
  return (await fetchPageAnswer(botId, request)).value;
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
  /** The bot's picture (`PageHost.botFace`), for a Message drawn as the bot sent it. */
  botFace?: PageHost["botFace"];
  /** The server the page is open in (`PageHost.server`), for an emoji field's picker. */
  server?: PageHost["server"];
  /**
   * The Discord Activity (docs/design/pages.md §5, D11): a page whose `refresh` is "live" fetches its data again every
   * LIVE_REFRESH_MS while the document is visible. The web leaves it off.
   */
  live?: boolean;
}): PageHost {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const { tree, version, config } = view;
  // `code`: a public bot's pages, asked for by its code (`botId` is then only its name in the cache): no server lists
  // and no picture uploads. `activity`: the Activity's, by its session, whose server lists are its own routes (the
  // web's, under /activity: runtime.ts) and which has no picture uploads (v1).
  const { guild, preview, code, activity } = scope;
  const listless = Boolean(code);
  const uploadless = Boolean(code || activity);
  // "live" is a page's default, so only "off" keeps it still.
  const refetchInterval = extra.live && tree.refresh !== "off" ? LIVE_REFRESH_MS : false;
  // The owner looking at their preview as its admin or member: sent with every request, and kept apart in the cache.
  const as = viewedAs(scope.as);
  const { isOwner, renderSettings, reload, reportMissing, botName } = extra;
  // Kept by its parts, so a new object from the caller each render does not make a new host.
  const { picture, emoji, color } = extra.botFace ?? {};
  const botFace = useMemo(() => (picture || emoji ? { picture, emoji, color } : undefined), [picture, emoji, color]);
  const serverName = extra.server?.name, serverIcon = extra.server?.iconUrl;
  const place = useMemo(() => (serverName ? { name: serverName, iconUrl: serverIcon ?? null } : undefined), [serverName, serverIcon]);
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
        queryFn: () => fetchPageAnswer(botId, { guild, preview, ...(as ? { as } : {}), ...(code ? { code } : {}), ...(activity ? { activity } : {}), version, fetches: [{ name, args: args ?? {} }] }),
        // A row field the fetch needs is missing: it is not sent, and what reads it shows "—".
        enabled: args !== null,
        // "Too many updates": wait as long as the server says, then try once more by itself.
        retry: pageDataRetry,
        retryDelay: pageDataRetryDelay,
        staleTime: 5_000,
        refetchOnWindowFocus: false,
        // Only while the document is visible: React Query holds an interval back while it is hidden.
        ...(refetchInterval ? { refetchInterval, refetchIntervalInBackground: false } : {}),
        ...(options.keep ? { gcTime: 60_000 } : {}),
      })),
    });
    // A list's last answer, kept here: a new search, filter or page is a new query (useQueries gives it an observer of
    // its own, with nothing kept), and until it answers the rows on screen stay, marked stale.
    const kept = useRef(new Map<number, PageAnswer | undefined>());
    const states = new Map<number, DataState>();
    /** An answer as a state: its value, and the names in it when the server sent any. */
    const readyOf = (answer: PageAnswer | undefined, stale: boolean): DataState => ({
      status: "ready", value: answer?.value, ...(stale ? { stale: true } : {}), ...(answer?.mentions ? { mentions: answer.mentions } : {}),
      ...(answer?.pictures ? { pictures: answer.pictures } : {}),
    });
    results.forEach((result, i) => {
      const { index, args } = fetches[i]!;
      const answered = result.data !== undefined || result.isSuccess;
      if (options.keep && answered) kept.current.set(index, result.data);
      states.set(index, args === null ? { status: "ready", value: undefined }
        : answered ? readyOf(result.data, Boolean(options.keep && result.isFetching))
          : result.isError ? { status: "error", error: errorOf(result.error) }
            : options.keep && kept.current.has(index) ? readyOf(kept.current.get(index), true) : { status: "loading" });
    });
    const retry = () => { for (const result of results) if (result.isError) void result.refetch(); };
    return { states, retry };
  }, [botId, tree, config, guild, preview, as, code, activity, version, refetchInterval]);

  const call = useCallback<PageHost["call"]>(async (method, args, id) => {
    try {
      const answer = await api.botPageCall(botId, { guild, preview, ...(as ? { as } : {}), ...(code ? { code } : {}), ...(activity ? { activity } : {}), version, id, method, args });
      await client.invalidateQueries({ queryKey: keys.pageData(botId) });
      // Kit 3: the method's own words for what it did (`{ done: "…" }`), shown where it was pressed. Nothing else.
      const done = doneWords(answer.result);
      return done ? { outcome: "ok", done } : { outcome: "ok" };
    } catch (error) {
      const failure = errorOf(error);
      const words = refusalOf(failure);
      // The bot's own no changed nothing: there is nothing to fetch again.
      if (words !== null) return { outcome: "refused", words };
      // A field's value the server would not pass on (kit 3): the method never ran.
      if (failure.code === "field_invalid" && failure.message.trim()) return { outcome: "invalid", words: failure.message, ...(failure.field ? { field: failure.field } : {}) };
      return { outcome: failure.status === 0 || failure.code === "outcome_unknown" ? "unknown" : "failed", error: failure };
    }
  }, [botId, guild, preview, as, code, activity, version, client]);

  // Who the page's member pickers have chosen, named through one queue for the whole page load.
  const naming = useMemo(() => new MemberNaming(), []);
  const pickSource = useCallback((kind: PickKind, q: string, ids: readonly string[] = [], threads = false) => usePickSource(botId, guild, preview, kind, q, ids, naming, threads), [botId, guild, preview, naming]);
  // A public dashboard knows the bot only by its code (`botId` is "public:<code>"): no list route takes that, so its
  // pickers take a pasted id or mention and ask for nothing (docs/design/pages.md, Pickers). The Activity has the bot's
  // id and its own list routes.
  const usePickList = listless ? undefined : pickSource;
  // Kit 4: a server's own emojis for an emoji field, the same rule (none on a public dashboard).
  const emojiSource = useCallback((wanted: boolean) => useEmojiSource(botId, guild, preview, wanted), [botId, guild, preview]);
  const useServerEmojis = listless ? undefined : emojiSource;

  // Kit 5: a picture field's uploads and the server's list (spec-pictures.md). Off when the server or the tree says
  // so; none on a public dashboard, whose people aren't the server's managers, nor in the Activity (v1).
  const picturesOn = view.pictures !== false && (tree as { pictures?: unknown }).pictures !== false;
  const treeHost = (tree as { pictureHost?: unknown }).pictureHost;
  const pictureHost = view.pictureHost ?? (typeof treeHost === "string" && treeHost ? treeHost : undefined);
  const pictures = useMemo<PictureSource | undefined>(() => (uploadless ? undefined : {
    on: picturesOn,
    useList: wanted => usePictureList(botId, guild, preview, wanted),
    upload: async (picture, onProgress) => {
      const where = await pictureGuild(client, botId, guild, preview);
      const done = await api.uploadServerBotPicture(where, botId, picture, { preview, onProgress });
      void client.invalidateQueries({ queryKey: keys.pagePictures(botId, where, preview) });
      return done;
    },
    remove: async id => {
      const where = await pictureGuild(client, botId, guild, preview);
      await api.removeServerBotPicture(where, botId, id, preview);
      await client.invalidateQueries({ queryKey: keys.pagePictures(botId, where, preview) });
    },
  }), [uploadless, picturesOn, botId, guild, preview, client]);

  // Links into Discord go to the server the page is open in. The preview's test server is not one.
  const server = preview ? null : guild;
  return useMemo(() => ({ tree: tree as PageTree, config, guild: server, imageHost: view.imageHost, pictureHost, pictures, locale, t, useData, call, lists, renderSettings, botName, botFace, isOwner, preview, reload, reportMissing, usePickList, useServerEmojis, server: place }),
    [tree, config, server, view.imageHost, pictureHost, pictures, locale, t, useData, call, lists, renderSettings, botName, botFace, isOwner, preview, reload, reportMissing, usePickList, useServerEmojis, place]);
}

/**
 * Kit 5: the server a page's pictures are kept for: the page's own, or in the preview the owner's test server, the one
 * the bot's preview settings name (its first choice, as `PageSettings` reads it; the routes check it is).
 */
async function pictureGuild(client: ReturnType<typeof useQueryClient>, botId: string, guild: string | null, preview: boolean): Promise<string> {
  if (!preview) {
    if (guild === null) throw new Error("no server");
    return guild;
  }
  const config = await client.fetchQuery({ queryKey: keys.config(botId, true), queryFn: () => api.botConfig(botId, true), staleTime: 60_000 });
  const id = config.guilds[0]?.id;
  if (!id) throw new Error("no test server");
  return id;
}

/** Kit 5: the server's pictures for a picture field, asked for once `wanted`, kept 30 seconds. */
function usePictureList(botId: string, guild: string | null, preview: boolean, wanted: boolean): PictureList {
  const options = { refetchOnWindowFocus: false, retry: false } as const;
  const named = useQuery({ queryKey: keys.config(botId, true), queryFn: () => api.botConfig(botId, true), enabled: preview && wanted, ...options });
  const where = preview ? named.data?.guilds[0]?.id ?? null : guild;
  const list = useQuery({ queryKey: keys.pagePictures(botId, where ?? "", preview), queryFn: () => api.serverBotPictures(where!, botId, preview), enabled: wanted && where !== null, staleTime: 30_000, ...options });
  return {
    list: list.data,
    loading: wanted && (list.isPending || (preview && named.isPending)) && !named.isError,
    error: named.error ?? list.error ?? (wanted && !preview && guild === null ? new Error("no server") : null),
    retry: () => { if (named.isError) void named.refetch(); else void list.refetch(); },
  };
}

/** How often the Activity fetches a live page's data again (D11). */
export const LIVE_REFRESH_MS = 15_000;

/** The most chosen people one page load names, and how many of them it asks about at once (`MemberNaming`). */
export const PAGE_NAMED_PEOPLE = 50, PAGE_NAMING_AT_ONCE = 4;

/**
 * Who a page's member pickers have chosen (kit 3). Each chosen person is one member lookup, and a Form of many member
 * fields, or one in each of a list's rows, could ask thousands at once and use up the viewer's page budget (security
 * review b3, finding 3). So one page load names at most PAGE_NAMED_PEOPLE people, the first its pickers show, each once,
 * PAGE_NAMING_AT_ONCE at a time. Anyone past them shows as "Unknown member", as someone nobody could name does; a
 * person picked from the search is named by it.
 */
export class MemberNaming {
  private readonly named = new Set<string>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  /** The most lookups it has had under way at once: for tests. */
  peak = 0;
  constructor(readonly most = PAGE_NAMED_PEOPLE, readonly atOnce = PAGE_NAMING_AT_ONCE) {}
  /** Which of `ids` are named: those let in before, then new ones while there is room. */
  admit(ids: readonly string[]): string[] {
    return ids.filter(id => {
      if (this.named.has(id)) return true;
      if (this.named.size >= this.most) return false;
      this.named.add(id);
      return true;
    });
  }
  /** One lookup, when its turn comes: `atOnce` at most, the others in the order they asked. */
  async run<T>(lookup: () => Promise<T>): Promise<T> {
    // One that ends hands its place to the next waiting, so no newcomer slips in between.
    if (this.running < this.atOnce) this.running++;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    this.peak = Math.max(this.peak, this.running);
    try { return await lookup(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.running--; }
  }
}

/**
 * A picker field's list (kit 3), through the routes Settings' pickers use: live, the server's channels and roles (one
 * fetch each for the whole page, shared with Settings) and the member search for what is typed; with `threads`, the
 * server's active threads too (one fetch for the page's channel fields that take them); in the preview, the test
 * server's, people included, all in one. Kept 30 seconds; not asked again on its own. `naming`: the page's.
 */
function usePickSource(botId: string, guild: string | null, preview: boolean, kind: PickKind, q: string, ids: readonly string[], naming: MemberNaming, threads: boolean): PickList {
  const options = { refetchOnWindowFocus: false, retry: false, staleTime: 30_000 } as const;
  const typed = q.trim().slice(0, 100);
  const live = !preview && guild !== null;
  const previewed = useQuery({ queryKey: keys.configTargets(botId, "", "preview"), queryFn: () => api.previewConfigTargets(botId), enabled: preview, ...options });
  const channels = useQuery({ queryKey: keys.configTargets(botId, guild ?? "", "channels"), queryFn: () => api.serverBotChannels(guild!, botId), enabled: live && kind === "channel", ...options });
  const active = useQuery({ queryKey: keys.configTargets(botId, guild ?? "", "threads"), queryFn: () => api.serverBotThreads(guild!, botId), enabled: live && kind === "channel" && threads, ...options });
  const roles = useQuery({ queryKey: keys.configTargets(botId, guild ?? "", "roles"), queryFn: () => api.serverBotRoles(guild!, botId), enabled: live && kind === "role", ...options });
  const members = useQuery({ queryKey: keys.serverMembers(botId, guild ?? "", typed), queryFn: () => api.serverBotMembers(guild!, botId, typed), enabled: live && kind === "member" && typed !== "", placeholderData: keepPreviousData, ...options });
  // Who the chosen people are: the search takes an id and answers that one person, or nobody. Asked once per id, and
  // only for the people the page names (`naming`), a few at a time.
  const looked = useQueries({
    queries: (live && kind === "member" ? naming.admit(ids.filter(id => /^\d{17,20}$/.test(id))) : []).map(id => ({
      queryKey: keys.serverMembers(botId, guild ?? "", id), queryFn: () => naming.run(() => api.serverBotMembers(guild!, botId, id)), staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false,
    })),
  });
  if (preview) return { channels: previewed.data?.channels, roles: previewed.data?.roles, members: previewed.data ? previewed.data.members ?? [] : undefined, loading: previewed.isPending, error: previewed.error, retry: () => void previewed.refetch() };
  const query = kind === "channel" ? channels : kind === "role" ? roles : members;
  if (kind === "member") {
    return { members: typed ? members.data : [], loading: typed !== "" && members.isFetching, error: members.error, search: true,
      named: looked.flatMap(result => result.data ?? []), naming: looked.some(result => result.isPending), retry: () => void members.refetch() };
  }
  // Threads come with the channels, so a chosen thread is never "Unknown" while they are on their way. When Discord
  // didn't say which there are, the channels still show.
  const threadsWait = threads && active.isPending && active.fetchStatus !== "idle";
  return { channels: threadsWait ? undefined : channels.data, ...(threads && active.data ? { threads: active.data } : {}), roles: roles.data,
    loading: (query.isPending && query.fetchStatus !== "idle") || threadsWait, error: guild === null ? new Error("no server") : query.error,
    retry: () => { void query.refetch(); if (threads && active.error) void active.refetch(); } };
}

/**
 * Kit 4: a server's own emojis for an emoji field's picker, asked for once a picker opens (`wanted`) and kept 30
 * seconds: live, the emoji route (managers); in the preview, the test server's with its channels and roles.
 */
function useEmojiSource(botId: string, guild: string | null, preview: boolean, wanted: boolean): ServerEmojiList {
  const options = { refetchOnWindowFocus: false, retry: false, staleTime: 30_000 } as const;
  const live = !preview && guild !== null;
  const previewed = useQuery({ queryKey: keys.configTargets(botId, "", "preview"), queryFn: () => api.previewConfigTargets(botId), enabled: preview && wanted, ...options });
  const own = useQuery({ queryKey: keys.configTargets(botId, guild ?? "", "emojis"), queryFn: () => api.serverBotEmojis(guild!, botId), enabled: live && wanted, ...options });
  const query = preview ? previewed : own;
  return { emojis: preview ? previewed.data?.emojis : own.data, loading: query.isPending && query.fetchStatus !== "idle", error: query.error };
}
