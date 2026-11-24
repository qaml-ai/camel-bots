import type { AssistantChatMessage, ToolPart } from "@camelai/run/chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatBot } from "@/lib/current-bot";
import { ABORTED, declinedAnswer, declinedCall, SUPERSEDED } from "@/lib/inputs";
import { exampleToken, mockApps } from "./apps";
import type { PreviewRequest, PreviewRun } from "../types";
import { ME, seedState } from "./db";
import { answerTokenRequest, failNextAnswers, mockBuilderState, mockUserBuilder } from "./user-builder";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search: "" } });
});
afterEach(() => {
  failNextAnswers(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Seeded mode: mochi (live), quizzy (paused) and penny (a draft), with their builder turns. */
function setup() {
  const state = seedState("seeded");
  const release = vi.fn(async (_bot: string, version?: number) => ({ version: version ?? 7 }));
  const rollback = vi.fn(async () => ({ version: 8 }));
  const remove = vi.fn(async (bot: string) => {
    state.bots = state.bots.filter((entry) => entry.bot.id !== bot);
  });
  const preview = vi.fn(async (_bot: string, request: PreviewRequest, _commands: readonly string[]): Promise<PreviewRun> => ({
    seq: 1, rev: 1, at: 0, actor: "builder", kind: "run", code: "draft", clientId: null, request: request.kind === "command" ? { kind: "command", command: request.command } : null,
    outcome: { ok: true, wallMs: 1, logs: [] }, actions: [], costUsd: 0,
  }));
  const news = vi.fn((): string | null => null);
  const invite = vi.fn();
  const chat = mockUserBuilder(state, { invite, release, rollback, remove, look: vi.fn(async () => ({})), preview, news, team: () => null });
  const refs = state.bots.map((entry) => ({ id: entry.bot.id, name: entry.bot.name }));
  const last = () => chat.getSnapshot().messages.at(-1) as AssistantChatMessage;
  const tools = () => last().parts.filter((part): part is ToolPart => part.type === "tool");
  const allTools = () => chat.getSnapshot().messages.flatMap((message) => (message.role === "assistant" ? message.parts : [])).filter((part): part is ToolPart => part.type === "tool");
  const settle = () => vi.runAllTimersAsync();
  return { state, release, rollback, remove, preview, news, invite, chat, refs, last, tools, allTools, settle };
}
/** An answer waits on its (fake) trip to the server. */
async function act<T>(promise: Promise<T>) {
  await vi.runAllTimersAsync();
  return promise;
}
/** Who answered and how long it waited, as the mock writes it: answered at once, so "1s". */
const note = { answeredBy: ME.name, waited: "1s" };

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

  it("returns the mock editor invite on the approved call for the screenshot card", async () => {
    window.location.search = "?" + new URLSearchParams({ mockApproval: "invite_editor", mockArgs: JSON.stringify({ bot: "bot_mochi", username: "leo" }) });
    const { chat, invite, settle, tools } = setup();
    const url = "https://example.test/join/mock";
    invite.mockResolvedValue({ url, invite: { id: "inv_leo", username: "leo" } });
    await settle();
    expect(invite).not.toHaveBeenCalled();
    await act(chat.answer(chat.getSnapshot().inputs[0], true));
    await settle();
    expect(invite).toHaveBeenCalledWith("bot_mochi", "leo");
    expect(tools().at(-1)?.result?.data).toMatchObject({ username: "leo", card: "inv_leo", link: "shown on the card" });
  });

  it("says its agent and open bot as GET /api/builder does", () => {
    const state = seedState("seeded");
    expect(mockBuilderState(state)).toEqual({ endpoint: "/api/builder/chat", agentId: null, openBot: null, teamMessages: [], templateStart: null });
    mockUserBuilder(state, { invite: vi.fn(), release: vi.fn(), rollback: vi.fn(), remove: vi.fn(), look: vi.fn(), preview: vi.fn(), news: vi.fn(() => null), team: () => null });
    expect(mockBuilderState(state)).toEqual({ endpoint: "/api/builder/chat", agentId: "agent_camel_builder", openBot: state.openBot, teamMessages: [], templateStart: null });
    // A bot that's gone isn't open.
    state.openBot = "bot_gone";
    expect(mockBuilderState(state).openBot).toBeNull();
  });

  it("works on the bot a message @mentions (the last, with two), opening it first, and changes its draft when it saves", async () => {
    const { chat, state, tools, settle, refs } = setup();
    state.openBot = "bot_mochi";
    await chat.send("@mochi says @quizzy should keep score across rounds");
    await settle();
    expect(tools().map((part) => part.name)).toEqual(["bot__open_bot", "read", "edit", "bot__check", "bot__preview", "bot__save"]);
    expect(tools().every((part) => part.state === "done")).toBe(true);
    expect(state.openBot).toBe("bot_quizzy");
    expect(chatBot(chat.getSnapshot().messages, refs, null)).toBe("bot_quizzy");
    expect(state.bots.find((entry) => entry.bot.id === "bot_quizzy")!.commands).toContain("score");
    expect(chat.getSnapshot().status).toBe("ready");
  });

  it("tries its draft in the bot's test channel, and hears what the person tried there on their next message", async () => {
    const { chat, preview, news, settle } = setup();
    news.mockReturnValueOnce("<preview-news>\n- @mochi #3 the person used /roll → error: boom\n</preview-news>");
    await chat.send("@mochi it broke");
    await settle();
    // The draft's commands (with the one it adds), not the saved code's.
    expect(preview).toHaveBeenCalledWith("bot_mochi", expect.objectContaining({ kind: "command" }), expect.arrayContaining(["roll"]));
    const sent = chat.getSnapshot().messages.filter((message) => message.role === "user").at(-1)!;
    expect(sent.text).toBe("<preview-news>\n- @mochi #3 the person used /roll → error: boom\n</preview-news>\n\n@mochi it broke");
  });

  it("needs some text, and shows a message sent while it works at once, after the turn that's running", async () => {
    const { chat, settle } = setup();
    await expect(chat.send("  ")).rejects.toThrow("Send some text");
    // Too long: refused as the server does (413), on the message.
    const long = await chat.send("x".repeat(8001));
    expect(chat.getSnapshot().messages.find((message) => message.id === long!.id)).toMatchObject({ status: "failed", error: { code: "message_too_long", status: 413 } });
    const first = await chat.send("@mochi add stats");
    const second = await chat.send("@mochi and a help command");
    const users = chat.getSnapshot().messages.filter((message) => message.role === "user");
    expect(users.slice(-2).map((message) => message.id)).toEqual([first!.id, second!.id]);
    await vi.advanceTimersByTimeAsync(1500);
    const messages = chat.getSnapshot().messages;
    expect(messages.at(-1)).toMatchObject({ id: second!.id, status: "sending" });
    expect(messages.at(-2)).toMatchObject({ role: "assistant", streaming: true });
    await settle();
    expect(chat.getSnapshot().messages.find((message) => message.id === second!.id)).toMatchObject({ status: "sent" });
  });

  it("asks which bot when a message names none and the one being viewed isn't the one open", async () => {
    const { chat, state, tools, settle, last } = setup();
    state.openBot = "bot_mochi";
    await chat.send("make it friendlier", { data: { viewing: "bot_penny" } });
    await settle();
    expect(chat.getSnapshot().status).toBe("input_required");
    const [input] = chat.getSnapshot().inputs;
    expect(input).toMatchObject({ kind: "question", message: "Which bot?", answering: false, state: "pending" });
    expect(input.detail.questions?.[0].options.map((option) => option.label)).toEqual(["mochi", "penny", "quizzy", "All bots"]);
    // The call's own arguments carry the whole question, as ask_user's do.
    expect(tools().at(-1)).toMatchObject({ name: "ask_user", state: "input_required", input: { id: input.id }, args: { questions: input.detail.questions } });

    // On its way: still pending, marked answering, on the snapshot and on its part.
    const answering = chat.answer(input, "penny");
    await Promise.resolve();
    // As the real client says it: nothing streams yet.
    expect(chat.getSnapshot()).toMatchObject({ status: "ready", inputs: [{ id: input.id, answering: true }] });
    expect(tools().at(-1)).toMatchObject({ state: "input_required", input: { answering: true } });
    await act(answering);
    await settle();
    expect(chat.getSnapshot().inputs).toEqual([]);
    expect(tools().map((part) => part.name)).toEqual(["ask_user", "bot__open_bot", "read", "edit", "bot__check", "bot__preview", "bot__save"]);
    expect(tools()[0].result?.text).toBe(JSON.stringify({ answers: { "Which bot?": "penny" }, ...note }));
    expect(last().parts.at(-1)).toMatchObject({ type: "text" });
    expect(state.openBot).toBe("bot_penny");
  });

  it("keeps an input pending, with its error, when an answer doesn't go through", async () => {
    const { chat, state, tools, settle } = setup();
    state.openBot = "bot_mochi";
    await chat.send("make it friendlier", { data: { viewing: "bot_penny" } });
    await settle();
    const [input] = chat.getSnapshot().inputs;
    failNextAnswers(1);
    await act(chat.answer(input, "penny"));
    await settle();
    expect(chat.getSnapshot()).toMatchObject({ status: "input_required", inputs: [{ id: input.id, answering: false, error: { code: "answer_failed" } }] });
    expect(tools().at(-1)).toMatchObject({ state: "input_required", input: { error: { code: "answer_failed" } } });
    // Again: it goes through.
    await act(chat.answer(input, "penny"));
    await settle();
    expect(chat.getSnapshot()).toMatchObject({ status: "ready", inputs: [], error: null });
  });

  it("answers only an input that's pending", async () => {
    const { chat, state, allTools, settle } = setup();
    await expect(chat.answer("in_nothing", true)).rejects.toThrow("No such input is pending");
    state.openBot = "bot_mochi";
    await chat.send("make it friendlier", { data: { viewing: "bot_penny" } });
    await settle();
    await expect(chat.answer("in_other", "penny")).rejects.toThrow("No such input is pending");
    await act(chat.decline(chat.getSnapshot().inputs[0]));
    await settle();
    expect(allTools().filter((part) => part.name === "ask_user").at(-1)).toMatchObject({ state: "error", result: { text: declinedAnswer(note) } });
  });

  it("works on the bot being viewed when it's the one open; a new message closes what it waits on", async () => {
    const { chat, state, tools, allTools, settle } = setup();
    state.openBot = "bot_mochi";
    await chat.send("add stats", { data: { viewing: "bot_mochi" } });
    await settle();
    expect(tools().map((part) => part.name)).toEqual(["read", "edit", "bot__check", "bot__preview", "bot__save"]);
    await chat.send("change the wording", { data: { viewing: "bot_penny" } });
    await settle();
    expect(chat.getSnapshot().status).toBe("input_required");
    await chat.send("@mochi never mind");
    await settle();
    const closed = allTools().filter((part) => part.name === "ask_user").at(-1)!;
    expect(closed).toMatchObject({ state: "error", result: { text: SUPERSEDED } });
    expect(chat.getSnapshot().status).toBe("ready");
  });

  it("changes a page's file too when asked about a dashboard (the page named, else the first), never for the Settings page a bot is given", async () => {
    const { chat, state, tools, settle } = setup();
    const files = () => tools().filter((part) => part.name === "edit" || part.name === "write").map((part) => part.args?.path);
    state.openBot = "bot_mochi";
    await chat.send("add a streak to the dashboard", { data: { viewing: "bot_mochi" } });
    await settle();
    expect(tools().map((part) => part.name)).toEqual(["read", "edit", "edit", "bot__check", "bot__preview", "bot__save"]);
    expect(files()).toEqual(["/bot/bot.ts", "/bot/ui/index.tsx"]);
    await chat.send("sort the Tickets page by age", { data: { viewing: "bot_mochi" } });
    await settle();
    expect(files()).toEqual(["/bot/bot.ts", "/bot/ui/tickets.tsx"]);
    // penny has no page of its own: nothing under ui/ to change.
    await chat.send("@penny add a page to the dashboard");
    await settle();
    expect(files()).toEqual(["/bot/bot.ts"]);
  });

  it("asks for an approval as camelRun does before publishing, and publishes only once it's given", async () => {
    const { chat, release, tools, settle } = setup();
    await chat.send("@mochi publish it");
    await settle();
    const [input] = chat.getSnapshot().inputs;
    expect(input).toMatchObject({
      kind: "approval", message: "Allow bot__publish_bot to run?",
      detail: { tool: "bot__publish_bot", source: "bot", arguments: { bot: "bot_mochi" }, argumentsHash: expect.any(String) },
    });
    expect(input.detail).not.toHaveProperty("reason");
    expect(release).not.toHaveBeenCalled();
    await act(chat.answer(input, true));
    await settle();
    expect(release).toHaveBeenCalledWith("bot_mochi", undefined);
    // The version itself, as publish_bot answers ({version, …}).
    expect(tools().at(-1)).toMatchObject({ name: "bot__publish_bot", state: "done", result: { data: { bot: { id: "bot_mochi" }, version: { version: 7 }, unsavedDraft: false } } });

    await chat.send("@mochi publish again");
    await settle();
    await act(chat.decline(chat.getSnapshot().inputs[0]));
    await settle();
    expect(release).toHaveBeenCalledTimes(1);
    expect(tools().at(-1)).toMatchObject({ name: "bot__publish_bot", state: "error", result: { text: declinedCall(note) } });
  });

  it("draws a picture and shows it, then asks before setting it: set_bot_profile on Camel's app, set_app_pictures on the bot's own", async () => {
    const { chat, last, settle } = setup();
    await chat.send("@mochi draw it a banner");
    await settle();
    const file = last().parts.find((part) => part.type === "file");
    expect(file).toMatchObject({ type: "file", path: expect.stringMatching(/^\/workspace\/drawings\/.+-banner\.jpg$/), contentType: "image/jpeg", url: expect.stringMatching(/^data:image\/svg\+xml,/) });
    expect(last().parts.find((part) => part.type === "tool" && part.name === "bot__draw_picture")).toMatchObject({ state: "done", args: { kind: "banner" } });
    expect(chat.getSnapshot().inputs[0]).toMatchObject({ kind: "approval", detail: { tool: "bot__set_bot_profile", arguments: { bot: "bot_mochi", banner: (file as { path: string }).path } } });
    // Its link, as camelRun signs one for a file it showed; nothing else.
    expect(await chat.fileUrl((file as { path: string }).path)).toBe((file as { url: string }).url);
    await expect(chat.fileUrl("/workspace/secret.txt")).rejects.toThrow();

    const own = seedState("apps");
    const ownChat = mockUserBuilder(own, { release: vi.fn(), rollback: vi.fn(), remove: vi.fn(), preview: vi.fn(), news: () => null, team: () => null } as never);
    await ownChat.send("@juniper draw it a picture");
    await settle();
    const [input] = ownChat.getSnapshot().inputs;
    expect(input).toMatchObject({ kind: "approval", detail: { tool: "bot__set_app_pictures", arguments: { bot: "bot_juniper", avatar: expect.stringMatching(/-picture\.jpg$/) } } });
    await act(ownChat.answer(input, true));
    await settle();
    expect(own.bots.find((entry) => entry.bot.id === "bot_juniper")!.bot.app!.avatarUrl).toMatch(/^data:image\/svg\+xml,/);
  });

  it("stops for all bots once a call is closed, and stopping cancels what it waits on", async () => {
    const { chat, state, allTools, settle } = setup();
    state.openBot = "bot_mochi";
    await chat.send("publish", { data: { viewing: "bot_penny" } });
    await settle();
    await act(chat.answer(chat.getSnapshot().inputs[0], "All bots"));
    await settle();
    expect(chat.getSnapshot().inputs[0]).toMatchObject({ kind: "approval", detail: { arguments: { bot: "bot_mochi" } } });
    await chat.send("@quizzy hi");
    await settle();
    // The new message closed mochi's; nothing was asked for the others.
    const publishes = allTools().filter((part) => part.name === "bot__publish_bot");
    expect(publishes).toHaveLength(1);
    expect(publishes[0]).toMatchObject({ state: "error", result: { text: SUPERSEDED } });

    await chat.send("@mochi publish");
    await settle();
    await chat.stop();
    await settle();
    expect(allTools().filter((part) => part.name === "bot__publish_bot").at(-1)).toMatchObject({ state: "error", result: { text: ABORTED } });
    expect(chat.getSnapshot()).toMatchObject({ status: "ready", inputs: [] });
  });

  it("asks for a bot token through a url input at /connect/<id>, and goes on once the token is in", async () => {
    const { chat, state, tools, settle } = setup();
    await chat.send("@penny use my own app");
    await settle();
    const [input] = chat.getSnapshot().inputs;
    expect(input.kind).toBe("url");
    const id = new URL(input.detail.url!).pathname.match(/^\/connect\/([A-Za-z0-9_-]+)$/)![1];
    expect(state.tokenRequests).toContainEqual(expect.objectContaining({ id, purpose: "connect", bot: { id: "bot_penny", name: "penny" }, state: "pending" }));
    // As the token route does: connect, fill in the request, then answer the call.
    const app = await mockApps(state, async () => {}, () => state.bots[0]).connectApp(exampleToken());
    Object.assign(state.tokenRequests!.find((row) => row.id === id)!, { state: "done", app: { id: app.id, name: app.name, status: app.status } });
    expect(answerTokenRequest(id)).toBe(true);
    await settle();
    expect(tools().at(-1)).toMatchObject({ name: "bot__request_bot_token", state: "done", result: { data: { done: true, app: { id: app.id } } } });
    expect(answerTokenRequest(id)).toBe(false);
  });

  it("closes a token request with camelRun's words when a new message comes; declined, it runs again and says no token came", async () => {
    const { chat, allTools, settle } = setup();
    await chat.send("@penny use my own app");
    await settle();
    await chat.send("@penny never mind");
    await settle();
    expect(allTools().filter((part) => part.name === "bot__request_bot_token").at(-1)).toMatchObject({ state: "error", result: { text: SUPERSEDED } });
    await chat.send("@penny use my own token");
    await settle();
    await act(chat.decline(chat.getSnapshot().inputs[0]));
    await settle();
    // As request_bot_token answers (src/api/builder.ts): a url input that's declined doesn't fail the call.
    expect(allTools().filter((part) => part.name === "bot__request_bot_token").at(-1)).toMatchObject({ state: "done", result: { data: { bot: { name: "penny" }, done: false } } });
    expect(chat.getSnapshot().status).toBe("ready");
  });

  it("asks before putting an earlier version live again, rolling back, or deleting, with the tools' own shapes", async () => {
    const { chat, release, rollback, remove, tools, settle, state } = setup();
    await chat.send("@mochi publish v1 again");
    await settle();
    expect(chat.getSnapshot().inputs[0]).toMatchObject({ message: "Allow bot__publish_bot to run?", detail: { tool: "bot__publish_bot", arguments: { bot: "bot_mochi", version: 1 } } });
    await act(chat.answer(chat.getSnapshot().inputs[0], true));
    await settle();
    expect(release).toHaveBeenCalledWith("bot_mochi", 1);

    await chat.send("@mochi go back to v1");
    await settle();
    expect(chat.getSnapshot().inputs[0]).toMatchObject({ detail: { tool: "bot__rollback_bot", arguments: { bot: "bot_mochi", version: 1 } } });
    await act(chat.answer(chat.getSnapshot().inputs[0], true));
    await settle();
    expect(rollback).toHaveBeenCalledWith("bot_mochi", 1);
    expect(tools().at(-1)).toMatchObject({ name: "bot__rollback_bot", state: "done", result: { data: { bot: { id: "bot_mochi" }, version: { version: 8 } } } });

    // Not something in it: the bot.
    await chat.send("@penny delete it");
    await settle();
    expect(chat.getSnapshot().inputs[0]).toMatchObject({ message: "Allow bot__delete_bot to run?", detail: { tool: "bot__delete_bot", arguments: { bot: "bot_penny" } } });
    await act(chat.answer(chat.getSnapshot().inputs[0], true));
    await settle();
    expect(remove).toHaveBeenCalledWith("bot_penny");
    expect(tools().at(-1)).toMatchObject({ name: "bot__delete_bot", state: "done", result: { data: { deleted: { id: "bot_penny", name: "penny" } } } });
    expect(state.bots.map((entry) => entry.bot.name)).toEqual(["mochi", "quizzy"]);
  });
});


it("mockOutOfAi refuses a send as the chat client reports it: a failed message with the server's code", async () => {
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search: "?mockOutOfAi" } });
  const { chat } = setup();
  const sent = await chat.send("hello");
  expect(chat.getSnapshot().messages.find((message) => message.id === sent!.id)).toMatchObject({ status: "failed", error: { code: "free_ai_used", status: 429 } });
  vi.unstubAllGlobals();
});


it("the mock shows only the newest undelivered template card whose bot still exists", () => {
  const state = seedState("seeded");
  const bot = state.bots[0].bot.id;
  state.templateStarts = [
    { id: "older", bot, slug: "dnd", picks: [], picked: false },
    { id: "newer", bot, slug: "dnd", picks: ["crits"], picked: true },
    { id: "deleted", bot: "gone", slug: "dnd", picks: [], picked: false },
  ];
  expect(mockBuilderState(state).templateStart).toEqual({ id: "newer", bot, slug: "dnd", picks: ["crits"] });
  state.templateStarts[1].delivered = true;
  expect(mockBuilderState(state).templateStart?.id).toBe("older");
});
