// Trivia: rounds with buttons or typed answers (judged fairly, AI for loose answers), a checked built-in bank, AI
// questions on any topic, the server's own questions, a daily question with streaks, weekly and all-time leaderboards.
// Points go out on the bus as `trivia:points` (economy turns them into coins). README.md says what to change where.
import type { Command, Modal } from "camel-bots";
import { channelMention, defineModule, localDate, privately, timestamp } from "../core/index.ts";
import { AI_CACHE_MAX, STUCK_MS, SWEEP_KEEPS, TRIVIA_CHAMPION } from "./config.ts";
import { COPY } from "./copy.ts";
import { boardCard, statsCard, type Which } from "./boards.ts";
import { answerDaily, closeDayAgain, nextDaily, postDaily, postDailyAgain, postWeekly, postWeeklyAgain, settingsChanged, toggleNotify, writeDaily } from "./daily.ts";
import { dashboardUi } from "./dashboard.ts";
import {
  askNext, close, currentQuestion, endAgain, getRound, hint, lobbyAgain, payAgain, postEnd, roundScores, settle, showAgain, startRound, stopRound, submitGuess, typedMessage, typedQuestion, writeForRound, pick, type Step,
} from "./rounds.ts";
import { SETTINGS } from "./settings.ts";
import { pointsCommand, questionsCard, questionsClick, report, resetAll } from "./staff.ts";
import { MIGRATIONS, periodsAt, usageToday } from "./store.ts";
import { CATEGORIES } from "./bank.ts";

const CATEGORY_CHOICES = [{ name: "Mixed", value: "mixed" }, ...Object.entries(CATEGORIES).map(([value, name]) => ({ name, value })), { name: "Our questions", value: "own" }];

const COMMANDS: Command[] = [
  {
    name: "play", group: "trivia", description: "Start a trivia round here",
    options: [
      { name: "category", description: "A category (Mixed if empty)", type: "string", choices: CATEGORY_CHOICES },
      { name: "topic", description: "Or any topic, written by AI", type: "string" },
      { name: "questions", description: `How many (${SETTINGS.questions.min} to ${SETTINGS.questions.max})`, type: "integer" },
      { name: "mode", description: "Buttons or typed", type: "string", choices: [{ name: "Buttons", value: "buttons" }, { name: "Typed", value: "typed" }] },
    ],
  },
  { name: "stop", group: "trivia", description: "Stop the round here" },
  { name: "scores", group: "trivia", description: "The trivia leaderboard" },
  { name: "questions", group: "trivia", description: "Add, import or remove questions", requires: ["manageServer"], ephemeral: true },
  {
    name: "points", group: "trivia", description: "Give, take or reset trivia points", requires: ["manageServer"], ephemeral: true,
    options: [
      { name: "action", description: "What to do", type: "string", required: true, choices: [{ name: "Give", value: "give" }, { name: "Take", value: "take" }, { name: "Reset", value: "reset" }] },
      { name: "member", description: "Who (empty with Reset: everyone)", type: "user" },
      { name: "amount", description: "How many points", type: "integer" },
    ],
  },
];

const MODALS: Record<string, Modal> = {
  "trivia-add": {
    title: "Add a trivia question",
    fields: [
      { id: "question", label: "Question", style: "paragraph", max: 300 },
      { id: "answer", label: "Right answer", style: "short", max: 80 },
      { id: "also", label: "Other right answers", style: "short", max: 200, required: false, description: "Split them with commas. Used when people type answers." },
      { id: "wrong", label: "Wrong options", style: "paragraph", max: 300, required: false, description: "Three, one a line, for buttons. Leave empty to only ask it typed." },
      { id: "category", label: "Category", style: "short", max: 40, required: false, placeholder: "Like Server history" },
    ],
  },
  "trivia-import": {
    title: "Import trivia questions",
    fields: [
      { type: "text", content: "One question a line. Question, right answer, then three wrong options and a category if you like. Split them with | or tabs, or use a .csv file. Put other right answers after the answer with ; between them." },
      { type: "file", id: "file", label: "Your file", fileTypes: [".txt", ".csv"], max: 1 },
    ],
  },
  "trivia-daily": { title: "Question of the day", fields: [{ id: "answer", label: "Your answer", style: "short", max: 100 }] },
};

export default defineModule({
  id: "trivia",
  title: "Trivia",
  description: "Trivia rounds, a daily question and leaderboards.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // staff: `trivia stop` lets the server's staff roles stop any round. timezone: the daily question and the week.
  staff: true,
  timezone: true,
  // `history`: `trivia play` checks the bot is added to the channel and can see it (a one-message read, a refusal
  // remembered 10 minutes) before a round begins.
  // `roles` only for the weekly champion role, which is off (TRIVIA_CHAMPION in config.ts).
  manifest: { history: true, ...(TRIVIA_CHAMPION ? { roles: true } : {}), commands: COMMANDS, modals: MODALS },
  // The dashboard page's reads and actions (dashboard.ts; the page is ui/trivia.tsx). Members read the leaderboard, their
  // own stats and the rounds in channels they can see; the rest needs Manage Server. Reading the caller's own
  // permissions needs no `roles` (core 6).
  ui: dashboardUi,

  // Every message: one query (is a typed question open in this channel?). Only typed guesses cost more.
  async message(event, ctx, core) {
    if (!event.guild || event.message.fromBot || event.message.forOtherBot) return;
    const live = await typedQuestion(ctx, event.guild, event.channel);
    if (!live) return;
    const blank = !event.message.content && !event.message.attachments?.length && !event.message.embeds?.length && !event.message.stickers?.length;
    return typedMessage(ctx, core, live, { ...event.message, blank }, event.user, event.at);
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (event.name === "play") {
      const options = { category: event.options.category as string | undefined, topic: event.options.topic as string | undefined, questions: event.options.questions as number | undefined, mode: event.options.mode as string | undefined };
      return startRound(ctx, core, { guild, channel: event.channel, user: event.user, at: event.at }, options);
    }
    if (!guild) return ctx.reply(privately(COPY.inServers));
    if (event.name === "stop") {
      const stopped = await stopRound(ctx, core, guild, event.channel, event.user);
      return ctx.reply(typeof stopped === "string" ? privately(stopped) : stopped);
    }
    if (event.name === "scores") return ctx.reply(await boardCard(ctx, core, guild, "w", 0));
    if (event.name === "questions") return ctx.reply(await questionsCard(ctx, guild, 0));
    if (event.name === "points") return pointsCommand(event, ctx, core, guild);
  },

  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    const [, kind = "", first = "", second = ""] = event.customId.split(":");
    const say = (text: string) => ctx.reply(privately(text));
    if (kind === "a") return void (await say(await pick(ctx, core, guild, event.channel, event.customId, event.user, event.at, event.interaction.id)));
    if (kind === "again") {
      const round = await getRound(ctx, guild, event.channel);
      const options = round ? { category: round.topic ? undefined : round.category, topic: round.topic || undefined, questions: round.want, mode: round.mode } : {};
      return startRound(ctx, core, { guild, channel: event.channel, user: event.user, at: event.at }, options);
    }
    if (kind === "board") return void (await ctx.reply(await boardCard(ctx, core, guild, "w", 0, true)));
    if (kind === "top" && event.message) return void (await ctx.discord.edit(event.message.id, await boardCard(ctx, core, guild, first as Which, Number(second) || 0)));
    if (kind === "me") return void (await ctx.reply(await statsCard(ctx, core, guild, event.user.id)));
    if (kind === "report") return void (await say(await report(ctx, core, guild, event.user.id, event.values?.[0] ?? "", event.at)));
    if (kind === "d") return void (await say(await answerDaily(ctx, core, guild, event.user, Number(first), { option: Number(second) }, event.at)));
    if (kind === "dt" && event.modal) return void (await say(await answerDaily(ctx, core, guild, event.user, Number(first), { typed: event.fields?.answer ?? "" }, event.at)));
    if (kind === "notify") return void (await say(await toggleNotify(ctx, guild, event.user)));
    if (kind === "q") return questionsClick(event, ctx, guild);
    if (kind === "reset-all") return resetAll(event, ctx, guild);
  },

  async timer(timer, ctx, core) {
    const step = (timer.data ?? {}) as unknown as Step;
    if (timer.kind === "daily") return postDaily(ctx, core, timer);
    if (timer.kind === "week") return postWeekly(ctx, core, timer);
    if (timer.kind === "dpost") return postDailyAgain(ctx, core, timer);
    if (timer.kind === "dclose") return closeDayAgain(ctx, core, timer);
    if (timer.kind === "wpost") return postWeeklyAgain(ctx, core, timer);
    if (timer.kind === "show") return showAgain(ctx, core, timer);
    if (timer.kind === "end") return endAgain(ctx, core, timer);
    if (timer.kind === "pay") return payAgain(ctx, core, timer);
    if (timer.kind === "lobby") return lobbyAgain(ctx, core, timer);
    if (timer.kind === "gen") return timer.key === "daily" ? writeDaily(ctx, core, timer.guild, step.again ?? 0) : writeForRound(ctx, core, timer.guild, timer.key, step);
    if (timer.kind === "ask") return askNext(ctx, core, timer.guild, timer.key, step);
    if (timer.kind === "hint") return hint(ctx, core, timer.guild, timer.key, step);
    if (timer.kind === "settle") return settle(ctx, core, timer.guild, timer.key, step);
    if (timer.kind === "close") return close(ctx, core, timer.guild, timer.key, step);
  },

  on: {
    // Voice: something said in a call while a typed round runs in its channel's chat counts as a typed guess.
    "trivia:guess": async (data, ctx, core) => {
      const live = await typedQuestion(ctx, data.guild, data.channel);
      return live ? submitGuess(ctx, core, live, { id: `voice:${data.at}:${data.user}`, user: data.user, name: data.name, text: data.text, at: data.at }) : false;
    },
  },

  // What voice reads (core.module("trivia")): the open question and the round's scores in a channel.
  api: ctx => ({
    currentQuestion: (guild, channel) => currentQuestion(ctx, guild, channel),
    roundScores: (guild, channel) => roundScores(ctx, guild, channel),
  }),

  // The timers follow the daily settings; a new daily topic is written now, as one of the day's AI rounds (daily.ts).
  // The page's settings method calls the same function.
  settingsChanged,

  hidden: () => (TRIVIA_CHAMPION ? [] : ["championRole"]),

  // Recheck on "I can't read messages": typed rounds may start typed again.
  async recheck(guild, purpose, ctx) {
    if (purpose === "message-content") await ctx.kv.delete(`trivia:blank:${guild}`);
  },

  async panelText(guild, ctx, core) {
    const settings = await core.settings(guild);
    const zone = await core.timezone(guild);
    const [own] = await ctx.sql.query<{ count: number; benched: number }>(
      "select count(*) as count, coalesce(sum(exists (select 1 from trivia_benched b where b.guild_id = q.guild_id and b.qkey = 'q:' || q.id and b.state = 'benched')), 0) as benched from trivia_questions q where q.guild_id = ? and q.source = 'own'", guild);
    const used = (await usageToday(ctx, guild, localDate(Date.now(), zone))).ai_rounds;
    return [
      settings.dailyChannel ? COPY.panelDaily(channelMention(settings.dailyChannel), settings.dailyHour.padStart(2, "0"), zone, timestamp(nextDaily(Date.now(), zone, settings.dailyHour))) : COPY.panelDailyOff,
      COPY.panelOwn(own?.count ?? 0, own?.benched ?? 0, core.command("questions")),
      COPY.panelAi(used, settings.aiRounds),
    ].join("\n");
  },

  // Hourly: end rounds the bot left stuck, delete leftover guesses (people's messages), and old rows.
  async sweep(sweep, ctx, core) {
    const stuck = await ctx.sql.query("select * from trivia_rounds where state <> 'done' and due_at < ? order by due_at limit 20", sweep.at - STUCK_MS);
    // Each ending costs an end card and a points event a scorer: with calls running short, the rest wait for the next hour.
    for (const round of stuck) {
      if (core.callsLeft() < SWEEP_KEEPS) break;
      await postEnd(ctx, core, round as never, "away");
    }
    await ctx.sql.exec("delete from trivia_guesses where at < ?", sweep.at - 3_600_000);
    if (!sweep.daily) return;
    const day = 86_400_000;
    await ctx.sql.exec("delete from trivia_answers where at < ?", sweep.at - 7 * day);
    await ctx.sql.exec("delete from trivia_round_questions where asked_at > 0 and asked_at < ?", sweep.at - 7 * day);
    await ctx.sql.exec("delete from trivia_daily_answers where at < ?", sweep.at - 30 * day);
    await ctx.sql.exec("delete from trivia_daily where posted_at < ?", sweep.at - 30 * day);
    await ctx.sql.exec("delete from trivia_reports where at < ?", sweep.at - 90 * day);
    await ctx.sql.exec("delete from trivia_usage where date < ?", localDate(sweep.at - 7 * day, "UTC"));
    const old = periodsAt(sweep.at - 84 * day, "UTC"), oldMonth = periodsAt(sweep.at - 365 * day, "UTC").month;
    await ctx.sql.exec("delete from trivia_periods where (period like 'w%' and period < ?) or (period like 'm%' and period < ?)", old.week, oldMonth);
    await ctx.sql.exec("delete from trivia_weeks where period < ?", old.week);
    // The bot-wide AI cache keeps its 3,000 most recently used questions.
    await ctx.sql.exec("delete from trivia_questions where guild_id = '' and id not in (select id from trivia_questions where guild_id = '' order by used_at desc limit ?)", AI_CACHE_MAX);
    // What a server has seen or benched of questions that are gone (evicted from the cache, removed by staff) goes too.
    await ctx.sql.exec("delete from trivia_seen where qkey like 'a:%' and cast(substr(qkey, 3) as integer) not in (select id from trivia_questions where guild_id = '')");
    await ctx.sql.exec("delete from trivia_benched where qkey like 'a:%' and cast(substr(qkey, 3) as integer) not in (select id from trivia_questions where guild_id = '')");
    await ctx.sql.exec("delete from trivia_seen where qkey like 'q:%' and not exists (select 1 from trivia_questions q where q.guild_id = trivia_seen.guild_id and q.source = 'own' and 'q:' || q.id = trivia_seen.qkey)");
  },
});
