import type { AssistantChatMessage, ToolPart } from "@camelai/run/chat";
import { beforeEach, describe, expect, it } from "vitest";
import { dismiss, dismissed, releaseAnchors, releaseCard } from "./release-cards";

const bots = [
  { id: "b1", name: "mochi" },
  { id: "b2", name: "penny" },
];
const about = (id: string) => ({ text: "", content: [], data: { bot: { id, name: bots.find((bot) => bot.id === id)!.name } } });
const tool = (id: string, name: string, bot: string, extra: Partial<ToolPart> = {}): ToolPart => ({ type: "tool", id, name, args: {}, state: "done", result: about(bot), ...extra });
const builder = (id: string, parts: ToolPart[]): AssistantChatMessage => ({ id, role: "assistant", parts, createdAt: 0, streaming: false });

describe("the app's cards after saves and releases", () => {
  it("follow each bot's newest save or release that went through", () => {
    const anchors = releaseAnchors(
      [
        builder("m1", [tool("s1", "bot__save", "b1"), tool("s2", "bot__save", "b2")]),
        builder("m2", [tool("c1", "bot__check", "b1"), tool("s3", "bot__save", "b1"), tool("s4", "bot__save", "b2", { state: "error" }), tool("p1", "bot__publish_bot", "b2")]),
      ],
      bots,
    );
    expect([...anchors.values()]).toEqual([
      { bot: "b1", part: "s3", save: true },
      { bot: "b2", part: "p1", save: false },
    ]);
  });

  it("offer Publish while the saved code is ahead, after a save only; then Add to Discord while it's in no channel", () => {
    const save = { bot: "b1", part: "s1", save: true };
    const release = { bot: "b1", part: "p1", save: false };
    const open = { publish: false, install: false };
    expect(releaseCard({ releasedVersion: null, draftChanged: false, bindings: [] }, save, open)).toBe("publish");
    expect(releaseCard({ releasedVersion: 1, draftChanged: true, bindings: [{}] }, save, open)).toBe("publish");
    // A release declined leaves the draft ahead: nothing after it.
    expect(releaseCard({ releasedVersion: 1, draftChanged: true, bindings: [] }, release, open)).toBeNull();
    expect(releaseCard({ releasedVersion: 1, draftChanged: false, bindings: [] }, save, open)).toBe("install");
    expect(releaseCard({ releasedVersion: 1, draftChanged: false, bindings: [] }, release, open)).toBe("install");
    expect(releaseCard({ releasedVersion: 1, draftChanged: false, bindings: [{}] }, release, open)).toBeNull();
    expect(releaseCard({ releasedVersion: 1, draftChanged: true, bindings: [] }, save, { publish: true, install: false })).toBeNull();
    expect(releaseCard({ releasedVersion: 1, draftChanged: false, bindings: [] }, save, { publish: false, install: true })).toBeNull();
  });

  describe("closed with Not now", () => {
    // The tests run in Node: a browser's storage, in memory.
    beforeEach(() => {
      const items = new Map<string, string>();
      globalThis.localStorage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) } as Storage;
    });
    it("are kept in this browser", () => {
      expect(dismissed()).toEqual({ publish: [], install: [] });
      dismiss("publish", "s1");
      dismiss("install", "b1");
      dismiss("install", "b1");
      expect(dismissed()).toEqual({ publish: ["s1"], install: ["b1"] });
      localStorage.setItem("camel-bots:release-cards", "not json");
      expect(dismissed()).toEqual({ publish: [], install: [] });
    });
  });
});
