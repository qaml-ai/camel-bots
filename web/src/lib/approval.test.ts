import { expect, it } from "vitest";
import { approvalWords, closedWords } from "./approval";

const mochi = { name: "mochi", status: "live" as const, releasedVersion: 2, bindings: [{ guildId: "g", guildName: "Dice Goblins", channelId: "c", channelName: "dice-tower" }] };

it("words an approval from its tool and arguments, never the input's message", () => {
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, mochi)).toMatchObject({
    title: "Publish mochi's changes?",
    detail: "mochi in #dice-tower switches to the changes you just tried.",
    confirm: "Publish",
    tone: "green",
    declined: "Not published",
  });
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, mochi, { version: 3 }).done).toBe("You published v3");
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, { ...mochi, status: "paused" }).detail).toBe("Saves the changes as a new version. mochi stays paused until you resume it.");
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, { ...mochi, status: "draft", releasedVersion: null, bindings: [] }).detail).toBe("Saves the changes as a new version, ready to add to Discord.");
  expect(approvalWords("bot__rollback_bot", { bot: "b1", version: 1 }, mochi)).toMatchObject({ title: "Go back to v1?", confirm: "Go back to v1", done: "You went back to v1", tone: "blurple" });
  expect(approvalWords("bot__delete_bot", { bot: "b1" }, mochi)).toMatchObject({ title: "Delete mochi?", confirm: "Delete mochi", tone: "danger", done: "You deleted mochi" });
  // A bot that's gone (deleted): its name from the result.
  expect(approvalWords("bot__delete_bot", { bot: "b1" }, null, { bot: { id: "b1", name: "mochi" } }).done).toBe("You deleted mochi");
  expect(approvalWords("bot__publish_bot", { bot: "b9" }, null).title).toBe("Publish this bot's changes?");
});

it("says why a call closed without an answer", () => {
  expect(closedWords("superseded")).toBe("Not answered: you sent a new message");
  expect(closedWords("expired")).toBe("Not answered in time");
  expect(closedWords("cancelled")).toBe("Stopped before you answered");
  expect(closedWords("declined")).toBeNull();
  expect(closedWords("done")).toBeNull();
});
