// Only the member-facing receipt and submitted text cross the server boundary. Case records stay in ctx.sql.
import type { Ctx, InteractionEvent } from "camel-bots";
import { APPEAL_DAYS, CASE_TEXT_DAYS } from "./config.ts";

export const APPEAL_POLL = "moderation:appeals";
export const APPEAL_POLL_MS = 5 * 60_000;
/** What the member reads once their appeal is queued: where the answer will be. */
export const APPEAL_QUEUED = "Your appeal is sent. You'll see the answer when you press Check my appeal on this message.";
export interface Receipt { user: string; expires: number; status?: string; submitted?: boolean; answered?: boolean; retainUntil?: number }
interface Pending { at: number; user: { id: string; name: string }; fields: Record<string, string> }
const receiptKey = (guild: string, id: number) => `moderation:appeal:${guild}:${id}`;
const pendingPrefix = (guild: string) => `moderation:appeal-pending:${guild}:`;
const untilKey = (guild: string) => `moderation:appeal-until:${guild}`;
const armedKey = "moderation:appeal-poll-armed";

export async function offerAppeal(ctx: Ctx, guild: string, id: number, user: string, at: number): Promise<void> {
  const expires = at + APPEAL_DAYS * 86_400_000;
  await ctx.shared.kv.set(receiptKey(guild, id), { user, expires });
  const until = await ctx.kv.get<number>(untilKey(guild)) ?? 0;
  if (expires > until) await ctx.kv.set(untilKey(guild), expires);
  // This alarm is armed in the case's server, so its callback gets that server's database.
  if (!(await ctx.kv.get<number>(armedKey))) {
    await ctx.schedule.at(APPEAL_POLL, APPEAL_POLL_MS);
    await ctx.kv.set(armedKey, Date.now() + APPEAL_POLL_MS);
  }
}

export async function receipt(ctx: Ctx, guild: string, id: number, user: string, answered = false): Promise<Receipt | null> {
  const found = await ctx.shared.kv.get<Receipt>(receiptKey(guild, id));
  return found?.user === user && (found.expires > Date.now() || answered && found.answered && (found.retainUntil ?? 0) > Date.now()) ? found : null;
}

export async function queueAppeal(ctx: Ctx, guild: string, id: number, event: InteractionEvent): Promise<string> {
  const found = await receipt(ctx, guild, id, event.user.id);
  if (!found) return "That isn't your case, or its appeal window has ended.";
  if (found.submitted) return "You already appealed this.";
  const key = `${pendingPrefix(guild)}${id}`;
  if (await ctx.shared.kv.get(key)) return "Your appeal is waiting for the server to receive it.";
  await ctx.shared.kv.set(key, { at: event.at, user: { id: event.user.id, name: event.user.name }, fields: {
    what: (event.fields?.what ?? "").slice(0, 1000), why: (event.fields?.why ?? "").slice(0, 500),
  } });
  return APPEAL_QUEUED;
}

export async function appealStatus(ctx: Ctx, guild: string, id: number, status: string, answered = false): Promise<void> {
  const key = receiptKey(guild, id), found = await ctx.shared.kv.get<Receipt>(key);
  if (found) await ctx.shared.kv.set(key, { ...found, status, ...(answered ? { answered: true, retainUntil: Math.max(found.expires, Date.now() + CASE_TEXT_DAYS * 86_400_000) } : {}) });
}

/** Remove member-facing text after its retention window, including when polling has stopped. */
export async function cleanAppeals(ctx: Ctx, guild: string | null, now = Date.now()): Promise<void> {
  // KV is lazy: a new bot may sweep before any shared receipt has been written.
  if (!(await ctx.shared.sql.query("select 1 from sqlite_master where type = 'table' and name = 'kv'")).length) return;
  await ctx.shared.sql.exec("delete from kv where key like ? and coalesce(json_extract(value, '$.retainUntil'), json_extract(value, '$.expires')) <= ?", guild ? `moderation:appeal:${guild}:%` : "moderation:appeal:%", now);
}

export async function takeAppeals(ctx: Ctx, guild: string, accept: (id: number, pending: Pending) => Promise<void>): Promise<void> {
  // Re-arm before processing: one bad entry must not stop future imports. New cases never postpone it.
  if ((await ctx.kv.get<number>(untilKey(guild)) ?? 0) > Date.now()) {
    await ctx.schedule.at(APPEAL_POLL, APPEAL_POLL_MS);
    await ctx.kv.set(armedKey, Date.now() + APPEAL_POLL_MS);
  } else {
    await ctx.kv.delete(armedKey);
    await ctx.kv.delete(untilKey(guild));
  }
  for (const { key, value } of await ctx.shared.kv.list<Pending>(pendingPrefix(guild), 100)) {
    const id = Number(key.slice(pendingPrefix(guild).length));
    try {
      await ctx.sql.transaction(() => ctx.shared.sql.transaction(async () => {
        if (Number.isSafeInteger(id) && await receipt(ctx, guild, id, value.user.id)) await accept(id, value);
        await ctx.shared.kv.delete(key);
      }));
    } catch (error) {
      console.warn(`[moderation] appeal ${id} could not be imported; it will retry: ${String(error)}`);
    }
  }
  await cleanAppeals(ctx, guild);
}

/** Only a stored appeal blocks another submission; a refusal can be retried after staff changes policy. */
export async function markAppealSubmitted(ctx: Ctx, guild: string, id: number): Promise<void> {
  const key = receiptKey(guild, id), found = await ctx.shared.kv.get<Receipt>(key);
  if (found) await ctx.shared.kv.set(key, { ...found, submitted: true });
}
