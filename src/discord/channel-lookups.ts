import { DiscordApiError, type DiscordRest } from "./rest.ts";

const refused = new Map<string, { until: number; error: DiscordApiError }>();
/**
 * A failed channel probe cannot consume the shared token repeatedly: a 403 or 404 counts against the event's actions
 * (`take`) and is remembered for a minute. A lookup that works costs nothing extra, so a bot posting to many channels
 * it may use has the same room as before.
 */
export async function lookupChannel<T>(rest: DiscordRest, bot: string, channel: string, take: () => void | Promise<void>): Promise<T> {
  const key = `${rest.baseUrl}:${bot}:${channel}`, now = Date.now(), hit = refused.get(key);
  if (hit && hit.until > now) throw hit.error;
  try { return await rest.get<T>(`/channels/${channel}`); }
  catch (error) {
    if (error instanceof DiscordApiError && (error.status === 403 || error.status === 404)) {
      await take();
      if (refused.size >= 10_000) for (const [key, row] of refused) if (row.until <= now) refused.delete(key);
      if (refused.size >= 10_000) refused.delete(refused.keys().next().value!);
      refused.set(key, { until: now + 60_000, error });
    }
    throw error;
  }
}
