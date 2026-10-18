import { describe, expect, it } from "vitest";
import { suggestChannel } from "./last-place";

const channel = (id: string, name: string) => ({ id, name, category: null });
const channels = [channel("1", "rules"), channel("2", "welcome"), channel("3", "general"), channel("4", "mochi")];

describe("suggestChannel", () => {
  it("prefers one named after the bot, then the last used, then #general", () => {
    expect(suggestChannel(channels, "Mochi", new Set(), null)?.id).toBe("4");
    expect(suggestChannel(channels, "penny", new Set(), { guildId: "g", channelId: "2" })?.id).toBe("2");
    expect(suggestChannel(channels, "penny", new Set(), null)?.id).toBe("3");
  });

  it("then the server's system channel, then (back from installing) the first free one; never a taken one", () => {
    const noGeneral = channels.filter((entry) => entry.name !== "general" && entry.name !== "mochi");
    expect(suggestChannel(noGeneral, "penny", new Set(), null, { system: "2" })?.id).toBe("2");
    expect(suggestChannel(noGeneral, "penny", new Set(), null)).toBeNull();
    expect(suggestChannel(noGeneral, "penny", new Set(["1"]), null, { fallback: true })?.id).toBe("2");
    expect(suggestChannel(channels, "penny", new Set(["3"]), null, { system: "3", fallback: true })?.id).toBe("1");
  });
});
