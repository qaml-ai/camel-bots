import type { AssistantChatMessage, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { chatRows } from "@/lib/chat-rows";
import { draftChanges, pageButtons, turnPages } from "./turn-pages";

const bots = [
  { id: "b1", name: "mochi" },
  { id: "b2", name: "penny" },
];
const about = (id: string) => ({ text: "", content: [], data: { bot: { id, name: bots.find((bot) => bot.id === id)!.name } } });
const call = (id: string, name: string, bot: string, extra: Partial<ToolPart> = {}): ToolPart => ({ type: "tool", id, name: `bot__${name}`, args: {}, state: "done", result: about(bot), ...extra });
const file = (id: string, path: string, name = "write", extra: Partial<ToolPart> = {}): ToolPart => ({ type: "tool", id, name, args: { path }, state: "done", ...extra });
const text = (id: string, words: string) => ({ type: "text" as const, id, text: words, streaming: false });
const builder = (id: string, parts: AssistantChatMessage["parts"], streaming = false): AssistantChatMessage => ({ id, role: "assistant", parts, createdAt: 0, streaming });
const user = (id: string, words: string): UserChatMessage => ({ id, role: "user", parts: [], text: words, createdAt: 0, status: "sent" });
const changed = (messages: Parameters<typeof turnPages>[0], working = false) => turnPages(messages, bots, working).map((turn) => turn.changed);

describe("the turns of camel-builder that changed a dashboard page", () => {
  it("are the ones that wrote a page file of a bot one of its own calls names", () => {
    expect(changed([
      user("u1", "@mochi add a leaderboard"),
      builder("m1", [call("o1", "open_bot", "b1"), file("w1", "/bot/ui/leaderboard.tsx"), file("w2", "/bot/bot.ts"), file("e1", "/bot/ui/index.tsx", "edit"), file("e2", "/bot/ui/leaderboard.tsx", "edit")]),
      builder("m2", [call("c1", "check", "b1"), text("t1", "Done.")]),
    ])).toEqual([[{ bot: "b1", pages: ["leaderboard", "index"] }]]);
  });

  it("give a page written before the turn's first call to the bot the next check names", () => {
    expect(changed([builder("m1", [file("w1", "/bot/ui/shop.tsx"), call("c1", "check", "b2"), file("w2", "/bot/ui/rolls.tsx")])])).toEqual([[{ bot: "b2", pages: ["shop", "rolls"] }]]);
  });

  it("guess nothing: no call that places the file, another bot opened since, or a file that is not a page", () => {
    expect(changed([builder("m1", [file("w1", "/bot/ui/shop.tsx"), text("t1", "Done.")])])).toEqual([]);
    // Written, then another bot opened: the write was the bot's that was open before, which nothing named.
    expect(changed([builder("m1", [file("w1", "/bot/ui/shop.tsx"), call("o1", "open_bot", "b2"), call("c1", "check", "b2")])])).toEqual([]);
    expect(changed([builder("m1", [
      call("o1", "open_bot", "b1"),
      file("w1", "/bot/ui/shared/card.tsx"), file("w2", "/workspace/ui/shop.tsx"), file("w3", "ui/shop.tsx"), file("w4", "/bot/ui/Shop.tsx"), file("r1", "/bot/ui/shop.tsx", "read"),
      file("w5", "/bot/ui/shop.tsx", "write", { state: "error" }), file("w6", "/bot/ui/shop.tsx", "write", { state: "input_required" }),
    ])])).toEqual([]);
    // A call about a bot that isn't one of these, or one that failed, names nothing.
    expect(changed([builder("m1", [file("w1", "/bot/ui/shop.tsx"), call("c1", "check", "b1", { state: "error", result: { text: "No", content: [] } })])])).toEqual([]);
  });

  it("keep each bot's pages apart when a turn works on two", () => {
    expect(changed([builder("m1", [
      call("o1", "open_bot", "b1"), file("w1", "/bot/ui/index.tsx"), call("s1", "save", "b1"),
      call("o2", "create_bot", "b2"), file("w2", "/bot/ui/shop.tsx"), call("c2", "check", "b2"),
    ])])).toEqual([[{ bot: "b1", pages: ["index"] }, { bot: "b2", pages: ["shop"] }]]);
  });

  it("end at the person's next message, and wait for a turn to finish", () => {
    const first = builder("m1", [call("o1", "open_bot", "b1"), file("w1", "/bot/ui/index.tsx")]);
    const second = builder("m2", [call("o2", "open_bot", "b1"), file("w2", "/bot/ui/shop.tsx")]);
    expect(changed([first, user("u1", "and a shop"), second])).toEqual([[{ bot: "b1", pages: ["index"] }], [{ bot: "b1", pages: ["shop"] }]]);
    // Still going: the newest turn has no button yet, older ones keep theirs.
    expect(changed([first, user("u1", "and a shop"), second], true)).toEqual([[{ bot: "b1", pages: ["index"] }]]);
    expect(changed([first, user("u1", "and a shop"), { ...second, streaming: true }])).toEqual([[{ bot: "b1", pages: ["index"] }]]);
    // The open bot does not carry over from the turn before.
    expect(changed([first, user("u1", "and a shop"), builder("m2", [file("w2", "/bot/ui/shop.tsx")])])).toEqual([[{ bot: "b1", pages: ["index"] }]]);
  });
});

describe("how many times camel-builder changed a bot", () => {
  it("counts its finished calls that can change the bot and the files it wrote at /bot, and only goes up", () => {
    const first = builder("m1", [call("o1", "open_bot", "b1"), file("w1", "/bot/bot.ts"), file("r1", "/bot/bot.ts", "read"), text("t1", "Done.")]);
    // Opening the bot only looks: the write is the one change.
    expect(draftChanges([user("u1", "@mochi hi"), first], bots, "b1")).toBe(1);
    const second = builder("m2", [
      call("c1", "check", "b1"), call("o2", "open_bot", "b2"), file("e1", "/bot/ui/index.tsx", "edit"),
      file("w2", "/workspace/notes.md"), file("w3", "/bot/bot.ts", "write", { state: "error" }), call("s1", "save", "b1", { state: "input_required" }),
    ]);
    expect(draftChanges([first, user("u2", "more"), second], bots, "b1")).toBe(2);
    // A write does not say whose it is, so it counts for the bot asked about either way.
    expect(draftChanges([first, user("u2", "more"), second], bots, "b2")).toBe(2);
    expect(draftChanges([first], bots, undefined)).toBe(0);
  });

  it("leaves out the calls that only look, so a turn that changed nothing reads nothing again", () => {
    const looked = builder("m1", [call("o1", "open_bot", "b1"), call("c1", "check", "b1"), call("p1", "preview", "b1"), text("t1", "All good.")]);
    expect(draftChanges([user("u1", "@mochi is it fine?"), looked], bots, "b1")).toBe(0);
    const saved = builder("m2", [call("s1", "save", "b1")]);
    expect(draftChanges([looked, user("u2", "save it"), saved], bots, "b1")).toBe(1);
    expect(draftChanges([looked, user("u2", "save it"), saved], bots, "b2")).toBe(0);
  });
});

describe("the Open buttons in the chat", () => {
  it("go under the last row of each bot's newest turn that changed its pages", () => {
    const messages = [
      user("u1", "@mochi add a leaderboard"),
      builder("m1", [call("o1", "open_bot", "b1"), file("w1", "/bot/ui/index.tsx"), text("t1", "Here is your leaderboard.")]),
      user("u2", "@penny add a shop"),
      builder("m2", [call("o2", "open_bot", "b2"), file("w2", "/bot/ui/shop.tsx"), call("c2", "check", "b2")]),
      builder("m3", [text("t3", "The shop is in.")]),
      user("u3", "@mochi add my rolls"),
      builder("m4", [call("o4", "open_bot", "b1"), file("w4", "/bot/ui/rolls.tsx"), text("t4", "Added.")]),
    ];
    const rows = chatRows(messages, bots);
    const buttons = pageButtons(rows, turnPages(messages, bots, false));
    const under = (id: string) => rows.findLast((row) => row.kind === "builder" && row.key.startsWith(`${id}-`))!.key;
    expect([...buttons]).toEqual([
      [under("m4"), [{ bot: "b1", page: "rolls" }]],
      [under("m3"), [{ bot: "b2", page: "shop" }]],
    ]);
  });

  it("go under the turn's steps when it ended without a reply", () => {
    const messages = [builder("m1", [call("o1", "open_bot", "b1"), file("w1", "/bot/ui/index.tsx"), call("c1", "check", "b1")])];
    const rows = chatRows(messages, bots);
    const buttons = pageButtons(rows, turnPages(messages, bots, false));
    expect([...buttons.values()]).toEqual([[{ bot: "b1", page: "index" }]]);
    expect(rows.at(-1)!.key).toBe([...buttons.keys()][0]);
  });
});
