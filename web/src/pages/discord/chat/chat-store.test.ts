import { beforeEach, expect, it } from "vitest";
import { buildInChat, chatUi, resetChatUi, setDraftText, setPinned, showBot, takeRequest } from "./chat-store";

const bots = [
  { id: "m", name: "mochi" },
  { id: "q", name: "quizzy" },
];

beforeEach(() => resetChatUi());

it("opens a bot for building: its mention in the box, the panel on it, focus and a glow", () => {
  setDraftText("@quizzy add a leaderboard");
  setPinned("q");
  buildInChat(bots[0]);
  // Waits for the chat page.
  expect(chatUi().draft.text).toBe("@quizzy add a leaderboard");
  expect(takeRequest(bots, 12)).toBe("quizzy");
  expect(chatUi()).toMatchObject({ request: null, draft: { text: "@mochi ", kept: { q: "@quizzy add a leaderboard" } }, focus: { id: "m", after: 12 }, pinned: null, cue: { tick: 1, caret: 7, glow: true } });
  // Nothing more to take.
  expect(takeRequest(bots, 12)).toBeNull();
  expect(chatUi().cue.tick).toBe(1);
});

it("with a request, fills it in after the mention", () => {
  buildInChat(bots[0], "the roll command is failing, can you fix it?");
  takeRequest(bots, 0);
  expect(chatUi().draft.text).toBe("@mochi the roll command is failing, can you fix it?");
});

it("keeps a pin on the bot opened, and moves it with the picker", () => {
  setPinned("m");
  buildInChat(bots[0]);
  takeRequest(bots, 3);
  expect(chatUi().pinned).toBe("m");
  showBot("q", 3);
  expect(chatUi().pinned).toBe("q");
  setPinned(null);
  showBot("m", 5);
  expect(chatUi()).toMatchObject({ pinned: null, focus: { id: "m", after: 5 } });
});
