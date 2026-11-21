import { readFileSync } from "node:fs";
import path from "node:path";
import type { ToolPart } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { liveLine, rowStepLabel, STEPS, stepLabel, stepWords, workLine, workOutcome, workTime } from "./steps";

const tool = (name: string, args: Record<string, unknown> = {}, state: ToolPart["state"] = "done", result?: string): ToolPart => ({
  type: "tool", id: `${name}-${Math.random()}`, name, args, state, ...(result ? { result: { text: result, content: [] } } : {}),
});
const mochi = { command: (name: string) => `/mochi ${name}` };

it("says when it reads the test server or waits for the person to pick one", () => {
  expect(stepLabel(tool("bot__read_test_server", {}, "running"))).toBe("Looking at the test server");
  expect(stepLabel(tool("bot__read_test_server"))).toBe("Looked at the test server");
  expect(stepLabel(tool("bot__pick_test_server", {}, "input_required"))).toBe("Waiting for you to pick a server");
  expect(stepLabel(tool("bot__pick_test_server", {}, "running"))).toBe("Picking the test server");
  expect(stepLabel(tool("bot__pick_test_server"))).toBe("Picked a server");
  expect(stepLabel(tool("bot__pick_test_server", {}, "error"))).toBe("Didn't pick a server");
  expect(workLine([tool("bot__read_test_server"), tool("bot__draw_picture")]).lead).toBe("Drew an image");
});

/** camel-builder's own tools, as src/api/builder.ts defines them (`toolset()`): each `name: tool({` or `publishTool({`. */
function builderTools(): string[] {
  const source = readFileSync(path.resolve(import.meta.dirname, "../../../src/api/builder.ts"), "utf8");
  const body = source.slice(source.indexOf("  toolset() {"));
  return [...body.matchAll(/^ {6}([a-z_]+): (?:(?:tool|publishTool)\(\{|this\.(?:publishBotTool\(|drafts\.hasV2))/gm)].map((match) => match[1]!);
}
/** camelRun's tools the builder can get: its file tools, code mode, and builtins (src/api/builder.ts upsertDefinition). */
const CAMELRUN = ["read", "write", "edit", "ls", "glob", "grep", "present_file", "codemode", "js_exec", "tool_search", "ask_user", "web_search", "web_fetch", "generate_image", "schedule", "list_schedules", "cancel_schedule", "delegate"];

/** Words a person shouldn't see: a tool's name ("Js exec"), an id, a path, JSON. */
const CODEY = /[_{}[\]<>]|\bjs\b|\bexec\b|\.ts\b|\/bot\b|\/workspace|\bjson\b|\bnull\b|undefined/i;

describe("every tool camel-builder can call has words", () => {
  const names = [...new Set([...builderTools(), ...CAMELRUN])];

  it("finds camel-builder's tools in src/api/builder.ts", () => {
    expect(builderTools()).toEqual(expect.arrayContaining(["list_bots", "open_bot", "check", "save", "preview", "publish_bot", "delete_bot", "report_issue"]));
    expect(builderTools().length).toBeGreaterThan(30);
  });

  it.each(names)("%s", (name) => {
    expect(Object.hasOwn(STEPS, name), `${name} has no words in STEPS (web/src/lib/steps.ts)`).toBe(true);
    for (const shown of [name, `bot__${name}`]) {
      for (const state of ["running", "done", "error", "input_required"] as const) {
        const label = stepLabel(tool(shown, { bot: "b0123456789abcdef", path: "/bot/bot.ts" }, state));
        expect(label).not.toMatch(CODEY);
        if (name.includes("_")) expect(label.toLowerCase()).not.toContain(name.replace(/_/g, " "));
        expect(label).toMatch(/^[A-Z]/);
      }
    }
  });

  it("says nothing of a tool it doesn't know: not its name", () => {
    expect(stepLabel(tool("some_new_tool", {}, "running"))).toBe("Working on it");
    expect(stepLabel(tool("bot__some_new_tool"))).toBe("Did a step");
    expect(stepLabel(tool("some_new_tool", {}, "error"))).toBe("Hit a snag");
    expect(stepLabel(tool("toString"))).toBe("Did a step");
    expect(liveLine([tool("mcp__thing__do_it", {}, "running")])).toBe("Working on it…");
  });
});

it("says what camelRun's file tools did to the bot, with no file names", () => {
  expect(stepLabel(tool("read", { path: "/bot/bot.ts" }))).toBe("Read its code");
  expect(stepLabel(tool("read", { path: "/bot/lib/dice.ts" }, "running"))).toBe("Reading its code");
  expect(stepLabel(tool("write", { path: "/bot/helpers.ts" }, "running"))).toBe("Writing its code");
  expect(stepLabel(tool("edit", { path: "/bot/bot.ts" }))).toBe("Changed its code");
  expect(stepLabel(tool("edit", { path: "/bot/bot.ts" }, "error", "old text not found"))).toBe("Hit a snag");
  expect(stepLabel(tool("write", { path: "/workspace/plan.md" }))).toBe("Made notes");
  expect(stepLabel(tool("grep", { pattern: "ctx.reply" }))).toBe("Searched its code");
  expect(stepLabel(tool("ls", { path: "/bot" }))).toBe("Looked through its files");
  expect(stepLabel(tool("glob", { pattern: "**/*.ts" }))).toBe("Looked through its files");
  expect(stepLabel(tool("present_file", { path: "/workspace/drawings/c1-picture.jpg" }, "running"))).toBe("Showing you the image");
  expect(stepLabel(tool("present_file", { path: "/workspace/notes.md" }))).toBe("Showed you a file");
});

it("says what js_exec is for, from the tools its code calls", () => {
  expect(stepLabel(tool("js_exec", { code: "return tools.bot__preview_ui({ as: 'member' })" }, "running"))).toBe("Testing your bot");
  expect(stepLabel(tool("js_exec", { code: "return await tools.bot__check({ bot: 'mochi' })" }, "running"))).toBe("Testing your bot");
  expect(stepLabel(tool("js_exec", { code: "return await tools.bot__check({ bot: 'mochi' })" }))).toBe("Tested your bot");
  expect(stepLabel(tool("js_exec", { code: "for (const c of cmds) await tools.bot__preview({ kind: 'command', command: c })" }))).toBe("Tried it in the test channel");
  expect(stepLabel(tool("js_exec", { code: "return tools.search('discord roles')" }, "running"))).toBe("Looking up how to do this");
  expect(stepLabel(tool("js_exec", { code: "return 1 + 1" }, "running"))).toBe("Working something out");
  expect(stepLabel(tool("js_exec", {}))).toBe("Worked something out");
  expect(stepLabel(tool("codemode", { code: "return await tools.bot__check({ bot: 'mochi' })" }))).toBe("Tested your bot");
  expect(stepLabel(tool("codemode", { code: "return await searchTools('discord roles')" }, "running"))).toBe("Looking up how to do this");
  expect(stepLabel(tool("tool_search", { query: "roles" }, "running"))).toBe("Looking up how to do this");
  expect(stepLabel(tool("web_search", { query: "discord embeds" }, "running"))).toBe("Searching the web");
});

it("reads camel-builder's own tools, which reach the chat as bot__<tool>", () => {
  expect(stepLabel(tool("bot__check", { bot: "mochi" }, "running"))).toBe("Testing your bot");
  expect(stepLabel(tool("bot__check", { bot: "mochi" }, "done", '{"ok":true,"checks":3}'))).toBe("Tested your bot");
  expect(stepLabel(tool("bot__check", {}, "done", '{"ok":false,"problems":[{"message":"x"}]}'))).toBe("Found 1 thing to fix");
  expect(stepLabel(tool("bot__save", {}, "running"))).toBe("Saving your bot");
  expect(stepLabel(tool("bot__save", { bot: "mochi" }, "done", '{"ok":true}'))).toBe("Saved your bot");
  expect(stepLabel(tool("bot__save", {}, "error", "Error: Not published. Fix these and publish again:\nbot.ts:1: x\nbot.ts:2: y"))).toBe("Found 2 things to fix");
  expect(stepLabel(tool("bot__save", {}, "error", "Error: No bot is open at /bot: open_bot first"))).toBe("Didn't save");
  expect(stepLabel(tool("bot__preview", { bot: "mochi", kind: "command", command: "roll" }), mochi)).toBe("Tried /mochi roll");
  expect(stepLabel(tool("bot__preview", { kind: "command", command: "roll" }))).toBe("Tried /roll");
  expect(stepLabel(tool("bot__preview", { kind: "message", content: "hello there" }))).toBe("Tried “hello there”");
  expect(stepLabel(tool("bot__preview", { kind: "interaction", customId: "x:1" }, "running"))).toBe("Pressing a button in the test channel");
  expect(stepLabel(tool("bot__preview", { kind: "member" }, "running"))).toBe("Trying it in the test channel");
  expect(stepLabel(tool("bot__preview_transcript", { bot: "mochi" }))).toBe("Read the test channel");
  expect(stepLabel(tool("bot__preview_data", { bot: "mochi" }))).toBe("Looked at its test data");
  expect(stepLabel(tool("bot__logs", {}))).toBe("Checked what it's been doing");
  expect(stepLabel(tool("bot__open_bot", { bot: "@mochi" }))).toBe("Opened mochi");
  expect(stepLabel(tool("bot__open_bot", { bot: "b0123456789abcdef" }, "running"))).toBe("Opening the bot");
  expect(stepLabel(tool("bot__create_bot", { name: "mochi" }, "running"))).toBe("Making mochi");
  expect(stepLabel(tool("bot__list_bots", {}))).toBe("Looked at your bots");
  expect(stepLabel(tool("bot__list_apps", {}, "running"))).toBe("Looking at your Discord apps");
  expect(stepLabel(tool("bot__list_channels", { bot: "mochi", guild: "123456789012345678" }, "running"))).toBe("Looking at the server's channels");
  expect(stepLabel(tool("bot__read_sdk_reference", {}, "running"))).toBe("Looking up how to do this");
  expect(stepLabel(tool("bot__read_guide", { topic: "messages" }))).toBe("Read up on how bots work");
  expect(stepLabel(tool("bot__report_issue", {}, "running"))).toBe("Telling the camel team");
  expect(stepLabel(tool("bot__draw_picture", { kind: "banner" }, "running"))).toBe("Drawing a banner");
  expect(stepLabel(tool("bot__draw_picture", { kind: "picture" }, "error"))).toBe("Didn't draw an image");
});

it("says a call the person approves waits on them, and that one closed or declined didn't happen", () => {
  expect(stepLabel(tool("bot__publish_bot", { bot: "b0123456789abcdef" }, "input_required"))).toBe("Waiting for you to publish");
  expect(stepLabel(tool("bot__publish_bot", { bot: "b0123456789abcdef" }, "running"))).toBe("Publishing your bot");
  expect(stepLabel(tool("bot__publish_bot", { bot: "b0123456789abcdef" }))).toBe("Published your bot");
  expect(stepLabel(tool("bot__publish_bot", { bot: "mochi" }, "error", "The user declined this call. It did not run."))).toBe("Didn't publish");
  expect(stepLabel(tool("bot__rollback_bot", { bot: "mochi", version: 2 }, "error"))).toBe("Didn't roll back");
  expect(stepLabel(tool("bot__delete_bot", { bot: "mochi" }, "error"))).toBe("Didn't delete");
  expect(stepLabel(tool("bot__request_bot_token", { bot: "mochi" }, "input_required"))).toBe("Asking for a bot token");
  expect(stepLabel(tool("bot__request_bot_token", { bot: "mochi" }, "error"))).toBe("Didn't get a bot token");
  expect(stepLabel(tool("ask_user", { questions: [] }, "input_required"))).toBe("Asking you");
  expect(stepLabel(tool("ask_user", { questions: [] }, "error"))).toBe("Didn't get an answer");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", displayName: "Mochi" }, "input_required"))).toBe("Waiting for you to change its look");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", displayName: "Mochi" }))).toBe("Changed its look in Discord");
  expect(stepLabel(tool("bot__set_bot_profile", { bot: "b0123456789abcdef", clear: true }, "error"))).toBe("Didn't remove its look");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", banner: "/workspace/b.png" }, "input_required"))).toBe("Waiting for you to change its banner");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/a.png", banner: "/workspace/b.png" }))).toBe("Changed its picture and banner");
  expect(stepLabel(tool("bot__set_app_pictures", { bot: "b1", banner: "none" }))).toBe("Removed its banner");
});

it("says a failure it got past gently, by what came after it", () => {
  const parts = [tool("edit", { path: "/bot/bot.ts" }, "error", "old text not found"), tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" })];
  expect(rowStepLabel(parts, 0, false)).toBe("Hit a snag, kept going");
  expect(rowStepLabel(parts, 2, false)).toBe("Changed its code");
  const failing = [tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }, "error")];
  expect(rowStepLabel(failing, 1, true)).toBe("Hit a snag, fixing it");
  expect(rowStepLabel(failing, 1, false)).toBe("Hit a snag");
  expect(liveLine(failing)).toBe("Hit a snag, fixing it…");
  // A failure with words of its own keeps them.
  expect(rowStepLabel([tool("bot__save", {}, "error", "Error: x\nbot.ts:1: y"), tool("edit")], 0, false)).toBe("Found 1 thing to fix");
});

it("says what it's doing now, while it works", () => {
  expect(liveLine([tool("read", { path: "/bot/bot.ts" }), tool("bot__check", { bot: "mochi" }, "running")])).toBe("Testing your bot…");
  // Between two steps: the last one's.
  expect(liveLine([tool("edit", { path: "/bot/bot.ts" })])).toBe("Changing its code…");
  expect(liveLine([tool("bot__preview", { command: "roll" }, "running")], mochi)).toBe("Trying /mochi roll…");
  expect(liveLine([tool("write", { path: "/bot/bot.ts" }, "input_streaming")])).toBe("Writing its code…");
});

describe("a finished run of steps in one line", () => {
  const check = (problems: number) => tool("bot__check", { bot: "mochi" }, "done", JSON.stringify({ checks: 3, problems: Array(problems).fill({ message: "x" }) }));
  const changed = [tool("read", { path: "/bot/bot.ts" }), tool("edit", { path: "/bot/bot.ts" }), check(0), tool("bot__save", { bot: "mochi" }, "done", '{"ok":true}')];

  it("says what it came to, then how long and how many steps", () => {
    expect(workLine(changed, { bot: "mochi", ms: 12_300 })).toEqual({ lead: "Updated mochi · checks passed", detail: "12s · 4 steps" });
    expect(workLine(changed, { bot: "mochi" })).toEqual({ lead: "Updated mochi · checks passed", detail: "4 steps" });
    expect(workOutcome([tool("write", { path: "/bot/bot.ts" }), check(0)], "mochi")).toBe("Built mochi · checks passed");
    expect(workOutcome([tool("edit", { path: "/bot/bot.ts" }), check(2)], "mochi")).toBe("Updated mochi · 2 things to fix");
    expect(workOutcome([tool("edit", { path: "/bot/bot.ts" }), check(1)], "mochi")).toBe("Updated mochi · 1 thing to fix");
    expect(workOutcome([tool("edit", { path: "/bot/bot.ts" })], "mochi")).toBe("Updated mochi");
    expect(workOutcome([tool("use_template", { templates: ["tickets"] }), check(0)], "mochi")).toBe("Updated mochi · checks passed");
    // Its notes aren't the bot's code; nothing written, or no bot to name: no outcome.
    expect(workOutcome([tool("write", { path: "/workspace/plan.md" })], "mochi")).toBeNull();
    expect(workOutcome(changed, null)).toBeNull();
    expect(workOutcome([tool("edit", { path: "/bot/bot.ts" }, "running")], "mochi")).toBeNull();
  });

  it("else says the one thing it did, or that it worked, for how long, and how many steps", () => {
    const looked = [tool("bot__list_bots"), tool("bot__open_bot", { bot: "mochi" }), tool("bot__preview", { command: "roll" })];
    expect(workLine(looked, { bot: "mochi", ms: 12_000 })).toEqual({ lead: "Tried /roll", detail: "12s · 3 steps" });
    const busy = [...looked, tool("bot__reset_test_data"), tool("bot__preview", { command: "flip" })];
    expect(workLine(busy, { bot: "mochi", ms: 12_000 })).toEqual({ lead: "Worked for 12s", detail: "5 steps" });
    expect(workLine(busy, { bot: "mochi" })).toEqual({ lead: "Worked", detail: "5 steps" });
    expect(workLine([tool("bot__open_bot", { bot: "mochi" }), tool("bot__draw_picture", { kind: "picture" })])).toEqual({ lead: "Drew an image", detail: "2 steps" });
    expect(workLine([tool("bot__open_bot", { bot: "mochi" }), tool("read", { path: "/bot/bot.ts" })])).toEqual({ lead: "Worked", detail: "2 steps" });
    expect(workLine([tool("bot__list_bots")], { ms: 400 })).toEqual({ lead: "Looked at your bots", detail: null });
    expect(workLine([tool("bot__list_bots")], { ms: 3000 })).toEqual({ lead: "Looked at your bots", detail: "3s" });
  });

  it("says how long in seconds and minutes", () => {
    expect(workTime(null)).toBeNull();
    expect(workTime(999)).toBeNull();
    expect(workTime(1000)).toBe("1s");
    expect(workTime(59_400)).toBe("59s");
    expect(workTime(125_000)).toBe("2m 5s");
    expect(workTime(120_000)).toBe("2m");
  });
});

it("gives each call's words for the step it is on", () => {
  expect(stepWords(tool("bot__check", {}, "running"))).toMatchObject({ doing: "Testing your bot", done: "Tested your bot" });
});


it("names the made-with change from its result, with waiting, busy and failure words", () => {
  const result = JSON.stringify({ bot: { id: "b0000000000000001", name: "mochi" } });
  const args = { bot: "b0000000000000001", shown: false, credits: 100 };
  expect(stepLabel(tool("bot__set_made_with", args, "done", result))).toBe("Took “Made with camelAI” off mochi");
  expect(stepLabel(tool("bot__set_made_with", { ...args, shown: true }, "done", result))).toBe("Put “Made with camelAI” back on mochi");
  expect(stepLabel(tool("bot__set_made_with", args, "running"))).toBe("Taking it off…");
  expect(stepLabel(tool("bot__set_made_with", args, "error"))).toBe("Didn't take it off");
  expect(stepLabel(tool("bot__set_made_with", args, "input_required"))).toBe("Waiting for you to take “Made with camelAI” off");
  expect(stepLabel(tool("bot__set_made_with", { ...args, shown: true }, "input_required"))).toBe("Waiting for you to put “Made with camelAI” back");
});
