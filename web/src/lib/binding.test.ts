import { expect, it } from "vitest";
import type { Binding } from "@/api/types";
import { approvalWords } from "./approval";
import { ALL_CHANNELS, allChannelsWarning, bindingKey, placeText } from "./binding";
import { statusLine } from "./status";

const general: Binding = { guildId: "g", guildName: "Dice Goblins", channelId: "c", channelName: "general", camelInstalled: true };
const everywhere: Binding = { guildId: "g", guildName: "Dice Goblins", channelId: null, channelName: "a channel", allChannels: true, camelInstalled: true };

it("names a binding by its channel, or by its server where it hears every channel", () => {
  expect([bindingKey(general), bindingKey(everywhere)]).toEqual(["c", `${ALL_CHANNELS}:g`]);
  expect([placeText(general), placeText(everywhere)]).toEqual(["#general", "all channels of Dice Goblins"]);
  expect(statusLine({ status: "live", bindings: [everywhere], releasedVersion: 1, draftChanged: false, app: null }).text).toBe("Live in all channels of Dice Goblins");
});

it("warns what every channel reads and costs", () => {
  expect(allChannelsWarning("mod", "camel bots", "Dice Goblins")).toBe(
    "mod reads every message in every channel camel bots can view in Dice Goblins, channels made later too. Each one runs its code, and any AI it uses on them counts toward its daily AI budget.",
  );
});

it("words add_all_channels and uninstall of every channel as approvals", () => {
  const mod = { name: "mod", status: "live" as const, releasedVersion: 1, bindings: [everywhere], app: { id: "a", name: "Mod App", avatarUrl: null, status: "ready" as const } };
  const asked = approvalWords("bot__add_all_channels", { bot: "b1", guild: "g" }, { ...mod, bindings: [] });
  expect(asked).toMatchObject({ title: "Add mod to every channel of that server?", confirm: "Add to every channel", tone: "blurple" });
  expect(asked.detail).toMatch(/^mod reads every message in every channel Mod App can view in that server/);
  expect(approvalWords("bot__add_all_channels", { bot: "b1", guild: "g" }, mod, { channels: [{ guildId: "g", guildName: "Dice Goblins", allChannels: true }] }).done).toBe("You added mod to every channel of Dice Goblins");
  expect(approvalWords("bot__uninstall", { bot: "b1", guild: "g", channel: "all" }, mod)).toMatchObject({
    title: "Remove mod from every channel of Dice Goblins?",
    detail: "mod stops reading and answering in Dice Goblins. Its code and data stay; you can add it back any time.",
    tone: "danger",
  });
});
