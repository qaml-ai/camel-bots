// Discord copies can outlive the application row. A delete job carries the address it needs, and keeps it on the
// server's Recheck list if Discord refuses the last try. No answers or member names go on that list.
import type { Ctx } from "camel-bots";
import { errorText, type Job } from "../core/index.ts";
import { JOB_TRIES } from "../core/queue.ts";
import { COPY, PAGE } from "./copy.ts";
import { ANSWERS_LEFT } from "./problem-words.ts";
import { raise } from "./problems.ts";
import { refreshCard } from "./send.ts";
import type { AppsCore } from "./settings.ts";
import { getApp } from "./store.ts";
import { discordWait } from "./thread.ts";

type Thread = { thread: string };
type Card = { channel: string; message: string };
// Delete jobs queued before v32 can lack the number.
type Item = (Thread | Card) & { number?: number };
const leftKey = (guild: string) => `applications:left:${guild}`;
const LEFT_LIMIT = 200;
const leftIn = async (ctx: Ctx, guild: string) => (await ctx.kv.get<Item[]>(leftKey(guild))) ?? [];
const same = (a: Item, b: Item) => "thread" in a ? "thread" in b && a.thread === b.thread
  : "message" in b && a.channel === b.channel && a.message === b.message;

export const gone = (error: unknown) => /\bunknown (channel|message)\b|\b(10003|10008)\b|\b(channel|message) (doesn't exist|not found)\b/i.test(errorText(error));

async function showLeft(ctx: Ctx, core: AppsCore, guild: string, items: Item[]): Promise<void> {
  if (!items.length) return raise(ctx, core, guild, ANSWERS_LEFT, null);
  const numbers = [...new Set(items.flatMap(item => item.number === undefined ? [] : [item.number]))].sort((a, b) => a - b);
  const unnumbered = items.some(item => item.number === undefined);
  await raise(ctx, core, guild, ANSWERS_LEFT, COPY.answersLeft(numbers, unnumbered), PAGE.problem.answersLeft(numbers, unnumbered));
}

async function stillLeft(ctx: Ctx, core: AppsCore, guild: string, item: Item): Promise<void> {
  const items = await leftIn(ctx, guild);
  if (items.some(other => same(item, other))) return;
  if (item.number === undefined) {
    const [app] = "thread" in item
      ? await ctx.sql.query<{ number: number }>("select number from applications_apps where guild_id = ? and thread_id = ?", guild, item.thread)
      : await ctx.sql.query<{ number: number }>("select number from applications_apps where guild_id = ? and review_channel = ? and review_message_id = ?", guild, item.channel, item.message);
    if (app) item = { ...item, number: app.number };
  }
  const kept = [...items, item].slice(-LEFT_LIMIT);
  await ctx.kv.set(leftKey(guild), kept);
  await showLeft(ctx, core, guild, kept);
}

export async function cleaned(ctx: Ctx, core: AppsCore, guild: string, item: Item): Promise<void> {
  const items = await leftIn(ctx, guild);
  const kept = items.filter(other => !same(item, other));
  if (kept.length === items.length) return;
  if (kept.length) await ctx.kv.set(leftKey(guild), kept);
  else await ctx.kv.delete(leftKey(guild));
  await showLeft(ctx, core, guild, kept);
}

export async function recheckLeft(ctx: Ctx, core: AppsCore, guild: string): Promise<string> {
  const items = await leftIn(ctx, guild);
  await core.queue.add(guild, "drop-thread", items.filter(item => "thread" in item).map(item => ({ ...item, recheck: true })), "delete");
  await core.queue.add(guild, "drop-card", items.filter(item => "message" in item).map(item => ({ ...item, recheck: true })), "delete");
  // Core clears the line before calling recheck. Keep it visible until the jobs actually finish.
  await showLeft(ctx, core, guild, items);
  return COPY.recheckingLeft;
}

/** A queued delete, also the fallback when Discord refuses to cut down a review card. */
export async function dropItem(job: Job, ctx: Ctx, core: AppsCore, item: Item): Promise<void> {
  try {
    if ("thread" in item) await ctx.discord.deleteChannel(item.thread);
    else await ctx.discord.delete(item.message, item.channel);
  } catch (error) {
    if (!gone(error)) {
      const wait = discordWait(error);
      if (wait) throw wait;
      if (job.tries + 1 < JOB_TRIES) throw error;
      await stillLeft(ctx, core, job.guild, item);
      return;
    }
  }
  // Forget the link too, so Delete their records won't try to delete a thread the bot already removed.
  if ("thread" in item) await ctx.sql.exec("update applications_apps set thread_id = '' where guild_id = ? and thread_id = ?", job.guild, item.thread);
  else await ctx.sql.exec("update applications_apps set review_message_id = '', review_channel = '' where guild_id = ? and review_channel = ? and review_message_id = ?", job.guild, item.channel, item.message);
  await cleaned(ctx, core, job.guild, item);
}

export async function dropJob(job: Job, ctx: Ctx, core: AppsCore): Promise<void> {
  const { recheck, ...item } = job.data as Item & { recheck?: boolean };
  if (recheck) {
    if (!(await leftIn(ctx, job.guild)).some(other => same(item, other))) return;
    if ("message" in item && item.number !== undefined) {
      const app = await getApp(ctx, job.guild, item.number);
      // Keep the outcome if the record still calls for a cut-down and Discord now allows the edit.
      if (app && app.review_message_id === item.message && app.review_channel === item.channel &&
          (app.answers_deleted_at !== null || app.status === "withdrawn")) return refreshCard(ctx, core, app, job);
    }
  }
  await dropItem(job, ctx, core, item);
}
