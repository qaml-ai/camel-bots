import { describe, expect, it, vi } from "vitest";
import { ApiError, HELP_BLOCKING, HELP_TOPICS, type HelpRequest } from "@/api/types";
import {
  BLOCKING_LABELS, clientContext, counterText, DRAFT_KEY, draftProblems, editDraft, forgetDraft, helpRequest, keepDraft, newDraft, newRequestId, openDraft, readDraft, REQUIRED,
  replyState, sendHelpRequest, showCounter, TOPIC_LABELS,
} from "./help";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (key: string) => items.get(key) ?? null, removeItem: (key: string) => void items.delete(key), setItem: (key: string, value: string) => void items.set(key, value) };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("Get help's words", () => {
  it("labels every topic and how blocked, as the server's emails do", () => {
    expect(HELP_TOPICS.map((topic) => TOPIC_LABELS[topic])).toEqual([
      "My bot isn't working", "camel-builder got stuck", "Adding a bot to Discord", "Account & AI usage", "Idea or feedback", "Something else",
    ]);
    expect(HELP_BLOCKING.map((blocking) => BLOCKING_LABELS[blocking])).toEqual(["Just a question", "It's slowing me down", "I'm blocked"]);
  });

  it("counts the description only near its limit", () => {
    expect(showCounter("x".repeat(3_499))).toBe(false);
    expect(showCounter("x".repeat(3_500))).toBe(true);
    expect(counterText("x".repeat(3_912))).toBe("3,912 / 4,000");
  });
});

describe("the reply block", () => {
  it("is A with an email, B without, and C while adding one, whatever is on file", () => {
    const email = { address: "pat@example.com", source: "discord" as const };
    expect(replyState(email, false)).toBe("email");
    expect(replyState(null, false)).toBe("none");
    expect(replyState(undefined, false)).toBe("none");
    expect(replyState(null, true)).toBe("adding");
    expect(replyState(email, true)).toBe("adding");
  });
});

describe("the draft", () => {
  it("starts on the open bot, with no topic and just a question", () => {
    const draft = newDraft("bot_mochi");
    expect(draft).toMatchObject({ topic: null, botId: "bot_mochi", blocking: "low", description: "", failed: false });
    expect(draft.requestId).toMatch(UUID);
    expect(newDraft(null).botId).toBeNull();
    expect(newDraft(null).requestId).not.toBe(draft.requestId);
  });

  it("needs a topic and a description", () => {
    expect(draftProblems(newDraft(null))).toEqual({ topic: REQUIRED, description: REQUIRED });
    expect(REQUIRED).toBe("This field is required");
    expect(draftProblems({ ...newDraft(null), topic: "other", description: "  \n " })).toEqual({ description: REQUIRED });
    expect(draftProblems({ ...newDraft(null), topic: "other", description: "help" })).toEqual({});
  });

  it("is kept in the tab when cancelled, opened again as it was, and forgotten once sent", () => {
    const storage = memory();
    const draft = { ...newDraft("bot_mochi"), topic: "builder_stuck" as const, description: "It froze" };
    keepDraft(storage, draft);
    expect(storage.items.has(DRAFT_KEY)).toBe(true);
    // Reopened on another bot's page: the draft, about its own bot.
    expect(openDraft(readDraft(storage), "bot_quizzy")).toEqual(draft);
    forgetDraft(storage);
    expect(readDraft(storage)).toBeNull();
    // An untouched draft isn't worth keeping: a new one, about the bot open now.
    keepDraft(storage, newDraft("bot_mochi"));
    expect(openDraft(readDraft(storage), "bot_quizzy").botId).toBe("bot_quizzy");
  });

  it("reads what's kept carefully: unknown values fall back, junk is none", () => {
    expect(readDraft(memory({ [DRAFT_KEY]: "{oops" }))).toBeNull();
    expect(readDraft(memory({ [DRAFT_KEY]: JSON.stringify({ topic: "other" }) }))).toBeNull();
    const kept = readDraft(memory({ [DRAFT_KEY]: JSON.stringify({ requestId: "r1", topic: "nope", botId: 5, blocking: "urgent", description: "x".repeat(5_000) }) }));
    expect(kept).toEqual({ requestId: "r1", topic: null, botId: null, blocking: "low", description: "x".repeat(4_000), failed: false });
    expect(readDraft(null)).toBeNull();
  });

  it("keeps its requestId through sends that fail, until a field changes", () => {
    const draft = { ...newDraft(null), topic: "other" as const, description: "hi" };
    // Not failed: edits keep the id.
    expect(editDraft(draft, { description: "hi there" }).requestId).toBe(draft.requestId);
    const failed = { ...draft, failed: true };
    const edited = editDraft(failed, { blocking: "high" });
    expect(edited.requestId).not.toBe(draft.requestId);
    expect(edited.requestId).toMatch(UUID);
    expect(edited).toMatchObject({ blocking: "high", failed: false });
  });

  it("makes the request, trimmed, with where it was sent from, and no bot that's gone", () => {
    const draft = { ...newDraft("bot_gone"), topic: "bot_not_working" as const, blocking: "high" as const, description: "  It stopped  \n" };
    const context = { page: "http://localhost:5178/bots/bot_gone", screen: "1440x900" };
    expect(helpRequest(draft, context, ["bot_mochi"])).toEqual({
      requestId: draft.requestId, topic: "bot_not_working", botId: null, blocking: "high", description: "It stopped", ...context,
    });
    expect(helpRequest(draft, context, ["bot_gone"]).botId).toBe("bot_gone");
    // Bots not loaded: as picked (the server checks it's theirs).
    expect(helpRequest(draft, context).botId).toBe("bot_gone");
  });

  it("says where it was sent from, as the server takes it", () => {
    const where = { innerWidth: 1440, innerHeight: 899.6, location: { href: `http://localhost:5178/${"a".repeat(3_000)}` } };
    const context = clientContext(where);
    expect(context.screen).toBe("1440x900");
    expect(context.page).toHaveLength(2_000);
  });

  it("makes v4 ids without crypto.randomUUID too", () => {
    const random = crypto.randomUUID;
    try {
      Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
      expect(newRequestId()).toMatch(UUID);
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: random, configurable: true });
    }
  });
});

describe("sending", () => {
  const request: HelpRequest = { requestId: "r1", topic: "other", botId: null, blocking: "low", description: "hi" };
  const sent = { id: "HR-7KQ2", replyEmail: null, created: true };
  const changed = new ApiError(409, "request_changed", "This request was already sent with different details.");

  it("sends it as it is", async () => {
    const send = vi.fn(async () => sent);
    const renew = vi.fn();
    expect(await sendHelpRequest(send, request, renew)).toBe(sent);
    expect(send).toHaveBeenCalledExactlyOnceWith(request);
    expect(renew).not.toHaveBeenCalled();
  });

  it("sends it again once, quietly, with a new id, when its id was taken with other words", async () => {
    const send = vi.fn().mockRejectedValueOnce(changed).mockResolvedValueOnce(sent);
    const renew = vi.fn();
    expect(await sendHelpRequest(send, request, renew, () => "r2")).toBe(sent);
    expect(send.mock.calls).toEqual([[request], [{ ...request, requestId: "r2" }]]);
    expect(renew).toHaveBeenCalledExactlyOnceWith("r2");
  });

  it("doesn't go round again: a second 409, or any other failure, is the person's to see", async () => {
    const twice = vi.fn().mockRejectedValue(changed);
    await expect(sendHelpRequest(twice, request, () => {}, () => "r2")).rejects.toBe(changed);
    expect(twice).toHaveBeenCalledTimes(2);
    for (const failure of [new ApiError(429, "help_rate_limited", "Slow down"), new ApiError(409, "conflict", "Other"), new TypeError("Failed to fetch")]) {
      const send = vi.fn().mockRejectedValue(failure);
      const renew = vi.fn();
      await expect(sendHelpRequest(send, request, renew)).rejects.toBe(failure);
      expect(send).toHaveBeenCalledTimes(1);
      expect(renew).not.toHaveBeenCalled();
    }
  });
});
