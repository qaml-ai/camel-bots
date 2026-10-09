import { describe, expect, it } from "vitest";
import type { CommandSpec } from "@/api/types";
import { applySuggestion, enterPicks, parseSlash, suggest, withoutBotName } from "./slash";

const commands: CommandSpec[] = [
  { name: "roll", description: "Roll dice", options: [{ name: "sides", description: "Sides", type: "integer" }, { name: "count", description: "Dice", type: "integer" }] },
  { name: "poll", description: "Poll", options: [{ name: "question", description: "Ask", type: "string", required: true }, { name: "open", description: "Open", type: "boolean" }] },
  { name: "ping", description: "Ping" },
];

describe("parseSlash", () => {
  it("reads name:value options with their types", () => {
    expect(parseSlash("/roll sides:6 count:2", commands)).toMatchObject({ name: "roll", options: { sides: 6, count: 2 }, problems: [] });
  });
  it("takes quoted values and booleans", () => {
    expect(parseSlash('/poll question:"pizza or tacos?" open:yes', commands)?.options).toEqual({ question: "pizza or tacos?", open: true });
  });
  it("fills the first option from a bare value", () => {
    expect(parseSlash("/poll What's for lunch?", commands)?.options).toEqual({ question: "What's for lunch?" });
    expect(parseSlash("/roll 12", commands)?.options).toEqual({ sides: 12 });
  });
  it("says what's wrong in plain words", () => {
    expect(parseSlash("/roll sides:big", commands)?.problems).toEqual(["sides needs a whole number"]);
    expect(parseSlash("/poll", commands)?.problems).toEqual(["question is required"]);
    expect(parseSlash("/nope", commands)).toMatchObject({ command: null, name: "nope" });
    expect(parseSlash("/roll colour:red", commands)?.problems).toEqual(["/roll has no colour option"]);
  });
  it("is not a command without a slash", () => {
    expect(parseSlash("hello", commands)).toBeNull();
  });
});

describe("suggest", () => {
  it("offers commands by prefix, then the options not used yet", () => {
    expect(suggest("/p", commands).map((s) => (s.kind === "command" ? s.command.name : ""))).toEqual(["poll", "ping"]);
    expect(suggest("/roll sides:6 ", commands).map((s) => (s.kind === "option" ? s.option.name : ""))).toEqual(["count"]);
    expect(suggest("/roll sides:", commands)).toEqual([]);
    expect(suggest("hi", commands)).toEqual([]);
  });
  it("completes what was picked", () => {
    const [roll] = suggest("/ro", commands);
    expect(applySuggestion("/ro", roll)).toBe("/roll ");
    const [count] = suggest("/roll sides:6 co", commands);
    expect(applySuggestion("/roll sides:6 co", count)).toBe("/roll sides:6 count:");
  });
});

it("takes Discord's /bot command form too", () => {
  expect(withoutBotName("/mochi roll sides:6", "mochi")).toBe("/roll sides:6");
  expect(withoutBotName("/roll", "mochi")).toBe("/roll");
});

describe("Discord's /bot command form, on Camel's app", () => {
  const bot = "claude-smoke";
  const offered = (input: string) => suggest(withoutBotName(input, bot), commands);

  it("sends a command typed in full at once, in either form", () => {
    expect(enterPicks("/claude-smoke ping", offered("/claude-smoke ping"), 0, bot)).toBe(false);
    expect(enterPicks("/ping", offered("/ping"), 0, bot)).toBe(false);
    expect(parseSlash(withoutBotName("/claude-smoke ping", bot), commands)).toMatchObject({ name: "ping", problems: [] });
  });

  it("completes a command's name, or one with a required option, keeping the form typed", () => {
    expect(enterPicks("/claude-smoke pi", offered("/claude-smoke pi"), 0, bot)).toBe(true);
    const [ping] = offered("/claude-smoke pi");
    expect(applySuggestion("/claude-smoke pi", ping, bot)).toBe("/claude-smoke ping ");
    expect(applySuggestion("/Claude-Smoke pi", ping, bot)).toBe("/Claude-Smoke ping ");
    expect(applySuggestion("/pi", ping, bot)).toBe("/ping ");
    // /poll needs a question: Enter picks it, then its option.
    expect(enterPicks("/claude-smoke poll", offered("/claude-smoke poll"), 0, bot)).toBe(true);
    const [question] = offered("/claude-smoke poll ");
    expect(applySuggestion("/claude-smoke poll ", question, bot)).toBe("/claude-smoke poll question:");
  });
});
