import type { ToolPart } from "@camelai/run/chat";
import { expect, it } from "vitest";
import { stepLabel, stepsSummary, workLine } from "./steps";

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
  expect(stepLabel(tool("bot__preview_transcript", { bot: "mochi" }))).toBe("Read the test channel");
  expect(stepLabel(tool("bot__preview_data", { bot: "mochi" }))).toBe("Looked at its test data");
  expect(stepLabel(tool("logs", {}))).toBe("Read the live logs");
  expect(stepLabel(tool("some_new_tool", {}))).toBe("Some new tool");
});

it("names camelRun's file tools on the draft (at /bot) and save", () => {
  expect(stepLabel(tool("read", { path: "/bot/lib/dice.ts" }))).toBe("Read lib/dice.ts");
  expect(stepLabel(tool("write", { path: "/bot/bot.ts", content: "" }))).toBe("Wrote bot.ts");
  expect(stepLabel(tool("edit", { path: "bot.ts", old: "a", new: "b" }))).toBe("Edited bot.ts");
  expect(stepLabel(tool("edit", { path: "/bot/bot.ts", old: "a", new: "b" }, "running"))).toBe("Editing bot.ts");
  expect(stepLabel(tool("grep", { pattern: "ctx.reply" }))).toBe("Searched for “ctx.reply”");
  expect(stepLabel(tool("ls", { path: "/bot" }))).toBe("Looked through the files");
  expect(stepLabel(tool("glob", { pattern: "**/*.ts" }))).toBe("Looked through the files");
  expect(stepLabel(tool("save", {}, "done", '{"ok":true}'))).toBe("Saved");
  expect(stepLabel(tool("save", {}, "error", "Error: Not published. Fix these and publish again:\nbot.ts:1: x\nbot.ts:2: y"))).toBe("Found 2 problems");
  expect(stepLabel(tool("save", {}, "error", "Error: No bot is open at /bot: open_bot first"))).toBe("Didn't save");
  expect(stepLabel(tool("save", {}, "running"))).toBe("Saving");
});

it("sums a turn up by what it changed and tried", () => {
  const parts = [tool("read_file", { path: "bot.ts" }), tool("write_file", { path: "bot.ts" }), tool("check", {}, "done", '{"checks":3}'), tool("preview", { command: "roll" })];
  expect(stepsSummary(parts)).toBe("Wrote bot.ts · Ran 3 checks · Tried /roll");
  const camelRun = [tool("grep", { pattern: "roll" }), tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }), tool("save", {}, "done", '{"ok":true}')];
  expect(stepsSummary(camelRun)).toBe("Edited bot.ts · Saved");
});

it("reads camel-builder's own tools, which reach the chat as bot__<tool> with the bot named", () => {
  expect(stepLabel(tool("bot__save", { bot: "mochi" }, "done", '{"bot":{"id":"b1","name":"mochi"},"ok":true}'))).toBe("Saved");
  expect(stepLabel(tool("bot__save", {}, "error", "Error: Not published. Fix these and publish again:\nbot.ts:1: x"))).toBe("Found 1 problem");
  expect(stepLabel(tool("bot__check", { bot: "mochi" }, "done", '{"bot":{"id":"b1","name":"mochi"},"ok":true,"checks":3}'))).toBe("Ran 3 checks");
  expect(stepLabel(tool("bot__preview", { bot: "mochi", kind: "command", command: "roll" }))).toBe("Tried /roll");
  expect(stepLabel(tool("bot__open_bot", { bot: "@mochi" }))).toBe("Opened mochi");
  expect(stepLabel(tool("bot__open_bot", { bot: "b0123456789abcdef" }, "running"))).toBe("Opening the bot");
  expect(stepLabel(tool("bot__list_bots", {}))).toBe("Looked at your bots");
  expect(stepLabel(tool("bot__read_sdk_reference", {}))).toBe("Looked up how bots work");
  expect(stepLabel(tool("bot__read_sdk_reference", {}, "running"), { plain: true })).toBe("Looking up how bots work");
  expect(stepLabel(tool("bot__read_guide", { topic: "messages" }))).toBe("Read up on how bots work");
  expect(stepLabel(tool("bot__read_guide", { topic: "messages" }, "running"), { plain: true })).toBe("Reading up on how bots work");
  expect(stepLabel(tool("bot__publish_bot", { bot: "b0123456789abcdef" }, "input_required"))).toBe("Waiting for you to publish");
  expect(stepLabel(tool("bot__publish_bot", { bot: "b0123456789abcdef" }))).toBe("Published");
  expect(stepLabel(tool("bot__request_bot_token", { bot: "mochi" }, "input_required"))).toBe("Asking for a bot token");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", displayName: "Mochi" }, "input_required"))).toBe("Waiting for you to change its look");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", displayName: "Mochi" }))).toBe("Changed its look in Discord");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", clear: true }, "error"))).toBe("Didn't remove its look");
  expect(stepLabel(tool("ask_user", { questions: [] }, "input_required"))).toBe("Asking you");
  const turn = [tool("bot__open_bot", { bot: "mochi" }), tool("bot__read_sdk_reference", {}), tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }), tool("bot__check", { bot: "mochi" }, "done", '{"checks":3}'), tool("bot__save", { bot: "mochi" }, "done", '{"ok":true}')];
  expect(stepsSummary(turn)).toBe("Edited bot.ts · Ran 3 checks · Saved");
});

it("says it in plain words, with no file names, and the bot's own command, for the Discord-style chat", () => {
  const words = { plain: true, command: (name: string) => `/mochi ${name}` };
  expect(stepLabel(tool("read", { path: "/bot/bot.ts" }), words)).toBe("Read its code");
  expect(stepLabel(tool("read", { path: "/bot/bot.ts" }, "running"), words)).toBe("Reading its code");
  expect(stepLabel(tool("edit", { path: "/bot/bot.ts" }), words)).toBe("Changed its code");
  expect(stepLabel(tool("write", { path: "/bot/helpers.ts" }, "running"), words)).toBe("Changing its code");
  expect(stepLabel(tool("grep", { pattern: "roll" }), words)).toBe("Searched its code");
  expect(stepLabel(tool("bot__preview", { bot: "mochi", command: "roll" }), words)).toBe("Tried /mochi roll");
  const turn = [tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }), tool("bot__check", { bot: "mochi" }, "done", '{"checks":3}'), tool("bot__preview", { bot: "mochi", command: "roll" })];
  expect(stepsSummary(turn, words)).toBe("Changed its code · Ran 3 checks · Tried /mochi roll");
});

it("says a call that was closed or failed didn't happen, and names the Discord apps lookup", () => {
  expect(stepLabel(tool("bot__publish_bot", { bot: "mochi" }, "error", "The user declined this call. It did not run."))).toBe("Didn't publish");
  expect(stepLabel(tool("bot__rollback_bot", { bot: "mochi", version: 2 }, "error"))).toBe("Didn't roll back");
  expect(stepLabel(tool("bot__delete_bot", { bot: "mochi" }, "error"))).toBe("Didn't delete");
  expect(stepLabel(tool("bot__request_bot_token", { bot: "mochi" }, "error"))).toBe("Didn't get a bot token");
  expect(stepLabel(tool("ask_user", { questions: [] }, "error"))).toBe("Didn't get an answer");
  expect(stepLabel(tool("bot__list_apps", {}))).toBe("Looked at your Discord apps");
  expect(stepLabel(tool("bot__list_apps", {}, "running"))).toBe("Looking at your Discord apps");
});

it("says when camel-builder draws an image and shows it, and sums the drawing up without the showing", () => {
  expect(stepLabel(tool("bot__draw_picture", { prompt: "a die", kind: "picture" }, "running"), { plain: true })).toBe("Drawing an image");
  expect(stepLabel(tool("bot__draw_picture", { prompt: "a die", kind: "picture" }), { plain: true })).toBe("Drew an image");
  expect(stepLabel(tool("bot__draw_picture", { prompt: "a die", kind: "picture" }, "error"), { plain: true })).toBe("Didn't draw an image");
  expect(stepLabel(tool("present_file", { path: "/workspace/drawings/c1-picture.jpg" }, "running"), { plain: true })).toBe("Showing you the image");
  expect(stepLabel(tool("present_file", { path: "/workspace/notes.md" }), { plain: true })).toBe("Showed you a file");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/a.png" }, "input_required"))).toBe("Waiting for you to change its picture");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/a.png" }))).toBe("Changed its picture");
  // What changes, as its card says: the banner, both, or only removing them.
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", banner: "/workspace/b.png" }, "input_required"))).toBe("Waiting for you to change its banner");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/a.png", banner: "/workspace/b.png" }))).toBe("Changed its picture and banner");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", banner: "none" }))).toBe("Removed its banner");
  expect(stepsSummary([tool("bot__draw_picture", { prompt: "a die", kind: "picture" }), tool("present_file", { path: "/workspace/a.png" })], { plain: true })).toBe("Drew an image");
});

it("folds a run of steps into one line: built or updated, and how its checks went", () => {
  const words = { plain: true, command: (name: string) => `/mochi ${name}`, bot: "mochi" };
  const check = (problems: number) => tool("bot__check", { bot: "mochi" }, "done", JSON.stringify({ bot: { id: "b1", name: "mochi" }, checks: 3, problems: Array(problems).fill({ message: "x" }) }));
  const changed = [tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }), check(0), tool("bot__save", { bot: "mochi" }, "done", '{"ok":true}')];
  expect(workLine(changed, words)).toBe("Updated mochi · checks passed");
  expect(workLine([tool("write", { path: "/bot/bot.ts" }), check(0)], words)).toBe("Built mochi · checks passed");
  expect(workLine([tool("edit", { path: "/bot/bot.ts" }), check(2)], words)).toBe("Updated mochi · 2 problems");
  expect(workLine([tool("edit", { path: "/bot/bot.ts" }), check(1)], words)).toBe("Updated mochi · 1 problem");
  expect(workLine([tool("edit", { path: "/bot/bot.ts" })], words)).toBe("Updated mochi");
  // Nothing changed, or no bot to name: the steps that did something.
  expect(workLine([tool("read", { path: "/bot/bot.ts" }), tool("bot__preview", { bot: "mochi", command: "roll" })], words)).toBe("Tried /mochi roll");
  expect(workLine(changed, { plain: true })).toBe("Changed its code · Ran 3 checks · Saved");
  // Still running: not changed yet.
  expect(workLine([tool("edit", { path: "/bot/bot.ts" }, "running")], words)).toBe("Changing its code");
});
