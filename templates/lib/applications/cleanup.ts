// Discord copies can outlive the application row. A delete job carries the address it needs, and keeps it on the
// server's Recheck list if Discord refuses the last try. No answers or member names go on that list.
import type { Ctx } from "camel-bots";
import { errorText, fitMessage, type Job } from "../core/index.ts";
import { JOB_TRIES } from "../core/queue.ts";
import { COPY, PAGE } from "./copy.ts";
import { ANSWERS_LEFT } from "./problem-words.ts";
import { raise } from "./problems.ts";
import type { AppsCore } from "./settings.ts";
import { getApp, saveApp, type App } from "./store.ts";
import { discordWait } from "./discord.ts";
import { renderCard } from "./views.ts";

type Thread = { thread: string };
type Card = { channel: string; message: string };
// Delete jobs queued before v33 can lack the number.
type Item = (Thread | Card) & { number?: number };
type CopyJob = Item & { recheck?: boolean; catchUp?: boolean };
export const waitingPrefix = "applications:cleanup-wait:";
const refusedPrefix = (guild: string) => waitingPrefix + guild + ":left:";
const refusedKey = (guild: string, item: Item) => refusedPrefix(guild) + ("thread" in item ? item.thread : item.channel + "/" + item.message);
export const leftPrefix = "applications:left:";
const leftKey = (guild: string) => leftPrefix + guild;
export const LEFT_LIMIT = 200;
const leftIn = async (ctx: Ctx, guild: string) => (await ctx.kv.get<Item[]>(leftKey(guild))) ?? [];
const same = (a: Item, b: Item) => "thread" in a ? "thread" in b && a.thread === b.thread
  : "message" in b && a.channel === b.channel && a.message === b.message;

const gone = (error: unknown) => /\bunknown (channel|message)\b|\b(10003|10008)\b|\b(channel|message) (doesn't exist|not found)\b/i.test(errorText(error));

async function showLeft(ctx: Ctx, core: AppsCore, guild: string, items: Item[]): Promise<void> {
  // A card and thread for the same application count once, even across the list and its overflow.
  const rows = await ctx.sql.query<{ n: number | null; total: number; older: number }>(
    `select n, count(n) over () as total, max(n is null) over () as older from (
       select value ->> '$.number' as n from json_each(?)
       union select value ->> '$.number' from kv where key glob ?
     ) order by n nulls last limit 3`, JSON.stringify(items), refusedPrefix(guild) + "*");
  if (!rows.length) return raise(ctx, core, guild, ANSWERS_LEFT, null);
  const numbers = rows.flatMap(row => row.n === null ? [] : [row.n]);
  const { total, older } = rows[0]!;
  await raise(ctx, core, guild, ANSWERS_LEFT, COPY.answersLeft(numbers, !!older, total), PAGE.problem.answersLeft(numbers, !!older, total));
}

async function stillLeft(ctx: Ctx, core: AppsCore, guild: string, item: Item, catchUp: boolean): Promise<void> {
  const items = await leftIn(ctx, guild);
  if (items.some(other => same(item, other)) || await ctx.kv.get(refusedKey(guild, item))) return;
  if (item.number === undefined) {
    const [app] = "thread" in item
      ? await ctx.sql.query<{ number: number }>("select number from applications_apps where guild_id = ? and thread_id = ?", guild, item.thread)
      : await ctx.sql.query<{ number: number }>("select number from applications_apps where guild_id = ? and review_channel = ? and review_message_id = ?", guild, item.channel, item.message);
    if (app) item = { ...item, number: app.number };
  }
  if (items.length >= LEFT_LIMIT) {
    // An ordinary refusal takes the oldest slot. A late catch-up refusal waits for its own slot.
    const waiting = catchUp ? item : items.shift()!;
    await ctx.kv.set(refusedKey(guild, waiting), { guild, ...waiting });
    if (catchUp) return showLeft(ctx, core, guild, items);
  }
  items.push(item);
  await ctx.kv.set(leftKey(guild), items);
  await showLeft(ctx, core, guild, items);
}

async function cleaned(ctx: Ctx, core: AppsCore, guild: string, item: Item): Promise<void> {
  const items = await leftIn(ctx, guild);
  const kept = items.filter(other => !same(item, other));
  const waiting = await ctx.sql.exec("delete from kv where key = ?", refusedKey(guild, item));
  if (kept.length === items.length && !waiting.changes) return;
  if (kept.length) await ctx.kv.set(leftKey(guild), kept);
  else await ctx.kv.delete(leftKey(guild));
  await showLeft(ctx, core, guild, kept);
}

/** Compare Discord ids with the jobs themselves, including older jobs that have no application number. */
export async function queueCopies(
  ctx: Ctx, core: AppsCore, guild: string, kind: "card" | "drop-thread" | "drop-card",
  items: CopyJob[], runningJob = 0,
): Promise<void> {
  if (!items.length) return;
  // A Recheck job can go away with its list entry. Only another Recheck can depend on that job.
  const recheck = items[0]!.recheck === true;
  const missing = await ctx.sql.query<{ value: string }>(
    `select value from json_each(?) where coalesce(value ->> '$.thread', (value ->> '$.channel') || '/' || (value ->> '$.message')) not in (
       select coalesce(data ->> '$.thread', (data ->> '$.channel') || '/' || (data ->> '$.message'), '') from core_queue
       where module = 'applications' and guild = ? and kind in ('card', 'drop-card', 'drop-thread') and id != ?
         and (? or coalesce(data ->> '$.recheck', 0) = 0))`,
    JSON.stringify(items), guild, runningJob, recheck);
  await core.queue.add(guild, kind, missing.map(row => JSON.parse(row.value)), kind === "card" ? "send" : "delete");
}

async function queueRecheck(ctx: Ctx, core: AppsCore, guild: string, items: Item[]): Promise<void> {
  await queueCopies(ctx, core, guild, "drop-thread", items.filter(item => "thread" in item).map(item => ({ ...item, recheck: true })));
  await queueCopies(ctx, core, guild, "drop-card", items.filter(item => "message" in item).map(item => ({ ...item, recheck: true })));
}

/** Put refused copies back on the list before retrying. They stay on the line while their jobs run. */
export async function resumeLeft(ctx: Ctx, core: AppsCore, guild: string, limit: number): Promise<number> {
  const rows = await ctx.sql.query<{ key: string; item: string }>(
    "select key, json_remove(value, '$.guild') as item from kv where key glob ? order by key limit ?", refusedPrefix(guild) + "*", limit);
  if (!rows.length) return 0;
  const items = rows.map(row => JSON.parse(row.item) as Item);
  await ctx.kv.set(leftKey(guild), [...await leftIn(ctx, guild), ...items]);
  await queueRecheck(ctx, core, guild, items);
  await ctx.sql.exec("delete from kv where key in (select value from json_each(?))", JSON.stringify(rows.map(row => row.key)));
  return rows.length;
}

export async function recheckLeft(ctx: Ctx, core: AppsCore, guild: string): Promise<string> {
  const items = await leftIn(ctx, guild);
  await queueRecheck(ctx, core, guild, items);
  // Core clears the line before calling recheck. Keep it visible until the jobs actually finish.
  await showLeft(ctx, core, guild, items);
  return COPY.recheckingLeft;
}

/** A queued delete, also the fallback when Discord refuses to cut down a review card. */
async function dropItem(job: Job, ctx: Ctx, core: AppsCore, item: Item, catchUp = false): Promise<void> {
  try {
    if ("thread" in item) await ctx.discord.deleteChannel(item.thread);
    else await ctx.discord.delete(item.message, item.channel);
  } catch (error) {
    if (!gone(error)) {
      const wait = discordWait(error);
      if (wait) throw wait;
      if (job.tries + 1 < JOB_TRIES) throw error;
      await stillLeft(ctx, core, job.guild, item, catchUp);
      return;
    }
  }
  // Forget the link too, so Delete their records won't try to delete a thread the bot already removed.
  if ("thread" in item) await ctx.sql.exec("update applications_apps set thread_id = '' where guild_id = ? and thread_id = ?", job.guild, item.thread);
  else await ctx.sql.exec("update applications_apps set review_message_id = '', review_channel = '' where guild_id = ? and review_channel = ? and review_message_id = ?", job.guild, item.channel, item.message);
  await cleaned(ctx, core, job.guild, item);
}

export async function dropJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const { recheck, catchUp, ...item } = job.data as CopyJob;
  if (recheck) {
    if (!(await leftIn(ctx, job.guild)).some(other => same(item, other))) return;
    if ("message" in item && item.number !== undefined) {
      const app = await getApp(ctx, job.guild, item.number);
      // Keep the outcome if the record still calls for a cut-down and Discord now allows the edit.
      if (app && app.review_message_id === item.message && app.review_channel === item.channel &&
          (app.answers_deleted_at !== null || app.status === "withdrawn")) return refreshCard(ctx, core, app, job);
    }
  }
  await dropItem(job, ctx, core, item, catchUp);
}

const address = (app: App) => ({ number: app.number, channel: app.review_channel, message: app.review_message_id });

/** A queued edit reads the current state, so one job covers all changes made while it waits. */
export async function queueCard(ctx: Ctx, core: AppsCore, app: App): Promise<void> {
  await queueCopies(ctx, core, app.guild_id, "card", [address(app)]);
}

/** Inline, a busy edit leaves the event's writes standing. In a job, the queue handles the wait. */
export async function refreshCard(ctx: Ctx, core: AppsCore, app: App, job?: Job): Promise<void> {
  if (!app.review_message_id) return;
  const cutDown = app.answers_deleted_at !== null || app.status === "withdrawn";
  try {
    const card = fitMessage(await renderCard(ctx, app)) ?? COPY.gone;
    await ctx.discord.edit(app.review_message_id, card, app.review_channel);
  } catch (error) {
    const wait = discordWait(error);
    if (wait) {
      if (job) throw wait;
      return queueCard(ctx, core, app);
    }
    if (gone(error)) {
      if (cutDown) {
        await cleaned(ctx, core, app.guild_id, address(app));
        await saveApp(ctx, app, { review_message_id: "", review_channel: "" });
      }
      return;
    }
    if (cutDown) {
      if (job?.kind === "drop-card") return dropItem(job, ctx, core, address(app));
      const catchUp = (job?.data as CopyJob | undefined)?.catchUp;
      await queueCopies(ctx, core, app.guild_id, "drop-card", [{ ...address(app), catchUp }], job?.id);
    } else {
      core.log(`application ${app.number}: card not updated: ${errorText(error)}`);
    }
    return;
  }
  if (cutDown) await cleaned(ctx, core, app.guild_id, address(app));
}

export async function cardJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const data = job.data as { number: number; channel?: string; message?: string; catchUp?: boolean };
  const app = await getApp(ctx, job.guild, data.number);
  if (app) await refreshCard(ctx, core, app, job);
  // A retained record can age out while the edit is waiting. Its Discord copy still needs to go.
  else if (data.channel && data.message) await queueCopies(ctx, core, job.guild, "drop-card", [{ number: data.number, channel: data.channel, message: data.message, catchUp: data.catchUp }], job.id);
  // Earlier versions kept a separate pending flag.
  await ctx.kv.delete(`applications:card:${job.guild}:${data.number}`);
}
