// Trivia's settings, as /settings shows them (in this order). Change a default here: a bot "for my Minecraft server
// with a question every day at 8pm" sets dailySource "topic", dailyTopic "Minecraft" and dailyHour "20".
import type { Core, Settings } from "../core/index.ts";

/** "0" to "23", shown "00:00" to "23:00". */
const HOURS = Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), `${String(hour).padStart(2, "0")}:00`]));

export const SETTINGS = {
  answerMode: { kind: "choice", label: "How people answer", default: "buttons", choices: { buttons: "Pick from buttons", typed: "Type the answer (first right answer wins)" } },
  questions: { kind: "number", label: "Questions a round", default: 10, min: 3, max: 20, integer: true },
  questionTime: { kind: "duration", label: "Time to answer", default: 20_000, min: 10_000, max: 120_000, help: "Typed questions get 10 seconds more." },
  difficulty: { kind: "choice", label: "Difficulty", default: "mixed", choices: { mixed: "A mix, easy ones first", easy: "Easy", medium: "Medium", hard: "Hard" } },
  channels: { kind: "channels", label: "Trivia channels", help: "Rounds can only start here. Empty means any channel the bot is in." },
  language: { kind: "text", label: "Language for AI questions", default: "English", max: 30, help: "AI-written questions and answer checks use it. Built-in questions are in English." },
  aiRounds: { kind: "number", label: "AI rounds a day", default: 20, min: 0, max: 100, integer: true, help: "Rounds on a topic you name, written by AI. 0 turns them off." },
  dailyChannel: { kind: "channel", label: "Daily question channel", empty: "Off", channelTypes: ["text", "announcement"] },
  dailyHour: { kind: "choice", label: "Daily question time", default: "18", choices: HOURS, help: "In the server's time zone, set on the General page." },
  dailySource: {
    kind: "choice", label: "Daily questions from", default: "bank",
    choices: { bank: "Built-in questions, all categories", own: "This server's questions, then built-in ones", topic: "AI questions on the daily topic" },
  },
  dailyTopic: { kind: "text", label: "Daily topic", default: "", max: 100, help: "Used when daily questions come from AI. Like Minecraft or 90s cartoons." },
  weekly: { kind: "toggle", label: "Weekly results", default: true, help: "Each Monday at the daily question's time, last week's top 3 are posted in its channel." },
  championRole: { kind: "role", label: "Weekly champion role", empty: "None", help: "Given to last week's winner until the next winner. My role must be above it." },
} as const satisfies Settings;

export type TriviaCore = Core<typeof SETTINGS>;
export type TriviaSettings = Awaited<ReturnType<TriviaCore["settings"]>>;
