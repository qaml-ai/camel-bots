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
  it("takes users, roles, mentionables and channels by name or id, without their @ or #", () => {
    const give: CommandSpec = { name: "give", description: "Give", options: [{ name: "role", description: "Role", type: "role" }, { name: "who", description: "Who", type: "mentionable" }, { name: "to", description: "To", type: "user" }] };
    expect(parseSlash("/give role:@Moderator who:@sam to:123456789012345678", [give])?.options).toEqual({ role: "Moderator", who: "sam", to: "123456789012345678" });
  });
  it("takes an attachment option's file from what's attached, never from typing", () => {
    const upload: CommandSpec = { name: "upload", description: "Upload", options: [{ name: "file", description: "File", type: "attachment", required: true }, { name: "note", description: "Note", type: "string" }] };
    expect(parseSlash("/upload", [upload], 1)).toMatchObject({ options: {}, problems: [] });
    expect(parseSlash("/upload note:hi", [upload])?.problems).toEqual(["file needs a file: attach one (📎)"]);
    expect(parseSlash("/upload file:cat.png", [upload], 1)?.problems).toEqual(["file is a file: attach it (📎) instead of typing it"]);
    expect(parseSlash("/upload", [upload], 2)?.problems).toEqual(["/upload takes 1 file"]);
    expect(suggest("/upload ", [upload]).map((s) => (s.kind === "option" ? s.option.name : ""))).toEqual(["note"]);
    expect(enterPicks("/upload", suggest("/upload", [upload]), 0)).toBe(false);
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

it("offers the command typed in full first, so Enter takes it, not a longer one", () => {
  const both: CommandSpec[] = [{ name: "rollall", description: "Roll for everyone" }, { name: "roll", description: "Roll dice" }];
  const offered = suggest(withoutBotName("/dice roll", "dice"), both);
  expect(offered.map((s) => (s.kind === "command" ? s.command.name : ""))).toEqual(["roll", "rollall"]);
  expect(enterPicks("/dice roll", offered, 0, "dice")).toBe(false);
  expect(applySuggestion("/dice rol", suggest("/rol", both)[0], "dice")).toBe("/dice rollall ");
  expect(applySuggestion("/dice roll", offered[0], "dice")).toBe("/dice roll ");
});

it("takes an option named with nothing after it as not given", () => {
  // /poll picked, then its option picked, then Enter: the question is missing, not "question:".
  expect(parseSlash("/poll question:", commands)).toMatchObject({ options: {}, problems: ["question is required"] });
  expect(parseSlash(withoutBotName("/claude-smoke poll question:", "claude-smoke"), commands)?.problems).toEqual(["question is required"]);
  expect(parseSlash("/roll sides: count:2", commands)).toMatchObject({ options: { count: 2 }, problems: [] });
  // A value, quoted or not, still counts.
  expect(parseSlash('/poll question:"pizza?"', commands)?.options).toEqual({ question: "pizza?" });
  // The option named, then its words: they're its value.
  expect(parseSlash("/poll question: what for lunch", commands)).toMatchObject({ options: { question: "what for lunch" }, problems: [] });
});

it("keeps any other word with a colon as part of the words", () => {
  expect(parseSlash("/poll Lunch options: pizza or tacos", commands)).toMatchObject({ options: { question: "Lunch options: pizza or tacos" }, problems: [] });
  expect(parseSlash("/poll Note: what for lunch?", commands)).toMatchObject({ options: { question: "Note: what for lunch?" }, problems: [] });
});

describe("grouped commands (#468), as Discord takes them: /<group> <command>", () => {
  const grouped: CommandSpec[] = [
    { name: "next", description: "Next turn", group: "init" },
    { name: "add", description: "Add a fighter", group: "init", options: [{ name: "name", description: "Who", type: "string", required: true }, { name: "bonus", description: "Bonus", type: "integer" }] },
    { name: "roll", description: "Roll dice", options: [{ name: "sides", description: "Sides", type: "integer" }] },
  ];

  it("runs the command by its group and name, its options unchanged; its name alone still works", () => {
    expect(parseSlash(withoutBotName("/dice init next", "dice"), grouped)).toMatchObject({ command: { name: "next" }, options: {}, problems: [] });
    expect(parseSlash('/init add name:"Sir Aria" bonus:3', grouped)).toMatchObject({ command: { name: "add" }, options: { name: "Sir Aria", bonus: 3 }, problems: [] });
    expect(parseSlash("/next", grouped)).toMatchObject({ command: { name: "next" }, problems: [] });
    expect(parseSlash("/roll 6", grouped)).toMatchObject({ command: { name: "roll" }, options: { sides: 6 }, problems: [] });
    expect(parseSlash("/init start", grouped)).toMatchObject({ command: null, name: "init start" });
    expect(parseSlash("/init add", grouped)?.problems).toEqual(["name is required"]);
  });

  it("offers grouped commands with their group, and completes them so", () => {
    expect(suggest("/in", grouped).map((s) => (s.kind === "command" ? s.command.name : ""))).toEqual(["next", "add"]);
    expect(suggest("/init ", grouped).map((s) => (s.kind === "command" ? s.command.name : ""))).toEqual(["next", "add"]);
    const [add] = suggest("/init a", grouped);
    expect(applySuggestion("/dice init a", add, "dice")).toBe("/dice init add ");
    expect(suggest("/init add ", grouped).map((s) => (s.kind === "option" ? s.option.name : ""))).toEqual(["name", "bonus"]);
    expect(enterPicks("/dice init next", suggest("/init next", grouped), 0, "dice")).toBe(false);
  });
});

describe("two groups with a command of one name (/giveaway create, /ember create)", () => {
  const shared: CommandSpec[] = [
    { name: "create", description: "Start a giveaway", group: "giveaway", options: [{ name: "prize", description: "Prize", type: "string", required: true }] },
    { name: "create", description: "Light an ember", group: "ember" },
  ];

  it("runs each by its group, and won't guess between them by name alone", () => {
    expect(parseSlash("/giveaway create prize:hat", shared)).toMatchObject({ command: { group: "giveaway" }, options: { prize: "hat" }, problems: [] });
    expect(parseSlash("/ember create", shared)).toMatchObject({ command: { group: "ember" }, problems: [] });
    expect(parseSlash("/create", shared)).toMatchObject({ command: null, name: "create" });
    expect(suggest("/cre", shared).map((s) => (s.kind === "command" ? `${s.command.group} ${s.command.name}` : ""))).toEqual(["giveaway create", "ember create"]);
  });
});
