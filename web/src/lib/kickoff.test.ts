import { pendingKickoff } from "./kickoff";
import { describe, expect, it, vi } from "vitest";
import type { BuilderSnapshot } from "@/api";
import { KICKOFF_KEY, KICKOFF_SENDING_KEY, KICKOFF_WAIT_MS, kickoff, kickoffWaitsUntil, MAX_ASK, MAX_MESSAGE } from "./kickoff";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (key: string) => items.get(key) ?? null, removeItem: (key: string) => void items.delete(key), setItem: (key: string, value: string) => void items.set(key, value) };
}

type Ending = "sent" | "failed" | "throws" | "too-long" | "too-long-throws" | "token-throws" | "never";
/** A chat whose messages already hold another bot's conversation; `ending` is how the new message's send ends. Its sends name the bot, as the chat page's do. */
function chat(ending: Ending, name = "dicey", status: BuilderSnapshot["status"] = "ready") {
  const messages: Array<{ id: string; role: "user"; status: string; text: string; error?: { code: string; message: string; status?: number } }> = [
    { id: "m0", role: "user", status: "sent", text: "@mochi make it purr" },
  ];
  return {
    messages,
    send: vi.fn((text: string) => {
      if (ending === "throws") return Promise.reject(new Error("offline"));
      if (ending === "too-long-throws") return Promise.reject(Object.assign(new Error("A message is at most 8000 characters"), { status: 413, code: "message_too_long" }));
      if (ending === "token-throws") return Promise.reject(Object.assign(new Error("That looks like a Discord bot token"), { status: 400, code: "token_in_message" }));
      if (ending === "never") return new Promise<{ id: string }>(() => {});
      const failed = ending === "failed" || ending === "too-long";
      messages.push({
        id: `m${messages.length}`, role: "user", status: failed ? "failed" : "sent", text: `@${name} ${text}`,
        ...(ending === "too-long" ? { error: { code: "message_too_long", message: "A message is at most 8000 characters", status: 413 } } : {}),
      });
      return Promise.resolve({ id: `m${messages.length - 1}` });
    }),
    getSnapshot: () => ({ messages, status }) as unknown as BuilderSnapshot,
  };
}

const b1 = { id: "b1", name: "dicey" };

describe("kickoff", () => {
  it("sends what was asked into a chat that already has messages, then forgets it", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice for our group" });
    const sent = chat("sent");
    expect(await kickoff(sent, b1, storage)).toBe("sent");
    expect(sent.send).toHaveBeenCalledWith("Roll dice for our group");
    expect(storage.items.size).toBe(0);
    // Once: nothing is left to send.
    expect(await kickoff(sent, b1, storage)).toBe("none");
    expect(sent.send).toHaveBeenCalledTimes(1);
  });

  it("keeps what was asked when the send failed (refused, or the connection dropped), to try again", async () => {
    for (const ending of ["failed", "throws"] as const) {
      const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice" });
      expect(await kickoff(chat(ending), b1, storage)).toBe("failed");
      expect(storage.getItem(KICKOFF_KEY("b1"))).toBe("Roll dice");
      // Not on its way any more: the next time, it's sent again.
      expect(storage.getItem(KICKOFF_SENDING_KEY("b1"))).toBeNull();
    }
  });

  it("drops what was asked when the server refuses it as too long, instead of trying forever", async () => {
    for (const ending of ["too-long", "too-long-throws", "token-throws"] as const) {
      const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice" });
      expect(await kickoff(chat(ending), b1, storage)).toBe("too-long");
      expect(storage.items.size).toBe(0);
    }
  });

  it("leaves room for the bot's name: a description at the most still fits once named", () => {
    expect(`@${"x".repeat(32)} ${"y".repeat(MAX_ASK)}`.length).toBe(MAX_MESSAGE);
  });

  it("forgets what was asked, unsent, when the chat has it already, as camel-builder has it: naming the bot", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice", [KICKOFF_SENDING_KEY("b1")]: "1" });
    const sent = chat("sent");
    sent.messages.push({ id: "m1", role: "user", status: "sent", text: "@dicey Roll dice" });
    expect(await kickoff(sent, b1, storage)).toBe("none");
    expect(sent.send).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
    // Not the same words without the name, about another bot, or a copy that failed.
    for (const text of ["Roll dice", "@mochi Roll dice"]) {
      const other = chat("sent");
      other.messages.push({ id: "m1", role: "user", status: "sent", text });
      expect(await kickoff(other, b1, memory({ [KICKOFF_KEY("b1")]: "Roll dice" }))).toBe("sent");
    }
    const failed = chat("sent");
    failed.messages.push({ id: "m1", role: "user", status: "failed", text: "@dicey Roll dice" });
    expect(await kickoff(failed, b1, memory({ [KICKOFF_KEY("b1")]: "Roll dice" }))).toBe("sent");
  });

  it("marks it on its way before it goes: a reload meanwhile waits for it, and sends it again only once it's surely lost", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice" });
    // The page goes away mid-send: the send never settles here.
    void kickoff(chat("never"), b1, storage, 1_000);
    await Promise.resolve();
    expect(storage.getItem(KICKOFF_SENDING_KEY("b1"))).toBe("1000");
    // Reloaded: on its way, so not sent again.
    const reloaded = chat("sent");
    expect(await kickoff(reloaded, b1, storage, 1_000 + KICKOFF_WAIT_MS - 1)).toBe("waiting");
    expect(reloaded.send).not.toHaveBeenCalled();
    // Arrived meanwhile: forgotten.
    const arrived = chat("sent");
    arrived.messages.push({ id: "m1", role: "user", status: "sent", text: "@dicey Roll dice" });
    expect(await kickoff(arrived, b1, memory(Object.fromEntries(storage.items)), 1_000 + KICKOFF_WAIT_MS - 1)).toBe("none");
    // Never arrived, a minute on: sent again.
    expect(await kickoff(reloaded, b1, storage, 1_000 + KICKOFF_WAIT_MS)).toBe("sent");
    expect(reloaded.send).toHaveBeenCalledTimes(1);
    expect(storage.items.size).toBe(0);
  });

  it("keeps waiting past the minute while camel-builder is busy: one queued behind its turn isn't in the history yet", async () => {
    for (const status of ["streaming", "submitted"] as const) {
      const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice", [KICKOFF_SENDING_KEY("b1")]: "1000" });
      const busy = chat("sent", "dicey", status);
      expect(await kickoff(busy, b1, storage, 1_000 + 10 * KICKOFF_WAIT_MS)).toBe("waiting");
      expect(busy.send).not.toHaveBeenCalled();
    }
    // Its turn over, and still not there: lost, so sent.
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice", [KICKOFF_SENDING_KEY("b1")]: "1000" });
    expect(await kickoff(chat("sent", "dicey", "ready"), b1, storage, 1_000 + 10 * KICKOFF_WAIT_MS)).toBe("sent");
  });

  it("takes a mark from the future (the clock set back) as stale, and sends", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice", [KICKOFF_SENDING_KEY("b1")]: String(1_000 + 30 * 86_400_000) });
    const sent = chat("sent");
    expect(await kickoff(sent, b1, storage, 1_000)).toBe("sent");
    expect(sent.send).toHaveBeenCalledTimes(1);
  });

  it("says until when one on its way is waited for, so the page can look again then", () => {
    expect(kickoffWaitsUntil("b1", memory({ [KICKOFF_SENDING_KEY("b1")]: "1000" }))).toBe(1_000 + KICKOFF_WAIT_MS);
    expect(kickoffWaitsUntil("b1", memory())).toBeNull();
    expect(kickoffWaitsUntil("b1", null)).toBeNull();
  });

  it("sends nothing for another bot, or without storage", async () => {
    const other = chat("sent");
    expect(await kickoff(other, { id: "b2", name: "other" }, memory({ [KICKOFF_KEY("b1")]: "Roll dice" }))).toBe("none");
    expect(await kickoff(other, b1, null)).toBe("none");
    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {},
      setItem: () => {},
    };
    expect(await kickoff(other, b1, broken)).toBe("none");
    expect(other.send).not.toHaveBeenCalled();
  });
});

it("a kickoff for any listed bot keeps the announcement out until sent or forgotten", () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null };
  const bots = [{ id: "one" }, { id: "two" }];
  expect(pendingKickoff(bots, storage)).toBe(false);
  items.set(KICKOFF_KEY("other"), "Unlisted");
  expect(pendingKickoff(bots, storage)).toBe(false);
  items.set(KICKOFF_KEY("two"), "");
  expect(pendingKickoff(bots, storage)).toBe(true);
  items.delete(KICKOFF_KEY("two"));
  items.set(KICKOFF_SENDING_KEY("one"), "1");
  expect(pendingKickoff(bots, storage)).toBe(true);
  expect(pendingKickoff(bots, null)).toBe(false);
  expect(pendingKickoff(bots, { getItem() { throw new Error("blocked"); } })).toBe(false);
});
