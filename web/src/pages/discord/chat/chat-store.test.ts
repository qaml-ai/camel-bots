import { beforeEach, expect, it } from "vitest";
import { buildInChat, chatUi, openDashboard, openServerPicker, resetChatUi, setDraftText, setPinned, showBot, startInChat, takeRequest, tookDashboardAsk, tookServerPicker } from "./chat-store";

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
  expect(takeRequest(bots, "m12")).toBe("quizzy");
  expect(chatUi()).toMatchObject({ request: null, draft: { text: "@mochi ", kept: { q: "@quizzy add a leaderboard" } }, focus: { id: "m", since: "m12" }, pinned: null, cue: { tick: 1, caret: 7, glow: true } });
  // Nothing more to take.
  expect(takeRequest(bots, "m12")).toBeNull();
  expect(chatUi().cue.tick).toBe(1);
});

it("with a request, fills it in after the mention", () => {
  buildInChat(bots[0], "the roll command is failing, can you fix it?");
  takeRequest(bots, null);
  expect(chatUi().draft.text).toBe("@mochi the roll command is failing, can you fix it?");
});

it("keeps a pin on the bot opened, and moves it with the picker", () => {
  setPinned("m");
  buildInChat(bots[0]);
  takeRequest(bots, "m3");
  expect(chatUi().pinned).toBe("m");
  showBot("q", "m3");
  expect(chatUi().pinned).toBe("q");
  setPinned(null);
  showBot("m", "m5");
  expect(chatUi()).toMatchObject({ pinned: null, focus: { id: "m", since: "m5" } });
});

it("opens the chat on a bot just made: a draft about another bot is set aside, so the panel shows the new one", () => {
  setDraftText("@quizzy add a leaderboard");
  setPinned("q");
  startInChat({ id: "n", name: "nova" });
  expect(takeRequest([...bots, { id: "n", name: "nova" }], "m9")).toBe("quizzy");
  expect(chatUi()).toMatchObject({ request: null, draft: { text: "", kept: { q: "@quizzy add a leaderboard" } }, focus: { id: "n", since: "m9" }, pinned: null, cue: { tick: 0 } });
  // Built again, quizzy has it back.
  buildInChat(bots[1]);
  takeRequest(bots, "m9");
  expect(chatUi().draft.text).toBe("@quizzy add a leaderboard");
});

it("leaves a draft about no bot in the box when a bot just made opens", () => {
  setDraftText("make it louder");
  startInChat({ id: "n", name: "nova" });
  expect(takeRequest([...bots, { id: "n", name: "nova" }], null)).toBeNull();
  expect(chatUi().draft.text).toBe("make it louder");
});

it("opens a bot's test channel with its server picker (/?copyServer), over the chat on phones, once", () => {
  openServerPicker("q", "m3");
  expect(chatUi()).toMatchObject({ focus: { id: "q", since: "m3" }, pinned: null, trying: true, serverPicker: "q" });
  tookServerPicker();
  expect(chatUi().serverPicker).toBeNull();
  // A pinned panel moves its pin there, as the picker does.
  setPinned("m");
  openServerPicker("q", "m4");
  expect(chatUi()).toMatchObject({ pinned: "q", focus: { id: "q", since: "m3" }, serverPicker: "q" });
});

it("opens a bot's test panel on a page of its dashboard (\"Open Leaderboard\"), over the chat on phones, once", () => {
  openDashboard("q", "leaderboard", "m3");
  expect(chatUi()).toMatchObject({ focus: { id: "q", since: "m3" }, pinned: null, trying: true, dashboardAsk: { bot: "q", page: "leaderboard" } });
  tookDashboardAsk();
  expect(chatUi().dashboardAsk).toBeNull();
  // A pinned panel moves its pin there.
  setPinned("m");
  openDashboard("q", "tickets", "m4");
  expect(chatUi()).toMatchObject({ pinned: "q", focus: { id: "q", since: "m3" }, dashboardAsk: { bot: "q", page: "tickets" } });
  // Starting over forgets it.
  resetChatUi();
  expect(chatUi().dashboardAsk).toBeNull();
});
