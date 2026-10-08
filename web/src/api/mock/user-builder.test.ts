import type { AssistantChatMessage, ToolPart } from "@camelai/run/chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatBot } from "@/lib/current-bot";
import { seedState } from "./db";
import { mockUserBuilder } from "./user-builder";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Seeded mode: mochi (live), quizzy (paused) and penny (a draft), with their builder turns. */
function setup() {
  const state = seedState("seeded");
  const release = vi.fn(async () => ({ version: 7 }));
  const chat = mockUserBuilder(state, release);
  const refs = state.bots.map((entry) => ({ id: entry.bot.id, name: entry.bot.name }));
  const last = () => chat.getSnapshot().messages.at(-1) as AssistantChatMessage;
  const tools = () => last().parts.filter((part): part is ToolPart => part.type === "tool");
  const settle = () => vi.runAllTimersAsync();
  return { state, release, chat, refs, last, tools, settle };
}

describe("the mock camel-builder: one chat about all the person's bots", () => {
  it("starts with the bots' own builder turns, its tools named bot__<tool> and naming their bot", () => {
    const { chat, refs, state } = setup();
    const messages = chat.getSnapshot().messages;
    expect(messages.filter((message) => message.role === "user").map((message) => message.text.split(" ")[0])).toEqual(expect.arrayContaining(["@mochi", "@quizzy", "@penny"]));
    const parts = messages.flatMap((message) => (message.role === "assistant" ? message.parts : [])).filter((part): part is ToolPart => part.type === "tool");
    expect(parts.some((part) => part.name === "bot__save" && (part.result?.data as { bot: { id: string } }).bot.id === "bot_mochi")).toBe(true);
    expect(parts.some((part) => part.name === "read")).toBe(true);
    // The newest turn's bot is the one open.
    expect(state.openBot).toBe(chatBot(messages, refs, null));
  });

  it("works on the bot a message @mentions, opening it first, and changes its draft when it saves", async () => {
    const { chat, state, tools, settle, refs } = setup();
    state.openBot = "bot_mochi";
    await chat.send("@quizzy keep score across rounds");
    await settle();
    expect(tools().map((part) => part.name)).toEqual(["bot__open_bot", "read", "edit", "bot__check", "bot__preview", "bot__save"]);
    expect(tools().every((part) => part.state === "done")).toBe(true);
    expect(state.openBot).toBe("bot_quizzy");
    expect(chatBot(chat.getSnapshot().messages, refs, null)).toBe("bot_quizzy");
    expect(state.bots.find((entry) => entry.bot.id === "bot_quizzy")!.commands).toContain("score");
    expect(chat.getSnapshot().status).toBe("ready");
  });

  it("asks which bot when a message names none and the one being viewed isn't the one open", async () => {
    const { chat, state, tools, settle, last } = setup();
    state.openBot = "bot_mochi";
    await chat.send("make it friendlier", { data: { viewing: "bot_penny" } });
    await settle();
    expect(chat.getSnapshot().status).toBe("input_required");
    const [input] = chat.getSnapshot().inputs;
    expect(input.kind).toBe("question");
    expect(input.detail.questions?.[0].options.map((option) => option.label)).toEqual(["mochi", "penny", "quizzy", "All bots"]);
    expect(tools().at(-1)).toMatchObject({ name: "ask_user", state: "input_required", input: { id: input.id } });
    await chat.answer(input, "penny");
    await settle();
    expect(chat.getSnapshot().inputs).toEqual([]);
    expect(tools().map((part) => part.name)).toEqual(["ask_user", "bot__open_bot", "read", "edit", "bot__check", "bot__preview", "bot__save"]);
    expect(last().parts.at(-1)).toMatchObject({ type: "text" });
    expect(state.openBot).toBe("bot_penny");
  });

  it("works on the bot being viewed when it's the one open; a new message cancels what it waits on", async () => {
    const { chat, state, tools, settle } = setup();
    state.openBot = "bot_mochi";
    await chat.send("add stats", { data: { viewing: "bot_mochi" } });
    await settle();
    expect(tools().map((part) => part.name)).toEqual(["read", "edit", "bot__check", "bot__preview", "bot__save"]);
    await chat.send("change the wording", { data: { viewing: "bot_penny" } });
    await settle();
    expect(chat.getSnapshot().status).toBe("input_required");
    await chat.send("@mochi never mind");
    await settle();
    const cancelled = chat.getSnapshot().messages.flatMap((message) => (message.role === "assistant" ? message.parts : [])).filter((part): part is ToolPart => part.type === "tool" && part.name === "ask_user").at(-1)!;
    expect(cancelled.state).toBe("error");
    expect(cancelled.result?.text).toMatch(/^Not answered/);
    expect(chat.getSnapshot().status).toBe("ready");
  });

  it("asks for an approval before publishing, and publishes only once it's given", async () => {
    const { chat, release, tools, settle } = setup();
    await chat.send("@mochi publish it");
    await settle();
    const [input] = chat.getSnapshot().inputs;
    expect(input).toMatchObject({ kind: "approval", detail: { tool: "bot__publish_bot", arguments: { bot: "bot_mochi" } } });
    expect(release).not.toHaveBeenCalled();
    await chat.answer(input, true);
    await settle();
    expect(release).toHaveBeenCalledWith("bot_mochi");
    expect(tools().at(-1)).toMatchObject({ name: "bot__publish_bot", state: "done", result: { data: { bot: { id: "bot_mochi" }, version: 7 } } });

    await chat.send("@mochi publish again");
    await settle();
    await chat.decline(chat.getSnapshot().inputs[0]);
    await settle();
    expect(release).toHaveBeenCalledTimes(1);
    expect(tools().at(-1)).toMatchObject({ name: "bot__publish_bot", state: "error" });
    expect(tools().at(-1)!.result?.text).toMatch(/^The user declined/);
  });

  it("asks for a bot token through a url input at /connect/<id>", async () => {
    vi.stubGlobal("window", { location: { origin: "http://localhost:5178" } });
    const { chat, settle } = setup();
    await chat.send("@penny use my own app");
    await settle();
    const [input] = chat.getSnapshot().inputs;
    expect(input.kind).toBe("url");
    expect(new URL(input.detail.url!).pathname).toMatch(/^\/connect\/[A-Za-z0-9_-]+$/);
    await chat.decline(input);
    await settle();
    expect(chat.getSnapshot().status).toBe("ready");
    vi.unstubAllGlobals();
  });
});
