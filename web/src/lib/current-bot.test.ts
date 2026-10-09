import type { AssistantChatMessage, ChatMessage, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { chatBot, panelBot, partBot } from "./current-bot";

const bots = [
  { id: "b0000000000000001", name: "mochi" },
  { id: "b0000000000000002", name: "quizzy" },
  { id: "b0000000000000003", name: "penny" },
];
const [mochi, quizzy, penny] = bots.map((bot) => bot.id);

const user = (text: string): UserChatMessage => ({ id: text, role: "user", parts: [], text, createdAt: 0, status: "sent" });
const tool = (name: string, args: Record<string, unknown>, data?: unknown, state: ToolPart["state"] = "done"): ToolPart => ({
  type: "tool", id: `${name}${JSON.stringify(args)}`, name, args, state, ...(data ? { result: { text: JSON.stringify(data), content: [], data } } : {}),
});
const reply = (...parts: ToolPart[]): AssistantChatMessage => ({ id: `a${parts.length}`, role: "assistant", parts, createdAt: 0, streaming: false });

describe("the bot a call is about", () => {
  it("is its result's bot, else (while it runs) its bot argument, by id or name", () => {
    expect(partBot(tool("bot__save", { bot: "mochi" }, { bot: { id: quizzy, name: "quizzy" } }), bots)).toBe(quizzy);
    expect(partBot(tool("bot__open_bot", { bot: "@penny" }, undefined, "running"), bots)).toBe(penny);
    expect(partBot(tool("bot__check", { bot: mochi }, undefined, "running"), bots)).toBe(mochi);
    expect(partBot(tool("bot__check", { bot: "nobody" }, undefined, "running"), bots)).toBeNull();
    // A call that failed, or didn't run, isn't about the bot it asked for.
    expect(partBot(tool("bot__publish_bot", { bot: mochi }, undefined, "error"), bots)).toBeNull();
    expect(partBot(tool("bot__publish_bot", { bot: mochi }, { bot: { id: mochi, name: "mochi" } }, "error"), bots)).toBe(mochi);
    // camelRun's own tools don't name one.
    expect(partBot(tool("read", { path: "/bot/bot.ts" }), bots)).toBeNull();
    expect(partBot(tool("ask_user", { questions: [] }), bots)).toBeNull();
  });
});

describe("the bot the chat is about", () => {
  it("starts from the bot camel-builder has open", () => {
    expect(chatBot([], bots, quizzy)).toBe(quizzy);
    expect(chatBot([], bots, null)).toBeNull();
    // A bot that's gone.
    expect(chatBot([], bots, "b0000000000000009")).toBeNull();
  });

  it("then follows the newest of camel-builder's calls, or the person's newest @mention", () => {
    const messages: ChatMessage[] = [
      user("@mochi roll two dice"),
      reply(tool("bot__open_bot", { bot: "mochi" }, { bot: { id: mochi, name: "mochi" } }), tool("read", { path: "/bot/bot.ts" })),
    ];
    expect(chatBot(messages, bots, quizzy)).toBe(mochi);
    // A message about another bot moves it at once, before camel-builder starts.
    expect(chatBot([...messages, user("now @penny should say hi")], bots, quizzy)).toBe(penny);
    // A message naming no bot leaves it where the chat was.
    expect(chatBot([...messages, user("make it friendlier")], bots, quizzy)).toBe(mochi);
    // A call running on another bot.
    expect(chatBot([...messages, user("and the other one"), reply(tool("bot__open_bot", { bot: "quizzy" }, undefined, "running"))], bots, null)).toBe(quizzy);
    // "Which bot?" names none: the chat stays where it was.
    expect(chatBot([...messages, user("change it"), reply(tool("ask_user", {}, undefined, "input_required"))], bots, null)).toBe(mochi);
  });
});

describe("the bot the test panel shows", () => {
  it("is the pinned one, else one being @mentioned, else the chat's, else the first", () => {
    expect(panelBot({ bots, pinned: penny, typing: "@quizzy hi", chat: mochi })).toBe(penny);
    expect(panelBot({ bots, pinned: null, typing: "@quizzy and @penny", chat: mochi })).toBe(penny);
    expect(panelBot({ bots, pinned: null, typing: "@quiz", chat: mochi })).toBe(mochi);
    expect(panelBot({ bots, pinned: null, typing: "", chat: null })).toBe(mochi);
    // A pin on a bot that's gone.
    expect(panelBot({ bots, pinned: "b0000000000000009", typing: "", chat: quizzy })).toBe(quizzy);
    expect(panelBot({ bots: [], pinned: null, typing: "", chat: null })).toBeNull();
  });
});
