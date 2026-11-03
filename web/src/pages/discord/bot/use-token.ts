import { translate as translateText } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { api, type DiscordApp } from "@/api";
import { keys, storeApp } from "@/api/queries";

/**
 * A new token for one of the person's apps, for the private token field (`TokenField`'s `onToken`): checked with
 * Discord first, so another app's token says so before anything is saved (POST /api/apps/check), then saved
 * (PUT /api/apps/{id}/token). It keeps its bot, channels and commands. Resolves with the app as it is now.
 */
export function useNewToken(appId: string, appName: string) {
  const client = useQueryClient();
  return async (token: string): Promise<DiscordApp> => {
    const found = await api.checkAppToken(token);
    if (found.id !== appId) throw new Error(translateText("That token is for {value1}, not {value2}. Paste {value3}'s token.", { value1: String(found.name), value2: String(appName), value3: String(appName) }));
    const saved = await api.replaceAppToken(appId, token);
    storeApp(client, saved);
    if (saved.botId) {
      void client.invalidateQueries({ queryKey: keys.bot(saved.botId), exact: true });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    }
    return saved;
  };
}
