import { describe, expect, it, vi } from "vitest";
import { bindingSchema } from "@/api/types";
import { serversOf } from "./page-tab";

// The tab reads the bot's pages through the API, which this test never calls.
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));

const binding = (guildId: string, guildName: string, channelId: string, other = false) =>
  bindingSchema.parse({ guildId, guildName, channelId, channelName: "general", ...(other ? { other: true } : {}) });

describe("the servers a bot's dashboards read", () => {
  it("are the servers it is in, once each, in the order the list has them", () => {
    expect(serversOf({ bindings: [binding("2", "Dice Goblins", "c1"), binding("1", "Cozy Corner", "c2"), binding("2", "Dice Goblins", "c3")] }))
      .toEqual([{ id: "2", name: "Dice Goblins" }, { id: "1", name: "Cozy Corner" }]);
    expect(serversOf({ bindings: [] })).toEqual([]);
  });

  it("leave out a server someone else added the bot to: its pages refuse the owner there", () => {
    // The bots list sends servers by id, so the other person's server can come first.
    const bot = { bindings: [binding("1", "Night Owls", "c1", true), binding("2", "Dice Goblins", "c2")] };
    expect(serversOf(bot)).toEqual([{ id: "2", name: "Dice Goblins" }]);
    // The owner added a channel there themselves: the server marks both, and it stays out.
    expect(serversOf({ bindings: [binding("1", "Night Owls", "c1", true), binding("1", "Night Owls", "c9", true), binding("2", "Dice Goblins", "c2")] }))
      .toEqual([{ id: "2", name: "Dice Goblins" }]);
    // Only other people's servers: none the owner can look at.
    expect(serversOf({ bindings: [binding("1", "Night Owls", "c1", true)] })).toEqual([]);
  });

  it("keep every server of an API from before the mark", () => {
    const old = bindingSchema.parse({ guildId: "1", guildName: "Night Owls", channelId: "c1", channelName: "general" });
    expect("other" in old).toBe(false);
    expect(serversOf({ bindings: [old] })).toEqual([{ id: "1", name: "Night Owls" }]);
  });
});
