// The mod log: one entry per action and automod catch, in the server's "Mod log channel" (through core.post, which
// counts refusals and shows them in /settings, so a missing channel never breaks moderation). An embed, so the
// mentions in it don't ping anyone; the message's text in a code block, cut to LOG_TEXT_MAX, so its links don't work.
import { channelMention, fitText, userMention } from "../core/index.ts";
import { LOG_TEXT_MAX } from "./config.ts";
import type { ModerationCore } from "./settings.ts";

export interface LogEntry {
  /** "Warned", "Automod deleted a message". */
  title: string;
  /** COLORS.warn, COLORS.bad… */
  color: number;
  /** Who it was done to (none for a purge of everyone's messages). */
  member?: { id: string; name?: string };
  /** The moderator; null for automod. */
  by: { id: string } | null;
  reason: string;
  /** Where it happened (an automod catch's channel). */
  channel?: string;
  /** The message's text (an automod catch's). */
  text?: string;
  /** More lines: "Warning #3 · 3 active · timed out for 1h". */
  notes?: string[];
}

export async function modLog(core: ModerationCore, guild: string, channel: string | null, entry: LogEntry): Promise<void> {
  if (!channel) return;
  const lines = [
    ...(entry.member ? [`**Member**: ${userMention(entry.member.id)}${entry.member.name ? ` (${fitText(entry.member.name, 40)})` : ""}`] : []),
    `**By**: ${entry.by ? userMention(entry.by.id) : "Automod"}`,
    `**Why**: ${fitText(entry.reason, 300)}`,
    ...(entry.channel ? [`**Where**: ${channelMention(entry.channel)}`] : []),
    ...(entry.notes ?? []),
    ...(entry.text ? [codeBlock(entry.text)] : []),
  ];
  await core.post({ guild, channel, purpose: "mod-log" }, {
    embeds: [{ title: entry.title, description: lines.join("\n"), color: entry.color, ...(entry.member ? { footer: { text: `User ID ${entry.member.id}` } } : {}) }],
  });
}

/** A message's text as written, links and markdown inert. */
function codeBlock(text: string): string {
  return `\`\`\`\n${fitText(text.replace(/`/g, "ˋ"), LOG_TEXT_MAX)}\n\`\`\``;
}
