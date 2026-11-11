import { useSyncExternalStore } from "react";
import { type ChatDraft, prefill, setAside } from "@/lib/chat-draft";
import { byRef, panelBot, type BotRef } from "@/lib/current-bot";

/**
 * What the chat page keeps while the app is open, wherever the person goes in between: the message box and the drafts
 * kept for each bot, the bot pinned in the test panel, and the bot last opened for building.
 */
export interface ChatUi {
  draft: ChatDraft;
  /** "Keep testing mochi here": the test panel stays on it. */
  pinned: string | null;
  /**
   * The bot last opened for building (Build, ✎, a mention clicked, the picker): the panel shows it until a newer message
   * names another. `since`: the newest message then (by id, so older ones loading above don't move it), or null.
   */
  focus: { id: string; since: string | null } | null;
  /** The message box takes focus with its caret there (null: the end), and glows when asked: bumped each time. */
  cue: { tick: number; caret: number | null; glow: boolean };
  /** A bot opened for building from another page, for the chat page to take when it shows; `quiet`: only shown in the panel. */
  request: { bot: BotRef; ask?: string; quiet?: boolean } | null;
  /** Phones: the test channel is open over the chat. */
  trying: boolean;
  /** A bot whose test channel opens its server picker once it shows (`/?copyServer=<bot id>`): it takes it then. */
  serverPicker: string | null;
  /** A bot whose test panel was asked to show its dashboard on a page ("Open Leaderboard" under a reply): taken once, by the panel that shows then. */
  dashboardAsk: { bot: string; page: string | null } | null;
}

let state: ChatUi = { draft: { text: "", kept: {} }, pinned: null, focus: null, cue: { tick: 0, caret: null, glow: false }, request: null, trying: false, serverPicker: null, dashboardAsk: null };
const listeners = new Set<() => void>();
const set = (patch: Partial<ChatUi>) => {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useChatUi = () => useSyncExternalStore(subscribe, () => state);
export const chatUi = () => state;

export const setDraftText = (text: string) => set({ draft: { ...state.draft, text } });
export const setPinned = (id: string | null) => set({ pinned: id });
export const setTrying = (trying: boolean) => set({ trying });
/** Phones: whether the test channel is open over the chat. Only a change of that re-renders (not each key typed). */
export const useTrying = () => useSyncExternalStore(subscribe, () => state.trying);
/** The test panel shows this bot (the picker): it moves the pin there when one is pinned. */
export const showBot = (id: string, since: string | null) => set(state.pinned ? { pinned: id } : { focus: { id, since } });
/**
 * Open a bot's test channel with its server picker (`/?copyServer=<bot id>`, from camel-builder's "Which server is this
 * bot for?" card): the panel shows it (on phones, over the chat), and its picker opens as it shows.
 */
export const openServerPicker = (id: string, since: string | null) =>
  set({ ...(state.pinned ? { pinned: id } : { focus: { id, since } }), trying: true, serverPicker: id });
/** Whether `id`'s test channel is asked to open its picker: only a change of that re-renders (not each key typed). */
export const useServerPickerAsk = (id: string) => useSyncExternalStore(subscribe, () => state.serverPicker === id);
/** The test channel took its picker's ask. */
export const tookServerPicker = () => set({ serverPicker: null });

/**
 * Show a bot's test panel on its Dashboard side (over the chat on phones). Null page: its first page or start card.
 * The button's bot wins. A pin moves to it, and where another bot named in the message box would keep the panel
 * (`panelBot` puts it before the bot the chat is about), the press pins the button's bot. The typed words stay.
 */
export const openDashboard = (bot: string, page: string | null, since: string | null, bots: readonly BotRef[]) => {
  const held = byRef(bots, bot) === bot && panelBot({ bots, pinned: null, typing: state.draft.text, chat: bot }) !== bot;
  set({ ...(state.pinned || held ? { pinned: bot } : { focus: { id: bot, since } }), trying: true, dashboardAsk: { bot, page } });
};
/** The ask a test panel waits for: only a change of it re-renders (not each key typed). */
export const useDashboardAsk = () => useSyncExternalStore(subscribe, () => state.dashboardAsk);
/**
 * The panel that shows `bot` takes the ask, once. A null page opens the first page; a null return means no ask. An ask for another
 * bot is dropped here. It is never kept for a panel that shows later.
 */
export function takeDashboardAsk(bot: string): { page: string | null } | null {
  const ask = state.dashboardAsk;
  if (!ask) return null;
  set({ dashboardAsk: null });
  return ask.bot === bot ? { page: ask.page } : null;
}

/** The message box takes focus (with the caret at the end) without glowing. */
export const focusComposer = () => set({ cue: { tick: state.cue.tick + 1, caret: null, glow: false } });
/** The message box gets `draft` (an announcement's Try it) and takes focus, the caret at the end, with Build's soft glow. */
export const fillBox = (draft: ChatDraft) => set({ draft, cue: { tick: state.cue.tick + 1, caret: null, glow: true } });

/**
 * Open a bot for building in the chat (docs/discord-ui.md): "@name " in the message box with the caret after it and a
 * soft glow, or with `ask`, "@name <ask>" ("Ask camel-builder to fix"). From another page, call it and then go to the
 * chat: it's applied when the chat shows.
 */
export function buildInChat(bot: BotRef, ask?: string) {
  set({ request: { bot, ask } });
}

/**
 * A bot just made (the create flow's Create): the chat opens on it, its test channel beside it, while camel-builder
 * starts building it (the chat page sends what was asked, `lib/kickoff.ts`). A draft about another bot is set aside for
 * it, so the panel shows the new one; anything else in the box stays.
 */
export function startInChat(bot: BotRef) {
  set({ request: { bot, quiet: true } });
}

/**
 * The chat page applies an open request: the box gets its words (a draft about another bot is kept for that bot), the
 * panel shows the bot, and the box takes focus and glows. Returns the bot whose draft was put aside, for a toast.
 */
export function takeRequest(bots: readonly BotRef[], since: string | null): string | null {
  const request = state.request;
  if (!request) return null;
  const bot = bots.find((candidate) => candidate.id === request.bot.id) ?? request.bot;
  if (request.quiet) {
    const aside = setAside(state.draft, bot, bots);
    set({ request: null, draft: { text: aside.text, kept: aside.kept, generated: aside.generated }, focus: { id: bot.id, since }, pinned: state.pinned === bot.id ? state.pinned : null, trying: false });
    return aside.keptFor;
  }
  const next = prefill(state.draft, bot, bots, request.ask);
  set({
    request: null,
    draft: { text: next.text, kept: next.kept, generated: next.generated },
    focus: { id: bot.id, since },
    // The panel follows the bot opened, unless the person pinned this one.
    pinned: state.pinned === bot.id ? state.pinned : null,
    cue: { tick: state.cue.tick + 1, caret: next.caret, glow: true },
    trying: false,
  });
  return next.keptFor;
}

/** For tests: start over. */
export function resetChatUi() {
  set({ draft: { text: "", kept: {} }, pinned: null, focus: null, cue: { tick: 0, caret: null, glow: false }, request: null, trying: false, serverPicker: null, dashboardAsk: null });
}
