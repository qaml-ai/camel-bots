// Only the member-facing receipt and submitted text cross the server boundary. Case records stay in ctx.sql.
import type { Ctx, InteractionEvent } from "camel-bots";
import { APPEAL_DAYS } from "./config.ts";

export const APPEAL_POLL = "moderation:appeals";
export interface Receipt { user: string; expires: number; status?: string; submitted?: boolean }
interface Pending { at: number; user: { id: string; name: string }; fields: Record<string, string> }
const receiptKey = (guild: string, id: number) => `moderation:appeal:${guild}:${id}`;
const pendingPrefix = (guild: string) => `moderation:appeal-pending:${guild}:`;
const untilKey = (guild: string) => `moderation:appeal-until:${guild}`;

export async function offerAppeal(ctx: Ctx, guild: string, id: number, user: string, at: number): Promise<void> {
  const expires = at + APPEAL_DAYS * 86_400_000;
  await ctx.shared.kv.set(receiptKey(guild, id), { user, expires });
  const until = await ctx.shared.kv.get<number>(untilKey(guild)) ?? 0;
  if (expires > until) await ctx.shared.kv.set(untilKey(guild), expires);
  // This alarm is armed in the case's server, so its callback gets that server's database.
  await ctx.schedule.at(APPEAL_POLL, 60_000);
}

export async function receipt(ctx: Ctx, guild: string, id: number, user: string): Promise<Receipt | null> {
  const found = await ctx.shared.kv.get<Receipt>(receiptKey(guild, id));
  return found?.user === user && found.expires > Date.now() ? found : null;
}

export async function queueAppeal(ctx: Ctx, guild: string, id: number, event: InteractionEvent): Promise<string> {
  const found = await receipt(ctx, guild, id, event.user.id);
  if (!found) return "That isn't your case, or its appeal window has ended.";
  if (found.submitted && found.status) return found.status;
  const key = `${pendingPrefix(guild)}${id}`;
  if (await ctx.shared.kv.get(key)) return "Your appeal is waiting for the server to receive it.";
  await ctx.shared.kv.set(key, { at: event.at, user: { id: event.user.id, name: event.user.name }, fields: {
    what: (event.fields?.what ?? "").slice(0, 1000), why: (event.fields?.why ?? "").slice(0, 500),
  } });
  return "Your appeal has been submitted. The server will receive it shortly.";
}

export async function appealStatus(ctx: Ctx, guild: string, id: number, status: string): Promise<void> {
  const key = receiptKey(guild, id), found = await ctx.shared.kv.get<Receipt>(key);
  if (found) await ctx.shared.kv.set(key, { ...found, status });
}

export async function takeAppeals(ctx: Ctx, guild: string, accept: (id: number, pending: Pending) => Promise<void>): Promise<void> {
  for (const { key, value } of await ctx.shared.kv.list<Pending>(pendingPrefix(guild), 100)) {
    const id = Number(key.slice(pendingPrefix(guild).length));
    if (Number.isSafeInteger(id) && await receipt(ctx, guild, id, value.user.id)) await accept(id, value);
    await ctx.shared.kv.delete(key);
  }
  // One indexed prefix scan removes this server's expired member-facing receipts.
  await ctx.shared.sql.exec("delete from kv where key like ? and json_extract(value, '$.expires') <= ?", `moderation:appeal:${guild}:%`, Date.now());
  if ((await ctx.shared.kv.get<number>(untilKey(guild)) ?? 0) > Date.now()) await ctx.schedule.at(APPEAL_POLL, 60_000);
  else await ctx.shared.kv.delete(untilKey(guild));
}

/** Only a stored appeal blocks another submission; a refusal can be retried after staff changes policy. */
export async function markAppealSubmitted(ctx: Ctx, guild: string, id: number): Promise<void> {
  const key = receiptKey(guild, id), found = await ctx.shared.kv.get<Receipt>(key);
  if (found) await ctx.shared.kv.set(key, { ...found, submitted: true });
}
