// Every word trivia says, in one place: change the voice or translate here. `name`s come in escaped already; channels,
// users and times come as mentions and Discord timestamps.
import { formatNumber as n, plural } from "../core/index.ts";

/** A command as people type it: `/trivia play`, or `/play` in a bot of trivia alone (callers pass core.command's). */
const cmd = (command: string) => `\`/${command}\``;

/** "2.4 seconds", "2 seconds". */
const seconds = (ms: number) => `${Math.round(ms / 100) / 10} seconds`;
const DIFFICULTY_WORDS: Readonly<Record<string, string>> = { mixed: "easy ones first", easy: "all easy", medium: "all medium", hard: "all hard" };
/** "10 questions, easy ones first." ("5 questions." with no difficulty to say). */
const howMany = (count: number, difficulty: string) => `${plural(count, "question")}${DIFFICULTY_WORDS[difficulty] ? `, ${DIFFICULTY_WORDS[difficulty]}` : ""}.`;
export const DIFFICULTY_NAMES = { e: "Easy", m: "Medium", h: "Hard" } as const;
const period = { w: "this week", m: "this month", a: "in all" } as const;

export const COPY = {
  // Starting a round (games.md 5.2)
  inServers: "Trivia is played in servers.",
  onlyIn: (channels: string) => `Trivia rounds are played in ${channels}.`,
  notAdded: "I'm not added to this channel, so I can't run trivia here. Ask staff to add me, or start it in a channel I'm in.",
  cantSee: "I can't see this channel, so I can't run trivia here. Ask staff to let me see it, or start it in a channel I can see.",
  alreadyOn: (total: number) => `A round is already on here. It ends after question ${total}.`,
  away: "This round stopped because I was away for a bit. Points so far are kept.",
  threeOn: "Three rounds are already on in this server. Join one, or wait for one to end.",
  aiOff: "AI rounds are off in this server. Pick a category instead.",
  aiUsedUp: (rounds: number) => `This server has used its ${plural(rounds, "AI round")} for today. Pick a category instead, or try again tomorrow.`,
  topicRefused: "I can't make questions about that topic. Try another one.",
  topicBusy: "I couldn't check that topic just now. Try again in a minute.",
  topicDown: "I can't check topics right now. Pick a category instead, or try again later.",
  aiOffToday: "AI rounds are off for today. Pick a category instead, or try again tomorrow.",
  noOwnButtons: "This server's questions are all typed, and I can't read typed answers here. Add questions with wrong options, or turn on Message Content Intent.",
  noOwn: (questions: string) => `This server has no questions of its own yet. Staff add them with ${cmd(questions)}.`,

  // The lobby
  lobbyTitle: { category: (name: string) => `${name} trivia`, topic: (topic: string) => `Trivia about ${topic}`, own: "Trivia with our questions" },
  lobbyButtons: (count: number, difficulty: string) => `${howMany(count, difficulty)} Pick your answer from the buttons. Faster right answers score more.`,
  lobbyTyped: (count: number, difficulty: string) => `${howMany(count, difficulty)} Type your answers in this channel. The first right answer wins each question.`,
  firstComes: (at: string) => `The first question comes ${at}.`,
  writing: "I'm writing the questions now. The first one comes in about 20 seconds.",
  startedBy: (name: string, stop: string) => `-# Started by ${name}. They can stop it with ${cmd(stop)}.`,
  aiFailed: (topic: string) => `I couldn't write good questions about “${topic}” this time, so this round uses Mixed questions.`,
  aiShort: (count: number) => `I could only write ${count} good questions about that, so this round has ${count}.`,
  repeats: (category: string) => `You've seen every ${category} question I have, so some repeat now. A topic gets you fresh ones.`,
  // Plain words only: the lobby is public, so a refusal's own text (Discord's or camel's) never reaches it.
  cantPost: "I can't post in this channel, so the round ended. Staff can check my permissions here in /settings.",

  // Stopping
  onlyStarter: (starter: string, total: number) => `Only ${starter}, staff or the server's owner can stop this round. It ends after question ${total}, or by itself when nobody answers.`,
  noRound: "There's no trivia round in this channel.",

  // A question (5.3)
  questionHead: (number: number, total: number, category: string, difficulty: string) => `-# Question ${number} of ${total} · ${category} · ${difficulty}`,
  endsButtons: (at: string) => `-# Ends ${at}.`,
  endsTyped: (at: string) => `-# Type your answer in this channel. Ends ${at}.`,
  hint: (pattern: string, letters: number) => `Hint. It looks like \`${pattern}\` (${letters} letters). Half points from now.`,
  lockedIn: (option: string) => `Locked in. You picked ${option}.`,
  alreadyPicked: (option: string) => `You already picked ${option}. Answers can't be changed.`,
  timesUp: "Time's up for this question.",
  roundOver: "This round is over.",

  // The reveal (5.4)
  revealGot: (answer: string, right: number, of: number) => `The answer is **${answer}**. ${right} of ${of} got it.`,
  fastest: (name: string, ms: number) => ` Fastest was **${name}** in ${seconds(ms)}.`,
  nobodyGot: (answer: string) => `Nobody got this one. The answer is **${answer}**.`,
  noAnswers: (answer: string) => `No answers this time. The answer is **${answer}**.`,
  typedWinner: (name: string, ms: number, answer: string) => `✅ **${name}** got it in ${seconds(ms)}. The answer is **${answer}**.`,
  typedJudged: (name: string, guess: string, answer: string) => `✅ **${name}** got it with “${guess}”. The answer is **${answer}**.`,
  why: (why: string) => `-# ${why}`,
  aiChecksOff: "-# Typed answers have to match closely for now. I can't check looser answers until tomorrow.",
  aiChecksBusy: "-# I couldn't check looser answers on this question just now, so only close matches counted.",
  quiet: (play: string) => `Nobody answered the last 3 questions, so I stopped the round. Start a new one with ${cmd(play)}.`,

  // The end card (5.6)
  wins: (name: string) => `🏆 ${name} wins!`,
  roundOverTitle: "Round over",
  roundStoppedTitle: "Round stopped",
  soloScore: (name: string, points: number, right: number, total: number) => `**${name}** scored ${n(points)} points with ${right} of ${total} right.`,
  placeLine: (place: number, name: string, points: number, right: number) => `**${place}.** ${name} · ${n(points)} points · ${right} right`,
  played: (count: number) => `-# ${count} played.`,
  bestStreak: (name: string, streak: number) => ` ${name} had the best streak, ${streak} in a row.`,
  stoppedFirst: (name: string) => `${name} stopped the round before the first question.`,
  stoppedBy: (name: string, number: number) => `${name} stopped the round after question ${number}. Points so far are kept.`,
  playAgain: "Play again",
  leaderboard: "Leaderboard",
  reportPlaceholder: "Report a wrong question",
  reported: (questions: string) => `Thanks. Staff will see it in ${cmd(questions)}.`,
  reportedBenched: "Thanks. I've taken that question out of this server's rounds until staff look at it.",

  // The daily question (5.7)
  dailyTitle: "Question of the day",
  yesterdayTitle: "Yesterday's question",
  dayHead: (day: number, category: string, difficulty?: string) => `-# Day ${day} · ${category}${difficulty ? ` · ${difficulty}` : ""}`,
  dailyAnswerButton: "Answer",
  dailyFoot: (at: string) => `-# One try each, and only you see how you did. Closes ${at}.`,
  notifyButton: "Notify me",
  notifyLine: (mentions: string) => `-# For ${mentions}, who asked to be told.`,
  yesterdayAnswer: (answer: string, right: number, of: number) => `The answer was **${answer}**. ${right} of ${of} got it right.`,
  dailyRight: (answer: string, streak: number, points: number, right: number, of: number) =>
    `Right! The answer is **${answer}**. ${streak > 1 ? `That's ${streak} days in a row, for ${n(points)} points.` : `That's ${n(points)} points.`} ${right} of ${of} have it right so far.`,
  dailyWrongStreak: (answer: string, streak: number) => `Not this time. The answer is **${answer}**. Your ${streak}-day streak starts again with tomorrow's question.`,
  dailyWrong: (answer: string) => `Not this time. The answer is **${answer}**. Try again tomorrow.`,
  dailyDone: (at: string) => `You've answered today's question. The next one comes ${at}.`,
  dailyBusy: "I couldn't check that just now. Try again in a minute.",
  dailyDown: "I can't check answers like that right now, so only close matches count. Try again later.",
  dailyClosed: (channel: string) => `This question has closed. Today's is in ${channel}.`,
  notifyOn: "Done. I'll mention you when each daily question posts. Press 🔔 again to stop.",
  notifyOff: "Done. No more mentions for the daily question.",
  notifyFull: (most: number) => `The list is full, sorry. ${n(most)} people get mentioned at most.`,

  // Leaderboards (5.8)
  boardTitle: "Trivia leaderboard",
  boardSince: { w: "-# This week · since Monday", m: (month: string) => `-# This month · since ${month} 1`, a: "-# All time" },
  boardLine: (place: number, name: string, points: number) => `**${place}.** ${name} · ${n(points)} points`,
  boardEmpty: (which: keyof typeof period, play: string) => (which === "a" ? "Nobody has points yet." : `Nobody has points ${period[which]} yet. Start a round with ${cmd(play)}.`),
  boardButtons: { w: "This week", m: "This month", a: "All time" },
  myStatsButton: "My stats",
  boardCount: (count: number, which: keyof typeof period) => `${n(count)} ${count === 1 ? "player" : "players"} ${period[which]}`,
  statsTitle: "Your trivia",
  statsPoints: (week: number, weekRank: number, weekOf: number, all: number, allRank: number) =>
    `This week you have **${n(week)} points** (#${weekRank} of ${weekOf}). In all you have **${n(all)} points** (#${allRank}).`,
  statsNoWeek: (all: number, allRank: number) => `You have no points this week yet. In all you have **${plural(all, "point")}** (#${allRank}).`,
  statsNoPoints: "You have no points yet.",
  statsRight: (right: number, answered: number, best: number) => `You've got ${n(right)} of ${n(answered)} questions right (${answered ? Math.round((right / answered) * 100) : 0}%). Your best streak in a round is ${best}.`,
  statsDaily: (streak: number, best: number) => `Your daily streak is ${streak} days. Your best is ${best}.`,
  statsNone: (play: string) => `You have no trivia points yet. Play a round with ${cmd(play)}, or answer the daily question.`,
  weeklyTitle: "Last week's trivia champions",
  weeklyLine: (medal: string, mention: string, points: number) => `${medal} ${mention} · ${n(points)} points`,
  weeklyChampion: (mention: string, role: string) => `${mention} has ${role} this week.`,
  weeklyFoot: (count: number) => `-# ${n(count)} ${count === 1 ? "person" : "people"} played. A new week has started.`,
  championRefused: (role: string) => `I couldn't give ${role}. My role must be above it, with Manage Roles.`,

  // Staff: the server's own questions (5.9)
  ownTitle: "This server's questions",
  ownCount: (count: number) => `You have **${n(count)}** ${count === 1 ? "question" : "questions"}. They play when someone picks Our questions, and in the daily question when it's set to use them.`,
  ownNone: "You have no questions yet. Add one, or import a file of them.",
  ownBenched: (count: number) => `**${n(count)} benched.** People reported them, so they're out of rounds until you keep or remove them.`,
  ownLine: (id: number, question: string, answer: string, benched: boolean) => `**${id}.** ${question} · ${answer}${benched ? " · benched" : ""}`,
  addButton: "Add a question",
  importButton: "Import a file",
  removePlaceholder: "Remove a question",
  benchedPlaceholder: "Benched questions",
  benchedView: (question: string, answer: string, wrong: string, reports: number) =>
    [`### ${question}`, `The answer is **${answer}**.${wrong ? ` Wrong options: ${wrong}.` : ""}`, `Reported by ${n(reports)} ${reports === 1 ? "person" : "people"}.`],
  keepButton: "Keep it",
  dropButton: "Remove it",
  added: (id: number) => `Added question ${id}. It plays in Our questions rounds.`,
  addedTyped: (id: number) => `Added question ${id}. It's asked typed only, since it has no wrong options.`,
  needThree: "Give three wrong options, or leave them empty.",
  wrongIsRight: "One of the wrong options is the right answer.",
  duplicate: (id: number) => `That question is in your list already (question ${id}).`,
  full: "You have 500 questions, the most a server can keep. Remove some first.",
  imported: (count: number, skipped: number) => `Imported ${plural(count, "question")}. Skipped ${n(skipped)}.`,
  importTwoWrong: (line: number) => `Line ${line} has two wrong options, so give three or none.`,
  importWrongCount: (line: number, count: number) => `Line ${line} has ${count} wrong options, so give three or none.`,
  importDuplicate: (line: number) => `Line ${line} is in your list already.`,
  importNoAnswer: (line: number) => `Line ${line} has no answer.`,
  importWrongIsRight: (line: number) => `Line ${line} has the right answer among its wrong options.`,
  importFull: (line: number) => `Line ${line} and after: the list is full.`,
  importMore: (count: number) => `and ${n(count)} more.`,
  importUnreadable: "I couldn't read that file. Use a .txt or .csv file under 1 MB.",
  removed: (id: number) => `Removed question ${id}.`,
  kept: "Kept. It's back in rounds.",
  dropped: "Removed. It won't be asked here again.",

  // Staff: points (5.10)
  pointsNow: (mention: string, all: number, week: number) => `${mention} has ${plural(all, "point")} now (${n(week)} this week).`,
  pointsAmount: "Give an amount from 1 to 100,000.",
  pointsPickMember: "Pick a member, or pick Reset with nobody to reset everyone.",
  pointsReset: (mention: string) => `${mention}'s trivia points and streaks are reset.`,
  resetAllTitle: "Reset everyone's trivia points?",
  resetAllText: "Every member goes back to 0 points, this week's and this month's too. Streaks start again. This can't be undone.",
  resetAllButton: "Reset everyone",
  resetAllDone: (count: number) => `Trivia points reset for ${plural(count, "member")}.`,
  noBots: "Bots don't play trivia.",

  // /settings and problems
  panelDaily: (channel: string, hour: string, zone: string, at: string) => `**Daily question.** Posts in ${channel} every day at ${hour}:00 (${zone}). The next one comes ${at}.`,
  panelDailyOff: "**Daily question.** Off. Pick a channel below to start it.",
  panelOwn: (count: number, benched: number, questions: string) => `**This server's questions.** ${n(count)}, ${n(benched)} benched. Manage them with ${cmd(questions)}.`,
  panelAi: (used: number, of: number) => `**AI today.** ${n(used)} of ${n(of)} AI rounds used.`,
  noContent: "I can't read messages in this server, so typed answers and counting don't work. If this bot has its own app, turn on Message Content Intent in the Discord Developer Portal.",
};

/** "1st", "2nd", "3rd", "11th". */
const ordinal = (k: number) => `${k}${k % 100 >= 11 && k % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][k % 10] ?? "th"}`;
const people = (count: number) => `${n(count)} ${count === 1 ? "player" : "players"}`;

/**
 * The dashboard page's words (page.tsx, dashboard.ts), in the cards' voice. Plain text: no markdown, mentions or
 * timestamps, since the page shows words as they are; the two lines that name a command (`roundsLine`, `meNone`) are
 * the page's markdown, where `</name>` draws Discord's command pill (`play` is core.command's "trivia play", or "play"
 * in a bot of trivia alone). A row's small lines are joined with " · " on the page, so they end with no period.
 */
export const PAGE = {
  someone: "Someone",
  reload: "That didn't work. Reload the page and try again.",
  // A board row's name when it is the viewer's.
  you: (name: string) => `${name} (you)`,

  // You, and the player window
  place: (place: number, of: number) => `#${n(place)} of ${people(of)}`,
  rank: (place: number) => `#${n(place)}`,
  ofPlayers: (of: number) => `of ${people(of)} this week`,
  noPlace: "No points yet",
  rightHint: (right: number, answered: number) => `${answered ? Math.round((right / answered) * 100) : 0}% of ${n(answered)}`,
  meNone: (play: string) => `You have no trivia points yet. Play a round in Discord with </${play}>, or answer the question of the day.`,
  days: (count: number) => (count === 1 ? "day" : "days"),
  today: {
    off: "The question of the day is off in this server.",
    waiting: "No question of the day is open right now.",
    open: "Today's question is open. You haven't answered it yet.",
    right: "You answered today's question, and you got it right.",
    wrong: "You answered today's question, and got it wrong.",
  },
  dayLine: (category: string, date: string) => `${category} · ${date}`,
  answerWas: (answer: string) => `The answer was ${answer}.`,
  dayTag: { right: "Right", wrong: "Wrong" },
  /** How points work, from config.ts's numbers, so it stays true when they change: one rule a line (a Text keeps newlines). */
  pointsLine: (base: { e: number; m: number; h: number }, speed: number, streakFrom: number, streakBonus: number, daily: { base: number; perDay: number; most: number }) => [
    `A right answer in a round scores ${n(base.e)} for an easy question, ${n(base.m)} for a medium one and ${n(base.h)} for a hard one.`,
    `When you pick from the choices, a fast answer scores up to ${Math.round(speed * 100)}% more.`,
    "When you type the answer, it scores half once the bot shows how many letters it has.",
    `Your ${ordinal(streakFrom)} right answer in a row, and each one after it, scores ${n(streakBonus)} extra.`,
    `The question of the day scores ${n(daily.base)}, plus ${n(daily.perDay)} for each day of your streak after the first, up to ${n(daily.most)}.`,
  ].join("\n"),

  // Rounds
  roundTag: { on: "Playing now", ended: "Ended" },
  progress: {
    lobby: "Starting soon.",
    writing: "Writing the questions.",
    asking: (at: number, total: number) => `Question ${at} of ${total}.`,
    all: (total: number) => `All ${total} questions played.`,
    early: (at: number, total: number) => `Ended after question ${at} of ${total}.`,
  },
  result: {
    won: (name: string, points: number, players: number) => `${name} won with ${n(points)} points. ${people(players)}.`,
    solo: (name: string, points: number) => `${name} played alone and scored ${plural(points, "point")}.`,
    noScore: (players: number) => `Nobody scored. ${people(players)}.`,
    nobody: "Nobody answered.",
    leads: (name: string, points: number, players: number) => `${name} leads with ${n(points)} points. ${people(players)} so far.`,
    noLead: (players: number) => `${people(players)} so far. Nobody has scored yet.`,
    waiting: "Nobody has answered yet.",
  },
  startedBy: (name: string) => `Started by ${name}`,
  roundsLine: (play?: string) => `Each channel keeps its latest round for 7 days.${play ? ` Start one in Discord with </${play}>.` : ""}`,
  // A manager's (who sees every channel's rounds), and everyone else's one line whatever the reason, so it never says
  // that rounds ran in channels they can't see.
  noRounds: "No rounds from the last 7 days.",
  noRoundsYet: "No rounds to show yet.",

  // Questions
  answerIs: (answer: string) => `The answer is ${answer}`,
  wrongOptions: (list: string) => `Wrong options are ${list}`,
  typedOnly: "Asked typed only, as it has no wrong options",
  alsoRight: (list: string, count: number) => `${list} ${count === 1 ? "is" : "are"} right too`,
  questionTag: { benched: "On hold", reported: "Reported", typed: "Typed only" },
  from: {
    bank: (category?: string) => (category ? `Built-in · ${category}` : "Built-in"),
    ai: (topic?: string) => (topic ? `Written by AI · ${topic}` : "Written by AI"),
    own: "Your question",
  },
  reports: (count: number) => (count ? `Reported by ${people(count)}` : "Put on hold after reports"),
  removeOwn: "It's deleted for good, with its reports.",
  removeOther: "It won't be asked in this server again.",
  // Under Keep's "Its reports are cleared." (page.tsx).
  keepBenched: "It goes back into rounds, and players can report it again.",
  keepReported: "It stays in rounds, and players can report it again.",
  gone: "This question isn't kept any more.",
  reportLine: (bench: number) => `Players report a wrong question from a round's end card. Reports from ${people(bench)} take it out of this server's rounds until you keep or remove it, and one from the server's owner does at once.`,
  ownHint: (most: number) => `of ${n(most)}`,
  ownLine: (most: number) => `They play when someone picks Our questions, and in the question of the day when it's set to use them. A server keeps ${n(most)} at most.`,

  // Settings
  dailyOn: (hour: string) => `On. It posts every day at ${hour}:00.`,
  dailyOff: "Off. Turn on Post a question every day, pick a channel, and save.",
  zone: (zone: string, settings: string) => `Times are in ${zone}. Change it with /${settings} in Discord.`,
  zoneName: (city: string) => `${city} time`,
  // Players, as the board and the places count them: everyone with points, all time.
  resetLine: (count: number) => (count ? `${count === 1 ? "1 player has" : `${n(count)} players have`} points, all time.` : "Nobody has points now."),

  // Done, and saying no
  saved: "Saved.",
  nothingChanged: "Nothing changed.",
  writing: (topic: string) => `Saved. I'm writing questions about ${topic} now.`,
  usedUp: (topic: string, aiOff: boolean, dailyOn: boolean) =>
    `Saved. ${aiOff ? "AI rounds a day is 0" : "Today's AI rounds are used up"}, so I'll write questions about ${topic} ${dailyOn ? "after the next question of the day posts" : "once the question of the day is on and posts"}.`,
  pickChannel: "Pick a channel for the question of the day.",
  // The Questions tab's done words: its lists show no numbers, so these name none.
  added: "Added. It plays in this server's rounds from now on.",
  addedTyped: "Added. It's asked typed only, since it has no wrong options.",
  savedAgain: "Saved. Its reports start again.",
  removed: "Removed. It's deleted for good, with its reports.",
  duplicate: "That question is in your list already.",
  questionGone: "That question is gone.",
  writeQuestion: "Write the question and its right answer.",
  tooLong: "An answer or option is 80 characters at most.",
  pasteSome: "Paste at least one question, one a line.",
  keptReported: "Kept. Its reports are cleared.",
  pointsNow: (name: string, all: number, week: number) => `${name} has ${plural(all, "point")} now (${n(week)} this week).`,
  pointsReset: (name: string) => `${name}'s trivia points and streaks are reset.`,
  notHere: "They aren't in this server, and they have no trivia points here.",
  discordBusy: "Discord didn't answer. Try again in a minute.",
  notifyOn: "Done. I'll mention you when each question of the day posts.",
};
