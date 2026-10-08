import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, type Activity, type LogLine, type Page } from "@/api";
import { keys } from "@/api/queries";

const LIMIT = 300;

/** Streams the bot's events and logs into the query cache while the dashboard is open. */
export function useLive(botId: string) {
  const client = useQueryClient();
  useEffect(
    () =>
      api.live(botId, (message) => {
        if (message.type === "event") {
          client.setQueryData<Page<Activity>>(keys.events(botId), (page) =>
            page && !page.items.some((item) => item.id === message.event.id) ? { ...page, items: [message.event, ...page.items].slice(0, LIMIT) } : page,
          );
          // A failed event can change the bot's status.
          if (!message.event.ok) void client.invalidateQueries({ queryKey: keys.bot(botId), exact: true });
        } else {
          client.setQueryData<Page<LogLine>>(keys.logs(botId), (page) =>
            page && !page.items.some((item) => item.id === message.log.id) ? { ...page, items: [message.log, ...page.items].slice(0, LIMIT) } : page,
          );
        }
      }),
    [botId, client],
  );
}
