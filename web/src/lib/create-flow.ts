import { slugName, uniqueName } from "./naming";

/**
 * The Discord-style UI's create flow (docs/discord-ui.md, "Making a bot"): one stepped flow for everyone, with what it
 * suggests from "What should your bot do?". Pure, so it's tested without a browser.
 */

export type FlowStep = "describe" | "app" | "connect" | "name";
/** How the bot appears in Discord: as camel (Camel's shared app), or as its own Discord app. */
export type AppChoice = "camel" | "own";

/** What's chosen so far, kept while going back and forth. Nothing is built until Create. */
export interface FlowDraft {
  words: string;
  app: AppChoice;
  /** Changed on "Name your bot"; unset, it's the suggestion. */
  name?: string;
  emoji?: string;
}

/** Camel's app: 3 steps. Your own app adds "Connect your Discord app": 4. */
export const flowSteps = (app: AppChoice): FlowStep[] => (app === "own" ? ["describe", "app", "connect", "name"] : ["describe", "app", "name"]);

/** For the progress dots' labels. */
export const STEP_LABEL: Record<FlowStep, string> = {
  describe: "What it does",
  app: "How it shows up",
  connect: "Connect your app",
  name: "Name and picture",
};

/**
 * The step to show for the one in the address (`/new?step=`): the first one whose earlier steps aren't done yet, so a
 * reload or an old link never lands past what's been filled in. `connected`: the own app's connect step is done.
 */
export function reachableStep(asked: FlowStep | undefined, draft: Pick<FlowDraft, "words" | "app">, connected = false): FlowStep {
  const steps = flowSteps(draft.app);
  const at = asked ? steps.indexOf(asked) : 0;
  // A step this choice doesn't have (connect, on Camel's app): back to the choice.
  if (at < 0) return "app";
  for (const step of steps.slice(0, at)) {
    if (step === "describe" && !draft.words.trim()) return step;
    if (step === "connect" && !connected) return step;
  }
  return steps[at];
}

/** Kinds of bot the previews know how to show, from what it should do. */
export type BotKind = "dice" | "trivia" | "welcome" | "facts" | "hello";

/** A kind's first command, its reply, and the names and picture suggested for it. */
export interface KindInfo {
  command: { name: string; description: string };
  /** The reply to that command (with **bold**). */
  reply: string;
  names: string[];
  emoji: string;
}

export const KINDS: Record<BotKind, KindInfo> = {
  dice: {
    command: { name: "roll", description: "Roll some dice" },
    reply: "🎲 rolled 4 + 5 = **9**",
    names: ["mochi", "clatter", "nat"],
    emoji: "🎲",
  },
  trivia: {
    command: { name: "trivia", description: "Ask a trivia question" },
    reply: "🧠 Which planet has the most moons?",
    names: ["quizzy", "brainy", "pop"],
    emoji: "🧠",
  },
  welcome: {
    command: { name: "welcome", description: "Welcome someone" },
    reply: "👋 Welcome, **kit**! Grab a role in #roles.",
    names: ["penny", "hiya", "doorbell"],
    emoji: "👋",
  },
  facts: {
    command: { name: "fact", description: "A random fun fact" },
    reply: "💡 Honey never spoils.",
    names: ["nugget", "sparky", "fact-fox"],
    emoji: "💡",
  },
  hello: {
    command: { name: "hello", description: "Say hi" },
    reply: "👋 Hi there!",
    names: ["pip", "biscuit", "sprout", "pebble"],
    emoji: "🤖",
  },
};

/** The kind of bot, from whole words in what it should do ("payroll" isn't a dice bot). */
export function kindOf(words: string): BotKind {
  if (/\b(dice|die|rolls?|rolling|d20|d6|rpg|d&d|dnd)\b/i.test(words)) return "dice";
  if (/\b(trivia|quiz(zes)?|questions?)\b/i.test(words)) return "trivia";
  if (/\b(welcomes?|welcoming|greet(s|ing)?|rules|new members?|onboard(ing)?)\b/i.test(words)) return "welcome";
  if (/\bfacts?\b/i.test(words)) return "facts";
  return "hello";
}

/** Names Camel keeps for itself (the server's RESERVED_NAMES, src/discord/directory.ts). */
export const RESERVED_NAMES = ["camel", "help", "settings"];

/**
 * What's wrong with a name for a bot on Camel's app, in plain words, or null. It's also the bot's command (`/mochi
 * roll`) and how people address it (`mochi, roll`), so the server takes `^[a-z0-9_-]{1,32}$`, not a reserved name, and
 * one name per bot among your bots.
 */
export function nameProblem(name: string, yourNames: readonly string[]): string | null {
  if (!name) return "Give it a name.";
  if (name.length > 32) return "Use 32 characters or fewer.";
  if (!/^[a-z0-9_-]+$/.test(name)) return "Use lowercase letters, numbers, - or _ (no spaces).";
  if (RESERVED_NAMES.includes(name)) return `“${name}” is saved for Camel itself. Pick another name.`;
  if (yourNames.includes(name)) return `You already have a bot called ${name}.`;
  return null;
}

/** The one-click fix offered under a broken name, or null when there's nothing close that works. */
export function nameFix(name: string, yourNames: readonly string[]): string | null {
  let base = slugName(name);
  if (!base) return null;
  if (RESERVED_NAMES.includes(base)) base = `${base}-bot`;
  const fix = uniqueName(base, [...yourNames, ...RESERVED_NAMES]);
  return fix === name ? null : fix;
}

/** A name it was asked to have: one word ("called Ziggy for my server"), or several in quotes ("named “Ziggy Stardust”"). */
const ASKED = /\b(?:called|named)\s+(?:["“]([^"”]{1,32})["”]|([A-Za-z0-9][\w-]{0,31}))/i;

/**
 * The name suggested for a new bot: one it was asked to have, else its kind's first free one. A name Camel keeps gets
 * "-bot" ("named camel" is camel-bot), and a taken one a number, as the server makes names.
 */
export function suggestName(words: string, yourNames: readonly string[]): string {
  const taken = [...yourNames, ...RESERVED_NAMES];
  const match = ASKED.exec(words);
  let asked = slugName(match?.[1] ?? match?.[2] ?? "");
  if (RESERVED_NAMES.includes(asked)) asked = `${asked}-bot`;
  const options = asked ? [asked] : KINDS[kindOf(words)].names;
  return options.find((name) => !taken.includes(name)) ?? uniqueName(options[0], taken);
}

/** The pictures to pick from: an emoji each, as the API stores it (`avatarEmoji`). */
export const PICTURES = ["🎲", "🧠", "👋", "💡", "🤖", "🐙", "🎵", "💬", "⏰", "🛡️", "📊"];

/** The pictures your other bots don't use, so two bots never look the same in the rail. */
export const freePictures = (used: readonly string[]): string[] => PICTURES.filter((emoji) => !used.includes(emoji));

/** The kind's own picture when it's free, else the first free one (or the kind's own, when all are taken). */
export function suggestPicture(words: string, used: readonly string[]): string {
  const own = KINDS[kindOf(words)].emoji;
  return used.includes(own) ? (freePictures(used)[0] ?? own) : own;
}
