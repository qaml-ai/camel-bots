import { slugName } from "./naming";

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
  /** The reply to that command (with **bold**), and a button under it. */
  reply: string;
  button?: string;
  /** The channel the previews show it in, and one earlier message there so it's never empty. */
  channel: string;
  earlier: string;
  names: string[];
  emoji: string;
}

export const KINDS: Record<BotKind, KindInfo> = {
  dice: {
    command: { name: "roll", description: "Roll some dice" },
    reply: "🎲 rolled 4 + 5 = **9**",
    button: "🎲 Roll again",
    channel: "dice-tower",
    earlier: "who's rolling first?",
    names: ["mochi", "clatter", "nat"],
    emoji: "🎲",
  },
  trivia: {
    command: { name: "trivia", description: "Ask a trivia question" },
    reply: "🧠 Which planet has the most moons?",
    button: "🪐 Saturn",
    channel: "games",
    earlier: "trivia time? 🍕",
    names: ["quizzy", "brainy", "pop"],
    emoji: "🧠",
  },
  welcome: {
    command: { name: "welcome", description: "Welcome someone" },
    reply: "👋 Welcome, **kit**! Grab a role in #roles.",
    button: "📜 Rules",
    channel: "general",
    earlier: "say hi to kit, everyone!",
    names: ["penny", "hiya", "doorbell"],
    emoji: "👋",
  },
  facts: {
    command: { name: "fact", description: "A random fun fact" },
    reply: "💡 Honey never spoils.",
    button: "💡 Another one",
    channel: "general",
    earlier: "anyone got a fun fact?",
    names: ["nugget", "sparky", "fact-fox"],
    emoji: "💡",
  },
  hello: {
    command: { name: "hello", description: "Say hi" },
    reply: "👋 Hi there!",
    channel: "general",
    earlier: "morning!",
    names: ["pip", "biscuit", "sprout", "pebble"],
    emoji: "🤖",
  },
};

export function kindOf(words: string): BotKind {
  if (/dice|roll|d20|rpg|d&d|dnd/i.test(words)) return "dice";
  if (/trivia|quiz|question/i.test(words)) return "trivia";
  if (/welcome|greet|rules|new member|onboard/i.test(words)) return "welcome";
  if (/fact/i.test(words)) return "facts";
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

/** A free name close to `base`: `base`, else `base-2`, `base-3`… (cut to fit 32). */
function numbered(base: string, taken: (name: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
}

/** The one-click fix offered under a broken name, or null when there's nothing close that works. */
export function nameFix(name: string, yourNames: readonly string[]): string | null {
  let base = slugName(name);
  if (!base) return null;
  if (RESERVED_NAMES.includes(base)) base = `${base}-bot`;
  const fix = numbered(base, (candidate) => yourNames.includes(candidate) || RESERVED_NAMES.includes(candidate));
  return fix === name ? null : fix;
}

const ASKED = /(?:called|named)\s+["“]?([A-Za-z0-9][\w '-]{0,30}?)["”]?(?=[.,!?]|$|\s+(?:that|who|which|and)\b)/i;

/** The name suggested for a new bot: one it was asked to have ("called Ziggy"), else its kind's first free one. */
export function suggestName(words: string, yourNames: readonly string[]): string {
  const taken = (name: string) => RESERVED_NAMES.includes(name) || yourNames.includes(name);
  const asked = slugName(ASKED.exec(words)?.[1] ?? "");
  const options = asked ? [asked] : KINDS[kindOf(words)].names;
  return options.find((name) => !taken(name)) ?? numbered(options[0], taken);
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
