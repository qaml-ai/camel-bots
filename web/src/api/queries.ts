import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { errorText } from "@/lib/errors";
import { sendHelpRequest } from "@/lib/help";
import { api } from "./index";
import { ApiError, CAMEL_BOT, type Bot, type BotPatch, type CamelBotProfile, type DiscordApp, type Guild, type HelpRequest } from "./types";
import { viewedAs, type PageAs } from "./pages";

/** Server state: query keys and the hooks the screens use. */

/** A preview looked at as someone else is kept apart in the cache. */
const asKey = (as?: PageAs) => (viewedAs(as) ? [{ as }] : []);

export const keys = {
  me: ["me"] as const,
  guilds: ["guilds"] as const,
  channels: (guildId: string, botId?: string) => ["guilds", guildId, "channels", botId ?? ""] as const,
  bots: ["bots"] as const,
  bot: (id: string) => ["bots", id] as const,
  check: (id: string) => ["bots", id, "check"] as const,
  files: (id: string) => ["bots", id, "files"] as const,
  reach: (id: string) => ["bots", id, "reach"] as const,
  nextSteps: (id: string) => ["bots", id, "next-steps"] as const,
  hello: (id: string) => ["bots", id, "hello"] as const,
  serverProfile: (id: string) => ["bots", id, "profile"] as const,
  /** Its public page and Camel's app switch (GET /api/bots/:id/public-link): Settings' row and the Dashboard tab's card. */
  publicLink: (id: string) => ["bots", id, "public-link"] as const,
  config: (id: string, preview: boolean, guild: string | null = null) => ["bots", id, "config", preview, guild] as const,
  /** Its test settings the live bot doesn't use (GET /api/bots/:id/config/test-settings): Configuration's offer. */
  testSettings: (id: string) => ["bots", id, "test-settings"] as const,
  serverBots: (guildId: string) => ["servers", guildId, "bots"] as const,
  serverSettings: (guildId: string, botId: string) => ["servers", guildId, "bots", botId, "settings"] as const,
  /** A server's channels or roles for a bot's settings pickers (the test server's, for previews: `preview`). */
  configTargets: (botId: string, guild: string, kind: "channels" | "threads" | "roles" | "preview" | "emojis") => ["bots", botId, "config-targets", guild, kind] as const,
  /** A page's member field (kit 3): the server's people whose names start with `q`. */
  serverMembers: (botId: string, guild: string, q: string) => ["bots", botId, "config-targets", guild, "members", q] as const,
  secrets: (id: string) => ["bots", id, "secrets"] as const,
  secretAsk: (id: string, name: string) => ["bots", id, "secrets", name, "ask"] as const,
  versions: (id: string) => ["bots", id, "versions"] as const,
  /** Its events: all of them, or (`hideIgnored`) only what Activity shows while its switch is off. */
  events: (id: string, hideIgnored = false) => ["bots", id, "events", hideIgnored ? "shown" : "all"] as const,
  logs: (id: string) => ["bots", id, "logs"] as const,
  apps: ["apps"] as const,
  app: (id: string) => ["apps", id] as const,
  appGuilds: (id: string) => ["apps", id, "guilds"] as const,
  builderBudget: ["builder", "budget"] as const,
  /** Today's usage (GET /api/credits/today), per person: every key starting with it. */
  creditsToday: ["credits-today"] as const,
  previewSchedules: (id: string) => ["bots", id, "preview", "schedules"] as const,
  // `as` (the owner looking at their preview as its admin or member) is its own entry. It is an object so it can never
  // be mistaken for a page's id, and the owner's own view keeps the key it always had.
  pages: (id: string, guild: string | null, preview: boolean, as?: PageAs) => ["bots", id, "pages", guild, preview, ...asKey(as)] as const,
  page: (id: string, page: string, guild: string | null, preview: boolean, as?: PageAs) => ["bots", id, "pages", guild, preview, page, ...asKey(as)] as const,
  /** Every data result of a bot's pages (a method call refetches them all). */
  pageData: (id: string) => ["bots", id, "page-data"] as const,
  /** Kit 5: a server's (or the test server's) pictures for a bot's page picture fields. */
  pagePictures: (id: string, guild: string, preview: boolean) => ["bots", id, "page-pictures", guild, preview] as const,
  previewServer: (id: string) => ["bots", id, "preview", "server"] as const,
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api.me(), staleTime: 5 * 60_000 });
/**
 * camelBot, Camel's app's own Discord user (`GET /api/camel-bot`): its stand-in (`CAMEL_BOT`: no pictures) until it's
 * known, and when Discord can't say. `enabled` false: asked for only once something shows it.
 */
export function useCamelBot(enabled = true): CamelBotProfile {
  const query = useQuery({ queryKey: ["camel-bot"], queryFn: () => api.camelBot(), staleTime: 60 * 60_000, retry: false, enabled });
  return query.data ?? CAMEL_BOT;
}
export const useGuilds = (enabled = true) => useQuery({ queryKey: keys.guilds, queryFn: () => api.guilds(), enabled });
/**
 * Whether this sign-in reaches Discord at all, for the Settings list: `me` doesn't say, and a password sign-in gets
 * 403 discord_required from GET /api/guilds (so it manages no servers). The same list as useGuilds, kept a while and not
 * retried: Discord allows about one of these calls a second per user. A failed ask that isn't that 403 decides nothing.
 */
export const useDiscordSignIn = () => useQuery({ queryKey: keys.guilds, queryFn: () => api.guilds(), retry: false, staleTime: 5 * 60_000 });
export const noDiscordSignIn = (error: unknown) => error instanceof ApiError && error.code === "discord_required";
const iconsById = (guilds: Guild[]) => new Map(guilds.map((guild) => [guild.id, guild.iconUrl ?? null]));
/**
 * The user's servers' pictures by id, for where a server only shows (a bot's channels): the same list as useGuilds,
 * kept a while and not retried. Discord allows about one of these calls a second per user, and a server without its
 * picture just shows its initials.
 */
export const useGuildIcons = (enabled = true) =>
  useQuery({ queryKey: keys.guilds, queryFn: () => api.guilds(), enabled, staleTime: 5 * 60_000, retry: false, select: iconsById });
/** A server's channels: asked again by itself after Discord's short limits or failures (the client's retry), not after a refusal. */
export const useChannels = (guildId: string | null, botId?: string) =>
  useQuery({ queryKey: keys.channels(guildId ?? "", botId), queryFn: () => api.channels(guildId!, botId), enabled: !!guildId });
// The bots, a bot and its versions are read again when the tab comes back (once stale): another tab may have published
// it, or added it to a channel, meanwhile (issue #453).
export const useBots = (enabled = true) => useQuery({ queryKey: keys.bots, queryFn: () => api.bots(), enabled, refetchOnWindowFocus: true });
export function useBot(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: keys.bot(id),
    queryFn: () => api.bot(id),
    refetchOnWindowFocus: true,
    // The home list already has it: show that at once.
    placeholderData: () => client.getQueryData<Bot[]>(keys.bots)?.find((bot) => bot.id === id),
  });
}
/** Today's camel-builder budget: what the builder and the previews' AI spent of it. */
export const useBuilderBudget = (enabled = true) => useQuery({ queryKey: keys.builderBudget, queryFn: () => api.builderBudget(), retry: false, enabled, refetchOnWindowFocus: true });
/** The schedules and alarms a bot set in its test channel. */
export const usePreviewSchedules = (id: string) => useQuery({ queryKey: keys.previewSchedules(id), queryFn: () => api.previewSchedules(id) });
/**
 * Which server a bot's test channel copies, and the servers the person could pick: read again when the tab comes back,
 * so a server camelBot was just added to (in Discord's tab) turns ready. Where copies are off (503
 * server_copies_unavailable), not asked again: the test channel then shows none of it.
 */
export const usePreviewServer = (id: string) =>
  useQuery({
    queryKey: keys.previewServer(id),
    queryFn: () => api.previewServer(id),
    refetchOnWindowFocus: true,
    retry: (count, error) =>
      !(error instanceof ApiError && error.code === "server_copies_unavailable") && count < 2 && (!(error instanceof ApiError) || error.status >= 500 || (error.status === 429 && (error.retryAfter ?? 1) <= 10)),
  });
/** The draft's commands (for the preview's autocomplete) and any problems. */
export const useCheck = (id: string, enabled = true) => useQuery({ queryKey: keys.check(id), queryFn: () => api.check(id), enabled });
/** Where messages can't reach a bot under its own app, as Discord says now (not retried: the notice just doesn't show). */
export const useReach = (id: string, enabled = true) => useQuery({ queryKey: keys.reach(id), queryFn: () => api.reach(id), enabled, retry: false });
/** What adding it asks next, from its newest version (not retried: without it, a channel is asked for and no voice steps show). */
export const useNextSteps = (id: string, enabled = true) => useQuery({ queryKey: keys.nextSteps(id), queryFn: () => api.nextSteps(id), enabled, retry: false });
/** Its hello as the success screen offers it now (null: none); asked once a screen, as it opens. */
export const useHello = (id: string, enabled = true) => useQuery({ queryKey: keys.hello(id), queryFn: () => api.hello(id), enabled, retry: false, staleTime: Infinity });
/** Its look in its servers on Camel's app; re-read every few seconds while a server's change is on its way. */
export const useServerProfile = (id: string, enabled = true) =>
  useQuery({
    queryKey: keys.serverProfile(id),
    queryFn: () => api.serverProfile(id),
    enabled,
    refetchInterval: (query) => (query.state.data?.servers.some((server) => server.state === "pending") ? 4000 : false),
  });
/** Its secrets' names. */
export const useBotSecrets = (id: string, enabled = true) => useQuery({ queryKey: keys.secrets(id), queryFn: () => api.botSecrets(id), enabled });
/**
 * Its secrets as this person may see them now: an owner's whole list, an editor's own (`mine`). A list kept from before
 * their role changed (a transfer) is never shown as theirs: it's read again, and `data` is empty till then.
 */
export function useBotSecretsAs(bot: Pick<Bot, "id" | "sharing">, enabled = true) {
  const read = useBotSecrets(bot.id, enabled);
  const editor = bot.sharing?.role === "collaborator";
  const fits = !read.data || (read.data.mine === true) === editor;
  const { refetch } = read;
  useEffect(() => {
    if (!fits) void refetch();
  }, [fits, refetch]);
  return { read, data: fits ? read.data : undefined };
}
export const useVersions = (id: string) => useQuery({ queryKey: keys.versions(id), queryFn: () => api.versions(id), refetchOnWindowFocus: true });
/** Its newest events; switching `hideIgnored` keeps the bot's last list showing until the other one comes (never another bot's). */
export const useEvents = (id: string, { hideIgnored = false } = {}) =>
  useQuery({
    queryKey: keys.events(id, hideIgnored),
    queryFn: () => api.events(id, undefined, { hideIgnored }),
    placeholderData: (previous, query) => (query?.queryKey[1] === id ? previous : undefined),
  });

/** Put a bot the server returned everywhere it shows. */
export function storeBot(client: QueryClient, bot: Bot) {
  client.setQueryData(keys.bot(bot.id), bot);
  client.setQueryData<Bot[]>(keys.bots, (bots) => bots?.map((candidate) => (candidate.id === bot.id ? bot : candidate)));
}

/** The draft changed (the builder saved): refetch what depends on it. */
export function invalidateDraft(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: keys.bot(id) });
  void client.invalidateQueries({ queryKey: keys.bots, exact: true });
}

export { errorText };

/** Change the account's settings (PATCH /api/me), shown at once. */
export function useUpdateMe() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: { preferredLocale?: import("@/i18n").Locale; notifyOffline?: boolean; notifyTips?: boolean; notifyReferrals?: boolean; notifyCreditsLow?: boolean }) => api.updateMe(patch),
    onSuccess: (me) => client.setQueryData(keys.me, me),
  });
}

/** Agree to the Terms and Privacy Policy as the dialog showed them: their account says so at once, and the dialog goes. */
export function useAgreeToTerms() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (version: string) => api.agreeToTerms(version),
    onSuccess: (me) => client.setQueryData(keys.me, me),
  });
}

/** Email a code to an address the person wants to add. */
export const useRequestEmailCode = () => useMutation({ mutationFn: (address: string) => api.requestEmailCode(address) });

/** Confirm the code: the address is their email now, everywhere it shows (the account menu, Get help). */
export function useConfirmEmailCode() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => api.confirmEmailCode(code),
    onSuccess: (me) => client.setQueryData(keys.me, me),
  });
}

/**
 * Send a help request (Get help). One whose requestId the server has with other words is sent again as a new request
 * (sendHelpRequest), and `renew` hears its new id.
 */
export const useSendHelp = (renew: (requestId: string) => void) =>
  useMutation({ mutationFn: (request: HelpRequest) => sendHelpRequest((next) => api.sendHelp(next), request, renew) });

export function useUpdateBot(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: BotPatch) => api.updateBot(id, patch),
    onMutate: async (patch) => {
      await client.cancelQueries({ queryKey: keys.bot(id), exact: true });
      const previous = client.getQueryData<Bot>(keys.bot(id));
      if (previous) {
        const { paused, resumeSchedule, ...rest } = patch;
        const status = paused === undefined ? previous.status : paused ? "paused" : previous.releasedVersion && previous.bindings.length ? "live" : "draft";
        const pausedSchedules = previous.pausedSchedules.filter(schedule => paused !== false && schedule.name !== resumeSchedule);
        storeBot(client, { ...previous, ...rest, status, pausedSchedules });
      }
      return { previous };
    },
    onError: (error, _patch, context) => {
      if (context?.previous) storeBot(client, context.previous);
      toast.error(errorText(error));
    },
    onSuccess: (bot) => storeBot(client, bot),
  });
}

export const useApps = (enabled = true) => useQuery({ queryKey: keys.apps, queryFn: () => api.apps(), enabled, retry: (count, error) => !(error instanceof ApiError && error.code === "apps_unavailable") && count < 2 });
/** This server doesn't offer bring-your-own Discord apps (GET /api/apps says so), as opposed to failing to list them. */
export const appsUnavailable = (error: unknown) => error instanceof ApiError && error.code === "apps_unavailable";
export const useApp = (id: string | null) => useQuery({ queryKey: keys.app(id ?? ""), queryFn: () => api.app(id!), enabled: !!id });
/**
 * The servers an app's bot is in; `poll` re-asks every few seconds (while waiting for it to be added somewhere), and
 * can go by the servers known so far. `fresh`: asked again whenever it starts (an id given), however recent the list
 * known already is.
 */
export const useAppGuilds = (id: string | null, poll: boolean | ((servers: string[] | undefined) => boolean) = false, fresh = false) =>
  useQuery({
    queryKey: keys.appGuilds(id ?? ""),
    queryFn: () => api.appGuilds(id!),
    enabled: !!id,
    ...(fresh ? { staleTime: 0 } : {}),
    refetchInterval: (query) => ((typeof poll === "function" ? poll(query.state.data?.map((guild) => guild.id)) : poll) ? 3000 : false),
  });

/** Put an app the server returned everywhere it shows, and the summary its bot carries. */
export function storeApp(client: QueryClient, app: DiscordApp) {
  client.setQueryData(keys.app(app.id), app);
  client.setQueryData<DiscordApp[]>(keys.apps, (apps) => apps && (apps.some((candidate) => candidate.id === app.id) ? apps.map((candidate) => (candidate.id === app.id ? app : candidate)) : [app, ...apps]));
  if (app.botId) {
    const summary = { id: app.id, name: app.name, avatarUrl: app.avatarUrl, status: app.status };
    const bot = client.getQueryData<Bot>(keys.bot(app.botId));
    if (bot) {
      const activity = bot.app?.id === app.id ? bot.app.activity : undefined;
      storeBot(client, { ...bot, app: { ...summary, oneScreenInstall: app.clientSecret,
        ...(activity && { activity: { ...activity, clientSecret: app.clientSecret } }) } });
    }
    // Its bot's name follows the app's (a rename, a refresh, a new token): read it again, and its page, whose name rule
    // can turn it off or on.
    void client.invalidateQueries({ queryKey: keys.bot(app.botId), exact: true });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: keys.publicLink(app.botId) });
  }
}


/** The private referral view, shared by the page, menu and welcome notice. */
/** GET /api/referrals, asked only when `wanted` (the account menu: when /api/me says referrals are open to them). */
export function useReferrals(wanted = true) {
  const me = useMe();
  return useQuery({ queryKey: ["referrals", me.data?.id], queryFn: () => api.referrals(), enabled: !!me.data && wanted, staleTime: 30_000 });
}

/** Earned credits, asked when the page needs them and /api/me covers the owner. */
export function useRewards(wanted = true) {
  const me = useMe();
  return useQuery({ queryKey: ["rewards", me.data?.id], queryFn: () => api.rewards(), enabled: !!me.data?.rewards && wanted, staleTime: 30_000 });
}

/** The credit ledger (the Credits page): the spend's window, and the history's page. Read fresh: credit moves as bots run. */
export function useCredits(range: import("./types").CreditRange, before?: number) {
  const me = useMe();
  return useQuery({ queryKey: ["credits", me.data?.id, range, before ?? null], queryFn: () => api.credits({ range, ...(before ? { before } : {}) }), enabled: !!me.data, staleTime: 15_000 });
}

/**
 * Today's free AI per pool and the shared balance (GET /api/credits/today), for the rail, the account menu, the chat's
 * bars and a bot's page: one light read shared by all of them. Fresh for 30 seconds, and read again when the tab comes
 * back. `enabled`: while paid credits are on (/api/me's `credits`). `poll`: read it each minute while the page is in
 * front. Only the rail asks, since it is on every page: one timer per tab, not one per screen that shows it. Never
 * for an account without limits (/api/me's `unlimited`): it has no free AI amount to show, so none of those appear.
 */
export function useCreditsToday(enabled = true, poll = false) {
  const me = useMe();
  const unlimited = me.data?.unlimited === true;
  return useQuery({
    queryKey: [...keys.creditsToday, me.data?.id],
    queryFn: () => api.creditsToday(),
    enabled: !!me.data && !unlimited && enabled,
    // A purchase's refresh (refreshCreditsToday) fills the cache all the same: none of it shows.
    select: (today) => (unlimited ? undefined : today),
    staleTime: 30_000,
    refetchInterval: poll ? 60_000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/** After credits arrive: the server keeps each person's read for 30 seconds on each node, so ask past it. */
export async function refreshCreditsToday(client: ReturnType<typeof useQueryClient>) {
  try {
    const fresh = await api.creditsToday(true);
    client.setQueriesData({ queryKey: keys.creditsToday }, fresh);
  } catch {
    void client.invalidateQueries({ queryKey: keys.creditsToday });
  }
}

export function useRedeemCode() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (code: string) => api.redeemCode(code), onSuccess: async () => {
    await Promise.all([client.invalidateQueries({ queryKey: keys.me }), refreshCreditsToday(client), client.invalidateQueries({ queryKey: ["rewards"] }), client.invalidateQueries({ queryKey: ["referrals"] }), client.invalidateQueries({ queryKey: ["creator"] })]);
  } });
}

export function useCreatorMe(wanted = true) {
  const me = useMe();
  return useQuery({ queryKey: ["creator", me.data?.id], queryFn: () => api.creatorMe(), enabled: !!me.data && wanted, staleTime: 30_000 });
}
export function useCreatorCodeCheck(code: string) {
  const me = useMe(), upper = code.toUpperCase();
  return useQuery({ queryKey: ["creator-code", me.data?.id, upper], queryFn: () => api.checkCreatorCode(upper),
    enabled: !!me.data && upper.length >= 3 && upper.length <= 20, staleTime: 30_000, retry: false });
}
export function useApplyCreator() {
  const client = useQueryClient(), me = useMe();
  return useMutation({ mutationFn: (input: import("./types").ApplyCreator) => api.applyCreator(input), onSuccess: async result => {
    client.setQueryData(["creator", me.data?.id], result);
    await client.invalidateQueries({ queryKey: keys.me });
  } });
}
export function useAddCreatorVideo() {
  const client = useQueryClient(), me = useMe();
  return useMutation({ mutationFn: (input: import("./types").AddCreatorVideo) => api.addCreatorVideo(input), onSuccess: async result => {
    client.setQueryData(["creator", me.data?.id], result);
    await client.invalidateQueries({ queryKey: keys.me });
  } });
}
export function useWithdrawCreator() {
  const client = useQueryClient(), me = useMe();
  return useMutation({ mutationFn: () => api.withdrawCreator(), onSuccess: async result => {
    client.setQueryData(["creator", me.data?.id], result);
    await client.invalidateQueries({ queryKey: keys.me });
  } });
}
