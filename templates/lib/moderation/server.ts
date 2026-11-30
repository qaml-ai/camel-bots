// A server's moderation state, read in one query per event (moderation_server, its rows and the bot-wide ones): its
// rules (the defaults, changed by its own rows), the gentle start, the urgent ping list, this hour's card counts, the
// owner, and the bot's AI pause, AI spend and breaker counts. Writes go row by row (saveRow).
import type { Ctx, Json } from "camel-bots";
import {
  AI_RULES, CODE_RULES, GENTLE, LEARN, OWN_RULE, PINGS_START_WITH_OWNER, SENSITIVITY, TRIAL_ACT, type Response, type RuleBase, type Sensitivity,
} from "./config.ts";

export interface Example { text: string; by: string; byName: string; at: number }

/** One rule of a server's list, as the checks and the AI read it. */
export interface Rule {
  id: string; kind: "code" | "ai"; name: string; meaning: string; response: Response; timeoutFor: number; firstFree: boolean;
  sensitivity: Sensitivity; skipRoles: string[]; skipChannels: string[]; onlyChannels: string[]; on: boolean;
  /** What staff answers moved its `act` line by, and the messages they said were fine (the second look's). */
  nudge: number; examples: Example[];
  /** It asks first until then (a new or reworded AI rule). */
  trialUntil: number;
  instructions: string; criteria: { true?: string; false?: string };
  skipNsfw: boolean;
  /** The server's own (custom-<n>): it can be deleted. */
  own: boolean;
}

/** What a server's row for a rule may change (a custom rule's row holds all of it). */
export type RuleRow = Partial<Omit<Rule, "id" | "kind" | "instructions" | "criteria" | "own">> & { reworded?: boolean; n?: number };

export interface Server {
  guild: string;
  rules: Rule[];
  rows: Map<string, Json>;
  /** Bot-wide rows (guild ''). */
  bot: Map<string, Json>;
}

export async function readServer(ctx: Ctx, guild: string): Promise<Server> {
  const found = await ctx.sql.query<{ guild_id: string; key: string; value: string }>(
    "select guild_id, key, value from moderation_server where guild_id in (?, '')", guild);
  const rows = new Map<string, Json>(), bot = new Map<string, Json>();
  for (const row of found) {
    let value: Json = null;
    try { value = JSON.parse(row.value) as Json; } catch { /* a bad row reads as none */ }
    (row.guild_id === "" ? bot : rows).set(row.key, value);
  }
  // Only the bot-wide AI pause crosses server boundaries; moderation records stay local.
  const pause = ctx.shared.sql === ctx.sql ? null : await ctx.shared.kv.get<Record<string, Json>>("moderation:ai-pause");
  if (pause) for (const [key, value] of Object.entries(pause)) bot.set(key, value);
  return { guild, rows: guild ? rows : bot, bot, rules: rulesOf(guild ? rows : new Map()) };
}

export async function saveRow(ctx: Ctx, guild: string, key: string, value: unknown): Promise<void> {
  if (ctx.shared.sql !== ctx.sql && !guild && ["ai_paused_until", "ai_budget_until", "ai_budget_why", "ai_failures"].includes(key)) {
    const pause = await ctx.shared.kv.get<Record<string, Json>>("moderation:ai-pause") ?? {};
    await ctx.shared.kv.set("moderation:ai-pause", { ...pause, [key]: value as Json });
  }
  await ctx.sql.exec(
    "insert into moderation_server (guild_id, key, value) values (?, ?, ?) on conflict (guild_id, key) do update set value = excluded.value",
    guild, key, JSON.stringify(value));
}

export async function deleteRow(ctx: Ctx, guild: string, key: string): Promise<void> {
  await ctx.sql.exec("delete from moderation_server where guild_id = ? and key = ?", guild, key);
}

/** A row's value as `T`, or `fallback`. */
export function rowOf<T>(rows: Map<string, Json>, key: string, fallback: T): T {
  const value = rows.get(key);
  return value === undefined || value === null ? fallback : (value as T);
}

function ruleFrom(base: RuleBase, row: RuleRow, own: boolean): Rule {
  const rule: Rule = {
    id: base.id, kind: base.kind, name: base.name, meaning: base.meaning, response: base.response, timeoutFor: base.timeoutFor ?? 0,
    firstFree: base.firstFree ?? false, sensitivity: "balanced", skipRoles: [], skipChannels: [], onlyChannels: [], on: base.on ?? true,
    nudge: 0, examples: [], trialUntil: 0, instructions: base.instructions ?? "", criteria: base.criteria ?? {}, skipNsfw: base.skipNsfw ?? false, own,
  };
  Object.assign(rule, row);
  // The server's own words make its own question. A reworded built-in rule asks with those words but keeps the built-in
  // rule's criteria (what counts and what doesn't, which took work to get right); a rule of its own has only the generic one.
  if (own || row.reworded) rule.instructions = `${OWN_RULE.instructions} ${rule.name}. ${rule.meaning}`;
  if (own) rule.criteria = { false: OWN_RULE.notLike };
  return rule;
}

/** The server's rules in order: built-in checks, the AI rules, then its own (by number). */
export function rulesOf(rows: Map<string, Json>): Rule[] {
  const row = (id: string) => (rows.get(`rule:${id}`) ?? {}) as RuleRow;
  const rules = [...CODE_RULES, ...AI_RULES].map(base => ruleFrom(base, row(base.id), false));
  const own = [...rows.keys()].filter(key => key.startsWith("rule:custom-")).map(key => key.slice(5))
    .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
  for (const id of own) {
    const stored = row(id);
    rules.push(ruleFrom({ id, kind: "ai", name: stored.name ?? id, meaning: stored.meaning ?? "", response: stored.response ?? "strike" }, stored, true));
  }
  return rules;
}

/** Save a rule's change: its row keeps every field staff set. */
export async function saveRule(ctx: Ctx, server: Server, id: string, change: RuleRow): Promise<void> {
  const row = { ...((server.rows.get(`rule:${id}`) ?? {}) as RuleRow), ...change };
  server.rows.set(`rule:${id}`, row as Json);
  await saveRow(ctx, server.guild, `rule:${id}`, row);
  server.rules = rulesOf(server.rows);
}

// ── The gentle start (GENTLE, founder decision 1) and trials ──

/** When the gentle start ends (0: it's over, or there is none). */
export function gentleUntil(server: Server): number {
  const started = rowOf<number>(server.rows, "started", 0);
  if (!GENTLE.days || !started || server.rows.has("ended_gentle")) return 0;
  const until = started + GENTLE.days * 86_400_000;
  return until > Date.now() ? until : 0;
}

/** Where a rule acts from now: its sensitivity, moved by what it learned, raised by its trial and the gentle start. */
export function actLine(rule: Rule, server: Server, now = Date.now()): number {
  const base = SENSITIVITY[rule.sensitivity].act;
  let line = Math.min(LEARN.ceiling, Math.max(LEARN.floor, base + rule.nudge));
  if (rule.trialUntil > now) line = Math.max(line, TRIAL_ACT);
  if (GENTLE.act !== null && gentleUntil(server)) line = Math.max(line, GENTLE.act);
  return line;
}

export const askLine = (rule: Rule) => SENSITIVITY[rule.sensitivity].ask;

/** The urgent ping list: the owner to start with (founder decision 3), until staff change it. */
export function pingList(server: Server, owner: string | null): string[] {
  const saved = server.rows.get("pings");
  if (Array.isArray(saved)) return saved as string[];
  return PINGS_START_WITH_OWNER && owner ? [owner] : [];
}

// ── Counters ──

/** This hour's count of a kind (cards, unsure), from its row { hour, n }. */
export function hourCount(server: Server, key: string, now = Date.now()): number {
  const row = rowOf<{ hour: number; n: number }>(server.rows, key, { hour: 0, n: 0 });
  return row.hour === Math.floor(now / 3_600_000) ? row.n : 0;
}

export async function countHour(ctx: Ctx, server: Server, key: string, now = Date.now()): Promise<number> {
  const n = hourCount(server, key, now) + 1;
  const value = { hour: Math.floor(now / 3_600_000), n };
  server.rows.set(key, value);
  await saveRow(ctx, server.guild, key, value);
  return n;
}

/** The bot-wide count of a kind (deletes, removals) in the last `windowMs`, from per-minute buckets. */
export function windowCount(server: Server, key: string, windowMs: number, now = Date.now()): number {
  const buckets = rowOf<Record<string, number>>(server.bot, key, {});
  const since = Math.floor((now - windowMs) / 60_000);
  return Object.entries(buckets).reduce((sum, [minute, n]) => (Number(minute) > since ? sum + n : sum), 0);
}

export async function addToWindow(ctx: Ctx, server: Server, key: string, n: number, windowMs: number, now = Date.now()): Promise<void> {
  const buckets = { ...rowOf<Record<string, number>>(server.bot, key, {}) };
  const since = Math.floor((now - windowMs) / 60_000);
  for (const minute of Object.keys(buckets)) if (Number(minute) <= since) delete buckets[minute];
  const minute = String(Math.floor(now / 60_000));
  buckets[minute] = (buckets[minute] ?? 0) + n;
  server.bot.set(key, buckets);
  await saveRow(ctx, "", key, buckets);
}
