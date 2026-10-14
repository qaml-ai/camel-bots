import type {
  AssistantChatMessage,
  ChatInput,
  FilePart,
  ToolPart,
  UserChatMessage,
} from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import {
  cardKind,
  chatRows,
  installRequestBot,
  isImage,
  secretRequestId,
  tokenRequestId,
} from "./chat-rows";

const bots = [
  { id: "b1", name: "mochi" },
  { id: "b2", name: "quizzy" },
];
const at = new Date(2026, 9, 8, 9, 0).getTime();
const min = 60_000;
const user = (id: string, text: string, when: number): UserChatMessage => ({
  id,
  role: "user",
  parts: [],
  text,
  createdAt: when,
  status: "sent",
});
const tool = (
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  extra: Partial<ToolPart> = {},
): ToolPart => ({ type: "tool", id, name, args, state: "done", ...extra });
const text = (id: string, words: string) => ({
  type: "text" as const,
  id,
  text: words,
  streaming: false,
});
const builder = (
  id: string,
  parts: AssistantChatMessage["parts"],
  when: number,
  streaming = false,
): AssistantChatMessage => ({
  id,
  role: "assistant",
  parts,
  createdAt: when,
  streaming,
});
const input = (
  kind: ChatInput["kind"],
  detail: ChatInput["detail"] = {},
): ChatInput => ({
  id: "in",
  agent: "a",
  requestId: "r",
  toolCallId: "t",
  kind,
  message: "",
  detail,
  responders: {},
  state: "pending",
  createdAt: 0,
  expiresAt: 0,
  answering: false,
});

describe("cards in the chat", () => {
  it("are keyed by what the call asks and its tool", () => {
    expect(cardKind(tool("1", "ask_user", { questions: [] }))).toBe("question");
    expect(cardKind(tool("2", "bot__publish_bot", { bot: "b1" }))).toBe(
      "approval",
    );
    expect(
      cardKind(tool("3", "bot__rollback_bot", { bot: "b1", version: 2 })),
    ).toBe("approval");
    expect(cardKind(tool("4", "bot__delete_bot", { bot: "b1" }))).toBe(
      "approval",
    );
    expect(
      cardKind(
        tool(
          "5",
          "bot__save",
          { bot: "b1" },
          {
            state: "input_required",
            input: input("approval", { tool: "bot__save" }),
          },
        ),
      ),
    ).toBe("approval");
    expect(cardKind(tool("6", "bot__request_bot_token", { bot: "b1" }))).toBe(
      "token",
    );
    expect(
      cardKind(
        tool(
          "7",
          "something",
          {},
          {
            state: "input_required",
            input: input("url", {
              url: "https://camel.example/connect/abc_12-3",
            }),
          },
        ),
      ),
    ).toBe("token");
    // Any other page to open isn't a token request.
    expect(
      cardKind(
        tool(
          "8",
          "something",
          {},
          {
            state: "input_required",
            input: input("url", { url: "https://camel.example/docs" }),
          },
        ),
      ),
    ).toBeNull();
    expect(cardKind(tool("9", "bot__check", { bot: "b1" }))).toBeNull();
    expect(cardKind(tool("10", "read", { path: "/bot/bot.ts" }))).toBeNull();
  });

  it("show request_client_secret's page as its own card, and uninstall as an approval", () => {
    expect(
      cardKind(tool("1", "bot__request_client_secret", { app: "1" })),
    ).toBe("secret");
    expect(
      cardKind(
        tool(
          "2",
          "something",
          {},
          {
            state: "input_required",
            input: input("url", {
              url: "https://camel.example/client-secret/abc_12-3",
            }),
          },
        ),
      ),
    ).toBe("secret");
    expect(secretRequestId("http://localhost:5178/client-secret/xyz")).toBe(
      "xyz",
    );
    expect(
      secretRequestId("https://camel.example/client-secret/xyz/more"),
    ).toBeNull();
    expect(
      cardKind(
        tool("3", "bot__uninstall", { bot: "b1", guild: "g", channel: "c" }),
      ),
    ).toBe("approval");
    expect(
      cardKind(tool("4", "bot__enable_server_members", { bot: "b1" })),
    ).toBe("approval");
  });

  it("show request_install's Discord screen as its own card, by its path with a request", () => {
    expect(cardKind(tool("1", "bot__request_install", { bot: "b1" }))).toBe(
      "install",
    );
    expect(
      cardKind(
        tool(
          "2",
          "something",
          {},
          {
            state: "input_required",
            input: input("url", {
              url: "https://camel.example/bots/b1/add?request=r1",
            }),
          },
        ),
      ),
    ).toBe("install");
    expect(
      installRequestBot("http://localhost:5178/bots/b1/add?request=r1"),
    ).toBe("b1");
    // The bot's own add link, with no request, is no card's.
    expect(installRequestBot("https://camel.example/bots/b1/add")).toBeNull();
    expect(
      installRequestBot("https://camel.example/bots/b1?request=r1"),
    ).toBeNull();
  });

  it("find a token request by its path, whatever the origin", () => {
    expect(tokenRequestId("https://camel.example/connect/abc_12-3")).toBe(
      "abc_12-3",
    );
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
    expect(
      rows.map((row) => [row.kind, "grouped" in row ? row.grouped : null]),
    ).toEqual([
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
            tool(
              "p1",
              "bot__open_bot",
              { bot: "mochi" },
              {
                result: {
                  text: "",
                  content: [],
                  data: { bot: { id: "b1", name: "mochi" } },
                },
              },
            ),
            tool("p2", "read", { path: "/bot/bot.ts" }),
            tool(
              "p3",
              "bot__publish_bot",
              { bot: "b1" },
              { state: "input_required" },
            ),
            text("t2", "Say the word."),
          ],
          at + min,
        ),
      ],
      bots,
    );
    expect(rows.map((row) => row.kind)).toEqual([
      "day",
      "user",
      "builder",
      "work",
      "builder",
    ]);
    const [, , words, work, card] = rows;
    expect(words).toMatchObject({
      grouped: false,
      blocks: [{ kind: "text", text: "On it." }],
    });
    expect(work).toMatchObject({
      bot: "mochi",
      live: false,
      parts: [{ id: "p1" }, { id: "p2" }],
    });
    // After its steps, the builder's message starts again with its header.
    expect(card).toMatchObject({
      grouped: false,
      blocks: [
        { kind: "card", card: "approval" },
        { kind: "text", text: "Say the word." },
      ],
    });
  });

  it("show an image the builder drew in its message, after the step that drew it, and its own app's picture as an approval", () => {
    const file = (
      id: string,
      path: string,
      contentType?: string,
    ): FilePart => ({
      type: "file",
      id,
      path,
      name: path.split("/").pop()!,
      toolCallId: id,
      ...(contentType ? { contentType } : {}),
      url: `https://run.example/signed${path}`,
    });
    const rows = chatRows(
      [
        user("u1", "@mochi draw it a picture", at),
        builder(
          "a1",
          [
            tool("p1", "bot__draw_picture", {
              prompt: "a die",
              kind: "picture",
            }),
            file("f1", "/workspace/drawings/p1-picture.jpg", "image/jpeg"),
            // Not an image: not shown (as before).
            file("f2", "/workspace/notes.pdf", "application/pdf"),
            tool("p2", "bot__set_app_pictures", {
              bot: "b1",
              avatar: "/workspace/drawings/p1-picture.jpg",
            }),
          ],
          at + min,
        ),
      ],
      bots,
    );
    expect(rows.map((row) => row.kind)).toEqual([
      "day",
      "user",
      "work",
      "builder",
    ]);
    expect(rows[3]).toMatchObject({
      blocks: [
        { kind: "image", part: { id: "f1" } },
        { kind: "card", card: "approval" },
      ],
    });
    expect(cardKind(tool("p3", "bot__set_app_pictures", { app: "1300" }))).toBe(
      "approval",
    );
    // By its name when it has no type.
    expect(isImage(file("f3", "/workspace/out/banner.webp"))).toBe(true);
    expect(isImage(file("f4", "/workspace/out/notes.txt"))).toBe(false);
  });

  it("name the bot steps are about from the builder's own calls, and keep the newest run live while it works", () => {
    const rows = chatRows(
      [
        builder(
          "a1",
          [
            tool(
              "p1",
              "bot__save",
              { bot: "quizzy" },
              {
                result: {
                  text: "",
                  content: [],
                  data: { bot: { id: "b2", name: "quizzy" } },
                },
              },
            ),
          ],
          at,
        ),
        user("u1", "more", at + min),
        builder(
          "a2",
          [
            tool("p2", "read", { path: "/bot/bot.ts" }),
            tool("p3", "edit", { path: "/bot/bot.ts" }, { state: "running" }),
          ],
          at + 2 * min,
          true,
        ),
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
  const refused = (error: string): AssistantChatMessage => ({
    ...builder("a1", [], at + min),
    stopReason: "error",
    error,
  });
  const blocks = (rows: ReturnType<typeof chatRows>) =>
    rows.flatMap((row) => (row.kind === "builder" ? row.blocks : []));

  it("says plainly that camel-builder can't help, not the provider's words", () => {
    const rows = chatRows(
      [
        user("u1", "make a bot", at),
        refused(
          "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.",
        ),
      ],
      bots,
    );
    expect(blocks(rows)).toEqual([
      {
        kind: "text",
        key: "a1-refused",
        text: "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words.",
        streaming: false,
      },
    ]);
  });

  it("follows whatever it wrote before it stopped", () => {
    const message = {
      ...refused("The model refused to complete the request"),
      parts: [text("t1", "Let me look.")],
    };
    expect(
      blocks(chatRows([message], bots)).map(
        (block) => block.kind === "text" && block.text,
      ),
    ).toEqual([
      "Let me look.",
      "camel-builder can't help with that request: the AI's safety filter blocked it. If that's a mistake, describe what the bot should do in other words.",
    ]);
  });

  it("leaves other failures alone", () => {
    expect(blocks(chatRows([refused("529 overloaded_error")], bots))).toEqual(
      [],
    );
  });
});
