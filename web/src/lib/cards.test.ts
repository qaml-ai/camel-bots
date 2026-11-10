import type { ChatInput, ToolPart } from "@camelai/run/chat";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
// This isolated view test uses English; the provider and language handoff run in localization-mobile.spec.ts.
vi.mock("@/i18n", async (original) => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ locale: "en", t: actual.formatMessage }), T: ({ source }: { source: string }) => source };
});
import type { Bot, BuilderChat } from "@/api";
import { CARDS } from "@/pages/discord/chat/cards";
import { EXPIRED, SUPERSEDED, declinedAnswer } from "./inputs";
import { cardPrompt, choiceOptions, helloParts, pickServerChoice, pickServerText, typedApprovalOf } from "./cards";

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

it("reads titled server choices and asks only the title; the picker link asks its own message", () => {
  const options = [
    { const: "1001", title: "Cozy Corner" }, { const: "1002", title: "[Dice](https://example.com)" },
    { const: "another", title: "Another server" }, { const: "many", title: "Lots of servers" },
  ];
  const input: ChatInput = {
    ...hello("").input!, message: "Which server is this bot for?\n\nYour test channel will copy its channels and roles, so you can try the bot the way your members will see it.",
    detail: { requestedSchema: { type: "object", properties: { server: { type: "string", oneOf: options } } } },
  };
  const part: ToolPart = { ...hello(""), name: "bot__pick_test_server", input };
  expect(choiceOptions(input)).toEqual({ field: "server", options: options.map(option => ({ value: option.const, title: option.title })) });
  expect(cardPrompt(part, bots)).toBe("camel-builder is asking: Which server is this bot for?");
  const url: ChatInput = { ...input, kind: "url", message: "Pick the server your test channel should copy", detail: { url: "https://bots.example/?copyServer=b1" } };
  expect(cardPrompt({ ...part, input: url }, bots)).toBe("camel-builder is asking: Pick the server your test channel should copy");
  expect(choiceOptions(url)).toBeNull();
  expect(typedApprovalOf("yes", part, bots, 5_000)).toBeNull();
});

it("takes the server's own words for the card as they came, unless they are exactly its known texts", () => {
  // In English a known text reads the same; its catalog entry is what the other languages show.
  for (const text of ["Which server is this bot for?", "Pick the server your test channel should copy", "Which server is this bot for? (v2)", "Pick one", ""]) expect(pickServerText(text)).toBe(text);
  expect(pickServerChoice({ value: "another", title: "Another server" })).toBe("Another server");
  expect(pickServerChoice({ value: "many", title: "Lots of servers" })).toBe("Lots of servers");
  // A server named like a choice keeps its name.
  expect(pickServerChoice({ value: "1001", title: "Another server" })).toBe("Another server");
  expect(pickServerChoice({ value: "1002", title: "Cozy Corner" })).toBe("Cozy Corner");
});

it("leaves other forms and malformed choices alone", () => {
  const input = hello("").input!;
  expect(choiceOptions(input)).toBeNull();
  for (const properties of [undefined, {}, { server: {} }, { server: { oneOf: [] } }, { server: { oneOf: [{ const: "1" }] } }, { server: { oneOf: [null] } }, { server: { oneOf: [{ const: 1, title: "Cozy Corner" }] } }, { a: {}, b: {} }]) {
    expect(choiceOptions({ ...input, detail: { requestedSchema: { properties } } })).toBeNull();
  }
});

it("renders server buttons and resolved copies as text, with the picker link's own buttons", () => {
  const part: ToolPart = { ...hello("Which server is this bot for?\n\nYour test channel will copy its channels and roles, so you can try the bot the way your members will see it."), name: "bot__pick_test_server" };
  part.input!.detail = { requestedSchema: { properties: { server: { oneOf: [
    { const: "1", title: "Cozy Corner" }, { const: "2", title: "<b>Dice</b>" },
    { const: "another", title: "Another server" }, { const: "many", title: "Lots of servers" },
  ] } } } };
  const render = (value: ToolPart) => renderToStaticMarkup(createElement(CARDS.pickServer, { part: value, chat: {} as BuilderChat, bots: [], onMention: () => {} }));
  const labels = (value: ToolPart) => [...render(value).matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map(match => match[1]);
  expect(labels(part)).toEqual(["Cozy Corner", "&lt;b&gt;Dice&lt;/b&gt;", "Another server", "Lots of servers", "Not now"]);
  expect(render(part)).toContain("Your test channel will copy its channels and roles, so you can try the bot the way your members will see it.");
  expect(labels({ ...part, input: { ...part.input!, kind: "url", message: "Pick the server your test channel should copy", detail: { url: "https://bots.example/?copyServer=b1" } } })).toEqual(["Pick the server", "Done", "Not now"]);
  for (const [data, words] of [
    [{ done: true, testServer: { copies: "<b>Dice</b>" } }, "The test channel copies &lt;b&gt;Dice&lt;/b&gt;."],
    [{ done: true, testServer: { madeUp: true } }, "The test channel keeps the made-up server."],
    [{ done: true, audience: "many" }, "For lots of servers. Each server&#x27;s staff pick its channels and roles."],
    [{ done: false }, "Not now"],
  ] as const) {
    expect(render({ ...part, state: "done", result: { data, text: "", content: [] } })).toContain(words);
  }
  for (const [text, words] of [[EXPIRED, "Not answered in time"], [SUPERSEDED, "Not answered: you sent a new message"], [declinedAnswer({ answeredBy: "owner", waited: "1s" }), "Not now"], ["Could not copy", "Could not copy"]]) {
    expect(render({ ...part, state: "error", result: { text, content: [] } })).toContain(words);
  }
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


it("typed made-with approvals accept only the direction on the card", () => {
  for (const shown of [true, false]) {
    const args = { bot: bots[0]!.id, shown, credits: 100 };
    const part = approval(args);
    part.name = "bot__set_made_with";
    part.input!.detail = { tool: part.name, arguments: args };
    part.input!.expiresAt = 10_000;
    expect(typedApprovalOf("yes", part, bots, 5_000)?.id).toBe("in");
    expect(typedApprovalOf(shown ? "put it back" : "take it off", part, bots, 5_000)?.id).toBe("in");
    expect(typedApprovalOf(shown ? "take it off" : "put it back", part, bots, 5_000)).toBeNull();
  }
});
