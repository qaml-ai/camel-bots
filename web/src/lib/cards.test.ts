import type { ChatInput, ToolPart } from "@camelai/run/chat";
import { expect, it } from "vitest";
import type { Bot } from "@/api/types";
import { cardPrompt } from "./cards";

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
