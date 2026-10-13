import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, type Bot, type EventPage, type LogLine, type Page } from "@/api";
import { keys } from "@/api/queries";
import { withLiveEvent, withLiveUse } from "@/lib/activity";

const LIMIT = 300;

/**
 * Streams the bot's events and logs into the query cache while the dashboard is open: each event into both lists of
 * Activity (only a note of it in the one without what it ignored), and a use into its "Last used" and uses at once.
 */
export function useLive(botId: string) {
  const client = useQueryClient();
  useEffect(
    () =>
      api.live(botId, (message) => {
        if (message.type === "event") {
          const { event } = message;
          const lists = [false, true].map((hideIgnored) => keys.events(botId, hideIgnored));
          const known = lists.some((key) => client.getQueryData<EventPage>(key)?.items.some((item) => item.id === event.id));
          lists.forEach((key, index) => client.setQueryData<EventPage>(key, (page) => page && withLiveEvent(page, event, index === 1, LIMIT)));
          if (!known) client.setQueryData<Bot>(keys.bot(botId), (bot) => bot && withLiveUse(bot, event));
          // A failed event can change the bot's status.
          if (!event.ok) void client.invalidateQueries({ queryKey: keys.bot(botId), exact: true });
        } else {
          client.setQueryData<Page<LogLine>>(keys.logs(botId), (page) =>
            page && !page.items.some((item) => item.id === message.log.id) ? { ...page, items: [message.log, ...page.items].slice(0, LIMIT) } : page,
          );
        }
      }),
    [botId, client],
  );
}
