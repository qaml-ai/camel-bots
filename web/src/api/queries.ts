import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "./index";
import type { Bot, BotPatch } from "./types";

/** Server state: query keys and the hooks the screens use. */

export const keys = {
  me: ["me"] as const,
  guilds: ["guilds"] as const,
  channels: (guildId: string) => ["guilds", guildId, "channels"] as const,
  bots: ["bots"] as const,
  bot: (id: string) => ["bots", id] as const,
  files: (id: string) => ["bots", id, "files"] as const,
  file: (id: string, path: string) => ["bots", id, "files", path] as const,
  check: (id: string) => ["bots", id, "check"] as const,
  versions: (id: string) => ["bots", id, "versions"] as const,
  events: (id: string) => ["bots", id, "events"] as const,
  logs: (id: string) => ["bots", id, "logs"] as const,
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api.me(), staleTime: 5 * 60_000 });
export const useGuilds = (enabled = true) => useQuery({ queryKey: keys.guilds, queryFn: () => api.guilds(), enabled });
export const useChannels = (guildId: string | null) =>
  useQuery({ queryKey: keys.channels(guildId ?? ""), queryFn: () => api.channels(guildId!), enabled: !!guildId });
export const useBots = () => useQuery({ queryKey: keys.bots, queryFn: () => api.bots() });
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
export const useEvents = (id: string) => useQuery({ queryKey: keys.events(id), queryFn: () => api.events(id) });
export const useLogs = (id: string) => useQuery({ queryKey: keys.logs(id), queryFn: () => api.logs(id) });

/** Put a bot the server returned everywhere it shows. */
export function storeBot(client: QueryClient, bot: Bot) {
  client.setQueryData(keys.bot(bot.id), bot);
  client.setQueryData<Bot[]>(keys.bots, (bots) => bots?.map((candidate) => (candidate.id === bot.id ? bot : candidate)));
}

/** The draft changed (the builder wrote files, or you edited one): refetch what depends on it. */
export function invalidateDraft(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: keys.bot(id) });
  void client.invalidateQueries({ queryKey: keys.bots, exact: true });
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");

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
