import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, type BuilderChat } from "@/api";
import { builderChatFor, peekBuilderChat, replaceBuilderChat, resetBuilderChats } from "./builder-chat-store";

vi.mock("@/api", () => ({ api: { builder: vi.fn() } }));
const builder = vi.mocked(api.builder);
const stubChat = () => ({ destroy: vi.fn() }) as unknown as BuilderChat;

beforeEach(() => {
  builder.mockReset();
  builder.mockImplementation(async () => stubChat());
});
afterEach(resetBuilderChats);

test("shares the pending and resolved chat for a user", async () => {
  const pending = builderChatFor("one");
  expect(peekBuilderChat("one")).toBeNull();
  expect(builderChatFor("one")).toBe(pending);
  const chat = await pending;
  expect(peekBuilderChat("one")).toBe(chat);
  expect(builderChatFor("one")).toBe(pending);
  expect(builder).toHaveBeenCalledTimes(1);
});

test("a second user destroys the first user's chat", async () => {
  const first = await builderChatFor("one");
  const second = await builderChatFor("two");
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(peekBuilderChat("one")).toBeNull();
  expect(peekBuilderChat("two")).toBe(second);
});

test("replace destroys the chat and creates a new one for the same user", async () => {
  const first = await builderChatFor("one");
  const second = await replaceBuilderChat("one");
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(second).not.toBe(first);
  expect(peekBuilderChat("one")).toBe(second);
});

test("reset destroys and forgets the held chat", async () => {
  const chat = await builderChatFor("one");
  resetBuilderChats();
  expect(chat.destroy).toHaveBeenCalledOnce();
  expect(peekBuilderChat("one")).toBeNull();
});

test("a failed setup can be retried", async () => {
  builder.mockRejectedValueOnce(new Error("setup failed"));
  await expect(builderChatFor("one")).rejects.toThrow("setup failed");
  const chat = await builderChatFor("one");
  expect(peekBuilderChat("one")).toBe(chat);
  expect(builder).toHaveBeenCalledTimes(2);
});

test("destroys a pending chat that resolves after switching users", async () => {
  const first = stubChat();
  let resolveFirst!: (chat: BuilderChat) => void;
  builder.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
  const pending = builderChatFor("one");
  const second = await builderChatFor("two");
  resolveFirst(first);
  await expect(pending).rejects.toThrow("Builder chat was replaced");
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(peekBuilderChat("two")).toBe(second);
});
