/**
 * Start screens: the create flow's first step, "What should your bot do?", made for the page a link came from.
 * camelai.com has a page per bot job (camelai.com/discord/voice-bot, say), and its buttons open `/new?for=<slug>`.
 *
 * To add one, add one entry to START_SCREENS under its slug (lowercase letters, digits and dashes). It sets only what
 * it changes; the rest is DEFAULT_START_SCREEN's. The fields:
 * - `title`: the heading, in place of "What should your bot do?". It also names the box for screen readers.
 * - `subtitle`: the line under it.
 * - `prefill`: what the box starts with, the cursor at its end. Nothing is sent until Continue.
 * - `placeholder`: the grey example in the empty box.
 * - `ideasLabel`, `ideas`: the line over the ideas, and the ideas. One click on an idea puts its `prompt` in the box,
 *   in place of what's there. An empty list shows no ideas (and no line).
 * - `addOnsLabel`, `addOns`, `addOnGroups`: the line over the add-ons ("Add a line:"), and the add-ons, in one row or in groups with a
 *   label each (both may be given: the row comes first). One click on an add-on adds its `sentence` to the end of the
 *   box, on a line of its own, and marks it; another click takes the sentence out again while it's unchanged.
 * - An add-on's `id` is a stable slug: `/new?for=<slug>&add=<id>,<id>` starts with those add-ons on. Unknown ids are
 *   ignored, and nothing else from the address is ever shown as text.
 *
 * The words: plain, short and upbeat. Say what the bot does; never claim what it can't, and stay silent about limits
 * (a "not" only to reassure, as in "we don't keep your audio").
 *
 * A missing or unknown slug is the default screen, as it always was. The slug goes with the create flow's steps (POST
 * /api/me/create-flow), so bots can be counted by the page they came from. What may be promised is what bots really
 * do (docs/bot-authoring.md); start-screens.test.ts checks every entry against START_SCREEN_LIMITS and the rules there.
 * Pure, so it's tested without a browser.
 */
import { MAX_ASK } from "./kickoff";

/** An idea: one click puts its prompt in the box. `newUntil`: marked New until then. */
export interface Idea {
  emoji: string;
  label: string;
  prompt: string;
  newUntil?: number;
}

/** An add-on: one click adds its sentence to the end of the box; another takes it out again. */
export interface AddOn {
  id: string;
  emoji?: string;
  label: string;
  sentence: string;
}

/** Add-ons under a label of their own ("Rules", say). */
export interface AddOnGroup {
  label: string;
  addOns: AddOn[];
}

/** A start screen as written in START_SCREENS: what it leaves out is the default's. */
export interface StartScreenEntry {
  title?: string;
  subtitle?: string;
  prefill?: string;
  placeholder?: string;
  ideasLabel?: string;
  ideas?: Idea[];
  addOnsLabel?: string;
  addOns?: AddOn[];
  addOnGroups?: AddOnGroup[];
}

/** A start screen with everything filled in. `slug`: the one it was opened with, null for the default. */
export interface StartScreen {
  slug: string | null;
  title: string;
  subtitle: string;
  prefill: string;
  placeholder: string;
  ideasLabel: string;
  ideas: readonly Idea[];
  addOnsLabel: string;
  /** The add-ons in their rows: a row without a label (`addOns`), then each group. */
  addOnGroups: ReadonlyArray<{ label: string | null; addOns: readonly AddOn[] }>;
}

/** The longest each piece of text may be (start-screens.test.ts holds every entry to them). */
export const START_SCREEN_LIMITS = { slug: 32, id: 32, title: 60, subtitle: 140, label: 30, placeholder: 120, prompt: 300, sentence: 200, prefill: 600 } as const;

/**
 * Voice chat bot's "New" badge shows until this moment, then goes by itself: about four weeks after voice bots
 * launched.
 */
export const VOICE_NEW_UNTIL = Date.parse("2026-11-17T00:00:00Z");

/**
 * The default screen, which every other one starts from. Its ideas: a voice chat bot first (it joins a voice channel
 * and answers out loud; marked New for a while), then the four simple ones the previews know, then what the first
 * people from camelai.com/discord built most (an AI to chat with, support tickets, moderation, verification and roles).
 */
export const DEFAULT_START_SCREEN: Required<StartScreenEntry> = {
  title: "What should your bot do?",
  subtitle: "Describe it in your own words. You can change anything later.",
  prefill: "",
  placeholder: "Roll dice for our D&D group, with a button to roll again",
  ideasLabel: "Or start from an idea:",
  ideas: [
    { emoji: "🎙️", label: "Voice chat bot", prompt: "A voice chat bot that joins our voice channel and answers out loud when someone says its name", newUntil: VOICE_NEW_UNTIL },
    { emoji: "🎲", label: "Dice roller", prompt: "Roll dice for our D&D group, with a button to roll again" },
    { emoji: "🧠", label: "Trivia night", prompt: "Post a trivia question when asked, with answer buttons, and keep score" },
    { emoji: "👋", label: "Welcome people", prompt: "Welcome new members with a friendly message and show them the rules" },
    { emoji: "💡", label: "Fun facts", prompt: "Share a fun fact when asked, and one every morning" },
    { emoji: "💬", label: "AI chat buddy", prompt: "A friendly AI character people can chat with when they mention it, that remembers the conversation" },
    { emoji: "🎫", label: "Support tickets", prompt: "Let members open a support ticket with a button, so staff can claim, answer and close it" },
    { emoji: "🛡️", label: "Moderation", prompt: "Give moderators /warn, /kick and /ban commands, and keep a list of each member's warnings" },
    { emoji: "✅", label: "Verify and roles", prompt: "Post a verify button that gives new members a role, and let people pick their own roles" },
  ],
  addOnsLabel: "Add a line:",
  addOns: [],
  addOnGroups: [],
};

/**
 * The start screens by slug (`/new?for=<slug>`), one per camelai.com page. Only what bots really do: no role,
 * @everyone or @here pings (bots' messages never ping them), nothing that moves, mutes or disconnects people in a voice
 * call, no music or set spoken lines, and nothing that needs an API key the bot would have to keep.
 */
export const START_SCREENS: Record<string, StartScreenEntry> = {
  // camelai.com/discord/voice-bot
  voice: {
    title: "What should your voice bot do?",
    subtitle: "It joins your voice channel and talks with you as any character you like. Describe it, or pick an idea and make it yours.",
    placeholder: "A voice bot that joins our game nights and answers questions out loud",
    ideas: [
      { emoji: "🎙️", label: "Voice helper", prompt: "A friendly helper that hangs out in our voice channel and answers our questions out loud" },
      { emoji: "🎮", label: "Game buddy", prompt: "A funny game buddy in our voice chat that answers game questions while we play" },
      { emoji: "📝", label: "Call recap", prompt: "Listen in our voice call and post a short recap with the action items when someone uses /recap" },
      { emoji: "🧠", label: "Trivia host", prompt: "Host a trivia game out loud in our voice channel and keep everyone's score" },
      { emoji: "🐉", label: "Dungeon Master", prompt: "Run our D&D game out loud as a Dungeon Master in our voice channel" },
      { emoji: "🏴‍☠️", label: "Pirate captain", prompt: "A grumpy pirate captain who talks with us in our voice channel and stays in character" },
    ],
    addOns: [
      { id: "character-voice", label: "Speak in a fun voice", sentence: "Speak in a fun character voice, like a cheerful cartoon cat." },
      { id: "auto-join", label: "Join and leave by itself", sentence: "Join by itself when someone enters our voice channel, and leave when everyone's gone." },
      { id: "name-only", label: "Only answer to its name", sentence: "Only answer when someone says its name." },
      { id: "web", label: "Search the web", sentence: "Look things up on the web when someone asks about news, weather or game scores." },
    ],
  },
  // camelai.com/discord/moderation-bot
  moderation: {
    title: "What should your moderation bot do?",
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Give moderators /warn, /timeout, /kick and /ban commands, and keep a list of each member's warnings.",
    placeholder: "Give moderators /warn, /kick and /ban commands",
    ideas: [],
    addOnGroups: [
      {
        label: "Rules",
        addOns: [
          { id: "warnings", label: "Time out at 3 warnings", sentence: "Time members out for an hour at their third warning." },
          { id: "blocked-words", label: "Block words", sentence: "Let moderators keep a list of blocked words with /blockword, delete messages that use them, and tell the sender privately why." },
          { id: "mass-deletes", label: "Stop mass channel deletes", sentence: "If anyone deletes more than 3 channels or roles in a minute, take their roles away and post an alert in a #mod-log channel." },
        ],
      },
      {
        label: "Logs and commands",
        addOns: [
          { id: "embeds", label: "Log mod actions", sentence: "Post each warning, timeout, kick and ban in a #mod-log channel as a red embed with the member's picture." },
          { id: "edit-log", label: "Log edits and deletes", sentence: "Log edited and deleted messages in a #mod-log channel, showing what they said before." },
          { id: "purge", label: "Bulk-delete messages", sentence: "Give moderators a /purge command that deletes as many recent messages as they choose, up to 100." },
        ],
      },
    ],
  },
  // camelai.com/discord/roblox-bot
  roblox: {
    title: "What should your Roblox Discord bot do?",
    subtitle: "It runs your server's sessions, shifts and staff right from Discord. Describe it in your own words.",
    placeholder: "Post an SSU vote for our police roleplay server",
    ideas: [
      { emoji: "🚓", label: "SSU votes", prompt: "Post an SSU vote for our police and fire roleplay server. When 5 people vote, announce the SSU and mention everyone who voted" },
      { emoji: "⏱️", label: "Shift logs", prompt: "Let officers and firefighters clock in and out of shifts, and post a weekly leaderboard of hours" },
      { emoji: "📋", label: "Applications", prompt: "Take police and fire department applications in a form, with Accept and Deny buttons that give the role" },
      { emoji: "⚠️", label: "Infraction logs", prompt: "Let staff give members strikes with a reason, log each one in #infractions, and show anyone's record with /strikes" },
      { emoji: "📢", label: "Server updates", prompt: "Let staff type update notes into a form, and post them in #updates as a nice announcement" },
      { emoji: "🏆", label: "Tournaments", prompt: "Run tournaments with sign-ups and brackets, and post each round's results" },
    ],
  },
};

/** The start screen for `/new?for=<slug>`: its entry, with the default's for what it leaves out; or the default. */
export function startScreen(slug: string | null | undefined): StartScreen {
  const key = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  // Its own entries only: never one of every object's ("constructor", "__proto__").
  const entry = Object.hasOwn(START_SCREENS, key) ? START_SCREENS[key] : undefined;
  const screen = { ...DEFAULT_START_SCREEN, ...entry };
  const flat = entry?.addOns ?? DEFAULT_START_SCREEN.addOns;
  return {
    slug: entry ? key : null,
    title: screen.title,
    subtitle: screen.subtitle,
    prefill: screen.prefill,
    placeholder: screen.placeholder,
    ideasLabel: screen.ideasLabel,
    ideas: screen.ideas,
    addOnsLabel: screen.addOnsLabel,
    addOnGroups: [...(flat.length ? [{ label: null, addOns: flat }] : []), ...screen.addOnGroups.filter((group) => group.addOns.length)],
  };
}

/** Every add-on of a screen, in order. */
export const allAddOns = (screen: Pick<StartScreen, "addOnGroups">): AddOn[] => screen.addOnGroups.flatMap((group) => group.addOns);

/** What the box starts with: a prompt it was given, else the screen's prefill (nothing for most). */
export function startWords(screen: Pick<StartScreen, "prefill">, prompt?: string | null): string {
  return prompt?.trim() ? prompt : screen.prefill;
}

/**
 * What step 1 starts with: its words (startWords), then the add-ons asked for by id (`add=embeds,purge`), each added
 * once, in that order. Ids the screen doesn't have are ignored.
 */
export function startState(screen: StartScreen, { prompt, add }: { prompt?: string | null; add?: string | null } = {}): { words: string; added: string[] } {
  let state = { words: startWords(screen, prompt), added: [] as string[] };
  const addOns = allAddOns(screen);
  for (const id of (add ?? "").split(",")) {
    const addOn = addOns.find((candidate) => candidate.id === id.trim().toLowerCase());
    if (addOn && !state.added.includes(addOn.id)) state = toggleAddOn(state, addOn);
  }
  return state;
}

/** `text` with `sentence` on a line of its own at the end; null when that would be longer than the box takes. */
export function addSentence(text: string, sentence: string, max = MAX_ASK): string | null {
  const kept = text.replace(/[ \t]+$/, "");
  const next = !kept.trim() ? sentence : kept.endsWith("\n") ? `${kept}${sentence}` : `${kept}\n${sentence}`;
  return next.length > max ? null : next;
}

/**
 * `text` without `sentence`, while it's still a line of its own as it was added (the last such line); null when it
 * isn't, because it was changed or deleted: then the text is left as it is.
 */
export function removeSentence(text: string, sentence: string): string | null {
  const lines = text.split("\n");
  for (let at = lines.length - 1; at >= 0; at--) {
    if (lines[at].trim() !== sentence) continue;
    lines.splice(at, 1);
    return lines.join("\n");
  }
  return null;
}

/**
 * An add-on clicked: one not added yet adds its sentence and is marked (by its id); one added takes its sentence out
 * again if it's still there unchanged, and is unmarked either way. One that doesn't fit in the box changes nothing.
 */
export function toggleAddOn(state: { words: string; added: readonly string[] }, addOn: AddOn): { words: string; added: string[] } {
  if (state.added.includes(addOn.id)) {
    return { words: removeSentence(state.words, addOn.sentence) ?? state.words, added: state.added.filter((id) => id !== addOn.id) };
  }
  const words = addSentence(state.words, addOn.sentence);
  return words === null ? { words: state.words, added: [...state.added] } : { words, added: [...state.added, addOn.id] };
}
