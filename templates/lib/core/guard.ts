// A module's part of an event, run alone. A message handler, timer, job, bus listener or hook that throws must not stop
// the others, and must not leave half its writes: each runs in its own transaction (a savepoint, so the module's own
// ctx.sql.transaction calls nest inside it), and a throw undoes exactly that module's writes. Failures are counted per
// server, module and UTC day, so /settings can say "Leveling failed 3 times today" instead of the logs alone.
// "Busy" (Discord or camel said wait: a rate limit, a backlog's fail-fast) is no failure: it is tried again later.
import type { Scope } from "./scope.ts";
import { forget } from "./scope.ts";
import type { AnyModule } from "./module.ts";
import { errorText, fitText } from "./text.ts";

/** What `isolated` gives back for a run Discord or camel asked to wait with: the caller may try it again later. */
export const BUSY: unique symbol = Symbol("busy");
/** What `isolated` gives back for a run that threw (logged and counted). */
export const FAILED: unique symbol = Symbol("failed");

/** The daily credit field takes precedence; an optional regex checks older platforms by their existing words. */
export function isDayBudget(error: unknown, fallback?: RegExp): boolean {
  const data = error && typeof error === "object" ? error as { limit?: unknown; message?: unknown } : undefined;
  const limit = data?.limit;
  if (limit !== undefined) return limit === "day";
  const text = data?.message;
  return fallback?.test(typeof text === "string" ? text : errorText(error)) ?? false;
}

/** Discord's or camel's "wait": rate limits, camel's caps ("slow down"), a backlog's fail-fast ("try it again later"),
 * the AI service's own 429 ("The AI service is busy; try again in a moment"), and Discord's DM-opening limit (40003). */
export function isBusy(error: unknown): boolean {
  return /rate.?limit|slow down|try it again later|service is busy|try again in a moment|how fast the app opens DMs|failed: 5\d\d|timed out|ECONNRESET|fetch failed/i.test(errorText(error));
}

/** How camel's refusal of a kick or ban past Camel's app's limit starts (camel_app_kick_ban, docs/operations/camel-app-rules.md). */
const KICK_BAN_LIMIT = "Not done: bots on Camel's app can kick or ban ";

/**
 * A kick or ban camel refused because this bot, on Camel's app, has used its kicks and bans for now (so many an hour
 * and a day, for all its servers): what to tell staff, with the numbers camel's refusal gives. Null for any other
 * error. A bot on its own app has no such limit. It is no wait (isBusy): a retry soon is refused the same way.
 */
export function kickBanLimit(error: unknown): string | null {
  const said = errorText(error);
  if (!said.startsWith(KICK_BAN_LIMIT)) return null;
  const [, hour, day] = /^(\d+) people an hour and (\d+) a day\./.exec(said.slice(KICK_BAN_LIMIT.length)) ?? [];
  return `This bot has used its kicks and bans for now.${hour && day ? ` Bots on Camel's app can do ${hour} an hour and ${day} a day.` : ""} Try again later.`;
}

/** Run `run` as `module`'s part of the event: its result, or BUSY or FAILED (its writes undone, logged, counted). */
export async function isolated<T>(s: Scope, module: AnyModule, what: string, guild: string | null | undefined, run: () => T | Promise<T>, failed?: (error: unknown) => Promise<void>): Promise<T | typeof BUSY | typeof FAILED> {
  try {
    return await s.ctx.sql.transaction(async () => s.serverStorage && s.guild !== null
      ? s.ctx.shared.sql.transaction(async () => await run())
      : await run());
  } catch (error) {
    forget(s);
    if (isBusy(error)) {
      console.warn(`[${module.id}] ${what}: Discord or camel asked to wait (tried again later where it can): ${errorText(error)}`);
      return BUSY;
    }
    const count = await countFailure(s, module.id, guild ?? "", what, error).catch(() => 0);
    console.error(`[${module.id}] ${what} failed${count > 1 ? ` (${count} times today in this server)` : ""}:`, error);
    if (failed) await failed(error);
    return FAILED;
  }
}

export interface FailureRow { module: string; day: string; count: number; what: string; detail: string; at: number }

const today = () => new Date().toISOString().slice(0, 10);

/** One more failure of `module` in `guild` today: how many today. */
export async function countFailure(s: Scope, module: string, guild: string, what: string, error: unknown): Promise<number> {
  const [row] = await s.ctx.sql.query<{ count: number }>(
    `insert into core_failures (guild, module, day, count, what, detail, at) values (?, ?, ?, 1, ?, ?, ?)
     on conflict (guild, module) do update set count = case when core_failures.day = excluded.day then core_failures.count + 1 else 1 end,
       day = excluded.day, what = excluded.what, detail = excluded.detail, at = excluded.at
     returning count`,
    guild, module, today(), what, fitText(errorText(error), 300), Date.now(),
  );
  return row?.count ?? 1;
}

/** Today's failures in a server, by module. */
export async function failuresToday(s: Scope, guild: string): Promise<FailureRow[]> {
  return s.ctx.sql.query<FailureRow>("select module, day, count, what, detail, at from core_failures where guild = ? and day = ?", guild, today());
}
