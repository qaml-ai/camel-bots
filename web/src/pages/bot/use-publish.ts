import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, type Bot, type Version } from "@/api";
import { errorText, keys, useVersions } from "@/api/queries";

/** What publishing would change: versions newer than the live one (a release that didn't go out), and the draft when it changed. */
export function usePending(bot: Bot): number {
  const versions = useVersions(bot.id);
  const newer = versions.data?.filter((version) => bot.releasedVersion !== null && version.version > bot.releasedVersion).length ?? 0;
  return bot.draftChanged ? Math.max(newer, 1) : newer;
}

/** A release or rollback changed the bot, its versions, and (a rollback) its code: refetch them. */
function invalidateReleased(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: keys.bot(id) });
  void client.invalidateQueries({ queryKey: keys.bots, exact: true });
}

/** Roll back to a version: a new version made from its code, which the builder's code becomes too. */
function rollBack(client: QueryClient, bot: Bot, version: number) {
  return api.rollback(bot.id, version).then((released) => {
    invalidateReleased(client, bot.id);
    return released;
  });
}

/** Release a version (the draft, bundled into a new one, when none is given); with an undo, which rolls back. */
export function useRelease(bot: Bot) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ version }: { version?: number }) => api.release(bot.id, version),
    onSuccess: () => {
      const previous = bot.releasedVersion;
      // Undo rolls back to what ran before, when its code was kept.
      const undoable = client.getQueryData<Version[]>(keys.versions(bot.id))?.find((version) => version.version === previous)?.hasSources;
      invalidateReleased(client, bot.id);
      // In no channel, nobody sees it yet: the bot's page says so, with Add to Discord.
      toast.success(bot.bindings.length ? `${bot.name} is updated in Discord` : `${bot.name} is published. It answers once it's in a channel.`, {
        action: previous !== null && undoable
          ? {
              label: "Undo",
              onClick: () =>
                void rollBack(client, bot, previous).then(
                  (released) => toast(`Back on version ${previous}'s code, as version ${released.version}`),
                  (error) => toast.error(errorText(error)),
                ),
            }
          : undefined,
      });
    },
    onError: (error) => toast.error(errorText(error)),
  });
}

export function useRollback(bot: Bot) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (version: number) => rollBack(client, bot, version),
    onSuccess: (released, version) => toast.success(`${bot.name} is back on version ${version}'s code, as version ${released.version}`),
    onError: (error) => toast.error(errorText(error)),
  });
}
