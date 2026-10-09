import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api, type Bot } from "@/api";
import { keys } from "@/api/queries";
import { stillWaiting, WAIT_MS, type Wait } from "@/lib/bot-problem";

const EVERY_MS = 3000;

/**
 * The servers a bot's own app is in (nothing to ask on Camel's app, or while the app isn't working), and the wait after
 * "Add to server": Discord is asked again every few seconds only while a server its add page was opened for is still
 * missing, and for a few minutes at most. Each ask is a call to Discord.
 */
export function useAppServers(bot: Pick<Bot, "app">) {
  const own = bot.app?.status === "ready" ? bot.app.id : null;
  const [wait, setWait] = useState<Wait | null>(null);
  const guilds = useQuery({
    queryKey: keys.appGuilds(own ?? ""),
    queryFn: () => api.appGuilds(own!),
    enabled: !!own,
    refetchInterval: (query) => (stillWaiting(wait, query.state.data?.map((guild) => guild.id), Date.now()).length ? EVERY_MS : false),
  });
  const servers = guilds.data?.map((guild) => guild.id);
  const waiting = stillWaiting(wait, servers, Date.now());
  // Done: every server is there now (or it's been too long, below).
  const done = !!wait && waiting.length === 0;
  useEffect(() => {
    if (done) setWait(null);
  }, [done]);
  // Too long: the "Add to server" links come back.
  useEffect(() => {
    if (!wait) return;
    const timer = window.setTimeout(() => setWait(null), wait.since + WAIT_MS - Date.now());
    return () => window.clearTimeout(timer);
  }, [wait]);
  const waitFor = useCallback((id: string) => setWait((previous) => ({ ids: [...new Set([...(previous?.ids ?? []), id])], since: Date.now() })), []);
  return { servers, waiting, waitFor };
}
