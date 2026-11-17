import { translate as translateText } from "@/i18n";
import type { ChatMessage, ToolPart } from "@camelai/run/chat";
import type { Bot, BotChanges } from "@/api/types";
import { commandText } from "./commands";
import { type BotRef, byRef, partBot } from "./current-bot";
import { listed } from "./reach-problem";
import { inputOutcome } from "./inputs";
import { toolName } from "./steps";

/**
 * The app's own cards in the chat, after camel-builder's work, not the model's (docs/discord-ui.md): "Publish vN" after
 * a save that leaves the draft ahead of what's live (or camel-builder's own Publish card closed unanswered), and "Add
 * to Discord" after a release that left the bot in no channel. Each bot gets at most one, after the newest of its saves and releases in the chat, so a newer save replaces
 * an older card.
 */

/** The calls a card can follow: a save, or a release. */
const AFTER = new Set(["save", "publish_bot", "rollback_bot"]);

export interface Anchor {
  bot: string;
  /** The call it follows, and whether that was a save (else a release). */
  part: string;
  save: boolean;
}

/** Each bot's newest save or release in the chat that went through, by the call's id. */
export function releaseAnchors(messages: readonly ChatMessage[], bots: readonly BotRef[]): Map<string, Anchor> {
  const newest = new Map<string, Anchor>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool" || !part.name.startsWith("bot__")) continue;
      const name = toolName(part.name);
      // camel-builder's own Publish card closed unanswered (a new message, its expiry): the app's card stands in for it
      // there, so what was saved isn't left unpublished without a word.
      const unanswered = name === "publish_bot" && ["superseded", "expired"].includes(inputOutcome(part as ToolPart));
      if ((part.state !== "done" && !unanswered) || !AFTER.has(name)) continue;
      // A closed call isn't about its bot to partBot (it may have named a wrong one): its argument, if it's theirs.
      const bot = unanswered ? byRef(bots, part.args?.bot) : partBot(part as ToolPart, bots);
      if (bot) newest.set(bot, { bot, part: part.id, save: name === "save" || unanswered });
    }
  }
  return new Map([...newest.values()].map((anchor) => [anchor.part, anchor]));
}

/** The card a bot shows after its anchor, as it is now: null for none, and always for a banned bot (it can't be published or added). */
export function releaseCard(bot: { releasedVersion: number | null; draftChanged: boolean; bindings: readonly unknown[]; banned?: true }, anchor: Anchor, dismissed: { publish: boolean; install: boolean }): "publish" | "install" | null {
  if (bot.banned) return null;
  const ahead = bot.releasedVersion === null || bot.draftChanged;
  if (ahead) return anchor.save && !dismissed.publish ? "publish" : null;
  return bot.bindings.length === 0 && !dismissed.install ? "install" : null;
}

/** Commands as the Publish card lists them: past 4, the first 4 "and 3 more". */
const someOf = (commands: string[]) => listed(commands.length > 4 ? [...commands.slice(0, 4), translateText("{value1} more", { value1: String(commands.length - 4) })] : commands);

/**
 * What publishing changes for the people using a bot, the Publish card's line (the DM's card says the same,
 * src/app/builder-dm.ts publishSummary): the version that's live, then what the next one does: the commands it adds
 * and removes, else that it updates its code (nothing while the changes load, without `nextVersion`). Never live yet,
 * what it takes for people to use them: publishing, and adding it to a server unless it's in a channel already.
 */
export function publishSummary(bot: Pick<Bot, "name" | "app" | "releasedVersion"> & { bindings: readonly unknown[] }, changes: Pick<BotChanges, "files" | "commands"> & Partial<Pick<BotChanges, "nextVersion" | "liveLabel">>): string {
  const added = changes.commands.added.map((name) => commandText(bot, name));
  const removed = changes.commands.removed.map((name) => commandText(bot, name));
  if (bot.releasedVersion === null) {
    return translateText("It isn't live yet.{value1}", { value1: String((added.length ? translateText(" People will be able to use {value1} once you publish it{value2}.", { value1: String(someOf(added)), value2: String((bot.bindings.length ? "" : translateText(" and add it to a server"))) }) : "")) });
  }
  const does = [...(added.length ? [translateText("adds {value1}", { value1: String(someOf(added)) })] : []), ...(removed.length ? [translateText("removes {value1}", { value1: String(someOf(removed)) })] : [])];
  const what = does.length ? does.join(translateText(" and ")) : changes.files.length ? translateText("updates its code") : "";
  return translateText("{value1} is live right now.{value2}", { value1: String(translateText("Version {number}{label}", { number: bot.releasedVersion, label: changes.liveLabel ? ` (${changes.liveLabel})` : "" })), value2: String((what && changes.nextVersion !== undefined ? translateText(" Version {value1} {value2}.", { value1: String(changes.nextVersion), value2: String(what) }) : "")) });
}

const KEY = "camel-bots:release-cards";

/**
 * What the person closed with Not now, kept in this browser: a Publish card, by the save it follows (a newer save
 * offers it again); Add to Discord, by its bot (once per bot).
 */
export function dismissed(): { publish: string[]; install: string[] } {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as { publish?: unknown; install?: unknown } | null;
    const list = (entry: unknown) => (Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : []);
    return { publish: list(value?.publish), install: list(value?.install) };
  } catch {
    return { publish: [], install: [] };
  }
}

export function dismiss(kind: "publish" | "install", id: string) {
  const now = dismissed();
  // The newest few are enough: an older save never gets a card again anyway.
  now[kind] = [...now[kind].filter((entry) => entry !== id), id].slice(-200);
  try {
    localStorage.setItem(KEY, JSON.stringify(now));
  } catch {
    // Storage off: closed for this page only.
  }
}
