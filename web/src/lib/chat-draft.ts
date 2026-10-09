import { findMentions } from "./mentions";
import type { BotRef } from "./current-bot";

/** The message box to camel-builder, and the drafts kept for later, one per bot. */
export interface ChatDraft {
  text: string;
  kept: Readonly<Record<string, string>>;
  /**
   * The text the app last put in the box ("@mochi the roll command is failing, can you fix it?"), for as long as it's
   * there untouched: it's never kept over something the person wrote.
   */
  generated?: string | null;
}

/** What a change to the box leaves: the box, the drafts kept, and the bot whose draft was put aside (for a toast). */
export type Prefilled = ChatDraft & { caret: number | null; keptFor: string | null };

/** The bot a draft is about: the one it starts with an @mention of. */
export function draftBot(text: string, bots: readonly BotRef[]): BotRef | null {
  const trimmed = text.trimStart();
  const first = findMentions(trimmed, bots.map((bot) => bot.name))[0];
  return first && first.start === 0 ? (bots.find((bot) => bot.name === first.name) ?? null) : null;
}

/**
 * Keeps `text` for a bot, unless it's only what the app put in the box, untouched, and that bot has a draft already.
 * A bot with a draft kept gets this one after it, on a new line: neither is lost. Returns whether it kept it.
 */
function keep(kept: Record<string, string>, bot: BotRef, text: string, draft: ChatDraft): boolean {
  const untouched = !!draft.generated && text === draft.generated.trim();
  const before = kept[bot.id];
  if (before && (untouched || before === text || before.split("\n").includes(text))) return false;
  kept[bot.id] = before ? `${before}\n${text}` : text;
  return true;
}

/**
 * The message box when a bot is opened for building (docs/discord-ui.md: Build, ✎, a mention clicked, "Ask camel-builder
 * to fix"): "@name " with the caret after it, or with `ask`, "@name <ask>". What was being written isn't lost:
 * - a draft about another bot is kept for that bot, and comes back when it's built again;
 * - with `ask`, a draft about no bot (or this one) is kept for this bot;
 * - without `ask`, this bot's kept draft comes back, and a draft about no bot gets the mention in front.
 * Text the app put in the box and nobody touched never replaces a kept draft. `caret`: where it goes (null: the end).
 */
export function prefill(draft: ChatDraft, bot: BotRef, bots: readonly BotRef[], ask?: string): Prefilled {
  const bare = `@${bot.name}`;
  const mention = `${bare} ${ask ?? ""}`;
  const current = draft.text.trim();
  const untouched = !!draft.generated && current === draft.generated.trim();
  const about = draftBot(current, bots);
  const other = about && about.id !== bot.id ? about : null;
  const kept: Record<string, string> = { ...draft.kept };
  let keptFor: string | null = null;
  // Just its mention ("@quizzy") isn't worth keeping.
  if (other && current !== `@${other.name}` && keep(kept, other, current, draft)) keptFor = other.name;
  if (ask !== undefined) {
    if (!other && current && current !== bare && keep(kept, bot, current, draft)) keptFor = bot.name;
    return { text: mention, kept, caret: mention.length, keptFor, generated: mention };
  }
  const restored = kept[bot.id];
  delete kept[bot.id];
  if (restored) return { text: restored, kept, caret: null, keptFor, generated: null };
  if (about?.id === bot.id) return { text: current, kept, caret: null, keptFor, generated: untouched ? draft.generated : null };
  // A draft about another bot is set aside (or was only the app's): the bare mention. One about no bot: the mention in front.
  if (other || !current) return { text: mention, kept, caret: mention.length, keptFor, generated: mention };
  return { text: `${mention}${current}`, kept, caret: mention.length, keptFor, generated: null };
}

/**
 * A bot just made opens in the chat (Create), its test channel beside it: a draft that @mentions another bot would keep
 * the panel on that one, so it's set aside for that bot (as Build does), and the box is left empty. A draft about no
 * bot stays where it is.
 */
export function setAside(draft: ChatDraft, bot: BotRef, bots: readonly BotRef[]): Prefilled {
  const current = draft.text.trim();
  const mentioned = findMentions(current, bots.map((candidate) => candidate.name)).at(-1);
  const other = draftBot(current, bots) ?? (mentioned ? (bots.find((candidate) => candidate.name === mentioned.name) ?? null) : null);
  if (!other || other.id === bot.id) return { ...draft, caret: null, keptFor: null };
  const kept: Record<string, string> = { ...draft.kept };
  const keptFor = current !== `@${other.name}` && keep(kept, other, current, draft) ? other.name : null;
  return { text: "", kept, caret: 0, keptFor, generated: null };
}
