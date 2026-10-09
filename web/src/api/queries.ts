import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorText } from "@/lib/errors";
import { api } from "./index";
import { ApiError, type AppPatch, type Bot, type BotPatch, type DiscordApp } from "./types";

/** Server state: query keys and the hooks the screens use. */

export const keys = {
  me: ["me"] as const,
  guilds: ["guilds"] as const,
  channels: (guildId: string, botId?: string) => ["guilds", guildId, "channels", botId ?? ""] as const,
  bots: ["bots"] as const,
  bot: (id: string) => ["bots", id] as const,
  files: (id: string) => ["bots", id, "files"] as const,
  file: (id: string, path: string) => ["bots", id, "files", path] as const,
  check: (id: string) => ["bots", id, "check"] as const,
  versions: (id: string) => ["bots", id, "versions"] as const,
  versionFiles: (id: string, version: number) => ["bots", id, "versions", version, "files"] as const,
  versionFile: (id: string, version: number, path: string) => ["bots", id, "versions", version, "files", path] as const,
  events: (id: string) => ["bots", id, "events"] as const,
  logs: (id: string) => ["bots", id, "logs"] as const,
  apps: ["apps"] as const,
  app: (id: string) => ["apps", id] as const,
  appGuilds: (id: string) => ["apps", id, "guilds"] as const,
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api.me(), staleTime: 5 * 60_000 });
export const useGuilds = (enabled = true) => useQuery({ queryKey: keys.guilds, queryFn: () => api.guilds(), enabled });
export const useChannels = (guildId: string | null, botId?: string) =>
  useQuery({ queryKey: keys.channels(guildId ?? "", botId), queryFn: () => api.channels(guildId!, botId), enabled: !!guildId, retry: false });
export const useBots = (enabled = true) => useQuery({ queryKey: keys.bots, queryFn: () => api.bots(), enabled });
export function useBot(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: keys.bot(id),
    queryFn: () => api.bot(id),
    // The home list already has it: show that at once.
    placeholderData: () => client.getQueryData<Bot[]>(keys.bots)?.find((bot) => bot.id === id),
  });
}
export const useFiles = (id: string, enabled = true) => useQuery({ queryKey: keys.files(id), queryFn: () => api.files(id), enabled });
export const useFile = (id: string, path: string | null) =>
  useQuery({ queryKey: keys.file(id, path ?? ""), queryFn: () => api.file(id, path!), enabled: !!path });
/** The draft's commands (for the preview's autocomplete) and any problems. */
export const useCheck = (id: string) => useQuery({ queryKey: keys.check(id), queryFn: () => api.check(id) });
export const useVersions = (id: string) => useQuery({ queryKey: keys.versions(id), queryFn: () => api.versions(id) });
/** A released version never changes: its files are fetched once. */
export const useVersionFiles = (id: string, version: number | null) =>
  useQuery({ queryKey: keys.versionFiles(id, version ?? 0), queryFn: () => api.versionFiles(id, version!), enabled: version !== null, staleTime: Infinity, retry: false });
export const versionFileQuery = (id: string, version: number, path: string) =>
  ({ queryKey: keys.versionFile(id, version, path), queryFn: () => api.versionFile(id, version, path), staleTime: Infinity });
export const fileQuery = (id: string, path: string) => ({ queryKey: keys.file(id, path), queryFn: () => api.file(id, path) });
export const useEvents = (id: string) => useQuery({ queryKey: keys.events(id), queryFn: () => api.events(id) });
export const useLogs = (id: string) => useQuery({ queryKey: keys.logs(id), queryFn: () => api.logs(id) });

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

export function useUpdateBot(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: BotPatch) => api.updateBot(id, patch),
    onMutate: async (patch) => {
      await client.cancelQueries({ queryKey: keys.bot(id), exact: true });
      const previous = client.getQueryData<Bot>(keys.bot(id));
      if (previous) {
        const { paused, ...rest } = patch;
        const status = paused === undefined ? previous.status : paused ? "paused" : previous.releasedVersion && previous.bindings.length ? "live" : "draft";
        storeBot(client, { ...previous, ...rest, status });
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
/** Whether this server offers bring-your-own Discord apps (off until it has a vault for their tokens). */
export function useAppsAvailable(): boolean {
  const apps = useApps();
  return !!apps.data;
}
export const useApp = (id: string | null) => useQuery({ queryKey: keys.app(id ?? ""), queryFn: () => api.app(id!), enabled: !!id });
/** The servers an app's bot is in; `poll` re-asks every few seconds (while waiting for it to be added somewhere). */
export const useAppGuilds = (id: string | null, poll = false) =>
  useQuery({ queryKey: keys.appGuilds(id ?? ""), queryFn: () => api.appGuilds(id!), enabled: !!id, refetchInterval: poll ? 3000 : false });

/** Put an app the server returned everywhere it shows, and the summary its bot carries. */
export function storeApp(client: QueryClient, app: DiscordApp) {
  client.setQueryData(keys.app(app.id), app);
  client.setQueryData<DiscordApp[]>(keys.apps, (apps) => apps && (apps.some((candidate) => candidate.id === app.id) ? apps.map((candidate) => (candidate.id === app.id ? app : candidate)) : [app, ...apps]));
  if (app.botId) {
    const summary = { id: app.id, name: app.name, avatarUrl: app.avatarUrl, status: app.status };
    const bot = client.getQueryData<Bot>(keys.bot(app.botId));
    if (bot) storeBot(client, { ...bot, app: summary });
    // Its bot's name follows the app's (a rename, a refresh, a new token): read it again.
    void client.invalidateQueries({ queryKey: keys.bot(app.botId), exact: true });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
  }
}

export function useUpdateApp(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: AppPatch) => api.updateApp(id, patch),
    onSuccess: (app) => storeApp(client, app),
    onError: (error) => toast.error(errorText(error)),
  });
}
