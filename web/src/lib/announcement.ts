import { translate as translateText } from "@/i18n";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import type { Me } from "@/api/types";
import { announcementRunning, isWindowAnnouncement, WINDOW_ANNOUNCEMENTS, CREATOR_ANNOUNCEMENT, INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT, type Announcement, type WindowAnnouncement } from "@shared/announcements";
import type { ChatDraft } from "./chat-draft";
import type { BotRef } from "./current-bot";
import type { LiveBarState } from "./live-bar";
import type { CreditsBar } from "./usage";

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
  prompt?: (bot: BotRef | null) => string;
  opens?: "gift";
  /** A page of its own, in place of a message or the paywall. */
  to?: "/creators";
}
export type BarAnnouncement = Exclude<Announcement, WindowAnnouncement>;
export const ANNOUNCEMENT_COPY = {
  [CREATOR_ANNOUNCEMENT]: {
    headline: "Post videos, get 5 times the free AI",
    get line() { return translateText("Creators get 5 times the free AI for camel-builder and your bots. No big following needed."); },
    button: "See how",
    to: "/creators" as const,
  },
  [INVITE_ANNOUNCEMENT]: {
    get headline() { return translateText("Invite friends, get {credits} free credits", { credits: REFERRAL_CREDITS }); },
    get line() { return translateText("A friend who signs up with your link gets {credits} too.", { credits: REFERRAL_CREDITS }); },
    button: "Get my link",
    opens: "gift" as const,
  },
  [VOICE_ANNOUNCEMENT]: {
    headline: "Your bots can talk in voice chat now",
    line: "They join your voice channel, listen, and answer out loud in a voice you pick.",
    button: "Try it",
    prompt: (bot: BotRef | null) =>
      bot
        ? translateText("Make @{value1} talk in voice chat. It should join our voice channel and answer out loud.", { value1: String(bot.name) })
        : "Make me a voice chat bot. It joins our voice channel and answers out loud when someone says its name.",
  },
} satisfies Record<BarAnnouncement, AnnouncementCopy>;

/** What shows above the message box: the chat's bot's LiveBar, a usage or credits bar, an announcement, or nothing. */
export type BoxBar = { kind: "live"; bar: LiveBarState } | { kind: "usage"; level: "low" | "out" } | { kind: "credits"; level: CreditsBar } | { kind: "announcement"; announcement: BarAnnouncement } | null;

/**
 * One bar at a time above the box. The LiveBar of the bot the chat is about (changes not live, in no channel) is a
 * must-do, so it wins. While what it reads is still loading (`settled` false) nothing shows, so an announcement never
 * shows only to give way a moment later. Usage comes next (camel-builder's free AI with no credits held), then credits
 * (lib/usage.ts creditsBar: only while some are held, so the two never meet), then the first announcement still
 * running that wasn't closed in this tab. A window that may show or has shown keeps announcement bars off this load.
 */
export function boxBar(input: {
  live: { bar: LiveBarState | null; settled: boolean };
  me: Pick<Me, "announcements" | "referrals"> | null | undefined;
  usage: "low" | "out" | null;
  credits?: CreditsBar | null;
  closed: ReadonlySet<string>;
  /** A window may still show, or has shown, on this page load. */
  windowLoad: boolean;
  now: number;
}): BoxBar {
  const { live, me, usage, credits, closed, now } = input;
  if (!live.settled) return null;
  if (live.bar) return { kind: "live", bar: live.bar };
  if (usage) return { kind: "usage", level: usage };
  if (credits) return { kind: "credits", level: credits };
  if (input.windowLoad) return null;
  const announcement = me?.announcements.find((id): id is BarAnnouncement => !isWindowAnnouncement(id) && !closed.has(id) && announcementRunning(id, now) && (id !== INVITE_ANNOUNCEMENT || me.referrals === true));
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

/** First eligible, running, unclosed window announcement in `WINDOW_ANNOUNCEMENTS` priority order. */
export function activeWindowAnnouncement(announcements: readonly Announcement[], closed: ReadonlySet<string>, now: number): WindowAnnouncement | null {
  return WINDOW_ANNOUNCEMENTS.find(id => announcements.includes(id) && announcementRunning(id, now) && !closed.has(id)) ?? null;
}

/** The one moment a chat open considers a window. Everything is read again after the short wait. */
export function windowMoment(input: {
  eligible: boolean;
  botsLoaded: boolean;
  historyRead: boolean;
  connected: boolean;
  builderPending: boolean;
  status: string;
  request: boolean;
  waitingCard: boolean;
  boxFilled: boolean;
  kickoff: boolean;
  copyServer: boolean;
  templateWaiting: boolean;
  trying: boolean;
  paywall: boolean;
  termsAgreed: boolean;
  termsChanged: boolean;
  draft: Pick<ChatDraft, "text" | "generated">;
  visible: boolean;
  dialog: boolean;
}): boolean {
  const text = input.draft.text.trim();
  const untouched = !text || (!!input.draft.generated && text === input.draft.generated.trim());
  return input.eligible && input.botsLoaded && input.historyRead && input.connected && !input.builderPending
    && input.status !== "connecting" && input.status !== "error"
    && input.status !== "submitted" && input.status !== "streaming"
    && !input.request && !input.waitingCard && !input.boxFilled && !input.kickoff && !input.copyServer && !input.templateWaiting && !input.trying && !input.paywall
    && input.termsAgreed && !input.termsChanged && untouched && input.visible && !input.dialog;
}
