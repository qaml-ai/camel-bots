// The message path: every person's message in the bot's channels, in a server. It reads the server's rows (one query),
// the member's recent messages (one query: flood, repeats, and whether this text was judged clean here today), runs
// the built-in checks (no query), then the AI check while the bot keeps up; it notes the message in the cache (one
// insert) and, on a hit, responds (respond.ts). A clean message costs these three queries after core's two, and no
// Discord call. Behind (a message over 1.5 s old), judging and acting move to a batch (the `ai:batch` timer): up to
// 100 waiting messages in one ctx.decide, with deletes bundled per channel. Edits go through the checks again when
// the text changed.
import type { Ctx, Json, MessageEditedEvent, MessageEvent } from "camel-bots";
import { STOP, type Stop } from "../core/index.ts";
import { AI_MIN_LETTERS, BATCH, JUDGE_NOW_LAG_MS, MINORS_DELETE_AT_ONCE, YOUNG_MS } from "./config.ts";
import { brandNew, hasLinkOrMention, letterCount, runCheck, textKey, youngerThan, type Facts } from "./checks.ts";
import { aiAnswered, aiFailed, aiHeld, contextFor, costOf, judge, nearLine, outcome, questionsFor, type Verdict } from "./ai.ts";
import { readServer, rowOf, saveRow, type Rule, type Server } from "./server.ts";
import { cachedMessage, noteNewAccount, type Cached } from "./store.ts";
import { letBe, respond, type Caught, type Hit } from "./respond.ts";
import { deleteMessages } from "./act.ts";
import { aiPauseCard, aiResumed } from "./status.ts";
import { STATUS } from "./copy.ts";
import { raidSigns } from "./raid.ts";
import { logEdit } from "./logs.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** Empty messages in a row (no text, no files) before the `content` problem shows: an own app without Message Content. */
const EMPTY_LINE = 50;

/** A message event as the checks read it. */
function caughtOf(event: MessageEvent): Caught {
  return {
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
  if (event.channel === settings.alertChannel || event.channel === settings.logChannel) return;
  const server = await readServer(ctx, guild);
  const message = caughtOf(event);
  if (!message.text.trim() && !message.files.length && !event.message.mentionsBot) return emptyMessage(ctx, core, server);
  if (rowOf<number>(server.rows, "empty", 0) > 0) await clearEmpty(ctx, core, server);
  if (!server.rows.has("started")) await saveRow(ctx, guild, "started", Date.now());
  if (server.rows.has("pause_card")) await aiResumed(ctx, core, server);
  const deleted = await check(ctx, core, server, settings, message, { lagMs: Date.now() - event.at });
  return deleted ? STOP : undefined;
}

/** An edit: logged, and checked again when its text changed (a link preview loading changes nothing). */
export async function onEdit(event: MessageEditedEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  const settings = await core.settings(guild);
  if (event.channel === settings.alertChannel || event.channel === settings.logChannel) return;
  const before = await cachedMessage(ctx, guild, event.message.id);
  if (before && before.text === event.message.content) return;
  const server = await readServer(ctx, guild);
  if (before) await logEdit(ctx, core, settings, guild, before, event.message.content, event.channel);
  const message: Caught = {
    id: event.message.id, channel: event.channel, user: { id: event.user.id, name: event.user.name, ...(event.user.avatar ? { avatar: event.user.avatar } : {}) },
    text: event.message.content, files: (event.message.attachments ?? []).map(file => file.name), replyTo: before?.reply_to ?? "", at: before?.at ?? event.at, young: false, first: false,
  };
  await check(ctx, core, server, settings, message, { lagMs: Date.now() - event.message.editedAt, edit: true });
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
  const facts: Facts = { text: message.text, files: message.files, recent: counts.recent + 1, same: counts.same + 1, brandNew: brandNew(message.user.id, here, now) };
  const rules = rulesHere(server.rules, settings, message.channel);
  let hit: Hit | null = null;
  for (const rule of rules) {
    if (rule.kind !== "code") continue;
    const found = runCheck(rule.id, facts, settings);
    if (found) { hit = { rule, found, message }; break; }
  }
  // Raid signs, before the AI, so caught messages count too (only for messages that could be one).
  if (settings.raid !== "off" && !options.edit && (message.young || hasLinkOrMention(message.text))) {
    await raidSigns(ctx, core, server, settings, message, { key, hit: hit?.rule.id ?? "", raid });
  }
  const behind = options.lagMs >= JUDGE_NOW_LAG_MS;
  let ai = "", cost = 0;
  const aiRules = rules.filter(rule => rule.kind === "ai");
  const asks = !hit && settings.ai && aiRules.length > 0 && letterCount(message.text) >= AI_MIN_LETTERS && counts.clean === 0;
  if (asks && aiHeld(server, { user: message.user.id, text: message.text, replyTo: message.replyTo }) === null) {
    if (behind) ai = "wait";
    else {
      try {
        const judged = await judge(ctx, server, aiRules, { id: message.id, channel: message.channel, user: message.user.id, at: message.at, text: message.text, replyTo: message.replyTo });
        cost = judged.cost;
        ai = judged.verdict ? "hit" : "done";
        if (judged.verdict) hit = { rule: judged.verdict.rule, verdict: judged.verdict, message };
        await aiAnswered(ctx, server);
      } catch (error) {
        ai = "skipped";
        if ((await aiFailed(ctx, core, server, error)) === "budget") await aiPauseCard(ctx, core, server, settings);
      }
    }
  } else if (asks) ai = "skipped";
  const waits = behind && hit !== null;
  await remember(ctx, guild, message, key, settings.keepText, { young: message.young, first: message.first, ai: waits ? "wait" : ai, hit: hit && !hit.verdict ? hit.rule.id : "", cost, edit: options.edit === true });
  if (ai === "wait" || waits) await core.timers.set({ guild: "", kind: "ai:batch", key: "batch", when: 1_000, sooner: true });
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
async function remember(ctx: Ctx, guild: string, message: Caught, key: string, keep: number, state: { young: boolean; first: boolean; ai: string; hit: string; cost: number; edit: boolean }): Promise<void> {
  await ctx.sql.exec(
    `insert into moderation_messages (guild_id, message_id, channel_id, user_id, user_name, at, until, text, text_key, reply_to, files, young, first, ai, hit, cost)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, message_id) do update set text = excluded.text, text_key = excluded.text_key, ai = excluded.ai, hit = excluded.hit, cost = moderation_messages.cost + excluded.cost`,
    guild, message.id, message.channel, message.user.id, message.user.name, message.at, message.at + keep, message.text, key, message.replyTo,
    message.files.length ? JSON.stringify(message.files) : "", state.young ? 1 : 0, state.first ? 1 : 0, state.ai, state.hit, state.cost);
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
    "select guild_id, message_id, channel_id, user_id, user_name, at, text, reply_to, files, young, first, ai, hit, removed from moderation_messages where ai = 'wait' order by at limit ?", BATCH);
  const guilds = [...new Set(rows.map(row => row.guild_id))];
  for (const guild of guilds) {
    if (core.timeLeft() < 3_000) break;
    await batchServer(ctx, core, guild, rows.filter(row => row.guild_id === guild));
  }
  const [more] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_messages where ai = 'wait'");
  if (more?.n) await core.timers.set({ guild: "", kind: "ai:batch", key: "batch", when: 1_000, sooner: true });
}

async function batchServer(ctx: Ctx, core: ModCore, guild: string, rows: Array<Cached & { guild_id: string }>): Promise<void> {
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const raid = settings.raid === "act" ? await core.raid.get(guild) : null;
  const hits: Hit[] = [];
  const toJudge: Array<{ row: Cached; rules: Rule[] }> = [];
  for (const row of rows) {
    const message = cachedCaught(row);
    const rules = rulesHere(server.rules, settings, row.channel_id);
    const rule = row.hit ? rules.find(found => found.id === row.hit) : undefined;
    if (rule) hits.push({ rule, message, found: runCheck(rule.id, { text: row.text, files: message.files, recent: 0, same: 0, brandNew: true }, settings) ?? { found: "" } });
    else {
      const aiRules = rules.filter(found => found.kind === "ai");
      if (aiRules.length && aiHeld(server, { user: message.user.id, text: message.text, replyTo: message.replyTo }) === null) toJudge.push({ row, rules: aiRules });
    }
  }
  const states = new Map<string, string>(rows.map(row => [row.message_id, row.hit ? "hit" : "skipped"]));
  const costs = new Map<string, number>();
  if (toJudge.length) {
    try {
      const verdicts = await judgeMany(ctx, server, toJudge, costs);
      for (const { row } of toJudge) {
        const verdict = verdicts.get(row.message_id);
        states.set(row.message_id, verdict === undefined ? "skipped" : verdict ? "hit" : "done");
        if (verdict) hits.push({ rule: verdict.rule, verdict, message: cachedCaught(row) });
      }
      await aiAnswered(ctx, server);
    } catch (error) {
      if ((await aiFailed(ctx, core, server, error)) === "budget") await aiPauseCard(ctx, core, server, settings);
    }
  }
  for (const [id, state] of states) {
    await ctx.sql.exec("update moderation_messages set ai = ?, cost = cost + ? where guild_id = ? and message_id = ?", state, costs.get(id) ?? 0, guild, id);
  }
  // Who is let be, then what will be deleted, bundled per channel; then each response.
  const acting: Hit[] = [];
  for (const hit of hits) if (!(await letBe(ctx, core, server, settings, hit, raid))) acting.push(hit);
  const deletes = acting.filter(hit => hit.rule.response !== "watch" && hit.rule.id !== "selfharm" && (!hit.verdict || hit.verdict.act) && (hit.rule.id !== "minors" || MINORS_DELETE_AT_ONCE));
  const channels = new Map<string, string[]>();
  for (const hit of deletes) channels.set(hit.message.channel, [...(channels.get(hit.message.channel) ?? []), hit.message.id]);
  const done = channels.size ? await deleteMessages(ctx, server, channels, "Broke this server's rules", raid ? "raid" : "normal") : { refusal: null };
  for (const hit of acting) {
    if (core.timeLeft() < 3_000) break;
    await respond(ctx, core, server, settings, hit, raid, deletes.includes(hit) ? { refusal: done.refusal } : undefined);
  }
}

/** The first pass for many messages in one ctx.decide { items }, then their second looks in another. */
async function judgeMany(ctx: Ctx, server: Server, items: Array<{ row: Cached; rules: Rule[] }>, costs: Map<string, number>): Promise<Map<string, Verdict | null>> {
  const firsts = items.map(item => ({ state: item.row.text, questions: questionsFor(item.rules, false) }));
  const { results } = await ctx.decide({ items: firsts });
  const verdicts = new Map<string, Verdict | null>();
  const seconds: Array<{ row: Cached; near: Rule[]; state: { [key: string]: Json }; before: number }> = [];
  for (const [index, item] of items.entries()) {
    const result = results[index];
    costs.set(item.row.message_id, costOf(firsts[index]!.state, firsts[index]!.questions));
    if (!result?.answers) continue;
    const near = nearLine(item.rules, result.answers);
    if (!near.length) { verdicts.set(item.row.message_id, null); continue; }
    const { state, before } = await contextFor(ctx, server.guild, { id: item.row.message_id, channel: item.row.channel_id, user: item.row.user_id, at: item.row.at, text: item.row.text, replyTo: item.row.reply_to });
    seconds.push({ row: item.row, near, state, before });
  }
  if (!seconds.length) return verdicts;
  const looks = await ctx.decide({ items: seconds.map(second => ({ state: second.state, questions: questionsFor(second.near, true) })) });
  for (const [index, second] of seconds.entries()) {
    const result = looks.results[index];
    costs.set(second.row.message_id, (costs.get(second.row.message_id) ?? 0) + costOf(second.state, questionsFor(second.near, true)));
    if (result?.answers) verdicts.set(second.row.message_id, outcome(second.near, result.answers, server, second.before));
  }
  return verdicts;
}

/** A cached row as the checks read a message. */
export function cachedCaught(row: Cached): Caught {
  return {
    id: row.message_id, channel: row.channel_id, user: { id: row.user_id, name: row.user_name }, text: row.text, files: row.files ? JSON.parse(row.files) as string[] : [],
    replyTo: row.reply_to, at: row.at, young: row.young === 1, first: row.first === 1,
  };
}
