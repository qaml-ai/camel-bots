import { translate as translateText } from "@/i18n";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { api, type Bot, type Version } from "@/api";
import { errorText, keys, useVersions } from "@/api/queries";
import { botBehind, pendingChanges, versionsBehind } from "@/lib/release-state";
import { useReleaseAndCopy, useTestSettingsOffer } from "@/pages/discord/bot/test-settings";

/**
 * What publishing would change: versions newer than the live one (a release that didn't go out), and the draft when it
 * changed (lib/release-state.ts). The bot and its versions are read again when one is behind the other (another tab
 * published), so the two agree without a reload.
 */
export function usePending(bot: Bot): number {
  const client = useQueryClient();
  const versions = useVersions(bot.id);
  const stale = botBehind(bot, versions.data) ? "bot" : versionsBehind(bot, versions.data) ? "versions" : null;
  useEffect(() => {
    if (stale === "bot") {
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    } else if (stale === "versions") void client.invalidateQueries({ queryKey: keys.versions(bot.id) });
  }, [client, bot.id, stale, bot.releasedVersion]);
  return pendingChanges(bot, versions.data);
}

/** A release or rollback changed the bot, its versions, and (a rollback) its code: refetch them. */
function invalidateReleased(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: keys.bot(id) });
  void client.invalidateQueries({ queryKey: keys.bots, exact: true });
  void client.invalidateQueries({ queryKey: keys.versions(id) });
}

/** Give a version a label ("1.1"), or take it off (null). */
export function useLabelVersion(bot: Bot) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ version, label }: { version: number; label: string | null }) => api.labelVersion(bot.id, version, label),
    onSuccess: () => void client.invalidateQueries({ queryKey: keys.versions(bot.id) }),
  });
}

/** Roll back to a version: a new version made from its code, which the builder's code becomes too. */
function rollBack(client: QueryClient, bot: Bot, version: number) {
  return api.rollback(bot.id, version).then((released) => {
    invalidateReleased(client, bot.id);
    return released;
  });
}

/**
 * Release a version (the draft, bundled into a new one, when none is given); with an undo, which rolls back. `copy`:
 * test settings chosen to go live too (usePublishDraft).
 */
export function useRelease(bot: Bot) {
  const client = useQueryClient();
  const releaseAndCopy = useReleaseAndCopy();
  return useMutation({
    mutationFn: ({ version, copy = [] }: { version?: number; copy?: string[] }) => releaseAndCopy(bot, copy, version),
    onSuccess: () => {
      const previous = bot.releasedVersion;
      // Undo rolls back to what ran before, when its code was kept.
      const undoable = client.getQueryData<Version[]>(keys.versions(bot.id))?.find((version) => version.version === previous)?.hasSources;
      invalidateReleased(client, bot.id);
      // In no channel, nobody sees it yet: the bot's page says so, with Add to Discord.
      toast.success(bot.bindings.length ? translateText("{value1} is updated in Discord", { value1: String(bot.name) }) : translateText("{value1} is published. It answers once it's in a channel.", { value1: String(bot.name) }), {
        action: previous !== null && undoable
          ? {
              label: "Undo",
              onClick: () =>
                void rollBack(client, bot, previous).then(
                  (released) => toast(translateText("Back on version {value1}'s code, as version {value2}", { value1: String(previous), value2: String(released.version) })),
                  (error) => toast.error(errorText(error)),
                ),
            }
          : undefined,
      });
    },
    onError: (error) => toast.error(errorText(error)),
  });
}

/**
 * Publish the saved code (the bot page's Publish changes, its preview's Publish): at its first publish with settings,
 * a window asks first which test settings go live too (test-settings.tsx). `publish(action)`: the window's green
 * button says `action`. `pending`: reading what it would publish, or publishing. Render `dialog`. A version of its own
 * (the Versions tab's) is released with useRelease, and never offers them: the offer is the saved code's.
 */
export function usePublishDraft(bot: Bot) {
  const release = useRelease(bot);
  const offer = useTestSettingsOffer(bot);
  return {
    publish: (action: string) => offer.ask(action, (copy) => release.mutateAsync({ copy })),
    pending: release.isPending || offer.checking,
    dialog: offer.dialog,
  };
}

export function useRollback(bot: Bot) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (version: number) => rollBack(client, bot, version),
    onSuccess: (released, version) => toast.success(translateText("{value1} is back on version {value2}'s code, as version {value3}", { value1: String(bot.name), value2: String(version), value3: String(released.version) })),
    onError: (error) => toast.error(errorText(error)),
  });
}
