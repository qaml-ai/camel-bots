import { describe, expect, it, vi } from "vitest";
import type { BuilderSnapshot } from "@/api";
import { KICKOFF_KEY, kickoff } from "./kickoff";

function memory(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (key: string) => items.get(key) ?? null, removeItem: (key: string) => void items.delete(key) };
}

/** A chat whose messages already hold another bot's conversation; `status` is how the new message's send ends. */
function chat(status: "sent" | "failed" | "throws") {
  const messages: Array<{ id: string; role: "user"; status: string; text: string }> = [{ id: "m0", role: "user", status: "sent", text: "@mochi make it purr" }];
  return {
    messages,
    send: vi.fn(async (text: string) => {
      if (status === "throws") throw new Error("offline");
      messages.push({ id: `m${messages.length}`, role: "user", status, text });
      return { id: `m${messages.length - 1}` };
    }),
    getSnapshot: () => ({ messages }) as unknown as BuilderSnapshot,
  };
}

const b1 = { id: "b1", name: "dicey" };

describe("kickoff", () => {
  it("sends what was asked into a chat that already has messages, then forgets it", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice for our group" });
    const sent = chat("sent");
    expect(await kickoff(sent, b1, storage)).toBe(true);
    expect(sent.send).toHaveBeenCalledWith("Roll dice for our group");
    expect(storage.items.size).toBe(0);
    // Once: nothing is left to send.
    expect(await kickoff(sent, b1, storage)).toBe(false);
    expect(sent.send).toHaveBeenCalledTimes(1);
  });

  it("keeps what was asked when the send failed (refused, or the connection dropped)", async () => {
    for (const status of ["failed", "throws"] as const) {
      const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice" });
      expect(await kickoff(chat(status), b1, storage)).toBe(false);
      expect(storage.getItem(KICKOFF_KEY("b1"))).toBe("Roll dice");
    }
  });

  it("forgets what was asked, unsent, when the chat has it already (sent before, its answer lost)", async () => {
    const storage = memory({ [KICKOFF_KEY("b1")]: "Roll dice" });
    const sent = chat("sent");
    sent.messages.push({ id: "m1", role: "user", status: "sent", text: "@dicey Roll dice" });
    expect(await kickoff(sent, b1, storage)).toBe(false);
    expect(sent.send).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
    // Only that message: one that merely ends with it (another bot's, say) is not it.
    const other = chat("sent");
    other.messages.push({ id: "m1", role: "user", status: "sent", text: "@mochi Roll dice" });
    expect(await kickoff(other, b1, memory({ [KICKOFF_KEY("b1")]: "Roll dice" }))).toBe(true);
  });

  it("sends nothing for another bot, or without storage", async () => {
    const other = chat("sent");
    expect(await kickoff(other, { id: "b2", name: "other" }, memory({ [KICKOFF_KEY("b1")]: "Roll dice" }))).toBe(false);
    expect(await kickoff(other, b1, null)).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {},
    };
    expect(await kickoff(other, b1, broken)).toBe(false);
    expect(other.send).not.toHaveBeenCalled();
  });
});
