import type { AssistantChatMessage, ToolPart } from "@camelai/run/chat";
import { beforeEach, describe, expect, it } from "vitest";
import { dismiss, dismissed, publishSummary, releaseAnchors, releaseCard } from "./release-cards";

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

  it("stand in for camel-builder's own Publish card when it closed unanswered (a new message, its expiry)", () => {
    const closed = (id: string, text: string) => ({ ...tool(id, "bot__publish_bot", "b1"), args: { bot: "b1" }, state: "error", result: { text, content: [] } }) as ToolPart;
    const anchors = releaseAnchors([builder("m1", [tool("s1", "bot__save", "b1"), closed("p1", "Not answered: the user sent a new message instead (next).")])], bots);
    expect([...anchors.values()]).toEqual([{ bot: "b1", part: "p1", save: true }]);
    const expired = releaseAnchors([builder("m1", [tool("s1", "bot__save", "b1"), closed("p1", "Not answered: the request for input expired.")])], bots);
    expect([...expired.values()]).toEqual([{ bot: "b1", part: "p1", save: true }]);
    // Declined: the person said no; nothing stands in for it.
    const declined = releaseAnchors([builder("m1", [tool("s1", "bot__save", "b1"), closed("p1", "The user declined this call. It did not run.")])], bots);
    expect([...declined.values()]).toEqual([{ bot: "b1", part: "s1", save: true }]);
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
    // A banned bot can't be published or added: no card at all.
    expect(releaseCard({ releasedVersion: 1, draftChanged: true, bindings: [], banned: true }, save, open)).toBeNull();
    expect(releaseCard({ releasedVersion: 1, draftChanged: false, bindings: [], banned: true }, release, open)).toBeNull();
  });

  describe("Publish's line: what it changes for people using the bot", () => {
    const penny = { name: "penny", app: null, releasedVersion: null, bindings: [] };
    const mochi = { name: "mochi", app: null, releasedVersion: 2, bindings: [{}] };
    const changes = (added: string[], removed: string[] = [], files = [{ path: "bot.ts", change: "changed" as const }]) => ({ nextVersion: 3, files, commands: { added, removed } });

    it("says what it takes before it's live, from its commands", () => {
      expect(publishSummary(penny, changes(["welcome", "Rules"]))).toBe("It isn't live yet. People will be able to use /penny welcome and /penny rules once you publish it and add it to a server.");
      expect(publishSummary(penny, changes([]))).toBe("It isn't live yet.");
    });
    it("leaves out adding it to a server when it's in a channel already", () => {
      expect(publishSummary({ ...penny, bindings: [{}] }, changes(["welcome"]))).toBe("It isn't live yet. People will be able to use /penny welcome once you publish it.");
    });
    it("names the commands it adds and removes since live", () => {
      expect(publishSummary(mochi, changes(["help"], ["ping"]))).toBe("Version 2 is live right now. Version 3 adds /mochi help and removes /mochi ping.");
      expect(publishSummary(mochi, changes(["help"]))).toBe("Version 2 is live right now. Version 3 adds /mochi help.");
      expect(publishSummary(mochi, changes([], ["ping"]))).toBe("Version 2 is live right now. Version 3 removes /mochi ping.");
    });
    it("else says its code changed, or nothing when nothing did", () => {
      expect(publishSummary(mochi, changes([]))).toBe("Version 2 is live right now. Version 3 updates its code.");
      expect(publishSummary(mochi, changes([], [], []))).toBe("Version 2 is live right now.");
    });
    it("names the live version's label beside its number (#499)", () => {
      expect(publishSummary(mochi, { ...changes([]), liveLabel: "1.1" })).toBe("Version 2 (1.1) is live right now. Version 3 updates its code.");
    });
    it("says just what's live while the changes load", () => {
      expect(publishSummary(mochi, { files: [], commands: { added: [], removed: [] } })).toBe("Version 2 is live right now.");
    });
    it("lists a few, then how many more", () => {
      expect(publishSummary(mochi, changes(["a", "b", "c"]))).toBe("Version 2 is live right now. Version 3 adds /mochi a, /mochi b and /mochi c.");
      expect(publishSummary(mochi, changes(["a", "b", "c", "d"]))).toBe("Version 2 is live right now. Version 3 adds /mochi a, /mochi b, /mochi c and /mochi d.");
      expect(publishSummary(mochi, changes(["a", "b", "c", "d", "e", "f", "g"]))).toBe("Version 2 is live right now. Version 3 adds /mochi a, /mochi b, /mochi c, /mochi d and 3 more.");
    });
    it("says commands as people type them on its own app", () => {
      const pebble = { id: "1300000000000000001", name: "Pebble", avatarUrl: null, status: "ready" as const };
      expect(publishSummary({ ...mochi, name: "pebble", app: pebble }, changes(["Roll"]))).toBe("Version 2 is live right now. Version 3 adds /roll.");
    });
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
