// The help desk's settings, as /settings shows them (in this order). Change a default here; read them with
// `await core.settings(guild)`. What the owner decides in code (the source, the persona, tickets) is in config.ts.
import type { Core, SettingValues, Settings } from "../core/index.ts";
import { CHAT_MODULE, DAILY_ANSWERS } from "./config.ts";

export const SETTINGS = {
  helpChannels: {
    kind: "channels", label: "Help channels", max: 10, channelTypes: ["text", "announcement"],
    help: "I answer questions asked here when my notes cover them. Elsewhere, only when someone mentions me or replies to me. Run /camel add in each one so I can hear it.",
  },
  answerAddressed: {
    kind: "toggle", label: "Answer when mentioned", default: !CHAT_MODULE,
    help: "Outside help channels, answer people who mention me, say my name or reply to me.",
  },
  staffChannel: {
    kind: "channel", label: "Help requests channel", channelTypes: ["text"],
    help: "Where \"Ask the staff\", questions I couldn't answer and the weekly summary go. Keep it staff-only. Anyone who can see it can read the questions, and only staff can press its buttons.",
  },
  pingRole: {
    kind: "role", label: "Ping a role", empty: "No role",
    help: "Help requests, safety alerts and questions I couldn't answer mention this role. Off until you pick one.",
  },
  topic: {
    kind: "text", label: "What this server is about", default: "", max: 200,
    help: "One line, like \"A Minecraft survival server.\" It helps me tell on-topic questions from the rest.",
  },
  confidence: {
    kind: "choice", label: "How sure before answering", default: "balanced",
    choices: {
      careful: "Answer only when the notes clearly cover it",
      balanced: "Answer when the notes most likely cover it",
      eager: "Answer when the notes may cover it",
    },
  },
  whenUnknown: {
    kind: "choice", label: "When I don't know, in help channels", default: "quiet",
    choices: { quiet: "Stay quiet. The staff still see the question.", say: "Say so and offer the staff" },
  },
  unknownToStaff: {
    kind: "choice", label: "Tell staff about questions I couldn't answer", default: "weekly",
    choices: { each: "Each one, as it comes", weekly: "Once a week", never: "Never" },
  },
  dailyAnswers: {
    kind: "number", label: "Written answers a day", default: DAILY_ANSWERS, min: 0, max: 2_000, integer: true,
    help: "After this many, I answer with the notes as the staff wrote them, which costs nothing.",
  },
  perPerson: {
    kind: "number", label: "Questions a person a day", default: 15, min: 1, max: 100, integer: true,
    help: "How many of one person's questions I answer each day.",
  },
  syncChannels: {
    kind: "channels", label: "Synced channels", max: 10, channelTypes: ["text", "announcement"],
    help: "Notes imported from these channels follow new posts, edits and deletes there. Remove one to stop that.",
  },
} as const satisfies Settings;

export type HelpdeskCore = Core<typeof SETTINGS>;
export type HelpdeskSettings = SettingValues<typeof SETTINGS>;
