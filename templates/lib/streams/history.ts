// Each server's recent alert attempts and channel changes, newest first in shared kv.
import type { Ctx } from "camel-bots";
import { fitText } from "../core/index.ts";
import type { Platform } from "./store.ts";

export type LogKind = "live" | "ended" | "video" | "held" | "failed" | "gone" | "back" | "renamed";
export interface LogEntry {
  at: number; kind: LogKind; platform: Platform; key: string; name: string;
  title?: string; game?: string; ms?: number; why?: string; channel?: string; alert?: string; url?: string;
  short?: boolean; from?: string; member?: boolean;
}
export const LOG_KEEP = 500;
export const LOG_DAYS = 30;
export const logPrefix = (guild: string) => `streams:log:${guild}:`;

export async function logEvent(ctx: Ctx, guild: string, entry: Omit<LogEntry, "at"> & { at?: number }): Promise<void> {
  const at = entry.at ?? Date.now();
  const limits: Record<string, number> = { name: 100, title: 140, game: 60, why: 20, from: 25, url: 300 };
  const value: Record<string, string | number | boolean> = {};
  for (const [key, field] of Object.entries({ ...entry, at })) {
    if (field !== undefined && field !== null && field !== "") value[key] = typeof field === "string" && limits[key] ? fitText(field, limits[key]!) : field;
  }
  const key = `${logPrefix(guild)}${String(9_999_999_999_999 - at).padStart(13, "0")}:${entry.kind}:${entry.platform}:${entry.key}`;
  await ctx.shared.kv.set(key, value);
}

export async function readLog(ctx: Ctx, guild: string, most = LOG_KEEP): Promise<Array<LogEntry & { id: string }>> {
  const prefix = logPrefix(guild);
  return (await ctx.shared.kv.list<LogEntry>(prefix, most)).map(({ key, value }) => ({ ...value, id: key.slice(prefix.length) }));
}

export async function pruneLog(ctx: Ctx, now: number): Promise<void> {
  await ctx.shared.sql.exec("delete from kv where key >= ? and key < ? and json_extract(value, '$.at') < ?",
    "streams:log:", "streams:log;", now - LOG_DAYS * 86_400_000);
  await ctx.shared.sql.exec(`delete from kv where key in (select key from (
    select key, row_number() over (partition by substr(key, ?, instr(substr(key, ?), ?) - 1) order by key) as n
    from kv where key >= ? and key < ?) where n > ?)`, 13, 13, ":", "streams:log:", "streams:log;", LOG_KEEP);
}
