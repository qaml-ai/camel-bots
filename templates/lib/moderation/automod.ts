// The message path: every person's message in the bot's channels, in a server. It reads the server's rows (one query),
// the member's recent messages (one query: flood, repeats, and whether this text was judged clean here today), runs
// the built-in checks (no query), then the AI check while the bot keeps up; it notes the message in the cache (one
// insert) and, on a hit, responds (respond.ts). A clean message costs these three queries after core's two, and no
// Discord call. Behind (a message over 1.5 s old), judging and acting move to a batch (the `ai:batch` timer): up to
// 100 waiting messages in one ctx.decide, with deletes bundled per channel. Edits go through the checks again when
// the text changed.
import type { Ctx, MessageDeletedEvent, MessageEditedEvent, MessageEvent } from "camel-bots";
import { STOP, type Raid, type Stop } from "../core/index.ts";
import { AI_MIN_LETTERS, BATCH, BATCH_ACT, JUDGE_NOW_LAG_MS, MINORS_DELETE_AT_ONCE, YOUNG_MS } from "./config.ts";
import { brandNew, hasLinkOrMention, letterCount, runCheck, textKey, youngerThan, type Facts } from "./checks.ts";
import { aiAnswered, aiFailed, aiPaused, budgetPaused, judge, stateOf, type Judged, type Judging } from "./ai.ts";
import { readServer, rowOf, saveRow, type Rule, type Server } from "./server.ts";
import { cachedMessage, cachedMessages, markRemoved, noteNewAccount, type Cached } from "./store.ts";
import { respond, type Caught, type Hit } from "./respond.ts";
import { letBe } from "./exempt.ts";
import { deleteMessages } from "./act.ts";
import { aiPauseCard, aiResumed } from "./status.ts";
import { STATUS } from "./copy.ts";
import { raidSigns } from "./raid.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** Empty messages in a row (no text, no files) before the `content` problem shows: an own app without Message Content. */
const EMPTY_LINE = 50;

/** A message event as the checks read it. */
function caughtOf(event: MessageEvent): Caught {
  return {
    mentionsEveryone: event.message.mentionsEveryone,
    id: event.message.id, channel: event.channel, user: { id: event.user.id, name: event.user.name, ...(event.user.avatar ? { avatar: event.user.avatar } : {}) },
    text: event.message.content, files: (event.message.attachments ?? []).map(file => file.name), replyTo: event.message.replyTo ?? "", at: event.at, young: false, first: false,
  };
}

/** The rules that apply in a channel: on, and not skipped there. */
export function rulesHere(rules: readonly Rule[], settings: ModSettings, channel: string): Rule[] {
  if (settings.skipChannels.includes(channel)) return [];
  return rules.filter(rule => rule.on && !rule.skipChannels.includes(channel) && (!rule.onlyChannels.length || rule.onlyChannels.includes(channel)));
}

export async function onMessage(event: MessageEvent, ctx: Ctx, core: ModCore): Promise<void | Stop> {
  const guild = event.guild;
  if (!guild || event.message.fromBot) return;
  const settings = await core.settings(guild);
  if (event.channel === settings.alertChannel) return;
  const server = await readServer(ctx, guild);
  const message = caughtOf(event);
  if (!message.text.trim() && !message.files.length && !event.message.mentionsBot) return emptyMessage(ctx, core, server);
  if (rowOf<number>(server.rows, "empty", 0) > 0) await clearEmpty(ctx, core, server);
  if (!server.rows.has("started")) {
    await saveRow(ctx, guild, "started", Date.now());
    server.rows.set("started", Date.now());
  }
  if (!settings.ai && server.rows.has("pause_card")) await aiResumed(ctx, core, server);
  const deleted = await check(ctx, core, server, settings, message, { lagMs: Date.now() - event.at });
  return deleted ? STOP : undefined;
}

/**
 * An edit: checked again when its text changed (a link preview loading changes nothing), and told to the server log
 * (`moderation:edited`, which the Logs module hears) with what it said before.
 */
export async function onEdit(event: MessageEditedEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  const settings = await core.settings(guild);
  if (event.channel === settings.alertChannel) return;
  const before = await cachedMessage(ctx, guild, event.message.id);
  if (before && before.text === event.message.content) return;
  const server = await readServer(ctx, guild);
  const message: Caught = {
    id: event.message.id, channel: event.channel, user: { id: event.user.id, name: event.user.name, ...(event.user.avatar ? { avatar: event.user.avatar } : {}) },
    text: event.message.content, files: (event.message.attachments ?? []).map(file => file.name), replyTo: before?.reply_to ?? "", at: before?.at ?? event.at, young: false, first: false,
  };
  await check(ctx, core, server, settings, message, { lagMs: Date.now() - event.message.editedAt, edit: true });
  if (before) await core.emit("moderation:edited", { guild, channel: event.channel, message: event.message.id, user: before.user_id, name: before.user_name, before: before.text, after: event.message.content });
}

/** Messages deleted, not by the bot: they're gone from the cache's work (a scam's cleanup), and told to the server log. */
export async function onDeleted(event: MessageDeletedEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const rows = (await cachedMessages(ctx, event.guild, event.messages)).filter(row => !row.removed);
  if (!rows.length) return;
  await markRemoved(ctx, event.guild, rows.map(row => row.message_id));
  await core.emit("moderation:deleted", { guild: event.guild, channel: event.channel, messages: rows.map(row => ({ id: row.message_id, user: row.user_id, name: row.user_name, text: row.text, at: row.at })) });
}

/** Steps 1-8 for one message: whether it was deleted now. */
async function check(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, message: Caught, options: { lagMs: number; edit?: boolean }): Promise<boolean> {
  const guild = server.guild, now = Date.now();
  const raid = await core.raid.get(guild);
  const key = textKey(message.text);
  const counts = options.edit ? { recent: 0, same: 0, clean: 0 } : await recentCounts(ctx, guild, message.user.id, key, now);
  // New accounts get a member row: their first messages here, for the brand-new links check and raid signs.
  const young = youngerThan(message.user.id, Math.max(YOUNG_MS, settings.newAccount), now);
  const here = young && !options.edit ? await noteNewAccount(ctx, guild, message.user.id, now) : 99;
  message.young = youngerThan(message.user.id, settings.newAccount, now);
  message.first = here <= 5;
  const facts: Facts = { mentionsEveryone: message.mentionsEveryone, text: message.text, files: message.files, recent: counts.recent + 1, same: counts.same + 1, brandNew: brandNew(message.user.id, here, now) };
  const rules = rulesHere(server.rules, settings, message.channel);
  let hit: Hit | null = null;
  for (const rule of rules) {
    if (rule.kind !== "code") continue;
    const found = runCheck(rule.id, facts, settings);
    if (found) { hit = { rule, found, message }; break; }
  }
  // Raid signs, before the AI, so caught messages count too (only for messages that could be one). When the raid's
  // cleanup deleted this very message, there is nothing left to judge or answer.
  const couldBeRaid = message.young || message.first || hasLinkOrMention(message.text);
  const raided = settings.raid !== "off" && !options.edit && couldBeRaid
    && (await raidSigns(ctx, core, server, settings, message, { key, hit: hit?.rule.id ?? "", raid }));
  const behind = options.lagMs >= JUDGE_NOW_LAG_MS;
  let ai = "", cost = 0;
  const aiRules = rules.filter(rule => rule.kind === "ai");
  const asks = !raided && !hit && settings.ai && aiRules.length > 0 && letterCount(message.text) >= AI_MIN_LETTERS && counts.clean === 0;
  if (asks && !aiPaused(server)) {
    if (behind) ai = "wait";
    else {
      const judged = (await askAi(ctx, core, server, settings, [judging(message, aiRules)]))?.get(message.id);
      cost = judged?.cost ?? 0;
      ai = stateOf(judged);
      if (judged?.verdict) hit = { rule: judged.verdict.rule, verdict: judged.verdict, message };
    }
  } else if (asks) {
    ai = "skipped";
    // Each server gets its alert when the bot runs out of AI.
    if (budgetPaused(server)) await aiPauseCard(ctx, core, server, settings);
  }
  const waits = behind && hit !== null && !raided;
  await remember(ctx, guild, message, key, settings.keepText, { young: message.young, first: message.first, ai: waits ? "wait" : ai, hit: hit && !hit.verdict ? hit.rule.id : "", cost, edit: options.edit === true, removed: raided });
  if (ai === "wait" || waits) await core.timers.set({ guild: "", kind: "ai:batch", key: "batch", when: 1_000, sooner: true });
  if (raided) return true;
  if (!hit || waits || (await letBe(ctx, core, server, settings, hit, raid))) return false;
  return (await respond(ctx, core, server, settings, hit, settings.raid === "act" ? raid : null)).deleted;
}

/** One query: their messages in the last 8 s, the same text from them in the last 60 s, and whether it was judged clean here today. */
async function recentCounts(ctx: Ctx, guild: string, user: string, key: string, now: number): Promise<{ recent: number; same: number; clean: number }> {
  const [row] = await ctx.sql.query<{ recent: number; same: number; clean: number }>(
    `select (select count(*) from moderation_messages where guild_id = ? and user_id = ? and at > ?) as recent,
       (select count(*) from moderation_messages where guild_id = ? and user_id = ? and at > ? and text_key = ?) as same,
       (select count(*) from moderation_messages where guild_id = ? and text_key = ? and at > ? and ai = 'done') as clean`,
    guild, user, now - 8_000, guild, user, now - 60_000, key, guild, key, now - 86_400_000);
  return row ?? { recent: 0, same: 0, clean: 0 };
}

/** Note a message in the cache (an edit updates its text). */
async function remember(ctx: Ctx, guild: string, message: Caught, key: string, keep: number, state: { young: boolean; first: boolean; ai: string; hit: string; cost: number; edit: boolean; removed: boolean }): Promise<void> {
  await ctx.sql.exec(
    `insert into moderation_messages (guild_id, message_id, channel_id, user_id, user_name, at, until, text, text_key, reply_to, files, young, first, ai, hit, cost, removed)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, message_id) do update set text = excluded.text, text_key = excluded.text_key, ai = excluded.ai, hit = excluded.hit, cost = moderation_messages.cost + excluded.cost`,
    guild, message.id, message.channel, message.user.id, message.user.name, message.at, message.at + keep, message.text, key, message.replyTo,
    message.files.length ? JSON.stringify(message.files) : "", state.young ? 1 : 0, state.first ? 1 : 0, state.ai, state.hit, state.cost, state.removed ? 1 : 0);
}

async function emptyMessage(ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  const empty = rowOf<number>(server.rows, "empty", 0) + 1;
  await saveRow(ctx, server.guild, "empty", empty);
  if (empty === EMPTY_LINE) await core.problem(server.guild, "content", STATUS.content);
}

async function clearEmpty(ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  if (rowOf<number>(server.rows, "empty", 0) >= EMPTY_LINE) await core.problem(server.guild, "content", null);
  await saveRow(ctx, server.guild, "empty", 0);
  server.rows.set("empty", 0);
}

// ── The batch ──

/** The batch timer: judge and act on up to 100 waiting messages across servers, then set itself again for the rest. */
export async function runBatch(ctx: Ctx, core: ModCore): Promise<void> {
  const rows = await ctx.sql.query<Cached & { guild_id: string }>(
    "select * from moderation_messages where ai = 'wait' order by at limit ?", BATCH);
  const guilds = [...new Set(rows.map(row => row.guild_id))];
  const budget = { hits: BATCH_ACT.hits };
  for (const guild of guilds) {
    if (core.timeLeft() < BATCH_ACT.minTimeMs || hitsFit(core) < 1) break;
    await batchServer(ctx, core, guild, rows.filter(row => row.guild_id === guild), budget);
  }
  const [more] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'");
  if (more?.n) await core.timers.set({ guild: "", kind: "ai:batch", key: "batch", when: 1_000, sooner: true });
}

const judging = (message: Caught, rules: Rule[]): Judging => ({ id: message.id, channel: message.channel, user: message.user.id, at: message.at, text: message.text, replyTo: message.replyTo, rules });

/** Ask the AI. A failed check returns null. A budget refusal shows the pause card and retries in an hour. */
async function askAi(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, items: Judging[]): Promise<Map<string, Judged> | null> {
  try {
    const judged = await judge(ctx, server, items);
    if (server.rows.has("pause_card")) await aiResumed(ctx, core, server);
    if (await aiAnswered(ctx, server)) await core.problem(server.guild, "ai-trouble", null);
    return judged;
  } catch (error) {
    const why = await aiFailed(ctx, core, server, error);
    if (why === "budget") await aiPauseCard(ctx, core, server, settings);
    if (why === "trouble") await core.problem(server.guild, "ai-trouble", STATUS.aiTrouble);
    return null;
  }
}

async function batchServer(ctx: Ctx, core: ModCore, guild: string, rows: Array<Cached & { guild_id: string }>, budget: { hits: number }): Promise<void> {
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const raid = settings.raid === "act" ? await core.raid.get(guild) : null;
  const hits: Hit[] = [];
  const toJudge: Judging[] = [];
  const messages = new Map(rows.map(row => [row.message_id, cachedCaught(row)]));
  for (const row of rows) {
    const message = messages.get(row.message_id)!;
    const rules = rulesHere(server.rules, settings, row.channel_id);
    // `hit`: a code check's rule id, or (a verdict kept for the next batch) "ai:<rule>:<sure>:<act>:<before>".
    const [kept, keptRule, sure, act, before] = row.hit.split(":");
    const rule = row.hit ? rules.find(found => found.id === (kept === "ai" ? keptRule : row.hit)) : undefined;
    if (rule && kept === "ai") hits.push({ rule, message, verdict: { rule, sure: Number(sure), act: act === "1", before: Number(before) } });
    else if (rule) hits.push({ rule, message, found: runCheck(rule.id, { text: row.text, files: message.files, recent: 0, same: 0, brandNew: true }, settings) ?? { found: "" } });
    else if (rules.some(found => found.kind === "ai") && !aiPaused(server)) {
      toJudge.push(judging(message, rules.filter(found => found.kind === "ai")));
    }
  }
  const judged = toJudge.length ? await askAi(ctx, core, server, settings, toJudge) : null;
  // Every row's state in one statement (a run has 1,000 platform calls: one per row would be a tenth of them).
  const states = rows.map(row => {
    const one = judged?.get(row.message_id);
    if (one?.verdict) hits.push({ rule: one.verdict.rule, verdict: one.verdict, message: messages.get(row.message_id)! });
    return [row.message_id, row.hit ? "hit" : stateOf(one), one?.cost ?? 0];
  });
  await ctx.sql.exec(
    "update moderation_messages as m set ai = json_extract(j.value, '$[1]'), cost = m.cost + json_extract(j.value, '$[2]') from json_each(?) j where m.guild_id = ? and m.message_id = json_extract(j.value, '$[0]')",
    JSON.stringify(states), guild);
  // As many as one event's Discord calls and time allow (the budget, shared by the servers of this batch): who is let
  // be, then groups answered at once, each group's deletes bundled per channel, so no deleted message is left without
  // its case. Hits past that wait for the next batch, with their verdict, so the AI isn't asked about them again.
  const waiting = hits.slice(budget.hits);
  const examined = hits.slice(0, budget.hits);
  budget.hits -= examined.length;
  const acting: Hit[] = [];
  for (const hit of examined) if (!(await letBe(ctx, core, server, settings, hit, raid))) acting.push(hit);
  for (let at = 0; at < acting.length;) {
    const size = Math.min(BATCH_ACT.group, hitsFit(core));
    if (core.timeLeft() < BATCH_ACT.minTimeMs || size < 1) { waiting.push(...acting.slice(at)); break; }
    await actOn(ctx, core, server, settings, acting.slice(at, at + size), raid);
    at += size;
  }
  if (waiting.length) {
    await ctx.sql.exec(
      "update moderation_messages as m set ai = 'wait', hit = coalesce(nullif(json_extract(j.value, '$[1]'), ''), m.hit) from json_each(?) j where m.guild_id = ? and m.message_id = json_extract(j.value, '$[0]')",
      JSON.stringify(waiting.map(({ rule, verdict, message }) => [message.id, verdict ? `ai:${rule.id}:${verdict.sure}:${verdict.act ? 1 : 0}:${verdict.before}` : ""])), guild);
  }
}

/** How many hits the run can still start (BATCH_ACT). */
const hitsFit = (core: ModCore) => core.callsLeft() < BATCH_ACT.startCalls ? 0 : 1 + Math.floor((core.callsLeft() - BATCH_ACT.startCalls) / BATCH_ACT.hitCalls);

/** A group of hits: the deletes of those that delete, bundled per channel (each hit gets its own channel's refusal), then each one's response. */
async function actOn(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, group: readonly Hit[], raid: Raid | null): Promise<void> {
  const deletes = group.filter(hit => hit.rule.response !== "watch" && hit.rule.id !== "selfharm" && (!hit.verdict || hit.verdict.act) && (hit.rule.id !== "minors" || MINORS_DELETE_AT_ONCE));
  const channels = new Map<string, string[]>();
  for (const hit of deletes) channels.set(hit.message.channel, [...(channels.get(hit.message.channel) ?? []), hit.message.id]);
  const sent = channels.size ? await deleteMessages(ctx, server, channels, "Broke this server's rules", raid ? "raid" : "normal") : null;
  for (const hit of group) {
    const gone = sent?.done.has(hit.message.id);
    await respond(ctx, core, server, settings, hit, raid, deletes.includes(hit) ? { refusal: gone ? null : (sent?.refusals.get(hit.message.channel) ?? null) } : undefined);
  }
}

/** A cached row as the checks read a message. */
export function cachedCaught(row: Cached): Caught {
  return {
    id: row.message_id, channel: row.channel_id, user: { id: row.user_id, name: row.user_name }, text: row.text, files: row.files ? JSON.parse(row.files) as string[] : [],
    replyTo: row.reply_to, at: row.at, young: row.young === 1, first: row.first === 1,
  };
}
