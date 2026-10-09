import type { ChatMessage, ToolPart } from "@camelai/run/chat";
import { type BotRef, partBot } from "./current-bot";
import { toolName } from "./steps";

/**
 * The app's own cards in the chat, after camel-builder's work, not the model's (docs/discord-ui.md): "Publish vN" after
 * a save that leaves the draft ahead of what's live, and "Add to Discord" after a release that left the bot in no
 * channel. Each bot gets at most one, after the newest of its saves and releases in the chat, so a newer save replaces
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
      if (part.type !== "tool" || part.state !== "done" || !part.name.startsWith("bot__")) continue;
      const name = toolName(part.name);
      if (!AFTER.has(name)) continue;
      const bot = partBot(part as ToolPart, bots);
      if (bot) newest.set(bot, { bot, part: part.id, save: name === "save" });
    }
  }
  return new Map([...newest.values()].map((anchor) => [anchor.part, anchor]));
}

/** The card a bot shows after its anchor, as it is now: null for none. */
export function releaseCard(bot: { releasedVersion: number | null; draftChanged: boolean; bindings: readonly unknown[] }, anchor: Anchor, dismissed: { publish: boolean; install: boolean }): "publish" | "install" | null {
  const ahead = bot.releasedVersion === null || bot.draftChanged;
  if (ahead) return anchor.save && !dismissed.publish ? "publish" : null;
  return bot.bindings.length === 0 && !dismissed.install ? "install" : null;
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
