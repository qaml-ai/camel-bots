// The daily question and the weekly results. Both are core timers set by settingsChanged (the channel, the hour, the
// time zone): each run sets its next one first, then checks it is the chosen local hour (a time zone may have changed
// under it), then posts. Answers are private, one try each, with a streak counted by day number.
import type { Ctx, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, escapeMarkdown, isBusy, localDate, nextRepeat, timestamp, userMention, zonedParts, type Timer } from "../core/index.ts";
import { AI_BUSY_TRIES, AI_BUSY_WAIT_MS, AI_CHECKS_A_DAY, AI_NEEDS_MS, DAILY_POINTS, NOTIFY_MAX, POST_AGAIN_MS, POST_TRIES, TRIVIA_CHAMPION } from "./config.ts";
import { COPY, DIFFICULTY_NAMES } from "./copy.ts";
import { aiTrouble, judgeGuesses, writeQuestions } from "./ai.ts";
import { codeMatches, normalize } from "./judge.ts";
import { addQuestions, markSeen, pickQuestions, toAsk, topicKey, unseenCount, type Asked, type Pool, type Question } from "./questions.ts";
import type { TriviaCore, TriviaSettings } from "./settings.ts";
import { addPoints, addUsage, periodsAt, usageToday } from "./store.ts";

type Day = { day: number; date: string; snap: string; channel_id: string; message_id: string; closes_at: number };

/** The latest daily question posted (today's, once it is posted), or null. */
async function latestDay(ctx: Ctx, guild: string): Promise<Day | null> {
  const [day] = await ctx.sql.query<Day>("select day, date, snap, channel_id, message_id, closes_at from trivia_daily where guild_id = ? order by day desc limit 1", guild);
  return day ?? null;
}

/** The next daily question's time after `after`, in the server's zone. */
export const nextDaily = (after: number, zone: string, hour: string) => nextRepeat({ kind: "daily", time: `${hour.padStart(2, "0")}:00` }, after, zone);
/** The weekly results: Mondays, a minute before the daily question. */
const nextWeekly = (after: number, zone: string, hour: string) => nextRepeat({ kind: "weekly", time: `${hour.padStart(2, "0")}:00`, days: [1] }, after + 60_000, zone) - 60_000;

/** Arm (or move, or stop) the daily and weekly timers for the server's settings: settingsChanged calls it. */
export async function armDaily(core: TriviaCore, guild: string): Promise<void> {
  const settings = await core.settings(guild);
  const zone = await core.timezone(guild);
  const now = Date.now();
  if (!settings.dailyChannel) {
    await core.timers.cancel({ guild, kind: "daily", key: "" });
    await core.timers.cancel({ guild, kind: "week", key: "" });
    return;
  }
  await core.timers.set({ guild, kind: "daily", key: "", when: new Date(nextDaily(now, zone, settings.dailyHour)) });
  if (settings.weekly) await core.timers.set({ guild, kind: "week", key: "", when: new Date(nextWeekly(now, zone, settings.dailyHour)) });
  else await core.timers.cancel({ guild, kind: "week", key: "" });
}

/** The daily question's own pool: the bank, the server's own (then the bank), or the AI cache on its topic (then the bank). */
async function pickDaily(ctx: Ctx, guild: string, settings: TriviaSettings): Promise<Question | null> {
  const roll = Math.random();
  const difficulty = settings.difficulty !== "mixed" ? settings.difficulty : roll < 0.4 ? "easy" : roll < 0.8 ? "medium" : "hard";
  const pools: Pool[] = settings.dailySource === "own" ? [{ from: "own" }] : settings.dailySource === "topic" && settings.dailyTopic ? [{ from: "ai", topic: settings.dailyTopic, language: settings.language }] : [];
  for (const pool of pools) {
    const [question] = (await pickQuestions(ctx, guild, pool, 1, difficulty, { unseenOnly: true })).questions;
    if (question) return question;
  }
  return (await pickQuestions(ctx, guild, { from: "bank", category: "mixed" }, 1, difficulty)).questions[0] ?? null;
}

/** The `daily` timer: close yesterday's question, post today's (with the Notify me list's mentions). */
export async function postDaily(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const guild = timer.guild;
  const settings = await core.settings(guild);
  if (!settings.dailyChannel) return;
  const zone = await core.timezone(guild);
  const next = nextDaily(timer.due + 1_000, zone, settings.dailyHour);
  await core.timers.set({ guild, kind: "daily", key: "", when: new Date(next) });
  if (zonedParts(timer.due, zone).hour !== Number(settings.dailyHour)) return;
  const date = localDate(timer.due, zone);
  const last = await latestDay(ctx, guild);
  if (last?.date === date) return;
  const question = await pickDaily(ctx, guild, settings);
  if (!question) return;
  const day = (last?.day ?? 0) + 1;
  const asked = toAsk(question, false);
  await ctx.sql.exec("insert into trivia_daily (guild_id, day, date, qkey, snap, channel_id, posted_at, closes_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
    guild, day, date, question.key, JSON.stringify(asked), settings.dailyChannel, timer.due, next);
  await markSeen(ctx, guild, [question.key], timer.due);
  if (last?.message_id) await closeDay(ctx, core, guild, last, 0);
  await sendDaily(ctx, core, guild, { day, snap: JSON.stringify(asked), channel_id: settings.dailyChannel, closes_at: next }, 0);
  // Questions from AI are written a day ahead, never at post time.
  if (settings.dailySource === "topic" && settings.dailyTopic && (await unseenCount(ctx, guild, { from: "ai", topic: settings.dailyTopic, language: settings.language })) < 3) {
    await core.timers.set({ guild, kind: "gen", key: "daily", when: 2_000 });
  }
}

/** A past day's card edited into "Yesterday's question" with how many got it. A busy edit is tried again soon (the `dclose` timer). */
async function closeDay(ctx: Ctx, core: TriviaCore, guild: string, day: Day, tries: number): Promise<void> {
  const [tally] = await ctx.sql.query<{ total: number; correct: number }>("select count(*) as total, coalesce(sum(correct), 0) as correct from trivia_daily_answers where guild_id = ? and day = ?", guild, day.day);
  try {
    await ctx.discord.edit(day.message_id, yesterdayCard(day, tally?.correct ?? 0, tally?.total ?? 0), day.channel_id);
  } catch (error) {
    core.log(`couldn't close day ${day.day}: ${errorText(error)}`);
    if (isBusy(error) && tries < POST_TRIES) await core.timers.set({ guild, kind: "dclose", key: String(day.day), when: POST_AGAIN_MS, data: { again: tries + 1 } });
  }
}

/** The `dclose` timer: a day's card that could not be closed because Discord said "slow down", closed now. */
export async function closeDayAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const [day] = await ctx.sql.query<Day>("select day, date, snap, channel_id, message_id, closes_at from trivia_daily where guild_id = ? and day = ?", timer.guild, Number(timer.key));
  if (day?.message_id) await closeDay(ctx, core, timer.guild, day, ((timer.data ?? {}) as { again?: number }).again ?? POST_TRIES);
}

/**
 * Post a day's card (with the Notify me list's mentions) and note its message. Discord saying "slow down" posts the same
 * card again soon (the `dpost` timer): the day's row is already written, and without a message it would stay unposted.
 */
async function sendDaily(ctx: Ctx, core: TriviaCore, guild: string, row: { day: number; snap: string; channel_id: string; closes_at: number }, tries: number): Promise<void> {
  const notify = await ctx.sql.query<{ user_id: string }>("select user_id from trivia_scores where guild_id = ? and notify = 1 order by user_id limit ?", guild, NOTIFY_MAX);
  const posted = await core.post({ guild, channel: row.channel_id, purpose: "trivia-daily" }, dailyCard(row.day, JSON.parse(row.snap) as Asked, row.closes_at, notify.map(entry => userMention(entry.user_id))));
  if (posted.ok) return void (await ctx.sql.exec("update trivia_daily set message_id = ? where guild_id = ? and day = ?", posted.id, guild, row.day));
  if (posted.problem === "busy" && tries < POST_TRIES) await core.timers.set({ guild, kind: "dpost", key: "", when: POST_AGAIN_MS, data: { day: row.day, again: tries + 1 } });
}

/** The `dpost` timer: today's question, not posted yet because Discord said "slow down", posted now (while it is still open). */
export async function postDailyAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { day?: number; again?: number };
  const [row] = await ctx.sql.query<Day & { message_id: string }>("select day, date, snap, channel_id, message_id, closes_at from trivia_daily where guild_id = ? and day = ?", timer.guild, data.day ?? 0);
  if (!row || row.message_id || row.closes_at < Date.now() || (await latestDay(ctx, timer.guild))?.day !== row.day) return;
  await sendDaily(ctx, core, timer.guild, row, data.again ?? POST_TRIES);
}

function dailyCard(day: number, asked: Asked, closesAt: number, mentions: string[]): LayoutMessage {
  const answer: Row = asked.typed
    ? { type: "row", components: [{ type: "button", customId: `trivia:dt:${day}`, label: COPY.dailyAnswerButton, style: "primary", modal: "trivia-daily" }] }
    : { type: "row", components: asked.options.map((option, index) => ({ type: "button" as const, customId: `trivia:d:${day}:${index}`, label: option.slice(0, 80), style: "secondary" as const })) };
  const notify: Row = { type: "row", components: [{ type: "button", customId: "trivia:notify", label: COPY.notifyButton, emoji: "🔔", style: "secondary" }] };
  const layout = card({ title: COPY.dailyTitle, text: [COPY.dayHead(day, escapeMarkdown(asked.cat), DIFFICULTY_NAMES[asked.d]), `### ${escapeMarkdown(asked.q)}`], rows: [answer] });
  const box = layout.layout[0]!;
  if (box.type === "container") {
    box.components.push({ type: "text", content: COPY.dailyFoot(timestamp(closesAt)) }, notify);
    if (mentions.length) box.components.push({ type: "text", content: COPY.notifyLine(mentions.join(" ")) });
  }
  return layout;
}

function yesterdayCard(day: Day, correct: number, total: number): LayoutMessage {
  const asked = JSON.parse(day.snap) as Asked;
  return card({
    title: COPY.yesterdayTitle, color: COLORS.muted,
    text: [COPY.dayHead(day.day, escapeMarkdown(asked.cat)), `### ${escapeMarkdown(asked.q)}`, COPY.yesterdayAnswer(escapeMarkdown(asked.a), correct, total), asked.why ? COPY.why(escapeMarkdown(asked.why)) : ""],
  });
}

/** An answer to the daily question (a button's option, or the form's typed text): one try, private, with a streak. */
export async function answerDaily(ctx: Ctx, core: TriviaCore, guild: string, user: { id: string; name: string }, day: number, pick: { option?: number; typed?: string }, at: number): Promise<string> {
  const today = await latestDay(ctx, guild);
  if (!today || today.day !== day) return COPY.dailyClosed(channelMention(today?.channel_id ?? ""));
  const asked = JSON.parse(today.snap) as Asked;
  const [done] = await ctx.sql.query<{ correct: number }>("select correct from trivia_daily_answers where guild_id = ? and day = ? and user_id = ?", guild, day, user.id);
  if (done) return COPY.dailyDone(timestamp(today.closes_at));
  const right = pick.option !== undefined ? pick.option === asked.right : await typedRight(ctx, core, guild, asked, pick.typed ?? "");
  // The AI was busy: nothing is recorded, so the one try (and the streak) is still theirs.
  if (right === "busy") return COPY.dailyBusy;
  if (right === "down") return COPY.dailyDown;
  await ctx.sql.exec("insert into trivia_daily_answers (guild_id, day, user_id, correct, at) values (?, ?, ?, ?, ?)", guild, day, user.id, right ? 1 : 0, at);
  const [me] = await ctx.sql.query<{ daily_streak: number; daily_last: number }>("select daily_streak, daily_last from trivia_scores where guild_id = ? and user_id = ?", guild, user.id);
  const before = me && me.daily_last === day - 1 ? me.daily_streak : 0;
  const streak = right ? before + 1 : 0;
  const points = right ? Math.min(DAILY_POINTS.most, DAILY_POINTS.base + DAILY_POINTS.perDay * (streak - 1)) : 0;
  await addPoints(ctx, guild, await core.timezone(guild), at, [{ user: user.id, name: user.name, points, right: right ? 1 : 0, answered: 1 }]);
  await ctx.sql.exec("update trivia_scores set daily_streak = ?, daily_best = max(daily_best, ?), daily_last = ? where guild_id = ? and user_id = ?",
    streak, streak, right ? day : me?.daily_last ?? 0, guild, user.id);
  if (right) await core.emit("trivia:points", { guild, user: user.id, name: user.name, points, reason: "daily", players: 1, rank: 1 });
  const answer = escapeMarkdown(asked.a);
  if (!right) return before >= 2 ? COPY.dailyWrongStreak(answer, before) : COPY.dailyWrong(answer);
  const [tally] = await ctx.sql.query<{ total: number; correct: number }>("select count(*) as total, coalesce(sum(correct), 0) as correct from trivia_daily_answers where guild_id = ? and day = ?", guild, day);
  return COPY.dailyRight(answer, streak, points, tally?.correct ?? 1, tally?.total ?? 1);
}

/** A typed daily answer: code first, then one ctx.decide call (unless AI checks are off for the day); "busy" or "down" when the AI could not be asked. */
async function typedRight(ctx: Ctx, core: TriviaCore, guild: string, asked: Asked, text: string): Promise<boolean | "busy" | "down"> {
  if (codeMatches(text, [asked.a, ...asked.also], asked.wrong)) return true;
  if (!normalize(text)) return false;
  const today = localDate(Date.now(), await core.timezone(guild));
  if ((await usageToday(ctx, guild, today)).ai_checks >= AI_CHECKS_A_DAY) return false;
  try {
    const [right] = await judgeGuesses(ctx, [{ question: asked.q, answer: asked.a, also: asked.also, guess: text.slice(0, 100) }], (await core.settings(guild)).language);
    await addUsage(ctx, guild, today, 0, 1);
    return right === true;
  } catch (error) {
    const trouble = aiTrouble(error);
    return trouble === "budget" ? false : trouble;
  }
}

/** 🔔 Notify me: on or off, 40 people at most. */
export async function toggleNotify(ctx: Ctx, guild: string, user: { id: string; name: string }): Promise<string> {
  const [me] = await ctx.sql.query<{ notify: number }>("select notify from trivia_scores where guild_id = ? and user_id = ?", guild, user.id);
  const now = await setNotify(ctx, guild, user, !me?.notify);
  return now === "off" ? COPY.notifyOff : now === "full" ? COPY.notifyFull(NOTIFY_MAX) : COPY.notifyOn;
}

/**
 * Mentions for the daily question, on or off for one person (the page's switch: the state they want). On is refused
 * past NOTIFY_MAX ("full"), unless they are on the list already.
 */
export async function setNotify(ctx: Ctx, guild: string, user: { id: string; name: string }, on: boolean): Promise<"on" | "off" | "full"> {
  const [me] = await ctx.sql.query<{ notify: number }>("select notify from trivia_scores where guild_id = ? and user_id = ?", guild, user.id);
  if (!on) {
    if (me?.notify) await ctx.sql.exec("update trivia_scores set notify = 0 where guild_id = ? and user_id = ?", guild, user.id);
    return "off";
  }
  if (me?.notify) return "on";
  const [count] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_scores where guild_id = ? and notify = 1", guild);
  if ((count?.count ?? 0) >= NOTIFY_MAX) return "full";
  await ctx.sql.exec("insert into trivia_scores (guild_id, user_id, name, notify) values (?, ?, ?, 1) on conflict (guild_id, user_id) do update set notify = 1", guild, user.id, user.name);
  return "on";
}

/**
 * After staff change settings (/settings, and the page's Save): the daily and weekly timers follow the channel, the
 * hour and the time zone; a change of where daily questions come from, to a topic, writes a batch on it now. That
 * batch is one of the day's AI rounds (`aiRounds`), so a manager can't spend the bot's AI by saving the topic again
 * and again. With none left today the setting is saved and nothing is written now: the topic's questions are written
 * after the next daily question posts (postDaily), as always. What it did: "written", "used" (none left), or null.
 */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: TriviaCore): Promise<"written" | "used" | null> {
  if (changed.some(key => ["dailyChannel", "dailyHour", "weekly", "core.timezone"].includes(key))) await armDaily(core, guild);
  const settings = await core.settings(guild);
  if (!changed.some(key => key === "dailySource" || key === "dailyTopic") || settings.dailySource !== "topic" || !settings.dailyTopic) return null;
  const today = localDate(Date.now(), await core.timezone(guild));
  if ((await usageToday(ctx, guild, today)).ai_rounds >= settings.aiRounds) return "used";
  await addUsage(ctx, guild, today, 1, 0);
  await core.timers.set({ guild, kind: "gen", key: "daily", when: 1_000 });
  return "written";
}

/** The `week` timer: last week's top 3 in the daily question's channel (and, with TRIVIA_CHAMPION, the role moves). */
export async function postWeekly(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const guild = timer.guild;
  const settings = await core.settings(guild);
  const zone = await core.timezone(guild);
  await core.timers.set({ guild, kind: "week", key: "", when: new Date(nextWeekly(timer.due + 120_000, zone, settings.dailyHour)) });
  if (!settings.weekly || !settings.dailyChannel) return;
  await sendWeekly(ctx, core, guild, periodsAt(timer.due - 86_400_000, zone).week, 0);
}

/** The `wpost` timer: last week's results, not posted yet because Discord said "slow down". */
export async function postWeeklyAgain(ctx: Ctx, core: TriviaCore, timer: Timer): Promise<void> {
  const data = (timer.data ?? {}) as { week?: string; again?: number; champion?: string | null };
  if (data.week) await sendWeekly(ctx, core, timer.guild, data.week, data.again ?? POST_TRIES, data.champion ?? null);
}

/** A week's top 3 in the daily question's channel, once: the week is marked posted after the post, and a busy one is tried again. */
async function sendWeekly(ctx: Ctx, core: TriviaCore, guild: string, week: string, tries: number, held: string | null = null): Promise<void> {
  const settings = await core.settings(guild);
  if (!settings.weekly || !settings.dailyChannel) return;
  const [done] = await ctx.sql.query<{ posted: number }>("select posted from trivia_weeks where guild_id = ? and period = ?", guild, week);
  if (done?.posted) return;
  const top = await ctx.sql.query<{ user_id: string; points: number }>("select user_id, points from trivia_periods where guild_id = ? and period = ? and points > 0 order by points desc, user_id limit 3", guild, week);
  const [count] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_periods where guild_id = ? and period = ? and points > 0", guild, week);
  const winner = top[0]?.user_id ?? "";
  const noteWeek = () => ctx.sql.exec("insert into trivia_weeks (guild_id, period, posted, winner_id) values (?, ?, 1, ?) on conflict (guild_id, period) do update set posted = 1, winner_id = excluded.winner_id", guild, week, winner);
  if (!top.length) return void (await noteWeek());
  // The role moves on the first try only; a retry says what the first one did (`held`).
  const champion = tries > 0 ? held : TRIVIA_CHAMPION && settings.championRole ? await moveChampionRole(ctx, core, guild, settings.championRole, week, winner) : null;
  const medals = ["🥇", "🥈", "🥉"];
  const posted = await core.post({ guild, channel: settings.dailyChannel, purpose: "trivia-weekly" }, card({
    title: COPY.weeklyTitle,
    text: [top.map((row, index) => COPY.weeklyLine(medals[index]!, userMention(row.user_id), row.points)).join("\n"), champion ? COPY.weeklyChampion(userMention(winner), champion) : "", COPY.weeklyFoot(count?.count ?? top.length)],
  }));
  if (!posted.ok && posted.problem === "busy" && tries < POST_TRIES) return void (await core.timers.set({ guild, kind: "wpost", key: "", when: POST_AGAIN_MS, data: { week, again: tries + 1, champion } }));
  await noteWeek();
}

/** The champion role from last week's holder to the new winner: the role's name (for the post), or null when refused. */
async function moveChampionRole(ctx: Ctx, core: TriviaCore, guild: string, role: string, week: string, winner: string): Promise<string | null> {
  const [before] = await ctx.sql.query<{ winner_id: string }>("select winner_id from trivia_weeks where guild_id = ? and period < ? and winner_id <> '' order by period desc limit 1", guild, week);
  const name = (await ctx.discord.listRoles(guild).catch(() => [])).find(found => found.id === role)?.name ?? "the champion role";
  try {
    if (before && before.winner_id !== winner) await ctx.discord.removeRole(guild, before.winner_id, role, { reason: "Trivia: last week's champion" });
    await ctx.discord.addRole(guild, winner, role, { reason: "Trivia: this week's champion" });
    return `the ${escapeMarkdown(name)} role`;
  } catch (error) {
    core.log(`couldn't move the champion role: ${errorText(error)}`);
    await core.problem(guild, "trivia-champion", COPY.championRefused(`<@&${role}>`));
    return null;
  }
}

/** The `gen` timer for the daily question: a batch on the daily topic, a day ahead. */
export async function writeDaily(ctx: Ctx, core: TriviaCore, guild: string, tried = 0): Promise<void> {
  const settings = await core.settings(guild);
  if (settings.dailySource !== "topic" || !settings.dailyTopic) return;
  if (core.timeLeft() < AI_NEEDS_MS) return void (await core.timers.set({ guild, kind: "gen", key: "daily", when: 1_000 }));
  const topic = topicKey(settings.dailyTopic);
  try {
    const known = new Set((await ctx.sql.query<{ question: string }>("select question from trivia_questions where guild_id = '' and topic = ?", topic)).map(row => normalize(row.question)));
    const written = await writeQuestions(ctx, settings.dailyTopic, settings.language, known, { e: 3, m: 3, h: 1 });
    await addQuestions(ctx, "", written.map(item => ({ ...item, source: "ai" as const, topic, language: settings.language, by: "ai" })), Date.now());
  } catch (error) {
    core.log(`couldn't write daily questions about "${settings.dailyTopic}": ${errorText(error)}`);
    // Busy: the same batch again in a few seconds, twice at most. A day's question isn't needed until tomorrow.
    if (aiTrouble(error) === "busy" && tried < AI_BUSY_TRIES) await core.timers.set({ guild, kind: "gen", key: "daily", when: AI_BUSY_WAIT_MS, data: { round: "", again: tried + 1 } });
  }
}
