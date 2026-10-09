import { findMentions } from "./mentions";
import type { BotRef } from "./current-bot";

/** The message box to camel-builder, and the drafts kept for later, one per bot. */
export interface ChatDraft {
  text: string;
  kept: Readonly<Record<string, string>>;
}

/** The bot a draft is about: the one it starts with an @mention of. */
export function draftBot(text: string, bots: readonly BotRef[]): BotRef | null {
  const trimmed = text.trimStart();
  const first = findMentions(trimmed, bots.map((bot) => bot.name))[0];
  return first && first.start === 0 ? (bots.find((bot) => bot.name === first.name) ?? null) : null;
}

/**
 * The message box when a bot is opened for building (docs/discord-ui.md: Build, ✎, a mention clicked, "Ask camel-builder
 * to fix"): "@name " with the caret after it, or with `ask`, "@name <ask>". What was being written isn't lost:
 * - a draft about another bot is kept for that bot, and comes back when it's built again;
 * - with `ask`, a draft about no bot (or this one) is kept for this bot;
 * - without `ask`, this bot's kept draft comes back, and a draft about no bot gets the mention in front.
 * `keptFor`: the bot whose draft was put aside, for a toast. `caret`: where it goes (null: the end).
 */
export function prefill(draft: ChatDraft, bot: BotRef, bots: readonly BotRef[], ask?: string): ChatDraft & { caret: number | null; keptFor: string | null } {
  const bare = `@${bot.name}`;
  const mention = `${bare} ${ask ?? ""}`;
  const current = draft.text.trim();
  const about = draftBot(current, bots);
  const other = about && about.id !== bot.id ? about : null;
  const kept: Record<string, string> = { ...draft.kept };
  let keptFor: string | null = null;
  // Just its mention ("@quizzy") isn't worth keeping.
  if (other && current !== `@${other.name}`) {
    kept[other.id] = current;
    keptFor = other.name;
  }
  if (ask !== undefined) {
    if (!other && current && current !== bare) {
      kept[bot.id] = current;
      keptFor = bot.name;
    }
    return { text: mention, kept, caret: mention.length, keptFor };
  }
  const restored = kept[bot.id];
  delete kept[bot.id];
  if (restored) return { text: restored, kept, caret: null, keptFor };
  const text = about?.id === bot.id ? current : other || !current ? mention : `${mention}${current}`;
  return { text, kept, caret: about?.id === bot.id ? null : mention.length, keptFor };
}
