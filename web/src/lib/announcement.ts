import type { Me } from "@/api/types";
import { announcementRunning, VOICE_ANNOUNCEMENT, type Announcement } from "@shared/announcements";
import type { ChatDraft } from "./chat-draft";
import type { BotRef } from "./current-bot";
import type { LiveBarState } from "./live-bar";

/**
 * Announcements above the chat's message box (@shared/announcements; pages/discord/chat/announcement-bar.tsx): a bar
 * telling builders about something new, with a button that puts a message ready to send in the box (Try it) and an ×.
 * The server says who gets one (/api/me's `announcements`) and keeps what happened, per account: Try it or × closes it
 * for good, on every device.
 */

/** Each one's words: its headline, the line under it, its button, and what the button puts in the box. */
export interface AnnouncementCopy {
  headline: string;
  line: string;
  button: string;
  /** About the bot the chat is about, or, with none, a new one. */
  prompt: (bot: BotRef | null) => string;
}
export const ANNOUNCEMENT_COPY: Record<Announcement, AnnouncementCopy> = {
  [VOICE_ANNOUNCEMENT]: {
    headline: "Your bots can talk in voice chat now",
    line: "They join your voice channel, listen, and answer out loud in a voice you pick.",
    button: "Try it",
    prompt: (bot) =>
      bot
        ? `Make @${bot.name} join our voice channel when we use /join, and talk out loud.`
        : "Make me a voice chat bot that joins our voice channel when we use /join, and answers out loud when someone says its name.",
  },
};

/** What shows above the message box: the chat's bot's LiveBar, an announcement, or nothing. */
export type BoxBar = { kind: "live"; bar: LiveBarState } | { kind: "announcement"; announcement: Announcement } | null;

/**
 * One bar at a time above the box. The LiveBar of the bot the chat is about (changes not live, in no channel) is a
 * must-do, so it wins. While what it reads is still loading (`settled` false) nothing shows, so an announcement never
 * shows only to give way a moment later. Then the first announcement the person gets that's still running and wasn't
 * closed in this tab.
 */
export function boxBar(input: {
  live: { bar: LiveBarState | null; settled: boolean };
  me: Pick<Me, "announcements"> | null | undefined;
  closed: ReadonlySet<string>;
  now: number;
}): BoxBar {
  const { live, me, closed, now } = input;
  if (live.bar) return { kind: "live", bar: live.bar };
  if (!live.settled) return null;
  const announcement = me?.announcements.find((id) => !closed.has(id) && announcementRunning(id, now));
  return announcement ? { kind: "announcement", announcement } : null;
}

/**
 * The message box after Try it: the prompt, in place of an empty box, of what the app put there that nobody changed
 * (Build's "@mochi "), or of a bare @mention. Otherwise it goes after what the person wrote, on a new line, so none of
 * that is lost.
 */
export function withPrompt(draft: ChatDraft, prompt: string, bots: readonly BotRef[]): ChatDraft {
  const current = draft.text.trim();
  const untouched = !!draft.generated && current === draft.generated.trim();
  if (!current || untouched || bots.some((bot) => current === `@${bot.name}`)) return { ...draft, text: prompt, generated: prompt };
  return { ...draft, text: `${draft.text.trimEnd()}\n${prompt}`, generated: null };
}
