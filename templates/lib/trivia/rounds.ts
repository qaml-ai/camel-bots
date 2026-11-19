// A trivia round, step by step: start (the checks of games.md 5.2, then the lobby), ask each question (a timer),
// take picks and typed guesses, hint, settle typed guesses, reveal, and end. Every step after the start is a core
// timer keyed by the channel, safe to run twice (it checks the round and question it was set for). Answers are timed
// by Discord's clock (`event.at`, and the question card's id), so the order the bot handles them in never matters.
import type { Ctx, LayoutMessage, Message } from "camel-bots";
import { card, channelMention, classifyRefusal, errorText, escapeMarkdown, isBusy, joinList, localDate, privately, STOP, type Stop, type Timer } from "../core/index.ts";
import {
  AI_BATCH, AI_BATCHES, AI_CHECKS_A_DAY, AI_CHECKS_A_PERSON, AI_CHECKS_A_QUESTION, AI_MIN, AI_BUSY_TRIES, AI_BUSY_WAIT_MS, AI_NEEDS_MS, BLANKS_TO_WARN, BUSY_AGAIN_MS, CLOSE_EARLY, CLOSE_EARLY_MS, GAP_MS,
  GRACE_MS, LOBBY_MS, MAX_ROUNDS, POINTS, POST_AGAIN_MS, POST_TRIES, QUIET_STOP, SETTLE_MS, SPEED_SHARE, STREAK_BONUS, STREAK_FROM, STUCK_MS, TYPED_EXTRA_MS,
} from "./config.ts";
import { COPY } from "./copy.ts";
import { endCard, lobbyCard, questionCard, revealLines, type Names, type Result } from "./cards.ts";
import { aiTrouble, judgeGuesses, topicIsFine, writeQuestions } from "./ai.ts";
import { codeMatches, looksLikeAnswer, namesWrongOption, normalize } from "./judge.ts";
import { addQuestions, markSeen, pickQuestions, toAsk, topicKey, type Asked, type Difficulty, type Pool, type Question } from "./questions.ts";
import type { TriviaCore } from "./settings.ts";
import { SETTINGS } from "./settings.ts";
import { addPoints, addUsage, usageToday } from "./store.ts";
import { categoryFor, categoryName } from "./bank.ts";

/** A round: one row per channel (the last one stays, `done`, for Play again). */
export interface Round {
  guild_id: string; channel_id: string; round_id: string; started_by: string; starter_name: string; mode: string; source: string; category: string;
  topic: string; difficulty: string; want: number; total: number; n: number; state: "lobby" | "writing" | "asking" | "between" | "done"; typed: number;
  message_id: string; lobby_id: string; asked_at: number; closes_at: number; due_at: number; hinted_at: number; quiet: number; batches: number;
  ai_note: number; note: string; blanks: number;
}
/** A question of a round as stored: what was asked, and when it opened and closes. */
interface RoundQuestion { n: number; qkey: string; snap: string; asked_at: number; closes_at: number; time_ms: number; revealed: number; message_id: string }
/** What a round's timers carry: the round and question they were set for. */
export interface Step { round: string; n?: number; again?: number }
/** Who starts a round, where, and when (a command, or Play again). `post`: there is no event to answer (a timer starts it), so it posts. */
export interface Starter { guild: string | null; channel: string; user: { id: string; name: string }; at: number; post?: boolean }
/** `trivia play`'s choices. */
export interface PlayOptions { category?: string; topic?: string; questions?: number; mode?: string }

export async function getRound(ctx: Ctx, guild: string, channel: string): Promise<Round | null> {
  const [round] = await ctx.sql.query<Round>("select * from trivia_rounds where guild_id = ? and channel_id = ?", guild, channel);
  return round ?? null;
}

async function roundQuestion(ctx: Ctx, round: Round, n: number): Promise<RoundQuestion | null> {
  const [row] = await ctx.sql.query<RoundQuestion>("select n, qkey, snap, asked_at, closes_at, time_ms, revealed, message_id from trivia_round_questions where guild_id = ? and channel_id = ? and n = ?", round.guild_id, round.channel_id, n);
  return row ?? null;
}

/** Change a round (in memory too): the whole row is written, so one statement fits every change. */
async function setRound(ctx: Ctx, round: Round, changes: Partial<Round>): Promise<void> {
  Object.assign(round, changes);
  await saveRound(ctx, round);
}

/** A round's row, written whole (a new round replaces the channel's last one). */
async function saveRound(ctx: Ctx, round: Round): Promise<void> {
  const r = round;
  await ctx.sql.exec(
    `insert or replace into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, topic, difficulty, want, total, n,
       state, typed, message_id, lobby_id, asked_at, closes_at, due_at, hinted_at, quiet, batches, ai_note, note, blanks)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    r.guild_id, r.channel_id, r.round_id, r.started_by, r.starter_name, r.mode, r.source, r.category, r.topic, r.difficulty, r.want, r.total, r.n,
    r.state, r.typed, r.message_id, r.lobby_id, r.asked_at, r.closes_at, r.due_at, r.hinted_at, r.quiet, r.batches, r.ai_note, r.note, r.blanks,
  );
}

/** Missed its next step by over a minute (the bot was away): ended by whatever touches it next. */
export const isStuck = (round: Round, now: number) => round.state !== "done" && now - round.due_at > STUCK_MS;

/** Who may stop a round: whoever started it, the server's staff (General's staff roles) or its owner. */
export async function canStop(core: TriviaCore, round: Round, user: string): Promise<boolean> {
  return round.started_by === user || core.isStaff(round.guild_id, user);
}

/** Discord's time in a message id; `fallback` when the id isn't a Discord one from about now (the test rig's). */
export function idTime(id: string, fallback: number): number {
  const at = /^\d{15,20}$/.test(id) ? Number(BigInt(id) >> 22n) + 1_420_070_400_000 : 0;
  return Math.abs(at - fallback) < 600_000 ? at : fallback;
}

/** Points for a right answer: the base, speed (buttons) or half after a hint (typed), and the streak bonus. */
export function pointsFor(d: Difficulty, typed: boolean, elapsed: number, timeMs: number, hinted: boolean, streak: number): number {
  const base = POINTS[d];
  const own = typed ? (hinted ? Math.round(base / 2) : base) : base + Math.round((base * SPEED_SHARE * Math.max(0, 1 - elapsed / timeMs)) / 5) * 5;
  return own + (streak >= STREAK_FROM ? STREAK_BONUS : 0);
}

const randomId = () => Math.random().toString(36).slice(2, 8).padEnd(6, "0");

/** The commands cards name, as people type them in this bot. */
export const namesOf = (core: TriviaCore): Names => ({ play: core.command("play"), stop: core.command("stop"), questions: core.command("questions") });

/** A topic that names a category plays the bank: "movies" is Film & TV, "ours" the server's own questions. */
function choose(options: PlayOptions): { pool: "bank" | "own" | "ai"; category: string; topic: string } {
  const topic = options.topic?.trim() ?? "";
  const category = topic ? categoryFor(topic) : options.category ?? "mixed";
  if (category === "own") return { pool: "own", category, topic: "" };
  if (category) return { pool: "bank", category, topic: "" };
  return { pool: "ai", category: "mixed", topic: topic.slice(0, 100) };
}

/** How long a channel Discord wouldn't let the bot read is remembered: `trivia play` there is answered from the mark. */
export const UNSEEN_MS = 10 * 60_000;
const unseenKey = (guild: string, channel: string) => `trivia:unseen:${guild}:${channel}`;

/**
 * Whether a round can run in this channel, by one read of it: null when it can, else what to tell them. Camel saying
 * the bot isn't added asks Discord nothing. A channel Discord refuses (hidden from the bot, or gone) is marked in kv
 * with the time, and for UNSEEN_MS every `trivia play` there gets the same answer without asking again. Discord too
 * busy to say is no answer: the round goes on.
 */
async function channelTrouble(ctx: Ctx, guild: string, channel: string, now: number): Promise<string | null> {
  const key = unseenKey(guild, channel), at = await ctx.kv.get<number>(key);
  if (typeof at === "number" && now - at < UNSEEN_MS) return COPY.cantSee;
  try {
    await ctx.discord.fetchMessages(channel, { limit: 1 });
  } catch (error) {
    const kind = classifyRefusal(errorText(error));
    if (kind === "not_added") return COPY.notAdded;
    if (kind !== "busy") {
      await ctx.kv.set(key, now);
      return COPY.cantSee;
    }
  }
  if (at !== undefined) await ctx.kv.delete(key);
  return null;
}

/**
 * `trivia play` (and Play again): the checks, in order, each a private reply; else a new round and its lobby, publicly.
 * Every check that asks nobody comes first, then the one read of the channel, then the AI's topic check, so a refusal
 * repeated asks Discord or the AI nothing.
 */
export async function startRound(ctx: Ctx, core: TriviaCore, who: Starter, options: PlayOptions): Promise<void> {
  const say = async (text: string) => { if (!(await answer(ctx, who, privately(text)))) core.log(text); };
  const guild = who.guild;
  if (!guild) return void (await say(COPY.inServers));
  const settings = await core.settings(guild);
  if (settings.channels.length && !settings.channels.includes(who.channel)) return void (await say(COPY.onlyIn(joinList(settings.channels.map(channelMention), "or"))));
  const now = who.at;
  const old = await getRound(ctx, guild, who.channel);
  if (old && old.state !== "done" && !isStuck(old, now)) return void (await say(COPY.alreadyOn(old.total)));
  // A stuck round isn't counted: it ends below, once the channel is known to be fine.
  const [on] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_rounds where guild_id = ? and state <> 'done' and due_at >= ?", guild, now - STUCK_MS);
  if ((on?.count ?? 0) >= MAX_ROUNDS) return void (await say(COPY.threeOn));
  const choice = choose(options);
  const zone = await core.timezone(guild), today = localDate(now, zone);
  const blankMessages = (await ctx.kv.get<boolean>(`trivia:blank:${guild}`)) === true;
  const mode = blankMessages ? "buttons" : options.mode === "typed" || options.mode === "buttons" ? options.mode : settings.answerMode;
  const { min, max } = SETTINGS.questions;
  const want = Math.min(max, Math.max(min, Math.round(options.questions ?? settings.questions)));
  let picked: { questions: Question[]; repeats: boolean } | null = null;
  if (choice.pool === "ai") {
    if (settings.aiRounds === 0) return void (await say(COPY.aiOff));
    if ((await usageToday(ctx, guild, today)).ai_rounds >= settings.aiRounds) return void (await say(COPY.aiUsedUp(settings.aiRounds)));
  } else {
    const pool: Pool = choice.pool === "own" ? { from: "own" } : { from: "bank", category: choice.category };
    picked = await pickQuestions(ctx, guild, pool, want, settings.difficulty, { typed: mode === "typed", noTyped: blankMessages });
    if (!picked.questions.length) return void (await say(choice.pool === "own" && blankMessages ? COPY.noOwnButtons : COPY.noOwn(core.command("questions"))));
  }
  const trouble = await channelTrouble(ctx, guild, who.channel, now);
  if (trouble) return void (await say(trouble));
  if (old && old.state !== "done") await postEnd(ctx, core, old, "away");
  if (choice.pool === "ai") {
    // One of the day's AI rounds, taken before the topic check: a topic the AI refuses cost a decision too, so it counts
    // as an accepted one does. A check that couldn't run (busy, down, the budget out) decided nothing and gives it back.
    // A topic nobody could check is never played: busy asks to try again, the budget turns AI rounds off for the day.
    await addUsage(ctx, guild, today, 1, 0);
    const [cached] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_questions where guild_id = '' and topic = ? and language = ?", topicKey(choice.topic), settings.language);
    if (!cached?.count) {
      const fine = await topicIsFine(ctx, choice.topic);
      if (fine !== true && fine !== false) await addUsage(ctx, guild, today, -1, 0);
      if (fine === false) return void (await say(COPY.topicRefused));
      if (fine === "busy") return void (await say(COPY.topicBusy));
      if (fine === "down") return void (await say(COPY.topicDown));
      if (fine === "budget") return void (await say(COPY.aiOffToday));
    }
  }
  const round: Round = {
    guild_id: guild, channel_id: who.channel, round_id: randomId(), started_by: who.user.id, starter_name: who.user.name, mode, source: choice.pool,
    category: choice.category, topic: choice.topic, difficulty: settings.difficulty, want, total: want, n: 0, state: choice.pool === "ai" ? "writing" : "lobby",
    typed: 0, message_id: "", lobby_id: "", asked_at: 0, closes_at: 0, due_at: now + (choice.pool === "ai" ? STUCK_MS : LOBBY_MS), hinted_at: 0, quiet: 0,
    batches: 0, ai_note: 0, note: "", blanks: 0,
  };
  await clearChannel(ctx, guild, who.channel);
  if (picked) {
    round.total = picked.questions.length;
    if (picked.repeats) round.note = COPY.repeats(categoryName(choice.category));
    await addToRound(ctx, round, picked.questions, now);
  }
  await saveRound(ctx, round);
  if (choice.pool === "ai") await core.timers.set({ guild, kind: "gen", key: who.channel, when: 1_000, data: { round: round.round_id } });
  else await core.timers.set({ guild, kind: "ask", key: who.channel, when: new Date(round.due_at), data: { round: round.round_id } });
  // A timer's round has no event to answer: the lobby is posted in the channel.
  const lobby = lobbyCard(round, namesOf(core));
  const answered = await answer(ctx, who, lobby);
  const lobbyId = answered ? answered.id : await core.post({ guild, channel: who.channel, purpose: "trivia-round" }, lobby).then(posted => (posted.ok ? posted.id : null));
  if (lobbyId) await setRound(ctx, round, { lobby_id: lobbyId });
}

/** Answer the command or button; null when there is nothing to answer (`who.post`, or a schedule started the round). */
async function answer(ctx: Ctx, who: Starter, message: Message): Promise<{ id: string | null } | null> {
  if (who.post) return null;
  try {
    return await ctx.reply(message);
  } catch (error) {
    if (/nothing to reply to/.test(errorText(error))) return null;
    throw error;
  }
}

/** A channel's last round's questions, answers and guesses, gone before a new round there. */
async function clearChannel(ctx: Ctx, guild: string, channel: string): Promise<void> {
  await ctx.sql.exec("delete from trivia_round_questions where guild_id = ? and channel_id = ?", guild, channel);
  await ctx.sql.exec("delete from trivia_answers where guild_id = ? and channel_id = ?", guild, channel);
  await ctx.sql.exec("delete from trivia_guesses where guild_id = ? and channel_id = ?", guild, channel);
}

/** Questions onto the end of a round, asked in that order; the server has now seen them. */
async function addToRound(ctx: Ctx, round: Round, questions: readonly Question[], at: number): Promise<void> {
  if (!questions.length) return;
  const [last] = await ctx.sql.query<{ n: number | null }>("select max(n) as n from trivia_round_questions where guild_id = ? and channel_id = ?", round.guild_id, round.channel_id);
  // One statement for them all: json_each's `key` is each one's place in the array (0 first).
  const asked = questions.map(question => ({ key: question.key, snap: JSON.stringify(toAsk(question, round.mode === "typed")) }));
  await ctx.sql.exec(
    "insert into trivia_round_questions (guild_id, channel_id, n, qkey, snap) select ?, ?, ? + key, json_extract(value, '$.key'), json_extract(value, '$.snap') from json_each(?)",
    round.guild_id, round.channel_id, (last?.n ?? 0) + 1, JSON.stringify(asked));
  await markSeen(ctx, round.guild_id, questions.map(question => question.key), at);
}

const questionCount = async (ctx: Ctx, round: Round) =>
  (await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_round_questions where guild_id = ? and channel_id = ?", round.guild_id, round.channel_id))[0]?.count ?? 0;

/**
 * The `gen` timer of an AI round: questions from the bot-wide cache first, else a batch from ctx.ai, checked. With 3
 * or more the round starts (and writes on while it plays, when it runs short); with fewer, or the AI failing, it plays
 * Mixed bank questions instead and the lobby says so.
 */
export async function writeForRound(ctx: Ctx, core: TriviaCore, guild: string, channel: string, step: Step): Promise<void> {
  const round = await getRound(ctx, guild, channel);
  if (!round || round.round_id !== step.round || round.state === "done" || round.source !== "ai") return;
  if (core.timeLeft() < AI_NEEDS_MS) return void (await core.timers.set({ guild, kind: "gen", key: channel, when: 1_000, data: step }));
  const settings = await core.settings(guild);
  const now = Date.now();
  const typed = round.mode === "typed";
  const pool: Pool = { from: "ai", topic: round.topic, language: settings.language };
  const have = await questionCount(ctx, round);
  const cached = (await pickQuestions(ctx, guild, pool, round.want - have, round.difficulty, { typed, unseenOnly: true })).questions;
  await addToRound(ctx, round, cached, now);
  if (cached.length) {
    await ctx.sql.exec("update trivia_questions set used_at = ? where guild_id = '' and id in (select value from json_each(?))", now, JSON.stringify(cached.map(question => Number(question.key.slice(2)))));
  }
  let failed = false;
  if (have + cached.length < round.want && round.batches < AI_BATCHES) {
    try {
      const known = new Set((await ctx.sql.query<{ question: string }>("select question from trivia_questions where guild_id = '' and topic = ?", topicKey(round.topic))).map(row => normalize(row.question)));
      const written = await writeQuestions(ctx, round.topic, settings.language, known, batchMix(round.difficulty));
      const ids = await addQuestions(ctx, "", written.map(item => ({ ...item, source: "ai" as const, topic: topicKey(round.topic), language: settings.language, by: "ai" })), now);
      const fresh = written.map((item, index) => ({ key: `a:${ids[index]}`, q: item.question, a: item.answer, also: item.also, wrong: item.wrong, kind: "any" as const, cat: round.topic, d: item.d, why: item.why }));
      await addToRound(ctx, round, fresh.slice(0, round.want - have - cached.length), now);
    } catch (error) {
      core.log(`couldn't write questions about "${round.topic}": ${errorText(error)}`);
      // Busy (slow down, briefly out): the same batch again in a few seconds, twice at most, before the bank.
      const again = (step.again ?? 0) + 1;
      if (aiTrouble(error) === "busy" && again <= AI_BUSY_TRIES) {
        if (round.state === "writing") await setRound(ctx, round, { due_at: now + AI_BUSY_WAIT_MS + STUCK_MS / 2 });
        return void (await core.timers.set({ guild, kind: "gen", key: channel, when: AI_BUSY_WAIT_MS, data: { ...step, again } }));
      }
      failed = true;
    }
    await setRound(ctx, round, { batches: round.batches + 1 });
  }
  const total = await questionCount(ctx, round);
  if (round.state === "writing" && total < AI_MIN) return fallBack(ctx, core, round, now);
  // No more coming (the batches are used, or the AI failed): the round has what it has, and the lobby says so. With
  // more to come, the next batch is written when the round runs short (askNext).
  const short = total < round.want && (round.batches >= AI_BATCHES || failed);
  if (short) await setRound(ctx, round, { total, note: [round.note, COPY.aiShort(total)].filter(Boolean).join("\n") });
  if (round.state === "writing") {
    await setRound(ctx, round, { state: "lobby", due_at: now + 1_000 });
    await core.timers.set({ guild, kind: "ask", key: channel, when: 1_000, data: { round: round.round_id } });
  }
  if (short || round.state === "lobby") await editLobby(ctx, core, round);
}

/** How a batch is split by difficulty, for the round's setting. */
function batchMix(difficulty: string): Record<Difficulty, number> {
  if (difficulty === "mixed") return { e: 3, m: 3, h: AI_BATCH - 6 };
  return { e: difficulty === "easy" ? AI_BATCH : 0, m: difficulty === "medium" ? AI_BATCH : 0, h: difficulty === "hard" ? AI_BATCH : 0 };
}

/** The AI couldn't write enough: Mixed bank questions, and the lobby says so. */
async function fallBack(ctx: Ctx, core: TriviaCore, round: Round, now: number): Promise<void> {
  await clearChannel(ctx, round.guild_id, round.channel_id);
  const { questions } = await pickQuestions(ctx, round.guild_id, { from: "bank", category: "mixed" }, round.want, round.difficulty, { typed: round.mode === "typed" });
  await addToRound(ctx, round, questions, now);
  await setRound(ctx, round, { source: "bank", total: questions.length, state: "lobby", due_at: now + 1_000, note: COPY.aiFailed(escapeMarkdown(round.topic)) });
  await core.timers.set({ guild: round.guild_id, kind: "ask", key: round.channel_id, when: 1_000, data: { round: round.round_id } });
  await editLobby(ctx, core, round);
}

/** The lobby card as the round says it now (its notes: the AI is writing, it couldn't, only so many). A busy edit is tried again (the `lobby` timer). */
async function editLobby(ctx: Ctx, core: TriviaCore, round: Round, tries = 0): Promise<void> {
  if (!round.lobby_id) return;
  try {
    await ctx.discord.edit(round.lobby_id, lobbyCard(round, namesOf(core)), round.channel_id);
  } catch (error) {
    core.log(`couldn't update the lobby: ${errorText(error)}`);
    if (isBusy(error) && tries < POST_TRIES) await core.timers.set({ guild: round.guild_id, kind: "lobby", key: round.channel_id, when: POST_AGAIN_MS, data: { round: round.round_id, again: tries + 1 } });
  }
}

/** The `lobby` timer: a lobby edit that was busy, made again with the round as it is now. */
export async function lobbyAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { round?: string; again?: number };
  const round = await getRound(ctx, timer.guild, timer.key);
  if (round && round.round_id === data.round) await editLobby(ctx, core, round, data.again ?? POST_TRIES);
}

/** The `ask` timer: post the next question (or end the round when there is none). */
export async function askNext(ctx: Ctx, core: TriviaCore, guild: string, channel: string, step: Step): Promise<void> {
  const round = await getRound(ctx, guild, channel);
  if (!round || round.round_id !== step.round || (round.state !== "lobby" && round.state !== "between")) return;
  const n = round.n + 1;
  const question = n <= round.total ? await roundQuestion(ctx, round, n) : null;
  if (!question) {
    // An AI round whose next question is still being written waits for it; anything else is over.
    if (round.source === "ai" && n <= round.total && round.batches < AI_BATCHES) {
      await setRound(ctx, round, { due_at: Date.now() + 30_000 });
      return void (await core.timers.set({ guild, kind: "ask", key: channel, when: 2_000, data: step }));
    }
    return void (await postEnd(ctx, core, round, "done"));
  }
  const asked = JSON.parse(question.snap) as Asked;
  const settings = await core.settings(guild);
  const timeMs = settings.questionTime + (asked.typed ? TYPED_EXTRA_MS : 0);
  const now = Date.now();
  const posted = await core.post({ guild, channel, purpose: "trivia-round" }, questionCard(round, n, asked, { closesAt: now + timeMs }));
  if (!posted.ok) {
    if (posted.problem === "busy") return void (await askLater(ctx, core, round, step));
    await ctx.sql.exec("delete from trivia_rounds where guild_id = ? and channel_id = ?", guild, channel);
    await clearChannel(ctx, guild, channel);
    if (round.lobby_id) await ctx.discord.edit(round.lobby_id, card({ text: COPY.cantPost(posted.text) }), channel).catch(() => undefined);
    return;
  }
  const askedAt = idTime(posted.id, now);
  const closesAt = askedAt + timeMs;
  await setRound(ctx, round, { n, state: "asking", typed: asked.typed ? 1 : 0, message_id: posted.id, asked_at: askedAt, closes_at: closesAt, due_at: closesAt + GRACE_MS, hinted_at: 0 });
  await ctx.sql.exec("update trivia_round_questions set asked_at = ?, closes_at = ?, time_ms = ?, message_id = ? where guild_id = ? and channel_id = ? and n = ?", askedAt, closesAt, timeMs, posted.id, guild, channel, n);
  const at = { round: round.round_id, n };
  await core.timers.set({ guild, kind: "close", key: channel, when: new Date(closesAt + GRACE_MS), data: at });
  if (asked.typed && asked.a.length > 3) await core.timers.set({ guild, kind: "hint", key: channel, when: new Date(askedAt + timeMs / 2), data: at });
  // An AI round writes its next batch while this one plays, when fewer than 3 are left to ask.
  if (round.source === "ai" && (await questionCount(ctx, round)) - n < 3 && round.total > n && round.batches < AI_BATCHES) {
    await core.timers.set({ guild, kind: "gen", key: channel, when: 1_000, data: { round: round.round_id }, sooner: true });
  }
}

/**
 * Posting a question was busy (Discord said "slow down"): the same step again soon. The round's deadline moves with it, so a
 * round waiting on Discord isn't taken for stuck; after POST_TRIES it ends as away.
 */
async function askLater(ctx: Ctx, core: TriviaCore, round: Round, step: Step): Promise<void> {
  const again = (step.again ?? 0) + 1;
  if (again > POST_TRIES) return postEnd(ctx, core, round, "away");
  await setRound(ctx, round, { due_at: Date.now() + POST_AGAIN_MS });
  await core.timers.set({ guild: round.guild_id, kind: "ask", key: round.channel_id, when: POST_AGAIN_MS, data: { ...step, again } });
}

/** A click on an option: one pick a person a question, counted when it was made in time, whenever it is handled. */
export async function pick(ctx: Ctx, core: TriviaCore, guild: string, channel: string, customId: string, user: { id: string; name: string }, at: number, ord: string): Promise<string> {
  const [, , roundId, number, index] = customId.split(":");
  const n = Number(number);
  const round = await getRound(ctx, guild, channel);
  const question = round?.round_id === roundId ? await roundQuestion(ctx, round, n) : null;
  if (!round || !question || (round.state === "done" && !question.revealed)) return COPY.roundOver;
  if (!question.asked_at || at > question.closes_at) return COPY.timesUp;
  const asked = JSON.parse(question.snap) as Asked;
  const choice = Number(index);
  const added = await ctx.sql.exec(
    "insert into trivia_answers (guild_id, channel_id, n, user_id, name, pick, correct, at, ord) values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing",
    guild, channel, n, user.id, user.name, String(choice), choice === asked.right ? 1 : 0, at, ord,
  );
  if (!added.changes) {
    const [mine] = await ctx.sql.query<{ pick: string }>("select pick from trivia_answers where guild_id = ? and channel_id = ? and n = ? and user_id = ?", guild, channel, n, user.id);
    return COPY.alreadyPicked(escapeMarkdown(asked.options[Number(mine?.pick)] ?? ""));
  }
  if (question.revealed) {
    await award(ctx, core, round, question, asked, user.id);
    // A round that has ended already sent its points out: this late (but in time) answer's go out now.
    if (round.state === "done") await payLate(ctx, core, round, n, user);
  } else if (CLOSE_EARLY && n >= 2 && round.n === n) await closeIfAllAnswered(ctx, core, round, n, at);
  return COPY.lockedIn(escapeMarkdown(asked.options[choice] ?? ""));
}

/** `trivia:points` for one late answer to a question of a round that has ended: only that answer's points. */
async function payLate(ctx: Ctx, core: TriviaCore, round: Round, n: number, user: { id: string; name: string }): Promise<void> {
  const [mine] = await ctx.sql.query<{ points: number }>("select points from trivia_answers where guild_id = ? and channel_id = ? and n = ? and user_id = ?", round.guild_id, round.channel_id, n, user.id);
  if (!mine || mine.points <= 0) return;
  const results = await roundResults(ctx, round);
  await core.emit("trivia:points", { guild: round.guild_id, user: user.id, name: user.name, points: mine.points, reason: "round", players: results.length, rank: results.findIndex(result => result.user_id === user.id) + 1 });
}

/** From question 2: when everyone who answered the question before has answered this one, it closes a second later. */
async function closeIfAllAnswered(ctx: Ctx, core: TriviaCore, round: Round, n: number, at: number): Promise<void> {
  const [counts] = await ctx.sql.query<{ before: number; missing: number }>(
    `select count(*) as before, coalesce(sum(case when exists (select 1 from trivia_answers b where b.guild_id = a.guild_id and b.channel_id = a.channel_id
       and b.n = ? and b.user_id = a.user_id) then 0 else 1 end), 0) as missing from trivia_answers a where a.guild_id = ? and a.channel_id = ? and a.n = ?`,
    n, round.guild_id, round.channel_id, n - 1,
  );
  if (!counts?.before || counts.missing > 0) return;
  const closes = Math.min(round.closes_at, Math.max(at, Date.now()) + CLOSE_EARLY_MS);
  await setRound(ctx, round, { closes_at: closes, due_at: closes });
  await ctx.sql.exec("update trivia_round_questions set closes_at = ? where guild_id = ? and channel_id = ? and n = ?", closes, round.guild_id, round.channel_id, n);
  await core.timers.set({ guild: round.guild_id, kind: "close", key: round.channel_id, when: new Date(closes), data: { round: round.round_id, n }, sooner: true });
}

/** The typed question open in a channel now, with its question: one query, the whole cost of most messages. */
export async function typedQuestion(ctx: Ctx, guild: string, channel: string): Promise<(Round & { snap: string }) | null> {
  const [row] = await ctx.sql.query<Round & { snap: string }>(
    `select r.*, q.snap from trivia_rounds r join trivia_round_questions q on q.guild_id = r.guild_id and q.channel_id = r.channel_id and q.n = r.n
     where r.guild_id = ? and r.channel_id = ? and r.state = 'asking' and r.typed = 1`, guild, channel);
  return row ?? null;
}

/**
 * A typed guess (a message, or something said in a voice call): stored when it looks like an answer and came in time,
 * as right (code matched it), pending (for the AI, within its caps) or wrong. The settle step picks the winner.
 */
export async function submitGuess(ctx: Ctx, core: TriviaCore, live: Round & { snap: string }, guess: { id: string; user: string; name: string; text: string; at: number }): Promise<boolean> {
  if (guess.at > live.closes_at || !looksLikeAnswer(guess.text)) return false;
  const asked = JSON.parse(live.snap) as Asked;
  const norm = normalize(guess.text);
  const answers = [asked.a, ...asked.also];
  const right = codeMatches(guess.text, answers, asked.wrong);
  const [seen] = await ctx.sql.query<{ mine: number; total: number; same_state: string | null }>(
    `select coalesce(sum(user_id = ?), 0) as mine, count(*) as total,
       (select state from trivia_guesses where guild_id = ? and channel_id = ? and n = ? and norm = ? limit 1) as same_state
     from trivia_guesses where guild_id = ? and channel_id = ? and n = ?`,
    guess.user, live.guild_id, live.channel_id, live.n, norm, live.guild_id, live.channel_id, live.n,
  );
  // A wrong option (or a typo nearer to one) is wrong without asking the AI; so is anything past the caps.
  const capped = !seen || seen.mine >= AI_CHECKS_A_PERSON || seen.total >= AI_CHECKS_A_QUESTION || live.ai_note > 0 || namesWrongOption(guess.text, answers, asked.wrong);
  // The same text as a guess already here has that guess's verdict (judged once, together): the earlier Discord time wins,
  // not whoever the bot handled first.
  const state = right ? "right" : seen?.same_state ?? (capped ? "wrong" : "pending");
  await ctx.sql.exec(
    "insert into trivia_guesses (guild_id, message_id, channel_id, n, user_id, name, text, norm, at, state) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing",
    live.guild_id, guess.id, live.channel_id, live.n, guess.user, guess.name, guess.text.trim().slice(0, 60), norm, guess.at, state,
  );
  if (state !== "wrong") await core.timers.set({ guild: live.guild_id, kind: "settle", key: live.channel_id, when: SETTLE_MS, data: { round: live.round_id, n: live.n }, sooner: true });
  return true;
}

/** A message in a channel with a typed question open. A reply to the question card is a guess, and STOPs the chain. */
export async function typedMessage(ctx: Ctx, core: TriviaCore, live: Round & { snap: string }, message: { id: string; content: string; replyTo?: string; blank: boolean }, user: { id: string; name: string }, at: number): Promise<Stop | void> {
  const toCard = message.replyTo === live.message_id;
  if (message.replyTo && !toCard) return;
  if (message.blank) {
    await setRound(ctx, live, { blanks: live.blanks + 1 });
    if (live.blanks === BLANKS_TO_WARN) {
      await core.problem(live.guild_id, "message-content", COPY.noContent);
      await ctx.kv.set(`trivia:blank:${live.guild_id}`, true);
    }
    return;
  }
  // The bot reads text here: the blank run starts over.
  if (live.blanks) await setRound(ctx, live, { blanks: 0 });
  await submitGuess(ctx, core, live, { id: message.id, user: user.id, name: user.name, text: message.content, at });
  return toCard ? STOP : undefined;
}

/**
 * The `settle` timer (and the reveal's first step): judge the question's pending guesses in one ctx.decide call, then
 * the earliest right guess wins, by Discord's clock. No winner: the question stays open.
 */
export async function settle(ctx: Ctx, core: TriviaCore, guild: string, channel: string, step: Step, closing = false): Promise<void> {
  const open = await openStep(ctx, guild, channel, step);
  if (!open) return;
  const { round, question, asked } = open;
  const checked = asked.typed ? await judgePending(ctx, core, round, asked) : "done";
  let winner = asked.typed ? await firstRight(ctx, round) : null;
  let unchecked = false;
  if (checked !== "done") {
    // The AI was busy or down: its guesses wait, never read as wrong. A winner stands when no waiting guess came before it.
    const [waiting] = await ctx.sql.query<{ count: number }>(
      "select count(*) as count from trivia_guesses where guild_id = ? and channel_id = ? and n = ? and state = 'pending' and at < ?", guild, channel, round.n, winner?.at ?? Number.MAX_SAFE_INTEGER);
    if (waiting?.count) {
      const data = { round: round.round_id, n: round.n };
      if (!closing) return checked === "busy" ? void (await core.timers.set({ guild, kind: "settle", key: channel, when: BUSY_AGAIN_MS, data })) : undefined;
      // The question is over: ask once more (not when decisions are down), then judge by code alone and say so.
      if (!step.again && checked === "busy") {
        await setRound(ctx, round, { due_at: Date.now() + BUSY_AGAIN_MS + GRACE_MS });
        return void (await core.timers.set({ guild, kind: "close", key: channel, when: BUSY_AGAIN_MS, data: { ...data, again: 1 } }));
      }
      await ctx.sql.exec("update trivia_guesses set state = 'wrong' where guild_id = ? and channel_id = ? and n = ? and state = 'pending'", guild, channel, round.n);
      unchecked = true;
      winner = await firstRight(ctx, round);
    }
  }
  if (winner || closing) await reveal(ctx, core, round, question, asked, winner, unchecked);
}

/** A typed question's winning guess. */
type Winner = { message_id: string; user_id: string; name: string; text: string; at: number; state: string };

/** The earliest right guess of the open question (by Discord's clock), or null. */
async function firstRight(ctx: Ctx, round: Round): Promise<Winner | null> {
  const [winner] = await ctx.sql.query<Winner>(
    "select message_id, user_id, name, text, at, state from trivia_guesses where guild_id = ? and channel_id = ? and n = ? and state in ('right', 'ai') order by at, length(message_id), message_id limit 1",
    round.guild_id, round.channel_id, round.n);
  return winner ?? null;
}

/**
 * Judge a question's pending guesses in one ctx.decide call. "busy": the AI could not be asked just now (slow down,
 * briefly out), so they stay pending; "down": it won't come back soon, so they wait for the close, which asks once and then
 * judges by code. Out of budget, or over the day's checks: code alone for the rest of the round.
 */
async function judgePending(ctx: Ctx, core: TriviaCore, round: Round, asked: Asked): Promise<"done" | "busy" | "down"> {
  // One check for each different text, whoever said it.
  const pending = await ctx.sql.query<{ norm: string; text: string }>(
    "select norm, min(text) as text from trivia_guesses where guild_id = ? and channel_id = ? and n = ? and state = 'pending' group by norm order by min(at)", round.guild_id, round.channel_id, round.n);
  if (!pending.length) return "done";
  const settings = await core.settings(round.guild_id);
  const today = localDate(Date.now(), await core.timezone(round.guild_id));
  let verdicts: boolean[] | null = null;
  if ((await usageToday(ctx, round.guild_id, today)).ai_checks + pending.length <= AI_CHECKS_A_DAY) {
    try {
      verdicts = await judgeGuesses(ctx, pending.map(guess => ({ question: asked.q, answer: asked.a, also: asked.also, guess: guess.text })), settings.language);
      await addUsage(ctx, round.guild_id, today, 0, pending.length);
    } catch (error) {
      const trouble = aiTrouble(error);
      core.log(`typed answers ${trouble === "budget" ? "judged by code only" : "wait for the AI"}: ${errorText(error)}`);
      if (trouble !== "budget") return trouble;
    }
  }
  // AI checks off (the budget, or the day's cap): code only for the rest of the round, and the reveal says so once.
  if (!verdicts && !round.ai_note) await setRound(ctx, round, { ai_note: 1 });
  for (const [index, guess] of pending.entries()) {
    await ctx.sql.exec("update trivia_guesses set state = ? where guild_id = ? and channel_id = ? and n = ? and norm = ? and state = 'pending'", verdicts?.[index] ? "ai" : "wrong", round.guild_id, round.channel_id, round.n, guess.norm);
  }
  return "done";
}

/**
 * The `hint` timer of a typed question: the card shows the answer's shape, and the winner gets half points from the
 * moment it does. Half points start only once the edit went through; Discord saying "slow down" tries it again soon.
 */
export async function hint(ctx: Ctx, core: TriviaCore, guild: string, channel: string, step: Step): Promise<void> {
  const open = await openStep(ctx, guild, channel, step);
  if (!open || open.round.hinted_at) return;
  try {
    await ctx.discord.edit(open.round.message_id, questionCard(open.round, open.round.n, open.asked, { closesAt: open.round.closes_at, hinted: true }), channel);
  } catch (error) {
    core.log(`couldn't show the hint: ${errorText(error)}`);
    const again = (step.again ?? 0) + 1;
    if (isBusy(error) && again <= POST_TRIES) await core.timers.set({ guild, kind: "hint", key: channel, when: BUSY_AGAIN_MS, data: { ...step, again } });
    return;
  }
  await setRound(ctx, open.round, { hinted_at: Date.now() });
}

/** The round and its open question, when they are still the ones a timer was set for (a timer can run twice). */
async function openStep(ctx: Ctx, guild: string, channel: string, step: Step): Promise<{ round: Round; question: RoundQuestion; asked: Asked } | null> {
  const round = await getRound(ctx, guild, channel);
  if (!round || round.round_id !== step.round || round.n !== step.n || round.state !== "asking") return null;
  const question = await roundQuestion(ctx, round, round.n);
  return question && !question.revealed ? { round, question, asked: JSON.parse(question.snap) as Asked } : null;
}

/** The `close` timer: settle what's pending, then reveal. */
export async function close(ctx: Ctx, core: TriviaCore, guild: string, channel: string, step: Step): Promise<void> {
  await settle(ctx, core, guild, channel, step, true);
}

/**
 * The reveal: points to everyone right (one statement a table), the card edited, guesses (people's messages) deleted,
 * then the next question 5 s later, or the end.
 */
async function reveal(ctx: Ctx, core: TriviaCore, round: Round, question: RoundQuestion, asked: Asked, winner: Winner | null, unchecked = false): Promise<void> {
  const { guild_id: guild, channel_id: channel, n } = round;
  await ctx.sql.exec("update trivia_round_questions set revealed = 1 where guild_id = ? and channel_id = ? and n = ?", guild, channel, n);
  question.revealed = 1;
  if (asked.typed) {
    // Everyone who guessed answered it; the winner got it right.
    await ctx.sql.exec(
      `insert into trivia_answers (guild_id, channel_id, n, user_id, name, pick, correct, at, ord)
       select guild_id, channel_id, n, user_id, max(name), '', 0, min(at), '' from trivia_guesses where guild_id = ? and channel_id = ? and n = ? group by user_id on conflict do nothing`, guild, channel, n);
    if (winner) {
      await ctx.sql.exec("update trivia_answers set pick = ?, correct = 1, at = ?, ord = ? where guild_id = ? and channel_id = ? and n = ? and user_id = ?",
        winner.text, winner.at, winner.message_id, guild, channel, n, winner.user_id);
    }
  }
  await award(ctx, core, round, question, asked);
  const answers = await ctx.sql.query<{ name: string; correct: number; at: number }>(
    "select name, correct, at from trivia_answers where guild_id = ? and channel_id = ? and n = ? order by at, length(ord), ord", guild, channel, n);
  await ctx.sql.exec("delete from trivia_guesses where guild_id = ? and channel_id = ? and n = ?", guild, channel, n);
  const quiet = answers.length ? 0 : round.quiet + 1;
  const note = round.ai_note === 1;
  await setRound(ctx, round, { quiet, ai_note: note ? 2 : round.ai_note });
  const right = answers.filter(answer => answer.correct);
  const lines = revealLines(asked, {
    answered: answers.length, right: right.length, fastest: !asked.typed && right.length >= 2 ? { name: right[0]!.name, ms: right[0]!.at - question.asked_at } : null,
    winner: winner ? { name: winner.name, guess: winner.text, ms: winner.at - question.asked_at, judged: winner.state === "ai" } : null, aiNote: note, unchecked,
  });
  await showReveal(ctx, core, round, question, asked, lines, round.hinted_at > 0, 0);
  if (quiet >= QUIET_STOP) return postEnd(ctx, core, round, "quiet");
  if (n >= round.total) return postEnd(ctx, core, round, "done");
  await setRound(ctx, round, { state: "between", due_at: Date.now() + GAP_MS });
  await core.timers.set({ guild, kind: "ask", key: channel, when: GAP_MS, data: { round: round.round_id } });
}

/** The reveal on the question's card. Discord saying "slow down" shows it a little later (the `show` timer), not never. */
async function showReveal(ctx: Ctx, core: TriviaCore, round: Round, question: RoundQuestion, asked: Asked, lines: string[], hinted: boolean, tries: number): Promise<void> {
  try {
    await ctx.discord.edit(question.message_id || round.message_id, questionCard(round, question.n, asked, { closesAt: question.closes_at, hinted, reveal: lines }), round.channel_id);
  } catch (error) {
    core.log(`couldn't reveal question ${question.n}: ${errorText(error)}`);
    if (isBusy(error) && tries < POST_TRIES) {
      await core.timers.set({ guild: round.guild_id, kind: "show", key: `${round.channel_id}:${question.n}`, when: POST_AGAIN_MS, data: { round: round.round_id, n: question.n, lines, hinted, again: tries + 1 } });
    }
  }
}

/** The `show` timer: a reveal that was busy, edited onto its card again. */
export async function showAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { round?: string; n?: number; lines?: string[]; hinted?: boolean; again?: number };
  const round = await getRound(ctx, timer.guild, timer.key.split(":")[0]!);
  const question = round && round.round_id === data.round && data.n !== undefined ? await roundQuestion(ctx, round, data.n) : null;
  if (!round || !question?.revealed || !data.lines) return;
  await showReveal(ctx, core, round, question, JSON.parse(question.snap) as Asked, data.lines, data.hinted === true, data.again ?? POST_TRIES);
}

/** Points for a question's answers not yet counted (all at the reveal, or one late in-time click), with streaks. */
async function award(ctx: Ctx, core: TriviaCore, round: Round, question: RoundQuestion, asked: Asked, user?: string): Promise<void> {
  const rows = (await ctx.sql.query<{ user_id: string; name: string; correct: number; at: number }>(
    "select user_id, name, correct, at from trivia_answers where guild_id = ? and channel_id = ? and n = ? and awarded = 0", round.guild_id, round.channel_id, question.n))
    .filter(row => user === undefined || row.user_id === user);
  if (!rows.length) return;
  const before = new Map((await ctx.sql.query<{ user_id: string; streak: number }>(
    "select user_id, streak from trivia_answers where guild_id = ? and channel_id = ? and n = ? and correct = 1", round.guild_id, round.channel_id, question.n - 1)).map(row => [row.user_id, row.streak]));
  const scored = rows.map(row => {
    const streak = row.correct ? (before.get(row.user_id) ?? 0) + 1 : 0;
    const hinted = round.hinted_at > 0 && row.at >= round.hinted_at && round.n === question.n;
    const points = row.correct ? pointsFor(asked.d, asked.typed, row.at - question.asked_at, question.time_ms, hinted, streak) : 0;
    return { ...row, streak, points };
  });
  // One statement for every answer: json_each turns the array into rows.
  await ctx.sql.exec(
    `update trivia_answers set awarded = 1, points = json_extract(j.value, '$.points'), streak = json_extract(j.value, '$.streak')
     from json_each(?) j where trivia_answers.guild_id = ? and trivia_answers.channel_id = ? and trivia_answers.n = ? and trivia_answers.user_id = json_extract(j.value, '$.user')`,
    JSON.stringify(scored.map(row => ({ user: row.user_id, points: row.points, streak: row.streak }))), round.guild_id, round.channel_id, question.n,
  );
  await addPoints(ctx, round.guild_id, await core.timezone(round.guild_id), Date.now(), scored.map(row => ({ user: row.user_id, name: row.name, points: row.points, right: row.correct, answered: 1 })));
}

/** End a round and post its end card in its channel (a timer's end; `trivia stop` answers with the card itself). */
export async function postEnd(ctx: Ctx, core: TriviaCore, round: Round, how: "done" | "quiet" | "away"): Promise<void> {
  const card = await endRound(ctx, core, round, how);
  if (card) await sendEnd(core, round, card, how, 0);
}

/** The end card, posted. Discord saying "slow down" posts it again soon (the `end` timer), not never. */
async function sendEnd(core: TriviaCore, round: Round, card: LayoutMessage, how: "done" | "quiet" | "away", tries: number): Promise<void> {
  const posted = await core.post({ guild: round.guild_id, channel: round.channel_id, purpose: "trivia-round" }, card);
  if (!posted.ok && posted.problem === "busy" && tries < POST_TRIES) {
    await core.timers.set({ guild: round.guild_id, kind: "end", key: round.channel_id, when: POST_AGAIN_MS, data: { round: round.round_id, how, again: tries + 1 } });
  }
}

/** The `end` timer: an end card that was busy, built again from the round's rows and posted. */
export async function endAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { round?: string; how?: "done" | "quiet" | "away"; again?: number };
  const round = await getRound(ctx, timer.guild, timer.key);
  if (!round || round.round_id !== data.round || round.state !== "done" || !data.how) return;
  await sendEnd(core, round, await endCardOf(ctx, core, round, await roundResults(ctx, round), data.how), data.how, data.again ?? POST_TRIES);
}

/** A round's players, best first: points, right answers, best streak, time. */
async function roundResults(ctx: Ctx, round: Round): Promise<Result[]> {
  return ctx.sql.query<Result>(
    `select a.user_id, max(a.name) as name, sum(a.points) as points, sum(a.correct) as correct, max(a.streak) as streak,
       sum(case when a.correct = 1 then a.at - q.asked_at else 0 end) as time
     from trivia_answers a join trivia_round_questions q on q.guild_id = a.guild_id and q.channel_id = a.channel_id and q.n = a.n
     where a.guild_id = ? and a.channel_id = ? group by a.user_id order by points desc, correct desc, time asc, a.user_id`,
    round.guild_id, round.channel_id,
  );
}

async function endCardOf(ctx: Ctx, core: TriviaCore, round: Round, results: readonly Result[], how: "done" | "quiet" | "away" | "stopped", by?: string): Promise<LayoutMessage> {
  const asked = await ctx.sql.query<{ n: number; qkey: string; snap: string }>("select n, qkey, snap from trivia_round_questions where guild_id = ? and channel_id = ? and n <= ? order by n", round.guild_id, round.channel_id, round.n);
  return endCard(round, results, asked.map(row => ({ n: row.n, key: row.qkey, q: (JSON.parse(row.snap) as Asked).q })), how, namesOf(core), by);
}

/**
 * The end of a round: rounds, wins and best streaks counted, `trivia:points` emitted for each scorer (economy turns
 * them into coins, collecting into pulls), and the end card. Null when it had ended already.
 */
export async function endRound(ctx: Ctx, core: TriviaCore, round: Round, how: "done" | "quiet" | "away" | "stopped", by?: string): Promise<LayoutMessage | null> {
  if (round.state === "done") return null;
  await setRound(ctx, round, { state: "done", due_at: 0 });
  const results = await roundResults(ctx, round);
  const winner = results.length >= 2 && results[0]!.points > 0 ? results[0]!.user_id : null;
  if (results.length) {
    await ctx.sql.exec(
      `insert into trivia_scores (guild_id, user_id, name, rounds, wins, best_streak)
       select ?, json_extract(value, '$.user'), json_extract(value, '$.name'), 1, json_extract(value, '$.won'), json_extract(value, '$.streak') from json_each(?) where true
       on conflict (guild_id, user_id) do update set rounds = rounds + 1, wins = wins + excluded.wins, best_streak = max(best_streak, excluded.best_streak)`,
      round.guild_id, JSON.stringify(results.map(result => ({ user: result.user_id, name: result.name, won: result.user_id === winner ? 1 : 0, streak: result.streak }))),
    );
  }
  await payOut(core, round, results);
  return endCardOf(ctx, core, round, results, how, by);
}

/** Calls kept for what comes after a round's points go out (its end card, the sweep's next rounds). */
const PAY_KEEPS = 150;

/**
 * `trivia:points` for each scorer (economy turns them into coins). Short of calls for this event, it stops and the `pay`
 * timer carries who is still unpaid (`only`: those). It carries people, not a place in the list: a late answer can move
 * the ranking while it waits.
 */
async function payOut(core: TriviaCore, round: Round, results: readonly Result[], only?: ReadonlySet<string>): Promise<void> {
  const owed = (result: Result) => result.points > 0 && (!only || only.has(result.user_id));
  for (const [index, result] of results.entries()) {
    if (!owed(result)) continue;
    if (core.callsLeft() < PAY_KEEPS) {
      const unpaid = results.slice(index).filter(owed).map(left => left.user_id);
      return void (await core.timers.set({ guild: round.guild_id, kind: "pay", key: round.channel_id, when: 1_000, data: { round: round.round_id, users: unpaid } }));
    }
    await core.emit("trivia:points", { guild: round.guild_id, user: result.user_id, name: result.name, points: result.points, reason: "round", players: results.length, rank: index + 1 });
  }
}

/** The `pay` timer: a round's points that didn't all go out in its last event, to the people still unpaid. */
export async function payAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { round?: string; users?: string[] };
  const round = await getRound(ctx, timer.guild, timer.key);
  if (!round || round.round_id !== data.round || round.state !== "done") return;
  await payOut(core, round, await roundResults(ctx, round), new Set(data.users ?? []));
}

/** `trivia stop`: whoever started the round, staff or the owner end it now. */
export async function stopRound(ctx: Ctx, core: TriviaCore, guild: string, channel: string, user: { id: string; name: string }): Promise<LayoutMessage | string> {
  const round = await getRound(ctx, guild, channel);
  if (!round || round.state === "done") return COPY.noRound;
  if (!(await canStop(core, round, user.id))) return COPY.onlyStarter(escapeMarkdown(round.starter_name), round.total);
  return (await endRound(ctx, core, round, "stopped", user.name)) ?? COPY.noRound;
}

/** The round in a channel as voice reads it: the open question, or null. */
export async function currentQuestion(ctx: Ctx, guild: string, channel: string) {
  const round = await getRound(ctx, guild, channel);
  if (!round || round.state !== "asking") return null;
  const question = await roundQuestion(ctx, round, round.n);
  if (!question) return null;
  const asked = JSON.parse(question.snap) as Asked;
  return { number: round.n, of: round.total, text: asked.q, choices: asked.typed ? null : asked.options, endsAt: question.closes_at };
}

/** The round's scores in a channel, best first (voice reads them). */
export async function roundScores(ctx: Ctx, guild: string, channel: string): Promise<Array<{ name: string; points: number }>> {
  return ctx.sql.query("select max(name) as name, sum(points) as points from trivia_answers where guild_id = ? and channel_id = ? group by user_id order by points desc", guild, channel);
}
