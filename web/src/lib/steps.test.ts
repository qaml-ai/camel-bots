import type { ToolPart } from "@camelai/run/chat";
import { expect, it } from "vitest";
import { stepLabel, stepsSummary } from "./steps";

const tool = (name: string, args: Record<string, unknown>, state: ToolPart["state"] = "done", result?: string): ToolPart => ({
  type: "tool", id: name, name, args, state, ...(result ? { result: { text: result, content: [] } } : {}),
});

it("says what the builder's tools did in plain words", () => {
  expect(stepLabel(tool("write_file", { path: "bot.ts" }))).toBe("Wrote bot.ts");
  expect(stepLabel(tool("write_file", { path: "bot.ts" }, "running"))).toBe("Writing bot.ts");
  expect(stepLabel(tool("read_file", { path: "lib/dice.ts" }))).toBe("Read lib/dice.ts");
  expect(stepLabel(tool("list_files", {}))).toBe("Looked through the files");
  expect(stepLabel(tool("delete_file", { path: "old.ts" }))).toBe("Removed old.ts");
  expect(stepLabel(tool("check", {}, "done", '{"ok":true,"checks":3}'))).toBe("Ran 3 checks");
  expect(stepLabel(tool("check", {}, "done", '{"ok":false,"problems":[{"message":"x"}]}'))).toBe("Found 1 problem");
  expect(stepLabel(tool("preview", { kind: "command", command: "roll" }))).toBe("Tried /roll");
  expect(stepLabel(tool("preview", { kind: "message", content: "hello there" }))).toBe("Tried “hello there”");
  expect(stepLabel(tool("logs", {}))).toBe("Read the live logs");
  expect(stepLabel(tool("some_new_tool", {}))).toBe("Some new tool");
});

it("sums a turn up by what it changed and tried", () => {
  const parts = [tool("read_file", { path: "bot.ts" }), tool("write_file", { path: "bot.ts" }), tool("check", {}, "done", '{"checks":3}'), tool("preview", { command: "roll" })];
  expect(stepsSummary(parts)).toBe("Wrote bot.ts · Ran 3 checks · Tried /roll");
});
