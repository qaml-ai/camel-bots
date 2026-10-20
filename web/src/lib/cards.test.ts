import type { ChatInput, ToolPart } from "@camelai/run/chat";
import { expect, it } from "vitest";
import type { Bot } from "@/api/types";
import { cardPrompt, helloParts, typedApprovalOf } from "./cards";

const bot = (id: string, name: string) => ({ id, name, status: "live", bindings: [], releasedVersion: 1 }) as unknown as Bot;
const bots = [bot("b0000000000000001", "mochi"), bot("b0000000000000002", "b0000000000000009")];
const approval = (args: Record<string, unknown>): ToolPart => ({
  type: "tool", id: "p", name: "bot__publish_bot", args, state: "input_required",
  input: { id: "in", agent: "a", requestId: "r", toolCallId: "t", kind: "approval", message: "Allow bot__publish_bot to run?", detail: { tool: "bot__publish_bot", arguments: args }, responders: {}, state: "pending", createdAt: 0, expiresAt: 0, answering: false } as ChatInput,
});

it("says what a waiting approval asks, finding its bot by id alone", () => {
  expect(cardPrompt(approval({ bot: "b0000000000000001" }), bots)).toBe("camel-builder is asking: Publish mochi's changes?");
  // A name is never a bot to approve for, even one shaped like an id: as the server's botById.
  expect(cardPrompt(approval({ bot: "mochi" }), bots)).toBe("camel-builder is asking about a bot that isn't in your list.");
  expect(cardPrompt(approval({ bot: "b0000000000000009" }), bots)).toBe("camel-builder is asking about a bot that isn't in your list.");
});

it("takes a clear yes typed while an approval waits as its answer: only its own action's, for a bot in the list, before it expires", () => {
  const waiting = { ...approval({ bot: "b0000000000000001" }), input: { ...approval({ bot: "b0000000000000001" }).input!, expiresAt: 10_000 } } as ToolPart;
  expect(typedApprovalOf("yes", waiting, bots, 5_000)?.id).toBe("in");
  expect(typedApprovalOf("publish mochi", waiting, bots, 5_000)?.id).toBe("in");
  expect(typedApprovalOf("delete it", waiting, bots, 5_000)).toBeNull();
  expect(typedApprovalOf("yes but change the color", waiting, bots, 5_000)).toBeNull();
  // Expired, or about a bot the card can't name: never.
  expect(typedApprovalOf("yes", waiting, bots, 10_000)).toBeNull();
  expect(typedApprovalOf("yes", { ...waiting, input: { ...waiting.input!, detail: { tool: "bot__publish_bot", arguments: { bot: "b0000000000000009" } } } } as ToolPart, bots, 5_000)).toBeNull();
  expect(typedApprovalOf("yes", null, bots, 5_000)).toBeNull();
});

const hello = (message: string, expiresAt = 10_000): ToolPart => ({
  type: "tool", id: "h", name: "bot__post_hello", args: { bot: "b0000000000000001" }, state: "input_required",
  input: { id: "form", agent: "a", requestId: "r", toolCallId: "t", kind: "form", message, detail: { requestedSchema: { type: "object", properties: { hello: { type: "string", enum: ["post", "copy"] } } } }, responders: {}, state: "pending", createdAt: 0, expiresAt, answering: false } as ChatInput,
});

it("reads a bot's hello card: the offer, then its words; a clear yes is Post it, words to change it go to camel-builder", () => {
  const offer = "mochi is live in Dice Goblins. Want mochi to say hi so your group knows it's there? It would post this in #general. Reply to change the words or the channel.";
  const message = `${offer}\n\nHi, I'm mochi.\n\n- /mochi roll · Roll dice`;
  expect(helloParts(message)).toEqual({ intro: offer, text: "Hi, I'm mochi.\n\n- /mochi roll · Roll dice" });
  expect(cardPrompt(hello(message), bots)).toBe(`camel-builder is asking: ${offer}`);
  expect(typedApprovalOf("yes", hello(message), bots, 5_000)?.id).toBe("form");
  expect(typedApprovalOf("post it", hello(message), bots, 5_000)?.id).toBe("form");
  expect(typedApprovalOf("post it in #dice", hello(message), bots, 5_000)).toBeNull();
  expect(typedApprovalOf("make it shorter", hello(message), bots, 5_000)).toBeNull();
  expect(typedApprovalOf("yes", hello(message, 1_000), bots, 5_000)).toBeNull();
});
