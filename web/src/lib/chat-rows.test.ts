import type { AssistantChatMessage, ChatInput, FilePart, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { CUT_SHORT, DAILY_LIMIT_MESSAGE, FAILED_MESSAGE, activitySetupBot, botSecretRequest, cardKind, chatRows, freeAiUsedMessage, installRequestBot, isImage, secretRequestId, tokenRequestId } from "./chat-rows";
import { NO_ANSWER_MESSAGE, REFUSAL_MESSAGE } from "./refusal";

const bots = [
  { id: "b1", name: "mochi" },
  { id: "b2", name: "quizzy" },
];
const at = new Date(2026, 9, 8, 9, 0).getTime();
const min = 60_000;
const user = (id: string, text: string, when: number): UserChatMessage => ({ id, role: "user", parts: [], text, createdAt: when, status: "sent" });
const tool = (id: string, name: string, args: Record<string, unknown> = {}, extra: Partial<ToolPart> = {}): ToolPart => ({ type: "tool", id, name, args, state: "done", ...extra });
const text = (id: string, words: string) => ({ type: "text" as const, id, text: words, streaming: false });
const builder = (id: string, parts: AssistantChatMessage["parts"], when: number, streaming = false): AssistantChatMessage => ({ id, role: "assistant", parts, createdAt: when, streaming });
const input = (kind: ChatInput["kind"], detail: ChatInput["detail"] = {}): ChatInput => ({
  id: "in", agent: "a", requestId: "r", toolCallId: "t", kind, message: "", detail, responders: {}, state: "pending", createdAt: 0, expiresAt: 0, answering: false,
});

describe("cards in the chat", () => {
  it("are keyed by what the call asks and its tool", () => {
    expect(cardKind(tool("1", "ask_user", { questions: [] }))).toBe("question");
    expect(cardKind(tool("2", "bot__publish_bot", { bot: "b1" }))).toBe("approval");
    expect(cardKind(tool("3", "bot__rollback_bot", { bot: "b1", version: 2 }))).toBe("approval");
    expect(cardKind(tool("4", "bot__delete_bot", { bot: "b1" }))).toBe("approval");
    expect(cardKind(tool("5", "bot__save", { bot: "b1" }, { state: "input_required", input: input("approval", { tool: "bot__save" }) }))).toBe("approval");
    expect(cardKind(tool("6", "bot__request_bot_token", { bot: "b1" }))).toBe("token");
    expect(cardKind(tool("7", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/connect/abc_12-3" }) }))).toBe("token");
    // Any other page to open isn't a token request.
    expect(cardKind(tool("8", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/docs" }) }))).toBeNull();
    expect(cardKind(tool("9", "bot__check", { bot: "b1" }))).toBeNull();
    expect(cardKind(tool("10", "read", { path: "/bot/bot.ts" }))).toBeNull();
    // A bot's hello: its form while it waits, and the card it stays once answered.
    expect(cardKind(tool("11", "bot__post_hello", { bot: "b1" }, { state: "input_required", input: input("form", { requestedSchema: {} }) }))).toBe("hello");
    expect(cardKind(tool("12", "bot__post_hello", { bot: "b1" }))).toBe("hello");
    expect(cardKind(tool("13", "bot__pick_test_server", { bot: "b1" }, { state: "input_required", input: input("form", { requestedSchema: {} }) }))).toBe("pickServer");
    expect(cardKind(tool("14", "bot__pick_test_server", { bot: "b1" }, { state: "input_required", input: input("url", { url: "https://camel.example/?copyServer=b1" }) }))).toBe("pickServer");
    expect(cardKind(tool("15", "bot__pick_test_server", { bot: "b1" }))).toBe("pickServer");
    expect(cardKind(tool("16", "pick_test_server", { bot: "b1" }))).toBeNull();
  });

  it("show request_client_secret's page as its own card, and uninstall as an approval", () => {
    expect(cardKind(tool("1", "bot__request_client_secret", { app: "1" }))).toBe("secret");
    expect(cardKind(tool("2", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/client-secret/abc_12-3" }) }))).toBe("secret");
    expect(secretRequestId("http://localhost:5178/client-secret/xyz")).toBe("xyz");
    expect(secretRequestId("https://camel.example/client-secret/xyz/more")).toBeNull();
    expect(cardKind(tool("3", "bot__uninstall", { bot: "b1", guild: "g", channel: "c" }))).toBe("approval");
    expect(cardKind(tool("4", "bot__enable_server_members", { bot: "b1" }))).toBe("approval");
    expect(cardKind(tool("5", "bot__set_made_with", { bot: "b1", shown: false, credits: 100 }))).toBe("approval");
  });

  it("keep a settled approval's card, but fold a settled look into the work line", () => {
    // The cards #895 made for what came of them: the invite's link to copy, a skipped template update.
    for (const name of ["invite_editor", "remove_bot_secret", "turn_off_public_link", "update_templates", "undo_template_update", "set_app_pictures"])
      expect(cardKind(tool("1", `bot__${name}`, { bot: "b1" })), name).toBe("approval");
    // Its look in Discord: a card while it waits on the person, then a step ("Changed its look in Discord").
    const look = { bot: "b1", displayName: "Mochi" };
    expect(cardKind(tool("2", "bot__set_bot_profile", look, { state: "input_required", input: input("approval", { tool: "bot__set_bot_profile" }) }))).toBe("approval");
    expect(cardKind(tool("3", "bot__set_bot_profile", look))).toBeNull();
    expect(cardKind(tool("4", "bot__set_bot_profile", look, { state: "running" }))).toBeNull();
    const rows = chatRows([user("u", "@mochi give it a look", at), builder("m", [tool("5", "bot__set_bot_profile", look), text("t", "Done.")], at + 1000)], bots);
    expect(rows.find((row) => row.kind === "work")).toMatchObject({ parts: [{ name: "bot__set_bot_profile" }] });
  });

  it("show request_bot_secret as a card to the bot's page, by its path with a secret's name", () => {
    expect(cardKind(tool("1", "bot__request_bot_secret", { bot: "b1", name: "STRIPE_KEY" }))).toBe("botSecret");
    expect(cardKind(tool("2", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/bots/b1?tab=settings&secret=STRIPE_KEY" }) }))).toBe("botSecret");
    expect(botSecretRequest("http://localhost:5178/bots/b1?tab=settings&secret=STRIPE_KEY")).toEqual({ bot: "b1", name: "STRIPE_KEY" });
    // The bot's page without a secret is any other page.
    expect(botSecretRequest("https://camel.example/bots/b1?tab=settings")).toBeNull();
    expect(cardKind(tool("3", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/bots/b1" }) }))).toBeNull();
  });

  it("show request_activity_setup as its own card, by the bot's Dashboard tab with its setup open", () => {
    expect(cardKind(tool("1", "bot__request_activity_setup", { bot: "b1" }))).toBe("activity");
    // Waiting, and once its call has settled: the same card, so its window stays open.
    const url = "https://camel.example/bots/b1?tab=dashboard&setup=discord";
    expect(cardKind(tool("2", "bot__request_activity_setup", { bot: "b1" }, { state: "input_required", input: input("url", { url }) }))).toBe("activity");
    expect(cardKind(tool("3", "something", {}, { state: "input_required", input: input("url", { url }) }))).toBe("activity");
    expect(activitySetupBot("http://localhost:5178/bots/b1?tab=dashboard&setup=discord")).toBe("b1");
    expect(activitySetupBot("https://camel.example/bots/b1?setup=discord")).toBe("b1");
    // The Dashboard tab without the setup, another setup, or another page: no card of this kind.
    expect(activitySetupBot("https://camel.example/bots/b1?tab=dashboard")).toBeNull();
    expect(activitySetupBot("https://camel.example/bots/b1?setup=other")).toBeNull();
    expect(activitySetupBot("https://camel.example/bots/b1/add?setup=discord")).toBeNull();
    expect(activitySetupBot(undefined)).toBeNull();
    // A secret's page stays the secret's card.
    expect(cardKind(tool("4", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/bots/b1?secret=KEY" }) }))).toBe("botSecret");
  });

  it("show request_install's Discord screen as its own card, by its path with a request", () => {
    expect(cardKind(tool("1", "bot__request_install", { bot: "b1" }))).toBe("install");
    expect(cardKind(tool("2", "something", {}, { state: "input_required", input: input("url", { url: "https://camel.example/bots/b1/add?request=r1" }) }))).toBe("install");
    expect(installRequestBot("http://localhost:5178/bots/b1/add?request=r1")).toBe("b1");
    // The bot's own add link, with no request, is no card's.
    expect(installRequestBot("https://camel.example/bots/b1/add")).toBeNull();
    expect(installRequestBot("https://camel.example/bots/b1?request=r1")).toBeNull();
  });

  it("find a token request by its path, whatever the origin", () => {
    expect(tokenRequestId("https://camel.example/connect/abc_12-3")).toBe("abc_12-3");
    expect(tokenRequestId("http://localhost:5178/connect/xyz")).toBe("xyz");
    expect(tokenRequestId("/connect/xyz")).toBe("xyz");
    expect(tokenRequestId("https://camel.example/connect/xyz/more")).toBeNull();
    expect(tokenRequestId(undefined)).toBeNull();
  });
});

describe("the chat's rows", () => {
  it("group an author's messages a few minutes apart, and start each day with a divider", () => {
    const rows = chatRows(
      [
        user("u1", "@mochi hi", at),
        user("u2", "and roll two dice", at + 2 * min),
        user("u3", "still there?", at + 20 * min),
        user("u4", "next day", at + 24 * 60 * min),
      ],
      bots,
    );
    expect(rows.map((row) => [row.kind, "grouped" in row ? row.grouped : null])).toEqual([
      ["day", null],
      ["user", false],
      ["user", true],
      ["user", false],
      ["day", null],
      ["user", false],
    ]);
  });

  it("fold the builder's steps into their own row between its words, cards inside its message", () => {
    const rows = chatRows(
      [
        user("u1", "@mochi publish it", at),
        builder(
          "a1",
          [
            text("t1", "On it."),
            tool("p1", "bot__open_bot", { bot: "mochi" }, { result: { text: "", content: [], data: { bot: { id: "b1", name: "mochi" } } } }),
            tool("p2", "read", { path: "/bot/bot.ts" }),
            tool("p3", "bot__publish_bot", { bot: "b1" }, { state: "input_required" }),
            text("t2", "Say the word."),
          ],
          at + min,
        ),
      ],
      bots,
    );
    // "On it." leads to a step: working text, folded into the steps (DeepSeek wrote whole paragraphs of it).
    expect(rows.map((row) => row.kind)).toEqual(["day", "user", "work", "builder"]);
    const [, , work, card] = rows;
    expect(work).toMatchObject({ bot: "mochi", live: false, parts: [{ id: "p1" }, { id: "p2" }], notes: [{ before: 0, text: "On it." }] });
    // After its steps, the builder's message starts again with its header.
    expect(card).toMatchObject({ grouped: false, blocks: [{ kind: "card", card: "approval" }, { kind: "text", text: "Say the word." }] });
  });

  it("fold working text into the steps, show the answer as Discord would, and say so when a turn ended with nothing", () => {
    const rows = chatRows(
      [
        user("u1", "@mochi add /flip", at),
        builder("a1", [text("t1", "Let me check the SDK."), tool("p1", "read", { path: "/bot/bot.ts" })], at + 1),
        builder("a2", [text("t2", "\n\n"), text("t3", "Now saving it."), tool("p2", "bot__save", {}), tool("p3", "bot__check", {})], at + 2),
        builder("a3", [text("t4", "Done.\n\n\n\n| Command | Does |\n|---|---|\n| /flip | Flips a coin |\n\nWant me to publish it?")], at + 3),
      ],
      bots,
    );
    expect(rows.map((row) => row.kind)).toEqual(["day", "user", "work", "builder"]);
    expect(rows[2]).toMatchObject({ parts: [{ id: "p1" }, { id: "p2" }, { id: "p3" }], notes: [{ before: 0, text: "Let me check the SDK." }, { before: 1, text: "Now saving it." }] });
    // It saved, so the Publish card asks: not its words too. A table is a list.
    expect(rows[3]).toMatchObject({ blocks: [{ kind: "text", text: "Done.\n\n- **/flip**: Flips a coin" }] });

    // Ended on a step, its only text working text: that text is its answer.
    const cut = chatRows([user("u1", "fix it", at), builder("a1", [text("t1", "Checking the logs."), tool("p1", "bot__logs", { bot: "b1" })], at + 1)], bots);
    expect(cut.map((row) => row.kind)).toEqual(["day", "user", "builder", "work"]);
    expect(cut[2]).toMatchObject({ blocks: [{ kind: "text", text: "Checking the logs." }] });
    // While it still works, it is working text.
    expect(chatRows([user("u1", "fix it", at), builder("a1", [text("t1", "Checking the logs."), tool("p1", "bot__logs", { bot: "b1" })], at + 1, true)], bots).map((row) => row.kind)).toEqual(["day", "user", "work"]);

    // Nothing at all (a model declining in silence): said so. Not for a stopped one, nor while it works.
    const blank = chatRows([user("u1", "make a raid bot", at), builder("a1", [text("t1", "  ")], at + 1)], bots);
    expect(blank.at(-1)).toMatchObject({ kind: "builder", blocks: [{ kind: "text", text: NO_ANSWER_MESSAGE }] });
    expect(chatRows([user("u1", "hi", at), { ...builder("a1", [], at + 1), stopReason: "aborted" }], bots).map((row) => row.kind)).toEqual(["day", "user"]);
    expect(chatRows([user("u1", "hi", at), builder("a1", [], at + 1, true)], bots).map((row) => row.kind)).toEqual(["day", "user"]);
  });

  it("show an image the builder drew in its message, after the step that drew it, and its own app's picture as an approval", () => {
    const file = (id: string, path: string, contentType?: string): FilePart => ({ type: "file", id, path, name: path.split("/").pop()!, toolCallId: id, ...(contentType ? { contentType } : {}), url: `https://run.example/signed${path}` });
    const rows = chatRows(
      [
        user("u1", "@mochi draw it a picture", at),
        builder(
          "a1",
          [
            tool("p1", "bot__draw_picture", { prompt: "a die", kind: "picture" }),
            file("f1", "/workspace/drawings/p1-picture.jpg", "image/jpeg"),
            // Not an image: not shown (as before).
            file("f2", "/workspace/notes.pdf", "application/pdf"),
            tool("p2", "bot__set_app_pictures", { bot: "b1", avatar: "/workspace/drawings/p1-picture.jpg" }),
          ],
          at + min,
        ),
      ],
      bots,
    );
    expect(rows.map((row) => row.kind)).toEqual(["day", "user", "work", "builder"]);
    expect(rows[3]).toMatchObject({ blocks: [{ kind: "image", part: { id: "f1" } }, { kind: "card", card: "approval" }] });
    expect(cardKind(tool("p3", "bot__set_app_pictures", { app: "1300" }))).toBe("approval");
    // By its name when it has no type.
    expect(isImage(file("f3", "/workspace/out/banner.webp"))).toBe(true);
    expect(isImage(file("f4", "/workspace/out/notes.txt"))).toBe(false);
  });

  it("name the bot steps are about from the builder's own calls, and keep the newest run live while it works", () => {
    const rows = chatRows(
      [
        builder("a1", [tool("p1", "bot__save", { bot: "quizzy" }, { result: { text: "", content: [], data: { bot: { id: "b2", name: "quizzy" } } } })], at),
        user("u1", "more", at + min),
        builder("a2", [tool("p2", "read", { path: "/bot/bot.ts" }), tool("p3", "edit", { path: "/bot/bot.ts" }, { state: "running" })], at + 2 * min, true),
      ],
      bots,
    );
    const work = rows.filter((row) => row.kind === "work");
    expect(work.map((row) => [row.bot, row.live])).toEqual([
      ["quizzy", false],
      ["quizzy", true],
    ]);
  });
});

describe("a turn the model provider refused", () => {
  const refused = (error: string): AssistantChatMessage => ({ ...builder("a1", [], at + min), stopReason: "error", error });
  const blocks = (rows: ReturnType<typeof chatRows>) => rows.flatMap((row) => (row.kind === "builder" ? row.blocks : []));

  it("says plainly that camel-builder can't help, not the provider's words", () => {
    const rows = chatRows([user("u1", "make a bot", at), refused("This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.")], bots);
    expect(blocks(rows)).toEqual([{ kind: "text", key: "a1-refused", text: "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words.", streaming: false }]);
  });

  it("follows whatever it wrote before it stopped", () => {
    const message = { ...refused("The model refused to complete the request"), parts: [text("t1", "Let me look.")] };
    expect(blocks(chatRows([message], bots)).map((block) => block.kind === "text" && block.text)).toEqual(["Let me look.", "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words."]);
  });

  it("says any other failure couldn't finish, not the provider's words, after what it wrote", () => {
    expect(blocks(chatRows([refused("529 overloaded_error")], bots))).toEqual([{ kind: "text", key: "a1-failed", text: FAILED_MESSAGE, streaming: false }]);
    const message = { ...refused("429 Provider returned error: rate-limited upstream"), parts: [text("t1", "Let me look.")] };
    expect(blocks(chatRows([message], bots)).map((block) => block.kind === "text" && block.text)).toEqual(["Let me look.", FAILED_MESSAGE]);
  });

  it("leaves other failures alone", () => {
    // Stopped by the person, or still going (camelRun retrying, no stopReason yet): nothing to say.
    expect(blocks(chatRows([{ ...refused("529 overloaded_error"), stopReason: "aborted" }], bots))).toEqual([]);
    expect(blocks(chatRows([{ ...builder("a1", [], at + min), streaming: true, error: "529 overloaded_error" }], bots))).toEqual([]);
  });

  it("gives the safety filter and the person's credit their own words alone", () => {
    const said = (error: string) => blocks(chatRows([refused(error)], bots, { balance: 0 })).map((block) => block.kind === "text" && block.text);
    expect(said("The model refused to complete the request")).toEqual([REFUSAL_MESSAGE]);
    expect(said('This end user is out of credit: the free $1.00 for "builder" today is used up, and their balance is $0.00')).toEqual([freeAiUsedMessage()]);
  });

  it("says a turn camelRun's end-user credit stopped is the daily limit, not camelRun's words", () => {
    const message = { ...refused("This end user has used today's allowance for builder, and their balance is $0.00"), parts: [text("t1", "Half of it")] };
    expect(blocks(chatRows([message], bots)).map((block) => block.kind === "text" && block.text)).toEqual(["Half of it", DAILY_LIMIT_MESSAGE]);
  });

  it("keeps credit-stopped history plain and offers the paywall only on its last message with no credits", () => {
    const stopped = (id: string) => ({ ...refused("This end user has used today's allowance for builder, and their balance is $0.00"), id, parts: [text(`${id}-t`, "Half of it")] });
    const limits = (balance: number | null) => blocks(chatRows([stopped("a1"), stopped("a2")], bots, { balance })).filter(block => block.kind === "text" && block.key.endsWith("-limit"));
    for (const balance of [0, -10, null]) {
      expect(limits(balance)).toEqual([
        { kind: "text", key: "a1-limit", text: freeAiUsedMessage(), streaming: false },
        { kind: "text", key: "a2-limit", text: freeAiUsedMessage(), streaming: false, paywall: true },
      ]);
    }
    expect(limits(40).every(block => block.kind === "text" && !block.paywall)).toBe(true);
    expect(freeAiUsedMessage()).toBe("camel-builder's AI for today is used up. It comes back at midnight UTC.");
    const after = blocks(chatRows([stopped("a1"), user("u1", "continue", at)], bots, { balance: 0 }));
    expect(after.every(block => block.kind !== "text" || !block.paywall)).toBe(true);
  });

  it("says when monthly free AI comes back, or a paid plan's credits, as a day in the person's language", () => {
    const now = Date.parse("2026-11-30T21:00:00Z");
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "day" }, "en", now)).toBe("camel-builder's AI for today is used up. It comes back at midnight UTC.");
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "month", plan: null }, "en", now)).toBe("Your free AI for this month is used up. It comes back on December 1.");
    // The 1st of the next UTC month, even late on the last day.
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "month" }, "en", Date.parse("2026-12-31T23:30:00Z"))).toBe("Your free AI for this month is used up. It comes back on January 1.");
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "month", plan: { renewsAt: "2026-12-14T08:00:00.000Z" } }, "en", now)).toBe("You're out of credits. Your plan's credits renew on December 14.");
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "month", plan: { renewsAt: null } }, "en", now)).toBe("You're out of credits.");
    // The date is said in the chosen language; the words come from its catalog (English here: none is loaded).
    expect(freeAiUsedMessage({ balance: 0, freePeriod: "month" }, "de", now)).toBe("Your free AI for this month is used up. It comes back on 1. Dezember.");
    const stopped = { ...refused("This end user has used today's allowance for builder, and their balance is $0.00"), id: "a1", parts: [] };
    const said = blocks(chatRows([stopped], bots, { balance: 0, freePeriod: "month" })).find(block => block.kind === "text" && block.key === "a1-limit");
    expect(said && said.kind === "text" && said.text).toMatch(/^Your free AI for this month is used up\. It comes back on \w+ 1\.$/);
  });
});

describe("a turn that ended on its steps", () => {
  it("says it stopped before answering, with how to go on; not while it works, after its answer, or on a card", () => {
    const cut = { ...builder("m1", [tool("t1", "bot__check", { bot: "b1" })], at), stopReason: "stop" as const };
    const texts = (message: AssistantChatMessage) => chatRows([message], bots).flatMap((row) => (row.kind === "builder" ? row.blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])) : []));
    expect(texts(cut)).toEqual([CUT_SHORT]);
    expect(texts({ ...cut, streaming: true, stopReason: undefined })).toEqual([]);
    expect(texts({ ...cut, parts: [...cut.parts, text("x", "Done.")] })).toEqual(["Done."]);
    expect(texts({ ...cut, stopReason: "aborted" })).toEqual([]);
    expect(texts({ ...cut, parts: [tool("t2", "bot__publish_bot", { bot: "b1" }, { state: "input_required", input: input("approval", { tool: "bot__publish_bot" }) })] })).toEqual([]);
    // A card called beside another step (request_install with list_bots): waiting on the card, or closed by a new message.
    const install = tool("t3", "bot__request_install", { bot: "b1" }, { state: "input_required", input: input("url", { url: "https://camel.example/bots/b1/add?request=r1" }) });
    expect(texts({ ...cut, parts: [install, tool("t4", "bot__list_bots")] })).toEqual([]);
    expect(texts({ ...cut, parts: [{ ...install, state: "error", input: undefined }, tool("t4", "bot__list_bots")] })).toEqual([]);
    // A card answered earlier in the turn, then steps after its words: those steps were cut short.
    expect(texts({ ...cut, parts: [install, text("y", "Added. Now the code."), tool("t5", "bot__check", { bot: "b1" })] })).toContain(CUT_SHORT);
  });
});
