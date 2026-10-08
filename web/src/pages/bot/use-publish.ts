import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, keys, useVersions } from "@/api/queries";

/**
 * What publishing would change: versions newer than the live one (after a rollback), plus the draft when it changed
 * since. `null` when the server doesn't say whether the draft changed: publishing is then always offered.
 */
export function usePending(bot: Bot): number | null {
  const versions = useVersions(bot.id);
  const newer = versions.data?.filter((version) => bot.releasedVersion !== null && version.version > bot.releasedVersion).length ?? 0;
  if (bot.draftChanged === undefined) return null;
  return bot.draftChanged ? Math.max(newer, 1) : newer;
}

/** Release a version (the draft, bundled into a new one, when none is given) or roll back; with an undo. */
export function useRelease(bot: Bot) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ version, rollback }: { version?: number; rollback?: boolean }) =>
      rollback && version !== undefined ? api.rollback(bot.id, version) : api.release(bot.id, version),
    onSuccess: (released, { rollback }) => {
      const previous = bot.releasedVersion;
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      const message = rollback ? `${bot.name} is back on version ${released.version}` : `${bot.name} is updated in Discord`;
      toast.success(message, {
        action:
          previous !== null && previous !== released.version
            ? {
                label: "Undo",
                onClick: () =>
                  void api.rollback(bot.id, previous).then(
                    () => {
                      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
                      toast(`Back on version ${previous}`);
                    },
                    (error) => toast.error(errorText(error)),
                  ),
              }
            : undefined,
      });
    },
    onError: (error) => toast.error(errorText(error)),
  });
}
