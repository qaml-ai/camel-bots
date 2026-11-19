// A lively trivia server for the dashboard's tests and pictures (templates/lib/trivia/page.tsx): a few weeks of points
// over 44 players (long names, emoji, a name with a bidi control), a round playing now and some that ended, reported
// and benched questions (built-in, AI-written and the server's own), 42 of the server's own questions, a month of the
// question of the day with Ada on a 6-day streak and today's still open, a week of AI use, and Cy, a member with nothing
// yet. `seed(rig)` is the one function: the tests use it, and so does the scratch run that writes sample-data.json.
// Settings and the own questions go through the page's own methods; the history is written as the module writes it.
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { IDS, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { bank, toAsk } from "../templates/lib/trivia/questions.ts";
import { periodsAt } from "../templates/lib/trivia/store.ts";
import { localDate } from "../templates/lib/core/time.ts";

export const GUILD = IDS.guildA;
export const ZONE = "America/New_York";
export const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000;
/** The server's channels: rounds in each, the daily question in #daily, a staff room members can't open. */
export const CHANNELS = {
  general: IDS.general, night: "200000000000000041", movies: "200000000000000042", staff: "200000000000000043", offTopic: "200000000000000044",
  old: "200000000000000045", daily: "200000000000000046",
} as const;
/** Their names, as a real server has them. */
export const CHANNEL_NAMES: Record<string, string> = {
  [CHANNELS.general]: "general", [CHANNELS.night]: "trivia-night", [CHANNELS.movies]: "movies", [CHANNELS.staff]: "staff-room",
  [CHANNELS.offTopic]: "off-topic", [CHANNELS.old]: "game-room", [CHANNELS.daily]: "question-of-the-day",
};

let listed = false;
/**
 * The test server lists only its own few channels, so a settings save naming the seed's (core.checkSettingIn reads
 * listChannels) would be refused as another server's: it lists the seed's text channels too, in every server the rig
 * plays, as a server of the bot's would (/settings' channel pickers read them too). Someone's permissions in one of
 * them (Rounds asks) read as Discord gives them where a channel sets nothing of its own: the server's. A test that
 * needs a channel's own rules sets its answers.
 */
export function serverChannels() {
  if (listed) return;
  listed = true;
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const listChannels = host.listChannels!;
  host.listChannels = async function (this: unknown, ...args: unknown[]) {
    const own = (await listChannels.apply(this, args)) as Array<{ id: string }>;
    const more = Object.entries(CHANNEL_NAMES).filter(([id]) => !own.some(channel => channel.id === id)).map(([id, name], i) => ({
      id, guild: String(args[0] ?? GUILD), name, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: own.length + i, overwrites: [],
    }));
    return [...own, ...more];
  };
  const memberPermissions = host.memberPermissions!, seeded = new Set(Object.keys(CHANNEL_NAMES));
  host.memberPermissions = async function (this: unknown, ...args: unknown[]) {
    return memberPermissions.apply(this, seeded.has(String(args[2])) ? [args[0], args[1], null] : args);
  };
}
/** The people: Ada (the owner, who views the page in the pictures), Bo (a manager), Cy (a member with nothing yet). */
export const ADA = { id: IDS.ada, name: "Ada" }, BO = { id: IDS.bo, name: "Bo" }, CY = { id: IDS.cy, name: "Cy" };
/** A name with a right-to-left override: the page shows it without the control. */
export const SNEAKY = "kai‮gnilrats";
const NAMES = [
  "Mika", "Rowan", "Iris Lin", "Noor", "kai", "Jun Park", "Priya", "Theo", "Lena", "Sam", "✦ starlight ✦", "Zoë", "Mateus", "Hana",
  "QuizGoblinOfTheNorthernServerLol", "Ifeoma", "Tomás", "Wren", "Bao", "Élodie", "Rafa", "Kenji", "Ola", "Dev", "Sofía", "Marek",
  "🍵 matcha", "Yusuf", "Ines", "Luca", "Asha", "Finn", "Grace", "Omar", SNEAKY, "Pip", "Ravi", "Nell", "Arjun", "Bea", "Cass", "Dmitri",
];
/** A player's id: Discord-like, 18 digits, so Discord's default pictures differ. */
export const playerId = (i: number) => `5${String(1_000_000_000_000_000 + i * 7_919_000_000_000).slice(1).padStart(17, "0")}`;
/** The players other than Ada and Bo, best first: [id, name]. */
export const PLAYERS: ReadonlyArray<readonly [string, string]> = NAMES.map((name, i) => [playerId(i + 1), name] as const);

const ok = (run: Run, what: string) => { assert.equal(run.outcome.ok, true, `${what}: ${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`); return run; };

/** What the settings forms open with (`was`): trivia_admin's settings as that person reads them, as the page binds them. */
export async function openedWith(rig: TemplateRig, who: PagePerson = "owner"): Promise<Record<string, unknown>> {
  const run = ok(await rig.pageAs(who, "data", "trivia_admin"), "trivia_admin");
  return (run.outcome.result as { settings: Record<string, unknown> }).settings;
}

/** A settings save as the page sends it from a tab opened just now: the fields, and what the form opened with. */
export async function saveSettings(rig: TemplateRig, args: Record<string, unknown>, who: PagePerson = "owner"): Promise<Run> {
  return rig.pageAs(who, "method", "trivia_settings", { was: await openedWith(rig, who), ...args });
}

/** 42 of the server's own questions, one a line as the import takes them (3 typed only, 2 with other answers). */
export const OWN_QUESTIONS = [
  "What was this server first called?|Cozy Corner|Quiz Café|The Hangout|Night Owls|Server history",
  "Which month is the server's birthday?|March|May|July|October|Server history",
  "Who made the very first trivia round here?|Mika|Rowan|Noor|Theo|Server history",
  "What is the name of our server's mascot?|Biscuit;Biscuit the cat|Mochi|Pudding|Waffles|Server history",
  "Which channel hosts movie night?|#movies|#general|#off-topic|#events|Server history",
  "How many members did we have on our first birthday?|500|250|1000|100|Server history",
  "What color is our server icon?|Orange|Blue|Green|Purple|Server history",
  "Which game did we play for the first community night?|Among Us|Minecraft|Fortnite|Valorant|Server history",
  "Who won the first trivia tournament?|kai|Mika|Priya|Jun Park|Server history",
  "What do we call our weekly game night?|Friday Frenzy|Game Jam|Fun Friday|Night Raid|Server history",
  "What is the capital of Australia?|Canberra|Sydney|Melbourne|Perth|Geography",
  "Which planet has the most moons?|Saturn|Jupiter|Uranus|Neptune|Science",
  "What is the smallest prime number?|2|1|3|0|Maths",
  "How many hearts does an octopus have?|3|1|2|8|Nature",
  "Which element has the symbol K?|Potassium|Krypton|Calcium|Phosphorus|Science",
  "In which year did the first iPhone come out?|2007|2005|2008|2010|Tech",
  "What is the longest river in South America?|Amazon|Paraná|Orinoco|Magdalena|Geography",
  "Which language has the most native speakers?|Mandarin Chinese;Mandarin|Spanish|English|Hindi|Words",
  "What do bees make?|Honey|Milk|Silk|Wax paper|Nature",
  "Which instrument has 88 keys?|Piano|Organ|Accordion|Harp|Music",
  "What is the hardest natural substance?|Diamond|Quartz|Iron|Granite|Science",
  "How many players are on a soccer team on the field?|11|10|12|9|Sports",
  "What is the largest ocean on Earth?|Pacific|Atlantic|Indian|Arctic|Geography",
  "Which fruit is known for keeping the doctor away?|Apple|Banana|Orange|Grape|Food",
  "What is frozen water called?|Ice|Snow|Steam|Frost|Science",
  "Who painted the Mona Lisa?|Leonardo da Vinci|Michelangelo|Raphael|Donatello|Art",
  "What is the tallest animal?|Giraffe|Elephant|Camel|Ostrich|Nature",
  "Which shape has three sides?|Triangle|Square|Pentagon|Circle|Maths",
  "What is the main ingredient in guacamole?|Avocado|Tomato|Lime|Onion|Food",
  "Which country gave the Statue of Liberty to the USA?|France|England|Spain|Italy|History",
  "How many continents are there?|7|5|6|8|Geography",
  "What is a baby kangaroo called?|Joey|Cub|Kit|Pup|Nature",
  "Which gas do plants take in from the air?|Carbon dioxide|Oxygen|Nitrogen|Helium|Science",
  "What is the opposite of north?|South|East|West|Up|Words",
  "How many legs does a spider have?|8|6|10|12|Nature",
  "Which month has the fewest days?|February|April|June|November|Words",
  "What is the boiling point of water in Celsius?|100|90|80|120|Science",
  "Which sport uses a shuttlecock?|Badminton|Tennis|Squash|Volleyball|Sports",
  "What is the name of the server's welcome bot?|camelBot",
  "Finish the server motto: Be kind, be curious, be ...|cozy",
  "What snack is banned from voice chat?|Crunchy chips;Chips",
  "Which drink is on the server's icon?|Matcha|Coffee|Bubble tea|Cocoa|Server history",
].join("\n");

/** One of the AI cache's questions on a topic, as the writer stores them (guild_id ''): its id. */
function aiQuestion(rig: TemplateRig, id: number, topic: string, question: string, answer: string, wrong: string[], at: number) {
  rig.exec(`insert into trivia_questions (guild_id, id, source, topic, language, category, difficulty, kind, question, answer, also, wrong, why, added_by, at, used_at)
    values ('', ?, 'ai', ?, 'English', '', 'm', 'any', ?, ?, '[]', ?, 'Checked by the AI.', 'ai', ?, ?)`, id, topic, question, answer, JSON.stringify(wrong), at, at);
  return id;
}

/** A round as rounds.ts keeps it, with its questions asked and everyone's answers (points as `award` gave them). */
function round(rig: TemplateRig, channel: string, fields: { starter: string; source: string; category: string; topic?: string; total: number; n: number; state: string; asked_at: number; due_at: number },
  players: ReadonlyArray<readonly [string, string, number[]]>) {
  const keys = bank().filter(question => question.kind === "any").slice(channel.length % 40, channel.length % 40 + fields.n);
  rig.exec(`insert or replace into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, topic, difficulty, want, total, n, state, asked_at, closes_at, due_at)
    values (?, ?, ?, ?, ?, 'buttons', ?, ?, ?, 'mixed', ?, ?, ?, ?, ?, ?, ?)`,
  GUILD, channel, `r${channel.slice(-3)}`, playerId(1), fields.starter, fields.source, fields.category, fields.topic ?? "", fields.total, fields.total, fields.n, fields.state, fields.asked_at, fields.asked_at + 20_000, fields.due_at);
  keys.forEach((question, index) => {
    const n = index + 1, asked = fields.asked_at - (fields.n - n) * 30_000;
    rig.exec("insert or replace into trivia_round_questions (guild_id, channel_id, n, qkey, snap, asked_at, closes_at, time_ms, revealed, message_id) values (?, ?, ?, ?, ?, ?, ?, 20000, ?, ?)",
      GUILD, channel, n, question.key, JSON.stringify(toAsk(question, false)), asked, asked + 20_000, n < fields.n || fields.state === "done" ? 1 : 0, `7${String(n).padStart(17, "0")}`);
    for (const [user, name, points] of players) {
      const got = points[index];
      if (got === undefined) continue;
      rig.exec("insert or replace into trivia_answers (guild_id, channel_id, n, user_id, name, pick, correct, at, ord, points, streak, awarded) values (?, ?, ?, ?, ?, '0', ?, ?, '', ?, 0, 1)",
        GUILD, channel, n, user, name, got > 0 ? 1 : 0, asked + 4_000, got);
    }
  });
}

/** The world, in guild A. `now` is when it is seeded; its answers are the page's at about that time. */
export async function seed(rig: TemplateRig, now = Date.now()) {
  serverChannels();
  // Settings through the page's own method (as a manager saves them), which brings the tables up first.
  ok(await saveSettings(rig, { daily: true, trivia_dailyChannel: CHANNELS.daily, dailyHour: "18", aiRounds: 20 }), "settings");
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", GUILD, JSON.stringify({ timezone: ZONE }));
  if (rig.version.manifest.storage === "server") {
    rig.execIn(null, "insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", GUILD, JSON.stringify({ timezone: ZONE }));
  }
  // The server's own questions, pasted on the page.
  ok(await rig.pageAs("owner", "method", "trivia_question", { what: "import", text: OWN_QUESTIONS }), "import");

  // Points: all time, the last four weeks and two months, for Ada, Bo and 42 players (the last 6 play no more this week).
  const weeks = [0, 1, 2, 3].map(k => periodsAt(now - k * 7 * DAY, ZONE).week);
  const months = [...new Set([periodsAt(now, ZONE).month, periodsAt(now - 31 * DAY, ZONE).month])];
  const everyone: Array<{ id: string; name: string; all: number; week: number[]; month: number; stats: [number, number, number, number, number] }> = [
    { id: ADA.id, name: ADA.name, all: 8_420, week: [1_315, 2_040, 1_610, 980], month: 3_890, stats: [310, 402, 44, 9, 7] },
    { id: BO.id, name: BO.name, all: 2_150, week: [420, 610, 0, 350], month: 1_030, stats: [96, 170, 18, 1, 4] },
    ...PLAYERS.map(([id, name], i) => ({
      id, name, all: 12_600 - i * 270, week: [i < 36 ? 2_480 - i * 64 : 0, 2_200 - i * 50, i % 3 ? 900 - i * 20 : 0, 600],
      month: i < 36 ? 5_200 - i * 120 : 400, stats: [420 - i * 9, 560 - i * 10, 60 - i, Math.max(0, 14 - i), 2 + (i % 9)] as [number, number, number, number, number],
    })),
  ];
  for (const person of everyone) {
    const [correct, answered, rounds, wins, best] = person.stats;
    rig.exec(`insert into trivia_scores (guild_id, user_id, name, points, correct, answered, rounds, wins, best_streak) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (guild_id, user_id) do update set name = excluded.name, points = excluded.points, correct = excluded.correct, answered = excluded.answered,
      rounds = excluded.rounds, wins = excluded.wins, best_streak = excluded.best_streak`, GUILD, person.id, person.name, person.all, correct, answered, rounds, wins, best);
    person.week.forEach((points, k) => { if (points > 0) rig.exec("insert or replace into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, ?)", GUILD, weeks[k]!, person.id, points); });
    rig.exec("insert or replace into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, ?)", GUILD, months[0]!, person.id, person.month);
    if (months[1]) rig.exec("insert or replace into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, ?)", GUILD, months[1], person.id, Math.round(person.all / 4));
  }

  // A month of the question of the day: day 30 posted 3 hours ago and open until tomorrow's.
  const daily = bank().filter(question => question.kind === "any");
  for (let day = 1; day <= 30; day++) {
    const posted = now - (30 - day) * DAY - 3 * HOUR, question = daily[(day * 7) % daily.length]!;
    rig.exec("insert or replace into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      GUILD, day, localDate(posted, ZONE), question.key, JSON.stringify(toAsk(question, false)), CHANNELS.daily, `8${String(day).padStart(17, "0")}`, posted, posted + DAY);
  }
  // Ada: every day but 3 and 11, wrong on day 23, right from 24 to 29 (a 6-day streak), today's not yet.
  for (let day = 1; day <= 29; day++) {
    if (day === 3 || day === 11) continue;
    rig.exec("insert or replace into trivia_daily_answers (guild_id, day, user_id, correct, at) values (?, ?, ?, ?, ?)", GUILD, day, ADA.id, day === 23 || day === 8 ? 0 : 1, now - (30 - day) * DAY - 2 * HOUR);
  }
  rig.exec("update trivia_scores set daily_streak = 6, daily_best = 12, daily_last = 29, notify = 1 where guild_id = ? and user_id = ?", GUILD, ADA.id);
  // Others answered today's already (its answer is theirs to know, not the page's to show).
  for (const [id] of PLAYERS.slice(0, 14)) rig.exec("insert or replace into trivia_daily_answers (guild_id, day, user_id, correct, at) values (?, 30, ?, ?, ?)", GUILD, id, id.endsWith("3") ? 0 : 1, now - HOUR);
  rig.exec("update trivia_scores set notify = 1 where guild_id = ? and user_id in (select value from json_each(?))", GUILD, JSON.stringify(PLAYERS.slice(0, 9).map(([id]) => id)));

  // Rounds: one playing now, four that ended in the last week (one in the staff room), one from 9 days ago.
  const [mika, rowan, , noor, kai, jun, priya, theo] = PLAYERS.map(([id, name]) => [id, name] as const);
  const p = (person: readonly [string, string], points: number[]) => [person[0], person[1], points] as const;
  round(rig, CHANNELS.general, { starter: "Mika", source: "bank", category: "mixed", total: 10, n: 4, state: "asking", asked_at: now - 5_000, due_at: now + 30 * MINUTE },
    [p(mika!, [160, 0, 210]), p(kai!, [140, 175, 0]), p(noor!, [0, 150, 0]), p(priya!, [120, 0, 0]), p([ADA.id, ADA.name], [100, 150, 200])]);
  round(rig, CHANNELS.night, { starter: "Rowan", source: "bank", category: "sci", total: 10, n: 10, state: "done", asked_at: now - 2 * HOUR, due_at: 0 },
    [p(kai!, [150, 175, 150, 225, 150, 200, 125, 0, 75, 0]), p(rowan!, [100, 0, 150, 175, 0, 150, 0, 0, 0, 0]), p(jun!, [0, 125, 0, 0, 150, 0, 125, 0, 0, 0]),
      p(theo!, [0, 0, 0, 125, 0, 0, 0, 0, 0, 0]), p(noor!, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), p(priya!, [100, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
  round(rig, CHANNELS.movies, { starter: "Jun Park", source: "ai", category: "mixed", topic: "90s cartoons", total: 10, n: 4, state: "done", asked_at: now - 26 * HOUR, due_at: 0 },
    [p(jun!, [150, 150, 0, 0]), p(mika!, [100, 0, 150, 0]), p([BO.id, BO.name], [0, 0, 0, 0])]);
  round(rig, CHANNELS.staff, { starter: "Bo", source: "own", category: "own", total: 5, n: 5, state: "done", asked_at: now - 5 * HOUR, due_at: 0 },
    [p([BO.id, BO.name], [150, 150, 0, 150, 150]), p([ADA.id, ADA.name], [150, 0, 150, 0, 0])]);
  round(rig, CHANNELS.offTopic, { starter: "Theo", source: "bank", category: "geo", total: 5, n: 5, state: "done", asked_at: now - 3 * DAY, due_at: 0 },
    [p(theo!, [100, 150, 0, 100, 125])]);
  round(rig, CHANNELS.old, { starter: "Noor", source: "bank", category: "mixed", total: 10, n: 10, state: "done", asked_at: now - 9 * DAY, due_at: 0 }, [p(noor!, [100])]);

  // Reported and benched: a built-in question benched by two reports, one built-in reported once, an AI question on
  // the movie round's topic reported once, and two of the server's own benched (one by two reports, one by the owner's).
  const ai = aiQuestion(rig, 1, "90s cartoons", "Which 90s cartoon featured a pair of mischievous squirrels named Chip and Dale?", "Chip 'n Dale: Rescue Rangers", ["DuckTales", "TaleSpin", "Darkwing Duck"], now - 26 * HOUR);
  aiQuestion(rig, 2, "90s cartoons", "In Hey Arnold!, what shape is Arnold's head often compared to?", "A football", ["An egg", "A lightbulb", "A pear"], now - 26 * HOUR);
  const [own1, own2] = rig.query<{ id: number }>("select id from trivia_questions where guild_id = ? and source = 'own' order by id limit 2 offset 5", GUILD).map(row => row.id);
  const report = (key: string, users: readonly string[], ago: number) => { for (const user of users) rig.exec("insert or replace into trivia_reports (guild_id, qkey, user_id, at) values (?, ?, ?, ?)", GUILD, key, user, now - ago); };
  const bench = (key: string) => rig.exec("insert or replace into trivia_benched (guild_id, qkey, state) values (?, ?, 'benched')", GUILD, key);
  report("b:sci07", [playerId(3), playerId(5)], 4 * HOUR); bench("b:sci07");
  report("b:geo12", [playerId(8)], 30 * HOUR);
  report(`a:${ai}`, [playerId(2)], 25 * HOUR);
  report(`q:${own1}`, [playerId(4), playerId(6)], 6 * DAY); bench(`q:${own1}`);
  report(`q:${own2}`, [ADA.id], 2 * DAY); bench(`q:${own2}`);

  // A week of AI use: rounds on topics and answer checks, today's 6 of 20.
  [3, 5, 0, 2, 7, 4, 6].forEach((rounds, k) => {
    rig.exec("insert or replace into trivia_usage (guild_id, date, ai_rounds, ai_checks) values (?, ?, ?, ?)", GUILD, localDate(now - (6 - k) * DAY, ZONE), rounds, rounds * 37 + 12);
  });
  return { now, ai, own: [own1!, own2!], weeks, months };
}

/** Guild B: a server of its own under the same ids (its own points, a round, a report): what guild A must never show. */
export async function seedOther(rig: TemplateRig, now = Date.now()) {
  ok(await saveSettings(rig, { aiRounds: 5 }, "otherServer"), "guild B's settings");
  const B = IDS.guildB, week = periodsAt(now, "UTC").week;
  rig.execIn(B, "insert or replace into trivia_scores (guild_id, user_id, name, points, correct, answered) values (?, ?, 'Guild B Ada', 99999, 9, 9)", B, ADA.id);
  rig.execIn(B, "insert or replace into trivia_periods (guild_id, period, user_id, points) values (?, ?, ?, 99999)", B, week, ADA.id);
  rig.execIn(B, "insert or replace into trivia_rounds (guild_id, channel_id, round_id, started_by, starter_name, mode, source, category, topic, difficulty, want, total, n, state, asked_at, due_at) values (?, ?, 'rB', ?, 'B starter', 'buttons', 'ai', 'mixed', 'guild B secrets', 'mixed', 5, 5, 5, 'done', ?, 0)",
    B, CHANNELS.night, ADA.id, now - HOUR);
  rig.execIn(B, "insert or replace into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at) values (?, 7, 'own', '', 'm', 'typed', 'Guild B question?', 'Guild B answer', '[]', '[]', '', 0)", B);
  rig.execIn(B, "insert or replace into trivia_reports (guild_id, qkey, user_id, at) values (?, 'q:7', ?, ?)", B, ADA.id, now);
  rig.execIn(B, "insert or replace into trivia_daily (guild_id, day, date, qkey, snap, channel_id, message_id, posted_at, closes_at) values (?, 99, ?, 'q:7', ?, ?, '', ?, ?)",
    B, localDate(now, "UTC"), JSON.stringify({ q: "Guild B daily?", a: "Guild B daily answer", cat: "B" }), CHANNELS.daily, now - HOUR, now + DAY);
  rig.execIn(B, "insert or replace into trivia_daily_answers (guild_id, day, user_id, correct, at) values (?, 99, ?, 1, ?)", B, ADA.id, now - HOUR);
}
