import { translate as translateText } from "@/i18n";
import { knownName, knownNameRefusal, newNameRefusal } from "@shared/known-names";
import { slugName, uniqueName } from "./naming";
import { looksLikeToken } from "./token";
import type { CreateFlowStep } from "@shared/create-flow-steps";

/** A bot token typed or pasted where a name goes: a name is public, so it's never sent. */
const TOKEN_AS_NAME = "That looks like a bot token, not a name. Names are public, so clear it (and reset the token on Discord if it's real).";

/**
 * The Discord-style UI's create flow (docs/discord-ui.md, "Making a bot"): one stepped flow for everyone, with what it
 * suggests from "What should your bot do?". Pure, so it's tested without a browser.
 */

/** The steps, as the server records which one a new user reached (src/shared/create-flow-steps.ts). */
export type FlowStep = CreateFlowStep;
/** How the bot appears in Discord: as camel (Camel's shared app), or as its own Discord app. */
export type AppChoice = "camel" | "own";

/** What's chosen so far, kept while going back and forth. No bot is made until Create. */
export interface FlowDraft {
  words: string;
  /**
   * False until Continue leaves step 1 in this visit: a start screen's prefill (or the words a reload brought back) is
   * shown on step 1 before anything is built from it. Unset counts as done, as before start screens.
   */
  described?: boolean;
  app: AppChoice;
  /** Changed on "Name your bot"; unset, it's the suggestion. */
  name?: string;
  /** Its picture: an emoji on a colour (picked together; unset, the suggestion), or on Camel's app an upload instead. */
  emoji?: string;
  color?: string;
  picture?: string;
  /** On Camel's app: camel takes on its name and picture in its servers (its server profile); unset, yes. */
  discordLook?: boolean;
  /** That look's banner (a data: URI) and About me, both optional. */
  banner?: string;
  about?: string;
  /** Your own app: the one connected (or connected before) on "Connect your Discord app". */
  appId?: string;
  /** It was picked from the apps you connected before, not connected with a token now. */
  appBefore?: boolean;
  /** What checking its token found: Requires OAuth2 Code Grant is on, so adding it to servers won't work. */
  codeGrant?: boolean;
  /** Changes to its name and picture on "Name your bot", pushed to Discord at Create; unset, Discord's. */
  appName?: string;
  /** A new picture for your own app; null keeps the one Discord has, its default for an app with none. */
  appPicture?: AppPicture | null;
  /** A new banner for your own app (a data: URI), or null for none; unset, Discord's. */
  appBanner?: string | null;
  /** Its own app's About me; unset, Discord's. */
  appAbout?: string;
}

/** A new picture for your own app: an emoji on a colour (`emoji`, `color`), or an upload, as the image Discord gets. */
export interface AppPicture {
  emoji?: string;
  color?: string;
  uri: string;
}

/** Where step 1's words are kept in the tab (sessionStorage) when Continue leaves it: keptWords. */
const KEPT_WORDS = "camel-bots:new:words";

type WordsStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Keep step 1's words, as Continue leaves it, with the start screen they were written on (`screen`, its slug or null),
 * so a reload past step 1 brings them back (keptWords) rather than the screen's prefill. Without storage, nothing.
 */
export function keepWords(storage: WordsStore | null, screen: string | null, words: string): void {
  try {
    storage?.setItem(KEPT_WORDS, JSON.stringify({ screen, words }));
  } catch {
    // Storage off or full: a reload starts step 1 afresh.
  }
}

/** The words kept for `screen` (keepWords), or null: none, another screen's, or unreadable. */
export function keptWords(storage: WordsStore | null, screen: string | null): string | null {
  try {
    const kept: unknown = JSON.parse(storage?.getItem(KEPT_WORDS) ?? "null");
    if (!kept || typeof kept !== "object") return null;
    const { screen: from, words } = kept as { screen?: unknown; words?: unknown };
    return from === screen && typeof words === "string" && words.trim() ? words : null;
  } catch {
    return null;
  }
}

/** Forget the kept words: the bot is made. */
export function forgetWords(storage: WordsStore | null): void {
  try {
    storage?.removeItem(KEPT_WORDS);
  } catch {
    // Storage off.
  }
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
export function reachableStep(asked: FlowStep | undefined, draft: Pick<FlowDraft, "words" | "app" | "described">, connected = false): FlowStep {
  const steps = flowSteps(draft.app);
  const at = asked ? steps.indexOf(asked) : 0;
  // A step this choice doesn't have (connect, on Camel's app): back to the choice.
  if (at < 0) return "app";
  for (const step of steps.slice(0, at)) {
    if (step === "describe" && (!draft.words.trim() || draft.described === false)) return step;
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
  /** Its own app's custom status and About me, in the profile previews. */
  profile: { status: string; about: string };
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
    profile: { status: "🎲 Rolling dice", about: "Rolls dice for your game night." },
  },
  trivia: {
    command: { name: "trivia", description: "Ask a trivia question" },
    reply: "🧠 Which planet has the most moons?",
    button: "🪐 Saturn",
    channel: "games",
    earlier: "trivia time? 🍕",
    names: ["quizzy", "brainy", "pop"],
    emoji: "🧠",
    profile: { status: "🎯 Playing trivia", about: "Posts trivia questions and keeps score." },
  },
  welcome: {
    command: { name: "welcome", description: "Welcome someone" },
    reply: "👋 Welcome, **kit**! Grab a role in #roles.",
    button: "📜 Rules",
    channel: "general",
    earlier: "say hi to kit, everyone!",
    names: ["penny", "hiya", "doorbell"],
    emoji: "👋",
    profile: { status: "👋 Welcoming people", about: "Says hi to new members and shows the rules." },
  },
  facts: {
    command: { name: "fact", description: "A random fun fact" },
    reply: "💡 Honey never spoils.",
    button: "💡 Another one",
    channel: "general",
    earlier: "anyone got a fun fact?",
    names: ["nugget", "sparky", "fact-fox"],
    emoji: "💡",
    profile: { status: "💡 Sharing fun facts", about: "A fun fact when you ask, and one every morning." },
  },
  hello: {
    command: { name: "hello", description: "Say hi" },
    reply: "👋 Hi there!",
    channel: "general",
    earlier: "morning!",
    names: ["pip", "biscuit", "sprout", "pebble"],
    emoji: "🤖",
    profile: { status: "👋 Saying hi", about: "Says hi back." },
  },
};

/** An own app's name before it's connected: the suggested one, capitalized ("mochi" → "Mochi"). */
export const appName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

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
 * roll`) and how people address it (`mochi, roll`), so the server takes `^[a-z0-9_-]{1,32}$`, not a reserved name, not
 * a known one (a popular bot's, or Discord's or camel's own: `@shared/known-names`), and one name per bot among your bots.
 * ("Name your bot" makes capitals lowercase and spaces dashes as you type, so neither gets here.)
 */
export function nameProblem(name: string, yourNames: readonly string[]): string | null {
  if (!name) return translateText("Give it a name.");
  if (looksLikeToken(name)) return translateText(TOKEN_AS_NAME);
  if (name.length > 32) return translateText("Use 32 characters or fewer.");
  if (!/^[a-z0-9_-]+$/.test(name)) return translateText("Use letters, numbers, - or _.");
  if (RESERVED_NAMES.includes(name)) return translateText("“{value1}” is saved for Camel itself. Pick another name.", { value1: String(name) });
  const known = knownNameRefusal(name);
  if (known) return known.text;
  if (yourNames.includes(name)) return translateText("You already have a bot called {value1}.", { value1: String(name) });
  return null;
}

/** Whether a name is refused as a known one (a popular bot's, Discord's or camel's own), so nothing shows it as the bot's. */
export const isKnownName = (name: string) => knownName(name) !== null;

/**
 * The one-click fix offered under a broken name, or null when there's nothing close that works. For a known name (or
 * a reserved one whose "-bot" is known: camel-bot), no copy of it, which is still that name: the name camel suggested
 * for this bot (`suggested`), while it's fine and isn't the one typed.
 */
export function nameFix(name: string, yourNames: readonly string[], suggested?: string): string | null {
  if (looksLikeToken(name)) return null;
  let base = slugName(name);
  if (!base) return null;
  const taken = [...yourNames, ...RESERVED_NAMES];
  if (RESERVED_NAMES.includes(base)) base = `${base}-bot`;
  if (isKnownName(base)) return suggested && suggested !== name && !nameProblem(suggested, yourNames) ? suggested : null;
  const fix = uniqueName(base, taken);
  return fix === name ? null : fix;
}

/**
 * Words that follow "named" or "called" without being a name ("a thread named after the show", "called something
 * like"): never taken as the name asked for.
 */
const NOT_A_NAME = [
  "a", "after", "an", "and", "as", "by", "each", "every", "for", "from", "her", "his", "in", "it", "its", "like", "me",
  "my", "of", "on", "or", "our", "out", "something", "that", "the", "their", "them", "this", "to", "up", "whatever",
  "when", "with", "your",
];
/**
 * A name it was asked to have: one word ("called Ziggy for my server"), or several in quotes ("named “Ziggy Stardust”"),
 * the first "named" or "called" that is followed by one.
 */
const ASKED = new RegExp(`\\b(?:called|named)\\s+(?:["“]([^"”]{1,32})["”]|(?!(?:${NOT_A_NAME.join("|")})(?![\\w-]))([A-Za-z0-9][\\w-]{0,31}))`, "i");

/**
 * The name suggested for a new bot: one it was asked to have, else its kind's first free one (`kind`: a start screen's,
 * else guessed from the words). A name Camel keeps gets "-bot" ("named help" is help-bot), a known one (a popular
 * bot's, Discord's or camel's own: "named MEE6") the kind's names instead, and a taken one a number, as the server
 * makes names. It's never one the server refuses: an idea's link makes its bot with it, without a name step.
 */
export function suggestName(words: string, yourNames: readonly string[], kind: BotKind = kindOf(words)): string {
  const taken = [...yourNames, ...RESERVED_NAMES];
  const match = ASKED.exec(words);
  let asked = slugName(match?.[1] ?? match?.[2] ?? "");
  if (RESERVED_NAMES.includes(asked)) asked = `${asked}-bot`;
  if (isKnownName(asked)) asked = "";
  const options = asked ? [asked] : KINDS[kind].names;
  return options.find((name) => !taken.includes(name)) ?? uniqueName(options[0], taken);
}

/**
 * The colours an emoji picture is drawn on, to pick from: the presets' colours from the start, so every emoji keeps its
 * own as its default (and a bot made before colours could be picked looks as it did).
 */
export const PICTURE_PALETTE: ReadonlyArray<{ color: string; name: string }> = [
  { color: "#c0392b", name: "Red" },
  { color: "#e67e22", name: "Orange" },
  { color: "#c99a2e", name: "Gold" },
  { color: "#7cb342", name: "Lime" },
  { color: "#23a55a", name: "Green" },
  { color: "#16a085", name: "Teal" },
  { color: "#2e86c1", name: "Blue" },
  { color: "#5865f2", name: "Indigo" },
  { color: "#9b59b6", name: "Purple" },
  { color: "#e0457b", name: "Pink" },
  { color: "#4f545c", name: "Grey" },
];

/**
 * Each emoji to pick from (as the API stores it, `avatarEmoji`) and its own colour, the default behind it: what bots are
 * for first (games, trivia, welcomes, facts, reminders, moderation, polls, tickets, events…), then some fun ones.
 */
export const PICTURE_COLORS: Record<string, string> = {
  "🎲": "#5865f2",
  "🧠": "#e67e22",
  "👋": "#23a55a",
  "💡": "#c99a2e",
  "🤖": "#4f545c",
  "🐙": "#9b59b6",
  "🎵": "#e0457b",
  "💬": "#2e86c1",
  "⏰": "#c0392b",
  "🛡️": "#16a085",
  "📊": "#7cb342",
  "🎮": "#5865f2",
  "🏆": "#c99a2e",
  "🎯": "#c0392b",
  "🎉": "#e0457b",
  "📅": "#2e86c1",
  "📢": "#e67e22",
  "🎫": "#16a085",
  "✅": "#23a55a",
  "🔒": "#4f545c",
  "🗳️": "#2e86c1",
  "📝": "#16a085",
  "📚": "#9b59b6",
  "💰": "#7cb342",
  "🍕": "#e67e22",
  "🐱": "#c99a2e",
  "🐸": "#23a55a",
  "🦊": "#e67e22",
  "🚀": "#9b59b6",
  "✨": "#5865f2",
  "🔥": "#c0392b",
  "💜": "#9b59b6",
  "☀️": "#c99a2e",
  "🌙": "#2e86c1",
  "🌵": "#7cb342",
  "🍄": "#c0392b",
};

/** The emoji to pick from, in that order. */
export const PICTURES = Object.keys(PICTURE_COLORS);

/** The colour an emoji picture is drawn on: the one picked, else the emoji's own; null for an emoji with neither. */
export const pictureColor = (emoji: string, color?: string | null): string | null => color ?? PICTURE_COLORS[emoji] ?? null;

/** A picture as two of your bots must never share it: an emoji on its colour (the same emoji on another is another). */
export const pictureKey = (emoji: string, color?: string | null) => `${emoji} ${pictureColor(emoji, color) ?? ""}`;

/**
 * The pictures your bots show in the rail, as `pictureKey`s: their emoji on their colour. One showing an uploaded
 * picture, or its own app's, never looks like another.
 */
export const usedPictures = (bots: ReadonlyArray<{ avatarEmoji: string; avatarColor?: string | null; picture?: string | null; app?: { avatarUrl: string | null } | null }>): string[] =>
  bots.filter((bot) => !(bot.app ? bot.app.avatarUrl : bot.picture)).map((bot) => pictureKey(bot.avatarEmoji, bot.avatarColor));

/**
 * The colour picking `emoji` gives: its own when that's free, else the next free one after it (so emoji taken on
 * their own colours don't all turn the same one); null when it's taken on every colour.
 */
export function freeColor(emoji: string, used: readonly string[]): string | null {
  const own = pictureColor(emoji);
  if (own && !used.includes(pictureKey(emoji, own))) return own;
  const from = Math.max(0, PICTURE_PALETTE.findIndex(({ color }) => color === own) + 1);
  const order = [...PICTURE_PALETTE.slice(from), ...PICTURE_PALETTE.slice(0, from)];
  return order.find(({ color }) => !used.includes(pictureKey(emoji, color)))?.color ?? null;
}

/** An emoji on a colour. */
export interface EmojiPicture {
  emoji: string;
  color: string;
}

/** The pictures to pick, one per emoji, each on the colour picking it gives, so two bots never look the same in the rail. */
export const freePictures = (used: readonly string[]): EmojiPicture[] =>
  PICTURES.flatMap((emoji) => {
    const color = freeColor(emoji, used);
    return color ? [{ emoji, color }] : [];
  });

/**
 * What's wrong with a name for your own app, by Discord's rule for a bot's name, or null. A new one can't be a known
 * bot's or Discord's own, as the server says; `current`, the name the app has on Discord, stays however it's written.
 */
export function appNameProblem(name: string, current?: string): string | null {
  const trimmed = name.trim();
  if (looksLikeToken(trimmed)) return translateText(TOKEN_AS_NAME);
  if (trimmed.length < 2) return translateText("Use at least 2 characters.");
  if (trimmed.length > 32) return translateText("Use 32 characters or fewer.");
  return newNameRefusal(trimmed, current)?.text ?? null;
}

/**
 * Whether a bot reads ordinary messages, not only commands and buttons, guessed from what it should do: then its own
 * app needs Discord's Message Content setting. (Once it's built, `POST /api/bots/{id}/check` knows for sure.)
 */
export function readsMessages(words: string): boolean {
  return /\b(chat(s|ting)?|talk(s|ing)? (to|with)|keywords?|(when|whenever|if) (someone|anyone|people|somebody|a member) (says?|types?|writes?|posts?|sends?|asks?|mentions?)|reads? (every|all|the|their|people's|new)?\s?messages|respond(s|ing)? to (messages|people|anyone|everyone|questions)|repl(y|ies|ying) to (messages|people|anyone|everyone|questions)|listens?( for)?|answers? questions)\b/i.test(words);
}

/**
 * The kind's own picture when it's free (its emoji on its own colour), else the first emoji free on its own colour,
 * else the kind's emoji on a free colour (or on its own, when everything is taken).
 */
export function suggestPicture(words: string, used: readonly string[], kind: BotKind = kindOf(words)): EmojiPicture {
  const own = KINDS[kind].emoji;
  const onOwn = (emoji: string) => !used.includes(pictureKey(emoji));
  const emoji = onOwn(own) ? own : (PICTURES.find(onOwn) ?? own);
  return { emoji, color: freeColor(emoji, used) ?? pictureColor(emoji) ?? "#4f545c" };
}
